import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { extractProfileFlags } from "@oh-my-pi/pi-coding-agent/cli/profile-bootstrap";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { classifyMultiplexer, type MultiplexerId } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { Settings } from "../../../src/config/settings";
import {
	createTerminalLauncher,
	type TerminalLaunchMultiplexer,
	type TerminalLaunchPlacement,
	type TerminalLaunchRequest,
	type TerminalLaunchResult,
	terminalLaunchCapabilities,
} from "../../../src/subprocess/terminal-launch";
import { initTheme } from "../../../src/ui/theme/service";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "../../tools/tern-fake-daemon";

let tempDirectory: string;
let sourceSessionFile: string;

beforeEach(async () => {
	tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fork-command-"));
	sourceSessionFile = path.join(tempDirectory, "current-session.jsonl");
	await Bun.write(sourceSessionFile, '{"type":"session"}\n');
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(tempDirectory, { recursive: true, force: true });
});

interface ContextOptions {
	streaming?: boolean;
	confirmed?: boolean;
	persisted?: boolean;
	/** A persisted session whose file the first reply has not created yet. */
	unwritten?: boolean;
	environment?: () => NodeJS.ProcessEnv;
	classifyMultiplexer?: (env: NodeJS.ProcessEnv) => MultiplexerId | null;
	activeProfile?: string | null;
	activeModel?: { provider: string; id: string };
	agentDir?: string;
	configFiles?: readonly string[];
	settings?: Pick<Settings, "getAgentDir" | "getConfigFiles">;
	cwd?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	argv?: string[];
	promptCacheKey?: string;
	launchWarning?: string;
}

function createContext(options: ContextOptions = {}) {
	const sessionFile = options.persisted === false ? undefined : sourceSessionFile;
	let onDisk = sessionFile !== undefined && !options.unwritten;
	const flush = vi.fn(async () => undefined);
	const session = {
		isStreaming: options.streaming ?? false,
		fork: vi.fn(async () => true),
		abort: vi.fn(async () => undefined),
		flushToDisk: flush,
		sessionFile,
		sessionId: "parent-session-id",
		agent: { promptCacheKey: options.promptCacheKey },
		model: options.activeModel ?? { provider: "provider", id: "model" },
		configuredThinkingLevel: () => options.thinkingLevel,
	};
	const launchTerminal = vi.fn(async (request: TerminalLaunchRequest): Promise<TerminalLaunchResult> => ({
		multiplexer: request.multiplexer,
		placement: request.placement,
		...(options.launchWarning ? { warning: options.launchWarning } : {}),
	}));
	const showError = vi.fn();
	const showHookConfirm = vi.fn(async () => options.confirmed ?? false);
	const ctx = {
		session,
		sessionManager: {
			getHeader: vi.fn(() => undefined),
			getCwd: vi.fn(() => options.cwd ?? "/workspace/project"),
			getSessionFile: vi.fn(() => sessionFile),
			getSessionId: vi.fn(() => "parent-session-id"),
			isSessionOnDisk: vi.fn(() => onDisk),
			ensureOnDisk: vi.fn(async () => {
				onDisk = sessionFile !== undefined;
			}),
		},
		settings: options.settings ?? {
			getAgentDir: () => options.agentDir ?? "/user/agent",
			getConfigFiles: () => options.configFiles ?? [],
		},
		clearWorking: vi.fn(() => false),
		statusLine: { refresh: vi.fn() },
		present: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError,
		showHookConfirm,
	} as unknown as InteractiveModeContext;
	const controller = new CommandController(ctx, {
		classifyMultiplexer: options.classifyMultiplexer ?? classifyMultiplexer,
		environment: options.environment ?? (() => ({ TMUX: "server,1,0", TMUX_PANE: "%1" })),
		launchTerminal,
		resolveCliEntryCmd: () => ["omp-entry"],
		getActiveProfile: () =>
			options.activeProfile === null ? undefined : (options.activeProfile ?? "active-profile"),
		argv: () => options.argv ?? ["--model", "provider/model", "prompt text"],
	});
	/** The launched request split into command, scope env overrides, and app args after the CLI entry. */
	const launched = () => {
		const request = launchTerminal.mock.calls[0]?.[0];
		const command = request?.command ?? [];
		const entry = command.indexOf("omp-entry");
		return { request, command, env: request?.env, app: entry === -1 ? [] : command.slice(entry + 1) };
	};
	/** Neither flushed nor launched. */
	const expectNothingLaunched = () => {
		expect(flush).not.toHaveBeenCalled();
		expect(launchTerminal).not.toHaveBeenCalled();
	};
	return {
		controller,
		ctx,
		session,
		flush,
		launchTerminal,
		showError,
		showHookConfirm,
		launched,
		expectNothingLaunched,
	};
}

