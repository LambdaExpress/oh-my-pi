import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import { Process, ShellDeadline } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { ShellRunDeadline, ShellRunStoppedError } from "../exec/shell-deadline";
import { cfgPwshEnabled } from "../exec/settings";
import { buildNonInteractiveEnv } from "../exec/non-interactive-env";
import { InternalUrlRouter } from "../internal-urls";
import pwshDescription from "../prompts/tools/pwsh.md" with { type: "text" };
import {
	DEFAULT_MAX_BYTES,
	enforceInlineByteCap,
	OutputSink,
	type OutputSummary,
	streamTailUpdates,
	TailBuffer,
} from "./streaming-output";
import type { ToolSession } from ".";
import { truncateForPrompt } from "./approval";
import { expandInternalUrls, type InternalUrlExpansionOptions } from "./bash-skill-urls";
import {
	resolveOutputMaxColumns,
	resolveOutputSinkHeadBytes,
	resolveOutputSinkSpillThreshold,
	resolveOutputSinkTailBytes,
} from "./output-meta";
import type { OutputMeta } from "./output-meta-format";
import { resolveToCwd } from "./path-utils";
import { ToolAbortError } from "./tool-errors";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";

const PWSH_STREAM_DRAIN_MS = 250;
const PWSH_TERMINATE_WAIT_MS = 500;
const PWSH_TIMEOUT_DESCRIPTION = `timeout in seconds; default ${TOOL_TIMEOUTS.pwsh.default}; 0 disables the command deadline; nonzero values are clamped to ${TOOL_TIMEOUTS.pwsh.min}-${TOOL_TIMEOUTS.pwsh.max}`;

const pwshSchema = type({
	script: type("string").describe("PowerShell script to execute"),
	"env?": type({ "[string]": "string" }).describe("extra env vars"),
	"timeout?": type("number").describe(PWSH_TIMEOUT_DESCRIPTION),
	"cwd?": type("string").describe("working directory"),
});

export interface PwshToolInput {
	script: string;
	env?: Record<string, string>;
	/** Seconds before termination; 0 disables the deadline while preserving cancellation. */
	timeout?: number;
	cwd?: string;
}

export interface PwshToolDetails {
	timedOut?: boolean;
	timeoutDisabled?: boolean;
	meta?: OutputMeta;
	timeoutSeconds?: number;
	requestedTimeoutSeconds?: number;
	wallTimeMs?: number;
	exitCode?: number;
}

interface PwshRunResult extends OutputSummary {
	exitCode?: number;
	timedOut?: boolean;
}

export function resolvePwshExecutable(): string | null {
	return Bun.which("pwsh") ?? (process.platform === "win32" ? Bun.which("pwsh.exe") : null);
}

