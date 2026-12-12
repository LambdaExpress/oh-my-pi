import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { memoryBeforeCwdMove, rebindMemoryBackendForCwd } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AcpBuiltinSlashCommandResult,
	executeAcpBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { getProjectAgentDir, getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import * as shellSnapshot from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("createAgentSession cwd after /move", () => {
	let kit: LeanSessionKit;
	let settingsState: SettingsTestState | undefined;
	let cwdA: string;
	let cwdB: string;
	let agentDir: string;
	beforeEach(() => {
		settingsState = beginSettingsTest();
		kit = new LeanSessionKit("pi-sdk-move-cwd-", { keys: ["openai"] });
		[cwdA, cwdB, agentDir] = ["cwd-a", "cwd-b", "agent"].map(name => kit.dir.join(name));
	});
	afterEach(async () => {
		await kit.disposeSessions();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		vi.restoreAllMocks();
		await kit[Symbol.asyncDispose]();
	});

	/** Writes each cwd's project config, then loads cwd-a's settings the way a real launch does. */
	async function loadProjectSettings(config: (cwd: string) => Record<string, unknown>) {
		for (const cwd of [cwdA, cwdB]) {
			await Bun.write(path.join(getProjectAgentDir(cwd), "config.yml"), Bun.YAML.stringify(config(cwd)));
		}
		return Settings.loadIsolated({ cwd: cwdA, agentDir });
	}

	/** Starts a persisted session in cwd-a, with its session dir under the agent dir. */
	async function startInA(options: Partial<CreateAgentSessionOptions>) {
		const sessionManager = SessionManager.create(cwdA, SessionManager.getDefaultSessionDir(cwdA, agentDir));
		const session = await kit.start({
			cwd: cwdA,
			agentDir,
			sessionManager,
			toolNames: ["read"],
			rules: [],
			...options,
		});
		return { session, sessionManager };
	}

	it("keeps admitted input paused until a headless move commits its directory", async () => {
		for (const cwd of [cwdA, cwdB]) fs.mkdirSync(cwd, { recursive: true });
		await Bun.write(path.join(cwdB, "marker.txt"), "destination");
		const settings = Settings.isolated({ "memory.backend": "off", "compaction.enabled": false });
		const { session, sessionManager } = await startInA({ settings });
		const started = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
				{ content: ["moved"] },
			],
		});
		session.agent.streamFn = mock.stream;
		const running = session.prompt("Continue until interrupted");
		const flushEntered = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const previousProjectDir = getProjectDir();
		let moving: Promise<AcpBuiltinSlashCommandResult> | undefined;
		try {
			await started.promise;
			await session.steer("Use the destination directory");
			vi.spyOn(settings, "flush").mockImplementation(async () => {
				flushEntered.resolve();
				await releaseFlush.promise;
			});
			moving = executeAcpBuiltinSlashCommand(`/move ${cwdB}`, {
				session,
				sessionManager,
				settings,
				cwd: cwdA,
				output: () => {},
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			});
			await flushEntered.promise;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(sessionManager.getCwd()).toBe(cwdA);
			releaseFlush.resolve();
			await moving;
			await running;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(sessionManager.getCwd()).toBe(cwdB);
			const result = await session.getToolByName("read")!.execute("moved-marker", { path: "marker.txt:raw" });
			expect(result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n")).toBe(
				"destination",
			);
		} finally {
			releaseFlush.resolve();
			await moving;
			await session.abort();
			await running.catch(() => {});
			setProjectDir(previousProjectDir);
		}
	});

	it.each(["disabled", "empty", "failed"] as const)(
		"drops source Hindsight context after cwd rebind when destination recall is %s",
		async destinationRecall => {
			let moved = false;
			const recalledBanks: string[] = [];
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const pathname = new URL(request.url).pathname;
					if (request.method === "PUT") return Response.json({});
					if (pathname.endsWith("/mental-models")) {
						return Response.json({
							items: [{ id: "source-model", name: "Source model", content: "SOURCE-MODEL-CANARY" }],
						});
					}
					if (pathname.endsWith("/memories/recall")) {
						recalledBanks.push(pathname.split("/")[4]!);
						if (moved && destinationRecall === "failed") return new Response("unavailable", { status: 503 });
						return Response.json({ results: moved ? [] : [{ id: "source-fact", text: "SOURCE-RECALL-CANARY" }] });
					}
					return new Response("Unexpected request", { status: 404 });
				},
			});
			// The failed-recall case keeps the bank but changes configuration.
			const destinationBank = destinationRecall === "failed" ? "source" : "destination";
			const settings = await loadProjectSettings(cwd => ({
				memory: { backend: "hindsight" },
				hindsight: {
					apiUrl: server.url.href,
					bankId: cwd === cwdA ? "source" : destinationBank,
					autoRecall: cwd === cwdA || destinationRecall !== "disabled",
					autoRetain: false,
					mentalModelsEnabled: cwd === cwdA,
					mentalModelAutoSeed: false,
				},
			}));
			const { session, sessionManager } = await startInA({ settings });
			const model = createMockModel({ handler: { content: ["ok"] } });
			session.agent.streamFn = model.stream;
			await session.getHindsightSessionState()?.mentalModelsLoadPromise;
			await session.prompt("Summarize this project.");
			const sourcePrompt = model.calls[0]!.context.systemPrompt!.join("\n");
			expect(sourcePrompt).toContain("SOURCE-RECALL-CANARY");
			expect(sourcePrompt).toContain("SOURCE-MODEL-CANARY");

			moved = true;
			const before = await memoryBeforeCwdMove(session);
			await sessionManager.moveTo(cwdB);
			expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
			await settings.reloadForCwd(cwdB);
			// Rebinding must clear memory without depending on a later skill/tool refresh.
			await rebindMemoryBackendForCwd(session, before);
			expect(session.getHindsightSessionState()?.bankId).toBe(destinationBank);
			const movedPrompt = session.agent.state.systemPrompt.join("\n");
			await session.prompt("Summarize the destination project.");
			expect(model.calls).toHaveLength(2);
			expect(recalledBanks).toEqual(destinationRecall === "disabled" ? ["source"] : ["source", destinationBank]);
			for (const prompt of [movedPrompt, model.calls[1]!.context.systemPrompt!.join("\n")]) {
				expect(prompt).not.toContain("SOURCE-RECALL-CANARY");
				expect(prompt).not.toContain("SOURCE-MODEL-CANARY");
				expect(prompt).toContain("# Memory");
			}
		},
	);

	it("runs read and shell tools from the moved session directory", async () => {
		for (const cwd of [cwdA, cwdB]) fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(path.join(cwdA, "marker.txt"), "source\n");
		fs.writeFileSync(path.join(cwdB, "marker.txt"), "moved\n");
		const settings = Settings.isolated({ "memory.backend": "off", "compaction.enabled": false });
		const { session, sessionManager } = await startInA({ settings, toolNames: ["read", "bash"] });
		const settingsInit = vi.spyOn(Settings, "init").mockResolvedValue(settings);
		const snapshot = vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(null);
		try {
			await sessionManager.moveTo(cwdB);
			expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
			const read = session.getToolByName("read")!;
			const readResult = await read.execute("read-after-move", { path: "marker.txt:raw" });
			expect(readResult.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n")).toBe(
				"moved\n",
			);
			const shell = session.getToolByName("bash")!;
			const shellResult = await shell.execute("bash-after-move", { command: "cat marker.txt" });
			const lines = shellResult.content
				.flatMap(block => (block.type === "text" ? [block.text] : []))
				.join("\n")
				.split(/\r?\n/);
			expect(lines).toContain("moved");
			expect(lines).not.toContain("source");
		} finally {
			settingsInit.mockRestore();
			snapshot.mockRestore();
		}
	});

	it.each(["hindsight", "mnemopi"] as const)("keeps %s disabled in restricted sessions after /move", async backend => {
		const settings = await loadProjectSettings(() => ({
			memory: { backend },
			hindsight: { apiUrl: "http://127.0.0.1:1", mentalModelsEnabled: false },
			mnemopi: { noEmbeddings: true, llmMode: "none" },
		}));
		const { session, sessionManager } = await startInA({ settings, restrictToolNames: true });
		const expectNoMemory = () => {
			expect(session.getHindsightSessionState()).toBeUndefined();
			expect(session.getMnemopiSessionState()).toBeUndefined();
		};
		const originalProjectDir = getProjectDir();
		try {
			expectNoMemory();
			const output: string[] = [];
			await executeAcpBuiltinSlashCommand(`/move ${cwdB}`, {
				session,
				sessionManager,
				settings,
				cwd: cwdA,
				output: text => void output.push(text),
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			});
			expect(sessionManager.getCwd()).toBe(cwdB);
			expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
			expectNoMemory();
			// Explicit backend reapplication must preserve the same startup policy.
			await session.applyMemoryBackend();
			expectNoMemory();
			expect(session.getActiveToolNames()).toEqual(["read"]);
		} finally {
			setProjectDir(originalProjectDir);
		}
	});
});