/** `flag`'s single value in `args`. */
function flagValue(args: readonly string[], flag: string): string | undefined {
	expect(args.filter(arg => arg === flag)).toHaveLength(1);
	return args[args.indexOf(flag) + 1];
}

function findPosixShellPlacement(): { multiplexer: TerminalLaunchMultiplexer; placement: TerminalLaunchPlacement } {
	for (const multiplexer in terminalLaunchCapabilities) {
		const capabilities = terminalLaunchCapabilities[multiplexer as MultiplexerId];
		if (!capabilities.supported) continue;
		for (const placement of ["pane", "window"] as const) {
			const capability = (capabilities as Partial<Record<TerminalLaunchPlacement, object>>)[placement];
			if (capability && "shellGrammar" in capability && capability.shellGrammar === "posix") {
				return { multiplexer: multiplexer as TerminalLaunchMultiplexer, placement };
			}
		}
	}
	throw new Error("expected a launch placement that declares POSIX shell grammar");
}

const POSIX_SHELL_PLACEMENT = findPosixShellPlacement();

describe("/fork terminal placement", () => {
	it("preflights unavailable launch capabilities before busy or persistence checks", async () => {
		const unsupported = Object.entries(terminalLaunchCapabilities).find(
			([, capabilities]) => !capabilities.supported,
		)?.[0];
		if (!unsupported) throw new Error("expected an unsupported multiplexer");
		for (const multiplexer of [null, unsupported as MultiplexerId]) {
			const fixture = createContext({ classifyMultiplexer: () => multiplexer, streaming: true, persisted: false });
			await fixture.controller.handleForkCommand("pane");
			expect(fixture.ctx.showError).toHaveBeenCalledTimes(1);
			expect(fixture.ctx.showHookConfirm).not.toHaveBeenCalled();
			fixture.expectNothingLaunched();
		}
	});

	it.each([
		[
			"POSIX shell placement",
			{ classifyMultiplexer: () => POSIX_SHELL_PLACEMENT.multiplexer },
			POSIX_SHELL_PLACEMENT.placement,
		],
		["busy fork", { streaming: true }, "window"],
	] as const)("confirms a %s before flushing; declining leaves it unlaunched", async (_label, options, placement) => {
		const declined = createContext(options);
		await declined.controller.handleForkCommand(placement);
		expect(declined.showHookConfirm).toHaveBeenCalledTimes(1);
		declined.expectNothingLaunched();

		const accepted = createContext({ ...options, confirmed: true });
		await accepted.controller.handleForkCommand(placement);
		expect(accepted.showHookConfirm.mock.invocationCallOrder[0]).toBeLessThan(
			accepted.flush.mock.invocationCallOrder[0]!,
		);
		expect(accepted.flush.mock.invocationCallOrder[0]).toBeLessThan(
			accepted.launchTerminal.mock.invocationCallOrder[0]!,
		);
		// A busy parent keeps running untouched.
		expect(accepted.session.fork).not.toHaveBeenCalled();
		if ("classifyMultiplexer" in options) {
			expect(accepted.launchTerminal.mock.calls[0]?.[0]).toHaveProperty("shellGrammar", "posix");
		}
	});

	it("flushes and launches an absolute persisted source with the active profile", async () => {
		const { controller, launchTerminal, flush, ctx, session, launched } = createContext();
		await controller.handleForkCommand("pane");
		expect(ctx.showHookConfirm).not.toHaveBeenCalled();
		expect(flush.mock.invocationCallOrder[0]).toBeLessThan(launchTerminal.mock.invocationCallOrder[0]!);
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "tmux", placement: "pane" });
		const { command, env, app } = launched();
		expect(command[0]).toBe("omp-entry");
		expect(env).toMatchObject({
			PI_CODING_AGENT_DIR: "/user/agent",
			OMP_PROFILE: "active-profile",
			PI_PROFILE: "active-profile",
		});
		expect(app).toEqual([
			"--profile",
			"active-profile",
			"--model",
			"provider/model",
			"--prompt-cache-key",
			"parent-session-id",
			"--fork",
			path.resolve(sourceSessionFile),
		]);
		expect(ctx.showStatus).toHaveBeenCalledTimes(1);
		expect(session.fork).not.toHaveBeenCalled();
	});

	it("places a fork from a Herdr desktop terminal through the Herdr provider", async () => {
		const { controller, launchTerminal, ctx } = createContext({ environment: () => ({ HC_TERMINAL_ID: "t3" }) });
		await controller.handleForkCommand("window");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "herdr", placement: "window" });
	});

	it("reports a launcher warning instead of claiming a visible placement", async () => {
		const { controller, ctx } = createContext({ launchWarning: "it started in the background." });
		await controller.handleForkCommand("pane");
		expect(ctx.showStatus).not.toHaveBeenCalled();
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("drops a startup --goal and pins the parent's prompt-cache key over a startup one", async () => {
		const { controller, launched } = createContext({
			promptCacheKey: "pinned-parent-key",
			argv: ["--goal", "ship the release", "--prompt-cache-key", "startup-key", "--no-tools"],
		});
		await controller.handleForkCommand("pane");
		const { app } = launched();
		expect(app).toContain("--no-tools");
		for (const dropped of ["--goal", "ship the release", "startup-key"]) expect(app).not.toContain(dropped);
		expect(flagValue(app, "--prompt-cache-key")).toBe("pinned-parent-key");
	});

	it("unsets scope variables the parent lacks instead of exporting them empty", async () => {
		const sessionsDir = path.join(tempDirectory, "env sessions");
		const cliCalls: string[][] = [];
		const environment = () =>
			({ TMUX: "server,1,0", TMUX_PANE: "%1", PI_CODING_AGENT_SESSION_DIR: sessionsDir }) as NodeJS.ProcessEnv;
		const { ctx } = createContext({ activeProfile: null, environment });
		const controller = new CommandController(ctx, {
			environment,
			launchTerminal: createTerminalLauncher({
				environment,
				platform: "linux",
				runCli: async argv => {
					cliCalls.push([...argv]);
					return { stdout: "%2\n", exitCode: 0 };
				},
			}),
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => undefined,
			argv: () => [],
		});
		await controller.handleForkCommand("pane");
		expect(cliCalls).toHaveLength(1);
		const command = cliCalls[0]!.slice(cliCalls[0]!.indexOf("--") + 1);
		const envArgs = command.slice(0, command.indexOf("omp-entry"));
		expect(envArgs[0]).toBe("env");
		for (const name of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OMP_PROFILE", "PI_PROFILE"]) {
			expect(envArgs[envArgs.indexOf(name) - 1]).toBe("-u");
			expect(envArgs.some(arg => arg.startsWith(`${name}=`))).toBe(false);
		}
		expect(envArgs).toContain(`PI_CODING_AGENT_SESSION_DIR=${sessionsDir}`);
		// `env` rejects `-u` after the first assignment.
		expect(envArgs.lastIndexOf("-u")).toBeLessThan(envArgs.findIndex(arg => arg.includes("=")));
	});

	it("launches Windows Herdr forks directly without a POSIX env wrapper", async () => {
		vi.spyOn(os, "tmpdir").mockReturnValue(tempDirectory);
		const cwd = path.join(tempDirectory, "workspace");
		const agentDir = path.join(tempDirectory, "agent dir");
		const sessionsDir = path.join(tempDirectory, "sessions dir");
		const recorder = path.join(tempDirectory, "recorder.js");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(
			recorder,
			`process.stdout.write(JSON.stringify({
				argv: process.argv.slice(2),
				agentDir: process.env.PI_CODING_AGENT_DIR ?? null,
				sessionsDir: process.env.PI_CODING_AGENT_SESSION_DIR ?? null,
				profile: process.env.OMP_PROFILE ?? null,
				xdgData: process.env.XDG_DATA_HOME ?? null,
			}) + "\\n");`,
		);
		const environment = () =>
			({
				HERDR_ENV: "1",
				HERDR_PANE_ID: "w1:p1",
				PI_CODING_AGENT_SESSION_DIR: sessionsDir,
			}) as NodeJS.ProcessEnv;
		const { ctx } = createContext({ activeProfile: null, agentDir, cwd, environment });
		let typed = "";
		const controller = new CommandController(ctx, {
			environment,
			launchTerminal: createTerminalLauncher({
				environment,
				platform: "win32",
				runCli: async argv => {
					if (argv[1] === "pane" && argv[2] === "split") {
						return { stdout: '{"result":{"pane":{"pane_id":"w1:p2"}}}', exitCode: 0 };
					}
					if (argv[1] === "pane" && argv[2] === "run") {
						typed = argv[4]!;
						return { stdout: "", exitCode: 0 };
					}
					throw new Error(`unexpected CLI call: ${argv.join(" ")}`);
				},
			}),
			resolveCliEntryCmd: () => [process.execPath, recorder],
			getActiveProfile: () => undefined,
			argv: () => [],
		});
		await controller.handleForkCommand("pane");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(typed).toMatch(/^powershell\.exe /);

		const scriptDir = (await fs.readdir(tempDirectory)).find(entry => entry.startsWith("omp-herdr-"));
		expect(scriptDir).toBeDefined();
		const scriptSource = await Bun.file(path.join(tempDirectory, scriptDir!, "launch.ps1")).text();
		const payloadMatch = /FromBase64String\('([^']+)'\)/.exec(scriptSource);
		expect(payloadMatch).not.toBeNull();
		const payload = JSON.parse(Buffer.from(payloadMatch![1]!, "base64").toString("utf8")) as {
			executable: string;
			env: Array<{ name: string; value: string | null }>;
		};
		expect(payload.executable).toBe(process.execPath);
		expect(payload.env).toContainEqual({ name: "PI_CODING_AGENT_DIR", value: agentDir });
		expect(payload.env).toContainEqual({ name: "PI_CODING_AGENT_SESSION_DIR", value: sessionsDir });
		expect(payload.env).toContainEqual({ name: "OMP_PROFILE", value: null });
		expect(payload.env).toContainEqual({ name: "XDG_DATA_HOME", value: null });

		if (process.platform === "win32") {
			const child = Bun.spawn(typed.split(" "), {
				cwd,
				env: { ...process.env, OMP_PROFILE: "stale-server-profile", XDG_DATA_HOME: "stale-xdg" },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
			const recorded = JSON.parse(stdout) as {
				argv: string[];
				agentDir: string | null;
				sessionsDir: string | null;
				profile: string | null;
				xdgData: string | null;
			};
			expect(recorded.agentDir).toBe(agentDir);
			expect(recorded.sessionsDir).toBe(sessionsDir);
			expect(recorded.profile).toBeNull();
			expect(recorded.xdgData).toBeNull();
			expect(recorded.argv.slice(-2)).toEqual(["--fork", path.resolve(sourceSessionFile)]);
		}
	});

	it("replaces stale profile and session-source arguments with current values", async () => {
		const { ctx, launchTerminal, launched } = createContext();
		const controller = new CommandController(ctx, {
			environment: () => ({ ZELLIJ: "session" }),
			launchTerminal,
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => "active-profile",
			argv: () => ["--profile", "launch-profile", "--fork", "stale-source", "prompt"],
		});
		await controller.handleForkCommand("window");
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "zellij", placement: "window" });
		const { command } = launched();
		expect(flagValue(command, "--profile")).toBe("active-profile");
		expect(command).not.toContain("launch-profile");
		expect(command.slice(-2)).toEqual(["--fork", path.resolve(sourceSessionFile)]);
	});

	it("uses the active model and effective config environment instead of startup values", async () => {
		const dirs = Object.fromEntries(
			["custom agent", "xdg data", "xdg state", "xdg cache", "config files.yml"].map(name => [
				name,
				path.join(tempDirectory, name),
			]),
		);
		const configFiles = dirs["config files.yml"]!;
		const { controller, launched } = createContext({
			activeProfile: null,
			agentDir: dirs["custom agent"],
			configFiles: [configFiles],
			activeModel: { provider: "current-provider", id: "model-b" },
			environment: () =>
				({
					TMUX: "server,1,0",
					TMUX_PANE: "%1",
					OMP_PROFILE: "stale-server-profile",
					PI_PROFILE: "stale-server-profile",
					PI_CODING_AGENT_DIR: "/stale/server/agent",
					PI_CONFIG_FILES: configFiles,
					XDG_DATA_HOME: dirs["xdg data"],
					XDG_STATE_HOME: dirs["xdg state"],
					XDG_CACHE_HOME: dirs["xdg cache"],
				}) as NodeJS.ProcessEnv,
			argv: [
				"--provider",
				"old-provider",
				"--model",
				"old-provider/model-a",
				"--profile",
				"old-profile",
				"--fork",
				"stale-session",
				"prompt",
			],
		});
		await controller.handleForkCommand("pane");

		const { request, command, env, app } = launched();
		expect(env).toMatchObject({
			PI_CODING_AGENT_DIR: dirs["custom agent"],
			PI_CONFIG_FILES: configFiles,
			XDG_DATA_HOME: dirs["xdg data"],
			XDG_STATE_HOME: dirs["xdg state"],
			XDG_CACHE_HOME: dirs["xdg cache"],
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
		});
		const serialized = JSON.stringify(request);
		for (const stale of [
			"/stale/server/agent",
			"stale-server-profile",
			"old-profile",
			"old-provider",
			"old-provider/model-a",
		]) {
			expect(serialized).not.toContain(stale);
		}
		expect(flagValue(app, "--model")).toBe("current-provider/model-b");
		expect(command.slice(-2)).toEqual(["--fork", path.resolve(sourceSessionFile)]);
	});

	it("uses the moved cwd and live thinking selector without replaying stale startup flags or credentials", async () => {
		const oldCwd = path.join(tempDirectory, "old project");
		const newCwd = path.join(tempDirectory, "new project");
		const agentDir = path.join(tempDirectory, "agent");
		const overlayPath = path.join(oldCwd, "overlay.yml");
		for (const dir of [oldCwd, newCwd, agentDir]) await fs.mkdir(dir, { recursive: true });
		await Bun.write(overlayPath, "defaultThinkingLevel: high\n");
		const settings = await Settings.loadReadOnly({ cwd: oldCwd, agentDir, configFiles: ["./overlay.yml"] });
		await settings.reloadForCwd(newCwd);

		const staleConfigPath = path.join(tempDirectory, "stale server overlay.yml");
		const secret = "environment-secret-not-forwarded";
		const { controller, launchTerminal, launched } = createContext({
			settings,
			cwd: newCwd,
			activeProfile: null,
			thinkingLevel: "auto",
			environment: () =>
				({
					TMUX: "server,1,0",
					TMUX_PANE: "%1",
					PI_CONFIG_FILES: staleConfigPath,
					OPENAI_API_KEY: secret,
				}) as NodeJS.ProcessEnv,
			argv: ["--cwd", oldCwd, "--config", "./stale-startup-overlay.yml", "--thinking", "low", "prompt"],
		});
		await controller.handleForkCommand("pane");

		expect(launchTerminal.mock.calls[0]?.[0].cwd).toBe(newCwd);
		const { request, env, app } = launched();
		expect(env?.PI_CONFIG_FILES?.split(path.delimiter)).toContain(overlayPath);
		expect(env?.PI_CONFIG_FILES).not.toContain(staleConfigPath);
		expect(JSON.stringify(request)).not.toContain(secret);
		for (const stale of ["--cwd", oldCwd, "--config", "./stale-startup-overlay.yml", "low"])
			expect(app).not.toContain(stale);
		expect(flagValue(app, "--thinking")).toBe("auto");
	});

	it("refuses to expose a startup API key, even after a boolean --plan, which a fork otherwise preserves", async () => {
		const secret = "do-not-include-this-key";
		for (const argv of [
			["--model", "provider/model", "--api-key", secret, "prompt"],
			["--plan", "--api-key", secret, "prompt"],
		]) {
			const blocked = createContext({ argv });
			await blocked.controller.handleForkCommand("pane");
			const error = blocked.showError.mock.calls[0]?.[0];
			expect(error).toContain("--api-key");
			expect(error).not.toContain(secret);
			blocked.expectNothingLaunched();
		}

		const forked = createContext({ argv: ["--plan", "--model", "old-provider/model-a", "prompt"] });
		await forked.controller.handleForkCommand("pane");
		const extracted = extractProfileFlags(forked.launched().app);
		expect(extracted.profile).toBe("active-profile");
		const startupChild = parseArgs(extracted.argv);
		expect(startupChild.model).toBe("provider/model");
		expect(startupChild.messages).toEqual([]);
		const extChild = parseArgs(extracted.argv, new Map([["plan", { type: "boolean" }]]));
		expect(extChild.unknownFlags.get("plan")).toBe(true);
		expect(extChild.model).toBe("provider/model");
	});

	it("rejects placement forks without a persisted transcript", async () => {
		const { controller, ctx, expectNothingLaunched } = createContext({ persisted: false });
		await controller.handleForkCommand("window");
		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expectNothingLaunched();
	});

	it("shows a multiplexer capability error from the real launcher", async () => {
		const { ctx } = createContext();
		const environment = () => ({ TMUX: "server,1,0" });
		const controller = new CommandController(ctx, {
			environment,
			launchTerminal: createTerminalLauncher({ environment }),
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => undefined,
			argv: () => [],
		});
		await controller.handleForkCommand("pane");
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("TMUX_PANE"));
	});
});

