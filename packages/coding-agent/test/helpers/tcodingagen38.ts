import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spyOn } from "bun:test";
import { DapClient } from "@oh-my-pi/pi-coding-agent/dap/client";
import type {
	DapCapabilities,
	DapClientState,
	DapEventMessage,
	DapResolvedAdapter,
	DapScope,
	DapStackFrame,
	DapThread,
	DapVariable,
} from "@oh-my-pi/pi-coding-agent/dap/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const tempDirs: string[] = [];

/** A fresh temp directory (real path), removed by `cleanupTempDirs`. */
export async function tempDir(prefix = "omp-t38-"): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.resolve(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

/** Registers an extra path for `cleanupTempDirs`. */
export function trackTempPath(dir: string): string {
	tempDirs.push(dir);
	return dir;
}

export async function cleanupTempDirs(): Promise<void> {
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
}

/** Runs git isolated from the developer's global config; returns stdout. */
export async function git(
	cwd: string,
	args: readonly string[],
	extraEnv: Record<string, string> = {},
): Promise<string> {
	const env = {
		...process.env,
		HOME: cwd,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		...extraEnv,
	};
	const proc = Bun.spawn(["git", "-C", cwd, ...args], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${err}`);
	return out;
}

/** `git init` on branch main with a test identity, no signing, and no CRLF conversion. */
export async function initRepo(root: string): Promise<void> {
	await git(root, ["init", "-q", "-b", "main"]);
	for (const [name, value] of [
		["user.email", "test@example.com"],
		["user.name", "Test"],
		["commit.gpgSign", "false"],
		["core.autocrlf", "false"],
	]) {
		await git(root, ["config", name, value]);
	}
}

/** Writes `files` under `root`, stages everything, and commits. */
export async function commitFiles(
	root: string,
	files: Record<string, string | Uint8Array>,
	message = "seed",
): Promise<void> {
	for (const file in files) await Bun.write(path.join(root, file), files[file]);
	await git(root, ["add", "."]);
	await git(root, ["commit", "-qm", message]);
}

export const TEST_DAP_ADAPTER: DapResolvedAdapter = {
	name: "lldb-dap",
	command: "lldb-dap",
	args: [],
	resolvedCommand: "lldb-dap",
	languages: [],
	fileTypes: [],
	rootMarkers: [],
	launchDefaults: {},
	attachDefaults: {},
	connectMode: "stdio",
	acceptsDirectoryProgram: false,
};

/** A process stand-in for `DapClient`; `kill` resolves `exited` (and runs `onKill`) when `killable`. */
export function fakeDapProc(killable = true, onKill?: () => void, pid = 12_345): DapClientState["proc"] {
	const exited = Promise.withResolvers<number>();
	const stdoutClosed = Promise.withResolvers<void>();
	let exitCode: number | null = null;
	let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
	return {
		pid,
		stdoutClosed: stdoutClosed.promise,
		exited: exited.promise,
		get exitCode() {
			return exitCode;
		},
		stdin: { write: () => 0, flush: () => undefined },
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				stdoutController = controller;
			},
		}),
		stderr: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			},
		}),
		peekStderr: () => "",
		kill: () => {
			if (!killable) return true;
			if (exitCode === null) {
				exitCode = -1;
				stdoutController?.close();
				stdoutClosed.resolve();
				onKill?.();
				exited.resolve(-1);
			}
			return true;
		},
	} as unknown as DapClientState["proc"];
}

type DapEventHandler = (body: unknown, event: DapEventMessage) => void | Promise<void>;
type ReverseHandler = (args: unknown) => unknown;

export interface FakeDapOptions {
	launchError?: string;
	launchErrorDelayMs?: number;
	attachError?: string;
	attachErrorDelayMs?: number;
	configurationDoneError?: string;
	supportsConfigurationDone?: boolean;
	deferInitialized?: boolean;
	rejectStopWaiters?: boolean;
	/** Emit `stopped` after `launch` when no `child` is configured. */
	stopOnLaunch?: boolean;
	/** Configuration of a child session the adapter requests via reverse `startDebugging` after `launch`. */
	child?: Record<string, unknown>;
	childRequest?: "launch" | "attach";
	/** Threads answered to `threads` (default one thread 7). */
	threads?: DapThread[];
	/** Thread of the synthetic `stopped` event (default 7). */
	stopThreadId?: number;
	capabilities?: DapCapabilities;
}

/** Scripted DAP client: records requests and drives events/reverse requests in memory. */
export class FakeDapClient {
	readonly proc = fakeDapProc(true, () => {
		this.#alive = false;
	});
	readonly port = 8123;
	readonly requests: Array<{ command: string; args: unknown }> = [];
	readonly #handlers = new Map<string, Set<DapEventHandler>>();
	readonly #reverse = new Map<string, ReverseHandler>();
	#alive = true;
	disposed = false;
	#nextContinueStop?: Record<string, unknown>;
	#nextContinueError?: Error;
	#threads?: DapThread[];
	#stackFrames: DapStackFrame[] = [{ id: 70, name: "main", line: 2, column: 1, source: { path: "/tmp/target.js" } }];
	#totalFrames?: number;
	#scopes: DapScope[] = [];
	#variables = new Map<number, DapVariable[]>();
	#variableErrors = new Map<number, Error>();
	#requestGates = new Map<string, { promise: Promise<void>; entered(): void }>();
	#stopDuringRequest?: { command: string; stopped: Record<string, unknown> };
	#capabilities?: DapCapabilities;

	constructor(readonly options: FakeDapOptions = {}) {}

	async initialize(): Promise<DapCapabilities> {
		if (!this.options.deferInitialized) queueMicrotask(() => this.emit("initialized", {}));
		return {
			supportsConfigurationDoneRequest: this.options.supportsConfigurationDone ?? true,
			...this.options.capabilities,
			...this.#capabilities,
		};
	}

	async sendRequest(command: string, args?: unknown): Promise<unknown> {
		const { options } = this;
		this.requests.push({ command, args });
		const gate = this.#requestGates.get(command);
		if (gate) {
			this.#requestGates.delete(command);
			gate.entered();
			await gate.promise;
		}
		if (this.#stopDuringRequest?.command === command) {
			const stop = this.#stopDuringRequest.stopped;
			this.#stopDuringRequest = undefined;
			this.emit("stopped", stop);
		}
		if (command === "launch" && options.launchError) {
			if (options.launchErrorDelayMs) await Bun.sleep(options.launchErrorDelayMs);
			throw new Error(options.launchError);
		}
		if (command === "attach" && options.attachError) {
			if (options.attachErrorDelayMs) await Bun.sleep(options.attachErrorDelayMs);
			throw new Error(options.attachError);
		}
		if (command === "configurationDone" && options.configurationDoneError) {
			throw new Error(options.configurationDoneError);
		}
		if (command === "launch") {
			if (options.child) {
				const request = { request: options.childRequest ?? "launch", configuration: options.child };
				queueMicrotask(() => void this.triggerReverse("startDebugging", request));
			} else if (options.stopOnLaunch) {
				queueMicrotask(() => this.emit("stopped", { reason: "entry", threadId: options.stopThreadId ?? 7 }));
			}
		}
		if (command === "continue") {
			const error = this.#nextContinueError;
			this.#nextContinueError = undefined;
			if (error) throw error;
			const stop = this.#nextContinueStop;
			this.#nextContinueStop = undefined;
			if (stop) this.emit("stopped", stop);
		}
		if (command === "threads") return { threads: this.#threads ?? options.threads ?? [{ id: 7, name: "target.js" }] };
		if (command === "stackTrace") {
			return { stackFrames: this.#stackFrames, totalFrames: this.#totalFrames };
		}
		if (command === "scopes") return { scopes: this.#scopes };
		if (command === "variables") {
			const ref = (args as { variablesReference?: number } | undefined)?.variablesReference;
			if (ref === undefined) throw new Error("variablesReference missing");
			const error = this.#variableErrors.get(ref);
			if (error) throw error;
			return { variables: this.#variables.get(ref) ?? [] };
		}
		if (command.endsWith("Breakpoints")) {
			const breakpoints = (args as { breakpoints?: unknown[] } | undefined)?.breakpoints ?? [];
			return { breakpoints: breakpoints.map((_, id) => ({ id, verified: true })) };
		}
		return {};
	}

	waitForEvent(event: string): Promise<unknown> {
		if (this.options.rejectStopWaiters && ["stopped", "terminated", "exited"].includes(event)) {
			return Promise.reject(new Error(`DAP event ${event} timed out after 1ms`));
		}
		const { promise, resolve } = Promise.withResolvers<unknown>();
		const unsubscribe = this.onEvent(event, body => {
			unsubscribe();
			resolve(body);
		});
		return promise;
	}

	onEvent(event: string, handler: DapEventHandler): () => void {
		const handlers = this.#handlers.get(event) ?? new Set<DapEventHandler>();
		handlers.add(handler);
		this.#handlers.set(event, handlers);
		return () => handlers.delete(handler);
	}

	onReverseRequest(command: string, handler: ReverseHandler): () => void {
		this.#reverse.set(command, handler);
		return () => this.#reverse.delete(command);
	}

	isAlive(): boolean {
		return this.#alive;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.proc.kill();
	}

	emit(event: string, body: unknown): void {
		const message: DapEventMessage = { seq: 1, type: "event", event, body };
		for (const handler of this.#handlers.get(event) ?? []) void handler(body, message);
	}

	emitInitialized(): void {
		this.emit("initialized", {});
	}
	stopBeforeNextContinueResponse(stopped: Record<string, unknown>): void {
		this.#nextContinueStop = stopped;
	}
	rejectNextContinue(error: Error): void {
		this.#nextContinueError = error;
	}
	setThreads(threads: DapThread[]): void {
		this.#threads = threads;
	}
	setCapabilities(capabilities: DapCapabilities): void {
		this.#capabilities = capabilities;
	}
	setStackFrames(frames: DapStackFrame[], total?: number): void {
		this.#stackFrames = frames;
		this.#totalFrames = total;
	}
	setScopes(scopes: DapScope[]): void {
		this.#scopes = scopes;
	}
	setVariables(ref: number, variables: DapVariable[]): void {
		this.#variables.set(ref, variables);
	}
	failVariables(ref: number, error: Error): void {
		this.#variableErrors.set(ref, error);
	}
	stopOnRequest(command: string, stopped: Record<string, unknown>): void {
		this.#stopDuringRequest = { command, stopped };
	}
	holdNextRequest(command: string): { entered: Promise<void>; release(): void } {
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		this.#requestGates.set(command, { promise: release.promise, entered: entered.resolve });
		return { entered: entered.promise, release: release.resolve };
	}
	async exitAdapter(): Promise<void> {
		this.proc.kill();
		await Promise.resolve();
	}
	async startChild(configuration: Record<string, unknown>, request: "launch" | "attach" = "launch"): Promise<void> {
		await this.triggerReverse("startDebugging", { request, configuration });
	}

	/** Drives an adapter-initiated reverse request (e.g. a late `startDebugging`). */
	async triggerReverse(command: string, args: unknown): Promise<void> {
		const handler = this.#reverse.get(command);
		if (!handler) throw new Error(`Missing reverse handler for ${command}`);
		await handler(args);
	}
}

/** Routes `DapClient.spawn` to `root` and each `DapClient.connect` to the next of `children`. */
export function stubDapClients(root: FakeDapClient, ...children: FakeDapClient[]): void {
	spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
	spyOn(DapClient, "connect").mockImplementation(async () => {
		const next = children.shift();
		if (!next) throw new Error("Unexpected child DAP connection");
		return next as unknown as DapClient;
	});
}