function quotePwshString(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function buildPwshEnvPrologue(env: Record<string, string>): string {
	if (Object.keys(env).length === 0) return "";
	return Object.entries(env)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(
			([name, value]) =>
				`[System.Environment]::SetEnvironmentVariable(${quotePwshString(name)}, ${quotePwshString(value)}, 'Process')`,
		)
		.join("\n");
}

interface PwshStreamPump {
	readonly done: Promise<void>;
	cancel(): void;
}

function pumpStream(stream: ReadableStream<Uint8Array> | null, sink: OutputSink): PwshStreamPump {
	if (!stream) return { done: Promise.resolve(), cancel() {} };
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let cancelled = false;
	const done = (async () => {
		try {
			for (;;) {
				const result = await reader.read();
				if (result.done || cancelled) break;
				if (result.value) sink.push(decoder.decode(result.value, { stream: true }));
			}
			const rest = decoder.decode();
			if (rest && !cancelled) sink.push(rest);
		} catch (error) {
			if (!cancelled) throw error;
		} finally {
			reader.releaseLock();
		}
	})();
	return {
		done,
		cancel() {
			if (cancelled) return;
			cancelled = true;
			// An inherited pipe's underlying cancel hook cannot hold result settlement hostage.
			void reader.cancel().catch(() => undefined);
		},
	};
}

async function drainPwshStreams(pumps: readonly PwshStreamPump[], maxWaitMs: number): Promise<boolean> {
	const timeout = Promise.withResolvers<false>();
	const timer = setTimeout(() => timeout.resolve(false), Math.max(0, maxWaitMs));
	try {
		return await Promise.race([Promise.all(pumps.map(pump => pump.done)).then(() => true), timeout.promise]);
	} finally {
		clearTimeout(timer);
		for (const pump of pumps) pump.cancel();
	}
}

async function terminatePwshTree(processRef: Process | null, fallbackKill: () => void): Promise<void> {
	if (!processRef) {
		fallbackKill();
		return;
	}
	try {
		const terminated = await processRef.terminate({ gracefulMs: -1, timeoutMs: PWSH_TERMINATE_WAIT_MS });
		if (!terminated) fallbackKill();
	} catch {
		fallbackKill();
	}
}

function buildPwshArgs(script: string): string[] {
	const args = ["-NoProfile", "-NonInteractive"];
	if (process.platform === "win32") args.push("-ExecutionPolicy", "Bypass");
	// PowerShell parses -Command before executing any prologue. Keep user source
	// out of that parse so errors cannot bypass UTF-8 setup or the stderr pipe.
	const encodedScript = Buffer.from(script, "utf8").toString("base64");
	const bootstrap = `$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
	$__ompScriptBlock = [ScriptBlock]::Create([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedScript}')))
} catch {
	[Console]::Error.WriteLine($_.Exception.Message)
	exit 1
}
& $__ompScriptBlock`;
	args.push("-Command", bootstrap);
	return args;
}

async function savePwshOriginalArtifact(session: ToolSession, originalText: string): Promise<string | undefined> {
	const allocated = await session.allocateOutputArtifact?.();
	if (!allocated?.path || !allocated.id) return undefined;
	await Bun.write(allocated.path, originalText);
	return allocated.id;
}

export class PwshTool implements AgentTool<typeof pwshSchema, PwshToolDetails> {
	readonly name = "pwsh";
	readonly label = "PowerShell";
	readonly loadMode = "essential";
	readonly approval = "exec" as ToolApprovalDecision;
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const rawScript = (args as Partial<PwshToolInput>).script;
		const script = typeof rawScript === "string" ? rawScript : "(missing)";
		return [`Script: ${truncateForPrompt(script)}`];
	};
	readonly description = pwshDescription;
	readonly parameters = pwshSchema;
	readonly concurrency = "shared";
	readonly strict = true;
	readonly #session: ToolSession;
	readonly #pwshPath: string;

	static createIf(session: ToolSession): PwshTool | null {
		if (!cfgPwshEnabled.get(session.settings)) return null;
		const pwshPath = resolvePwshExecutable();
		return pwshPath ? new PwshTool(session, pwshPath) : null;
	}

	constructor(session: ToolSession, pwshPath = resolvePwshExecutable() ?? "pwsh") {
		this.#session = session;
		this.#pwshPath = pwshPath;
	}

	async #buildCompletedResult(
		result: PwshRunResult,
		timeoutSec: number,
		options: { requestedTimeoutSec?: number; wallTimeMs?: number } = {},
	): Promise<AgentToolResult<PwshToolDetails>> {
		const exitCode = result.exitCode;
		const failedExit = exitCode !== undefined && exitCode !== 0;
		const missingExit = exitCode === undefined && !result.timedOut;
		const outputLines = [result.output || "(no output)"];
		if (options.wallTimeMs !== undefined)
			outputLines.push("", `Wall time: ${(options.wallTimeMs / 1000).toFixed(2)} seconds`);
		if (failedExit) outputLines.push("", `Command exited with code ${exitCode}`);
		if (missingExit)
			outputLines.push("", "PowerShell root exited, but its exit status is unavailable; output may be incomplete.");
		const outputText = outputLines.join("\n");

		const details: PwshToolDetails = {
			timeoutSeconds: timeoutSec,
			timeoutDisabled: timeoutSec === 0 || undefined,
			timedOut: result.timedOut,
		};
		if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
			details.requestedTimeoutSeconds = options.requestedTimeoutSec;
		}
		if (options.wallTimeMs !== undefined) details.wallTimeMs = options.wallTimeMs;
		if (exitCode !== undefined) details.exitCode = exitCode;

		const cappedOutputText = await enforceInlineByteCap(outputText, {
			artifactId: result.artifactId,
			saveArtifact: full => savePwshOriginalArtifact(this.#session, full),
		});
		const builder = toolResult(details).text(cappedOutputText).truncationFromSummary(result, { direction: "tail" });
		if (failedExit || missingExit || result.timedOut) builder.error();
		return builder.done();
	}

	async execute(
		_toolCallId: string,
		{ script: rawScript, env: rawEnv, timeout: rawTimeout = TOOL_TIMEOUTS.pwsh.default, cwd }: PwshToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<PwshToolDetails>,
	): Promise<AgentToolResult<PwshToolDetails>> {
		const timeoutSec = rawTimeout === 0 ? 0 : clampTimeout("pwsh", rawTimeout);
		const wallTimeStart = performance.now();
		const budget = new ShellRunDeadline(timeoutSec === 0 ? undefined : new ShellDeadline(timeoutSec * 1000), signal);
		let sink: OutputSink | undefined;
		try {
			budget.throwIfStopped();
			const internalUrlOptions: InternalUrlExpansionOptions = {
				skills: this.#session.skills ?? [],
				internalRouter: InternalUrlRouter.instance(),
				cwd: this.#session.cwd,
				sessionFile: this.#session.getSessionFile?.() ?? undefined,
				sessionId: this.#session.sessionManager?.getSessionId?.() ?? this.#session.getSessionId?.() ?? undefined,
				agentRegistry: this.#session.agentRegistry,
				localOptions: { getArtifactsDir: this.#session.getArtifactsDir, getSessionId: this.#session.getSessionId },
			};
			const script = await budget.wait(() =>
				expandInternalUrls(rawScript, {
					...internalUrlOptions,
					syntax: "powershell",
					ensureLocalParentDirs: true,
					escapePath: quotePwshString,
				}),
			);
			const resolvedEnv = rawEnv
				? Object.fromEntries(
						await budget.wait(() =>
							Promise.all(
								Object.entries(rawEnv).map(async ([key, value]) => [
									key,
									await expandInternalUrls(value, { ...internalUrlOptions, noEscape: true }),
								]),
							),
						),
					)
				: undefined;
			if (cwd?.includes("://") || cwd?.includes("local:/"))
				cwd = await budget.wait(() => expandInternalUrls(cwd!, { ...internalUrlOptions, noEscape: true }));
			const commandCwd = cwd ? resolveToCwd(cwd, this.#session.cwd) : this.#session.cwd;
			const cwdStat = await budget
				.wait(() => fs.promises.stat(commandCwd))
				.catch(error => {
					if (isEnoent(error)) throw new ToolError(`Working directory does not exist: ${commandCwd}`);
					throw error;
				});
			if (!cwdStat.isDirectory()) throw new ToolError(`Working directory is not a directory: ${commandCwd}`);
			sink = new OutputSink({
				onChunk: streamTailUpdates(new TailBuffer(DEFAULT_MAX_BYTES), onUpdate),
				allocateArtifact: this.#session.allocateOutputArtifact,
				spillThreshold: resolveOutputSinkSpillThreshold(this.#session.settings),
				headBytes: resolveOutputSinkHeadBytes(this.#session.settings),
				tailBytes: resolveOutputSinkTailBytes(this.#session.settings),
				maxColumns: resolveOutputMaxColumns(this.#session.settings),
				chunkThrottleMs: onUpdate ? 50 : 0,
			});
			budget.throwIfStopped();
			const commandEnv = buildNonInteractiveEnv(resolvedEnv);
			const commandScript = process.platform === "win32" ? `${buildPwshEnvPrologue(commandEnv)}\n${script}` : script;
			const proc = Bun.spawn([this.#pwshPath, ...buildPwshArgs(commandScript)], {
				cwd: commandCwd,
				...(process.platform === "win32" ? {} : { env: commandEnv }),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
			const processRef = Process.fromPid(proc.pid);
			const pumps = [pumpStream(proc.stdout, sink), pumpStream(proc.stderr, sink)];
			const failure = Promise.withResolvers<{ kind: "error"; error: unknown }>();
			for (const pump of pumps) void pump.done.catch(error => failure.resolve({ kind: "error", error }));
			const stopped = Promise.withResolvers<{ kind: "timeout" | "aborted" }>();
			const onStop = () =>
				stopped.resolve({
					kind:
						budget.signal.reason instanceof ShellRunStoppedError && budget.signal.reason.reason === "timeout"
							? "timeout"
							: "aborted",
				});
			if (budget.signal.aborted) onStop();
			else budget.signal.addEventListener("abort", onStop, { once: true });
			try {
				const rootExited = processRef
					? processRef.waitForExit().then(confirmed => {
							if (!confirmed) throw new Error("PowerShell root termination was not confirmed");
						})
					: proc.exited.then(() => undefined);
				const outcome = await Promise.race([
					rootExited.then(() => ({ kind: "exit" as const })),
					stopped.promise,
					failure.promise,
				]);
				if (outcome.kind !== "exit") {
					await terminatePwshTree(processRef, () => proc.kill("SIGKILL"));
					await drainPwshStreams(pumps, PWSH_STREAM_DRAIN_MS);
					const summary = await sink.dump();
					if (outcome.kind === "error") throw outcome.error;
					if (outcome.kind === "aborted")
						throw new ToolAbortError(
							`${summary.output}${summary.output ? "\n\n" : ""}PowerShell command aborted`,
						);
					return this.#buildCompletedResult(
						{
							...summary,
							output: `${summary.output}${summary.output ? "\n\n" : ""}PowerShell timed out after ${timeoutSec} seconds`,
							timedOut: true,
						},
						timeoutSec,
						{ requestedTimeoutSec: rawTimeout, wallTimeMs: performance.now() - wallTimeStart },
					);
				}
				const drained = await drainPwshStreams(
					pumps,
					Math.min(PWSH_STREAM_DRAIN_MS, budget.remainingMs ?? PWSH_STREAM_DRAIN_MS),
				);
				// A native root-exit notification can precede Bun's callback while inherited pipes drain. Never invent zero.
				let exitCode: number | undefined = proc.exitCode ?? undefined;
				if (exitCode === undefined) {
					const missing = Promise.withResolvers<undefined>();
					const timer = setTimeout(() => missing.resolve(undefined), PWSH_STREAM_DRAIN_MS);
					try {
						exitCode = await Promise.race([proc.exited, missing.promise]);
					} finally {
						clearTimeout(timer);
					}
				}
				if (!drained)
					sink.push(
						"\n[PowerShell output capture was cut short after root exit; inherited pipes remained open]\n",
					);
				const summary = await sink.dump();
				return this.#buildCompletedResult({ ...summary, exitCode }, timeoutSec, {
					requestedTimeoutSec: rawTimeout,
					wallTimeMs: performance.now() - wallTimeStart,
				});
			} finally {
				budget.signal.removeEventListener("abort", onStop);
				for (const pump of pumps) pump.cancel();
			}
		} catch (error) {
			if (!(error instanceof ShellRunStoppedError)) throw error;
			if (error.reason === "abort")
				throw new ToolAbortError("PowerShell command cancelled during preparation; command was not launched");
			return {
				content: [
					{
						type: "text",
						text: `PowerShell timed out after ${timeoutSec} seconds during preparation; command was not launched`,
					},
				],
				details: { timeoutSeconds: timeoutSec, timedOut: true, wallTimeMs: performance.now() - wallTimeStart },
				isError: true,
			};
		} finally {
			budget.dispose();
			await sink?.dispose();
		}
	}
}