describe("/fork inside Tern", () => {
	let daemon: FakeDaemon | undefined;

	beforeAll(() => initTheme());
	afterEach(async () => {
		await daemon?.close();
		daemon = undefined;
	});

	/** A fake Tern answering forks with `answer`, and a context in its pane 5. */
	async function inTern(answer: FakeAnswer, options: ContextOptions = {}, extraEnv: NodeJS.ProcessEnv = {}) {
		daemon = await startFakeDaemon(() => ({ ok: {} }), { welcome: { ops: ["browser", "fork"] }, fork: () => answer });
		const environment = { TERN_PANE_SOCKET: daemon.socketPath, TERN_PANE: "5", ...extraEnv };
		return { tern: daemon, ...createContext({ ...options, environment: () => environment }) };
	}

	const declined: FakeAnswer = { error: { kind: "not_agent", message: "no session file" } };

	it("forks into a new pane while a turn is running, leaving the running session in place", async () => {
		const { tern, controller, ctx, session } = await inTern({ ok: { block: 9 } }, { streaming: true });
		await controller.handleForkCommand();
		expect(tern.forks).toEqual([{ id: 1, op: { block: 5 } }]);
		expect(session.flushToDisk).toHaveBeenCalledTimes(1);
		expect(session.fork).not.toHaveBeenCalled();
		expect(ctx.showWarning).not.toHaveBeenCalled();
		expect(ctx.present).toHaveBeenCalledTimes(1);
	});

	it("forks into a new pane during the first turn, before the first reply writes the session file", async () => {
		const { tern, controller, ctx, session } = await inTern(
			{ ok: { block: 9 } },
			{ streaming: true, unwritten: true },
		);
		await controller.handleForkCommand();
		expect(tern.forks).toEqual([{ id: 1, op: { block: 5 } }]);
		expect(ctx.sessionManager.isSessionOnDisk()).toBe(true);
		expect(session.abort).not.toHaveBeenCalled();
		expect(session.fork).not.toHaveBeenCalled();
	});

	it("aborts the running turn and forks in place when Tern declines the fork", async () => {
		const { tern, controller, ctx, session } = await inTern(declined, { streaming: true });
		await controller.handleForkCommand();
		expect(tern.forks).toHaveLength(1);
		expect(session.abort.mock.invocationCallOrder[0]).toBeLessThan(session.fork.mock.invocationCallOrder[0]!);
		expect(session.fork).toHaveBeenCalledTimes(1);
		expect(ctx.showWarning).not.toHaveBeenCalled();
	});

	it("opens /fork window as a Tern tab when no multiplexer is detected", async () => {
		const { tern, controller, ctx, session, launchTerminal } = await inTern({ ok: { block: 9, tab: 4 } });
		await controller.handleForkCommand("window");
		expect(tern.forks).toEqual([{ id: 1, op: { block: 5, tab: true } }]);
		expect(launchTerminal).not.toHaveBeenCalled();
		expect(session.fork).not.toHaveBeenCalled();
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.present).toHaveBeenCalledTimes(1);
	});

	it("reports Tern's refusal of /fork window instead of forking in place", async () => {
		const { controller, ctx, session, launchTerminal } = await inTern(declined);
		await controller.handleForkCommand("window");
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("no session file"));
		expect(session.fork).not.toHaveBeenCalled();
		expect(launchTerminal).not.toHaveBeenCalled();
	});

	it("prefers a multiplexer running inside Tern for /fork window", async () => {
		const { tern, controller, launchTerminal } = await inTern(
			{ ok: { block: 9 } },
			{},
			{ TMUX: "server,1,0", TMUX_PANE: "%1" },
		);
		await controller.handleForkCommand("window");
		expect(launchTerminal).toHaveBeenCalledTimes(1);
		expect(tern.forks).toHaveLength(0);
	});
});
