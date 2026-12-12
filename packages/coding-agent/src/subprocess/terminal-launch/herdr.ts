import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { hasMultiplexerSession, isHerdrDesktopTerminal } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { quotePosixArgument, quotePosixArgv } from "../../utils/shell-quote";
import { commandWithEnvironment, launchError, nestedString, parseJson, runStep } from "./shared";
import type {
	SupportedMultiplexerCapabilities,
	TerminalLaunchBackend,
	TerminalLaunchCliRunner,
	TerminalLaunchProvider,
	TerminalLaunchRequest,
	TerminalLaunchResult,
} from "./types";

const capabilities = {
	displayName: "Herdr",
	supported: true,
	pane: {
		displayName: "pane",
		execution: ["shell-input"],
		target: "pane",
		direction: ["right", "down"],
		focus: true,
	},
	window: {
		displayName: "tab",
		execution: ["shell-input"],
		target: "workspace",
		focus: true,
		label: true,
	},
} as const satisfies SupportedMultiplexerCapabilities;

const shellNeutralWord = /^[A-Za-z0-9_./-]+$/;

/** Quote native Windows argv without PowerShell's legacy native-argument conversion. */
function quoteWindowsArgument(value: string): string {
	const escaped = value
		.replace(/(\\*)"/g, (_match, slashes: string) => `${slashes}${slashes}\\"`)
		.replace(/\\+$/u, slashes => `${slashes}${slashes}`);
	return `"${escaped}"`;
}

async function prepareWindowsLaunchScript(request: TerminalLaunchRequest, directory: string): Promise<string> {
	const script = path.join(directory, "launch.ps1");
	const payload = Buffer.from(
		JSON.stringify({
			executable: request.command[0],
			arguments: request.command.slice(1).map(quoteWindowsArgument).join(" "),
			cwd: request.cwd,
			env: Object.entries(request.env ?? {}).map(([name, value]) => ({ name, value: value || null })),
		}),
		"utf8",
	).toString("base64");
	// ASCII source also works with Windows PowerShell 5.1's legacy script-file encoding.
	await Bun.write(
		script,
		`$ErrorActionPreference = 'Stop'
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
Remove-Item -LiteralPath $PSScriptRoot -Recurse -Force
foreach ($entry in $payload.env) {
	[Environment]::SetEnvironmentVariable($entry.name, $entry.value, 'Process')
}
$startOptions = @{
	FilePath = $payload.executable
	WorkingDirectory = [Management.Automation.WildcardPattern]::Escape($payload.cwd)
	NoNewWindow = $true
	Wait = $true
	PassThru = $true
}
if ($payload.arguments.Length -gt 0) {
	$startOptions.ArgumentList = $payload.arguments
}
$child = Start-Process @startOptions
exit $child.ExitCode
`,
	);
	// Keep the interactive shell's input ASCII-only and independent of its quoting grammar.
	const encoded = Buffer.from(
		`$ErrorActionPreference = 'Stop'; & '${script.replaceAll("'", "''")}'; exit $LASTEXITCODE`,
		"utf16le",
	).toString("base64");
	return `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

/**
 * `herdr pane run` and `hc send` types text into the pane's interactive shell, whose grammar is unknown.
 * Use an encoded PowerShell bootstrap on Windows, or `/bin/sh` and a shell-neutral script path
 * on POSIX. Prepare the self-deleting script before creating the surface so a local failure
 * leaves no orphaned pane or tab.
 */
async function prepareLaunchScript(
	request: TerminalLaunchRequest,
	platform: NodeJS.Platform,
): Promise<{ directory: string; typed: string }> {
	const directory = await fs.mkdtemp(path.join(path.resolve(os.tmpdir()), "omp-herdr-"));
	try {
		if (platform === "win32") {
			return { directory, typed: await prepareWindowsLaunchScript(request, directory) };
		}
		const script = path.join(directory, "launch");
		if (!shellNeutralWord.test(script)) {
			throw launchError(
				request,
				"launch script",
				"Herdr launch needs a temporary directory path made of letters, digits, and ./_- only.",
			);
		}
		// No `exec`: it would parse a command name starting with `-` as an option.
		await Bun.write(
			script,
			`rm -rf -- ${quotePosixArgument(directory)}\n${quotePosixArgv(commandWithEnvironment(request))}\n`,
		);
		return { directory, typed: `/bin/sh ${script}` };
	} catch (error) {
		await fs.rm(directory, { recursive: true, force: true });
		throw error;
	}
}

/** A Herdr surface whose shell has not been given the launch line yet. */
interface HerdrSurface {
	/** The ID the launch reports. */
	id: string;
	/** The step that types the launch line, appended to `argv`, into the surface's shell. */
	type: { operation: string; argv: readonly string[] };
	/** Closes the surface if typing fails, so a failed launch leaves no empty pane or tab. */
	close: readonly string[];
}

/**
 * Prepares the launch script, creates the Herdr surface, and types the script's launch line into
 * it; returns the surface ID. The script removes itself once it runs; a failure removes it, and
 * closes the surface when typing failed after it was created.
 */
async function launchInNewSurface(
	request: TerminalLaunchRequest,
	runCli: TerminalLaunchCliRunner,
	platform: NodeJS.Platform,
	create: () => Promise<HerdrSurface>,
): Promise<string> {
	const { directory, typed } = await prepareLaunchScript(request, platform);
	let surface: HerdrSurface | undefined;
	try {
		surface = await create();
		await runStep(request, surface.type.operation, [...surface.type.argv, typed], request.cwd, runCli);
		return surface.id;
	} catch (error) {
		await fs.rm(directory, { recursive: true, force: true });
		if (surface) {
			// Best effort: the launch error below is what the caller reports.
			await runCli(surface.close, request.cwd).catch(() => undefined);
		}
		throw error;
	}
}

/** The Herdr TUI (`HERDR_*` panes): `herdr pane split` / `herdr tab create`, then `herdr pane run`. */
async function launchInHerdrTui(
	request: TerminalLaunchRequest,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	runCli: TerminalLaunchCliRunner,
): Promise<TerminalLaunchResult> {
	const focusArgs = request.focus === undefined ? [] : [request.focus ? "--focus" : "--no-focus"];
	if (request.placement === "pane") {
		const target = request.target ?? env.HERDR_PANE_ID;
		if (!target) throw launchError(request, "target", "Herdr pane launch requires a pane ID.");
		const createArgv = [
			"herdr",
			"pane",
			"split",
			target,
			"--direction",
			request.direction ?? "right",
			"--cwd",
			request.cwd,
			...focusArgs,
		];
		const id = await launchInNewSurface(request, runCli, platform, async () => {
			const created = parseJson(
				request,
				"pane split",
				await runStep(request, "pane split", createArgv, request.cwd, runCli),
			);
			const paneId = nestedString(created, "result", "pane", "pane_id");
			if (!paneId) throw launchError(request, "pane split", "Herdr pane split returned no pane ID.");
			return {
				id: paneId,
				type: { operation: "pane run", argv: ["herdr", "pane", "run", paneId] },
				close: ["herdr", "pane", "close", paneId],
			};
		});
		return { multiplexer: "herdr", placement: "pane", id };
	}

	const workspace = request.target ?? env.HERDR_WORKSPACE_ID;
	if (!workspace) throw launchError(request, "target", "Herdr tab launch requires a workspace ID.");
	const createArgv = ["herdr", "tab", "create", "--workspace", workspace, "--cwd", request.cwd];
	if (request.label) createArgv.push("--label", request.label);
	createArgv.push(...focusArgs);
	const id = await launchInNewSurface(request, runCli, platform, async () => {
		const created = parseJson(
			request,
			"tab create",
			await runStep(request, "tab create", createArgv, request.cwd, runCli),
		);
		const tabId = nestedString(created, "result", "tab", "tab_id");
		const paneId = nestedString(created, "result", "root_pane", "pane_id");
		if (!tabId || !paneId) throw launchError(request, "tab create", "Herdr tab create returned incomplete IDs.");
		// Closing a new tab's only pane closes the tab.
		return {
			id: tabId,
			type: { operation: "pane run", argv: ["herdr", "pane", "run", paneId] },
			close: ["herdr", "pane", "close", paneId],
		};
	});
	return { multiplexer: "herdr", placement: "window", id };
}

/** herdr-core labels that make the Herdr desktop app show a terminal in a space, and in a tab of it. */
const SPACE_LABEL = "herdr.space";
const TAB_LABEL = "herdr.tab";

/** The Herdr labels of herdr-core terminal `terminal`, read with `hc get`. */
async function herdrLabels(
	request: TerminalLaunchRequest,
	terminal: string,
	runCli: TerminalLaunchCliRunner,
): Promise<{ space?: string; tab?: string }> {
	const shown = parseJson(
		request,
		"hc get",
		await runStep(request, "hc get", ["hc", "get", "--json", "--", terminal], request.cwd, runCli),
	);
	return { space: nestedString(shown, "labels", SPACE_LABEL), tab: nestedString(shown, "labels", TAB_LABEL) };
}

/**
 * The Herdr desktop app (herdr-core terminals, `HC_TERMINAL_ID`). The app shows a core terminal
 * labelled `herdr.space=<space>` as a new tab of that space, and one also labelled
 * `herdr.tab=<tab>` as a pane of that tab. A pane joins the tab of the target terminal (default:
 * this one); a tab opens in the target space (default: this terminal's). `hc run` without argv
 * starts the user's shell, and the launch line is typed into it, so the command gets the shell's
 * environment rather than the core's. `--no-parent` keeps it alive past this process and keeps
 * hc from typing notes about it into this terminal.
 */
async function launchInHerdrDesktop(
	request: TerminalLaunchRequest,
	caller: string,
	platform: NodeJS.Platform,
	runCli: TerminalLaunchCliRunner,
): Promise<TerminalLaunchResult> {
	if (request.direction !== undefined || request.focus !== undefined || request.label !== undefined) {
		throw launchError(
			request,
			"options",
			"The Herdr desktop app places new terminals itself; direction, focus, and tab labels are not supported.",
		);
	}
	// `hc run` creates the terminal on this machine; another machine's `machine/id` labels would
	// make the app open a new space or tab instead of joining the target.
	if (request.target?.includes("/")) {
		throw launchError(request, "target", "Herdr desktop launches target this machine's terminals and spaces only.");
	}
	const labels: string[] = [];
	if (request.placement === "pane") {
		const { space, tab } = await herdrLabels(request, request.target ?? caller, runCli);
		if (!space || !tab) {
			throw launchError(request, "target", "Herdr desktop pane launch requires a terminal shown in a Herdr tab.");
		}
		labels.push("--label", `${SPACE_LABEL}=${space}`, "--label", `${TAB_LABEL}=${tab}`);
	} else {
		const space = request.target ?? (await herdrLabels(request, caller, runCli)).space;
		if (!space) {
			throw launchError(
				request,
				"target",
				"Herdr desktop tab launch requires a space ID or a terminal shown in one.",
			);
		}
		labels.push("--label", `${SPACE_LABEL}=${space}`);
	}
	const runArgv = ["hc", "run", "--bg", "--json", "--no-parent", "--cwd", request.cwd, ...labels];
	const id = await launchInNewSurface(request, runCli, platform, async () => {
		const created = parseJson(request, "hc run", await runStep(request, "hc run", runArgv, request.cwd, runCli));
		const address = nestedString(created, "address");
		if (!address) throw launchError(request, "hc run", "herdr-core run returned no terminal address.");
		// Ending its shell closes its pane or tab in the app.
		return {
			id: address,
			type: { operation: "hc send", argv: ["hc", "send", "--json", "--", address] },
			close: ["hc", "kill", "--json", "--", address],
		};
	});
	return { multiplexer: "herdr", placement: request.placement, id };
}

const launchHerdr: TerminalLaunchBackend<"herdr", typeof capabilities> = async (
	request,
	{ environment: env, platform, runCli },
) => {
	// HERDR_* first: a Herdr TUI running inside a desktop terminal is the inner layer.
	if (hasMultiplexerSession("herdr", env)) return launchInHerdrTui(request, env, platform, runCli);
	if (isHerdrDesktopTerminal(env))
		return launchInHerdrDesktop(request, env.HC_TERMINAL_ID as string, platform, runCli);
	throw launchError(
		request,
		"capability",
		"Herdr launch requires an active Herdr pane or workspace, or a Herdr desktop terminal.",
	);
};

export const herdrLaunchProvider: TerminalLaunchProvider<"herdr", typeof capabilities> = {
	capabilities,
	launch: launchHerdr,
};
