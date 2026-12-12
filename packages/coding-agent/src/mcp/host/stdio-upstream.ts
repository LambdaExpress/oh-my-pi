/**
 * Subprocess upstream of the MCP host: JSON-RPC 2.0 as newline-delimited JSON
 * on a {@link ManagedChild}'s stdin/stdout.
 *
 * The child is spawned through the host's `spawn`, so in the daemon its pipes
 * are raw fds that survive a re-exec; {@link StdioUpstream.adopt} continues
 * such a child from a {@link StdioUpstreamState}. Nothing is read from the
 * host's own environment or working directory: the command is resolved
 * against the spec's.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, logger, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import type { ChildExit, ChildSpawn, ManagedChild, ManagedChildState } from "../../daemon/module";
import { hostHasInheritableConsole } from "../../eval/py/spawn-options";
import {
	createMCPJsonRpcError,
	type MCPTransportKind,
	MCPTransportError,
	nonRetryableMCPTransportError,
	normalizeMCPTransportError,
	sanitizeDiagnosticText,
} from "../errors";
import { routeProgressNotification, withProgressToken } from "../progress";
import type { JsonRpcError, MCPRequestOptions, MCPTransport } from "../types";
import { toJsonRpcError } from "../types";
import {
	encodeJsonLine,
	JsonLineDecoder,
	MCP_STDERR_TAIL_BYTES,
	type McpStdioSpec,
	type McpUpstreamExit,
} from "./contract";

/** Inputs that decide how a stdio server's command is launched. */
export interface ResolveStdioSpawnOptions {
	/** Directory relative commands and the Windows lookup resolve against. */
	cwd: string;
	/** Environment the lookup reads `PATH`, `PATHEXT` and `COMSPEC` from. */
	env: Record<string, string | undefined>;
	/** Defaults to the host's platform. */
	platform?: NodeJS.Platform;
	signal?: AbortSignal;
}

const DEFAULT_WINDOWS_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];
const WINDOWS_BATCH_EXTENSIONS: Record<string, true> = { ".bat": true, ".cmd": true };

function getCaseInsensitiveEnv(env: Record<string, string | undefined>, name: string): string | undefined {
	const direct = env[name];
	if (direct !== undefined) return direct;
	const normalized = name.toLowerCase();
	for (const key in env) {
		if (key.toLowerCase() === normalized) return env[key];
	}
	return undefined;
}

function getWindowsPathExt(env: Record<string, string | undefined>): string[] {
	const raw = getCaseInsensitiveEnv(env, "PATHEXT");
	if (!raw) return DEFAULT_WINDOWS_PATHEXT;
	const extensions: string[] = [];
	for (const part of raw.split(";")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		extensions.push(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
	}
	return extensions.length > 0 ? extensions : DEFAULT_WINDOWS_PATHEXT;
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

function hasPathSegment(command: string): boolean {
	return command.includes("/") || command.includes("\\") || path.isAbsolute(command);
}

function hasExecutableExtension(command: string, extensions: string[]): boolean {
	const ext = path.extname(command).toLowerCase();
	if (!ext) return false;
	return extensions.some(candidate => candidate.toLowerCase() === ext);
}

async function resolveWindowsCommandPath(
	command: string,
	cwd: string,
	env: Record<string, string | undefined>,
	signal?: AbortSignal,
): Promise<string | null> {
	const extensions = getWindowsPathExt(env);
	const hasExt = hasExecutableExtension(command, extensions);
	const candidates = hasExt ? [command] : extensions.map(ext => `${command}${ext}`);

	if (hasPathSegment(command)) {
		for (const candidate of candidates) {
			signal?.throwIfAborted();
			const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
			if (await fileExists(resolved)) return resolved;
		}
		return hasExt ? command : null;
	}

	// Match cmd.exe's lookup order for an unqualified name: current directory
	// first, then PATH. Skipping cwd would launch a global shim instead of a
	// project-local one with the same name.
	const searchDirs = [cwd];
	const pathValue = getCaseInsensitiveEnv(env, "PATH");
	if (pathValue) {
		for (const dir of pathValue.split(";")) {
			if (dir) searchDirs.push(dir);
		}
	}
	for (const dir of searchDirs) {
		for (const candidate of candidates) {
			signal?.throwIfAborted();
			const resolved = path.join(dir, candidate);
			if (await fileExists(resolved)) return resolved;
		}
	}
	return hasExt ? command : null;
}

function resolveWindowsShimPath(value: string, shimDir: string): string | null {
	const match = /^%dp0%[\\/]*(.*)$/i.exec(value);
	if (!match) return null;
	const suffix = match[1];
	if (!suffix) return shimDir;
	return path.join(shimDir, ...suffix.split(/[\\/]+/).filter(Boolean));
}

async function resolveWindowsNpmShimCommand(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<string[] | null> {
	if (!isWindowsBatchCommand(command)) return null;
	if (!hasPathSegment(command)) return null;
	const commandPath = path.resolve(cwd, command);
	const commandName = path
		.basename(commandPath)
		.replace(/\.cmd$/i, "")
		.toLowerCase();
	if (commandName === "npx") return null;

	let content: string;
	try {
		content = await Bun.file(commandPath).text();
	} catch {
		return null;
	}

	// cmd-shim emits the same invocation line for every interpreter; only
	// bypass cmd.exe when the shim's fallback interpreter is actually node.
	// The IF EXIST branch assigns a %dp0%-prefixed value, so requiring a
	// non-%-leading SET value picks the bare PATH-fallback program name.
	const prog = /SET\s+"_prog=([^%"][^"]*)"/i.exec(content)?.[1];
	if (
		!prog ||
		path
			.basename(prog)
			.replace(/\.exe$/i, "")
			.toLowerCase() !== "node"
	)
		return null;

	const rawTarget = /"%_prog%"\s+"([^"]+)"\s+%\*/i.exec(content)?.[1];
	if (!rawTarget) return null;

	const target = resolveWindowsShimPath(rawTarget, path.dirname(commandPath));
	if (!target) return null;

	const siblingNode = path.join(path.dirname(commandPath), "node.exe");
	const nodeCommand = (await fileExists(siblingNode)) ? siblingNode : "node";
	return [nodeCommand, target, ...args];
}

function isWindowsBatchCommand(command: string): boolean {
	return Object.hasOwn(WINDOWS_BATCH_EXTENSIONS, path.extname(command).toLowerCase());
}

const CMD_SAFE_ARG = /^[A-Za-z0-9#$*+\-./:?@\\_]+$/;

/** Keep quotes, trailing backslashes and percent expansion literal through cmd.exe's pre-parse. */
function escapeCmdQuotedInterior(value: string): string {
	let out = "";
	let backslashes = 0;
	for (const ch of value) {
		if (ch === "\\") {
			backslashes += 1;
			out += ch;
		} else if (ch === '"') {
			out += "\\".repeat(backslashes);
			out += '""';
			backslashes = 0;
		} else if (ch === "%") {
			out += "%%cd:~,%";
			backslashes = 0;
		} else {
			backslashes = 0;
			out += ch;
		}
	}
	out += "\\".repeat(backslashes);
	return out;
}

function assertCmdBatchToken(value: string, kind: "command" | "argument"): void {
	if (/[\0\r\n]/.test(value)) {
		throw new Error(`Windows batch MCP ${kind} cannot contain NUL, CR, or LF characters`);
	}
}

function escapeCmdBatchArg(arg: string): string {
	assertCmdBatchToken(arg, "argument");
	const needsQuotes = arg.length === 0 || arg.endsWith("\\") || !CMD_SAFE_ARG.test(arg);
	return needsQuotes ? `"${escapeCmdQuotedInterior(arg)}"` : arg;
}

/** The cmd.exe wrapper this resolver returns contains an already-escaped command line, not ordinary argv. */
export function usesVerbatimStdioArguments(argv: readonly string[]): boolean {
	return argv[1] === "/d" && argv[2] === "/e:ON" && argv[3] === "/v:OFF" && argv[4] === "/c";
}

/**
 * Resolve the argv that launches a stdio server's `command`.
 *
 * Elsewhere than Windows this is the command and its arguments as given. On
 * Windows `CreateProcess` only ever appends `.exe`, so the command is looked
 * up the way `cmd.exe` would (cwd, then `PATH`, trying `PATHEXT`) and replaced
 * by the full path found; an npm shim whose interpreter is node is replaced by
 * the node invocation it wraps. Batch files and unresolved bare names use
 * cmd.exe's own PATHEXT lookup with an escaped command line: the spawner must
 * use {@link usesVerbatimStdioArguments}. An explicit missing path stays a
 * direct spawn so the actionable ENOENT is not hidden behind cmd.exe's EOF.
 *
 * @throws when a Windows command or a batch argument contains NUL, CR or LF (they truncate a `cmd.exe` command line), or `options.signal` aborts during the lookup.
 */
export async function resolveStdioSpawnCommand(
	command: string,
	args: readonly string[],
	options: ResolveStdioSpawnOptions,
): Promise<string[]> {
	if ((options.platform ?? process.platform) !== "win32") return [command, ...args];

	const resolved = await resolveWindowsCommandPath(command, options.cwd, options.env, options.signal);
	const resolvedCommand = resolved ?? command;
	const npmShimCommand = await resolveWindowsNpmShimCommand(resolvedCommand, args, options.cwd);
	if (npmShimCommand) return npmShimCommand;
	options.signal?.throwIfAborted();
	assertCmdBatchToken(resolvedCommand, "command");
	if (hasPathSegment(command) && !(await fileExists(path.resolve(options.cwd, resolvedCommand)))) {
		return [command, ...args];
	}
	if (resolved !== null && !isWindowsBatchCommand(resolvedCommand)) return [resolvedCommand, ...args];
	let line = `""${escapeCmdQuotedInterior(resolvedCommand)}"`;
	for (const arg of args) line += ` ${escapeCmdBatchArg(arg)}`;
	line += '"';
	const comspec = getCaseInsensitiveEnv(options.env, "COMSPEC") || "cmd.exe";
	return [comspec, "/d", "/e:ON", "/v:OFF", "/c", line];
}

/** The `error` member of a JSON-RPC response; undefined unless it has a numeric code and a string message. */
export function jsonRpcErrorOf(value: unknown): JsonRpcError | undefined {
	if (!isRecord(value) || typeof value.code !== "number" || typeof value.message !== "string") return undefined;
	return { code: value.code, message: value.message, data: value.data };
}

/**
 * Settles a pending request with a JSON-RPC response: its `result`, or a rejection carrying the
 * server's error (a decode error when the error member is malformed).
 */
export function settleJsonRpcResponse(
	pending: { resolve(value: unknown): void; reject(error: Error): void },
	message: Record<string, unknown>,
	transport: MCPTransportKind,
): void {
	if (message.error === undefined) {
		pending.resolve(message.result);
		return;
	}
	const error = jsonRpcErrorOf(message.error);
	pending.reject(
		error
			? createMCPJsonRpcError(transport, error)
			: new MCPTransportError({
					transport,
					stage: "decode",
					failure: "malformed_response",
					message: "Malformed JSON-RPC error response",
					retryable: false,
				}),
	);
}

/**
 * The JSON-RPC response to a server-to-client request: `onRequest`'s result (`{}` when it returns
 * nothing), or its thrown error; a missing handler answers "Method not found".
 */
export async function answerServerRequest(
	onRequest: ((method: string, params: unknown) => Promise<unknown>) | undefined,
	id: string | number,
	method: string,
	params: unknown,
): Promise<Record<string, unknown>> {
	try {
		if (!onRequest) throw Object.assign(new Error("Method not found"), { code: -32601 });
		return { jsonrpc: "2.0", id, result: (await onRequest(method, params)) ?? {} };
	} catch (error) {
		return { jsonrpc: "2.0", id, error: toJsonRpcError(error) };
	}
}

/** What {@link StdioUpstream.adopt} needs besides the child to continue a stream across a daemon re-exec. */
export interface StdioUpstreamState {
	/** Stdout text received after the last complete line. */
	remainder: string;
	/**
	 * Last integer request id handed out. A request's progress token is its
	 * id, so this is also the high-water mark that keeps tokens unique after
	 * {@link StdioUpstream.adopt}.
	 */
	lastId: number;
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: Error): void;
	onProgress?: MCPRequestOptions["onProgress"];
}

/** How long each shutdown step (stdin closed, then SIGTERM) gets before the next one. */
const SHUTDOWN_STEP_MS = 1_000;
/** Final grace after SIGKILL; a stalled reap never blocks host release indefinitely. */
const KILL_GRACE_MS = 500;
/** Stdout may close just before the exit watcher and stderr reader settle. */
const EXIT_DIAGNOSTIC_GRACE_MS = 250;
/** Leave room for the exit summary inside the transport error's bounded message. */
const STDERR_DIAGNOSTIC_CHARS = 600;

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

function notConnected(): MCPTransportError {
	return new MCPTransportError({
		transport: "stdio",
		stage: "connect",
		failure: "closed",
		message: "Transport not connected",
		retryable: true,
	});
}

/**
 * One MCP server subprocess, either era. Install the event handlers, then
 * {@link connect} (spawn) or {@link adopt} (continue a surviving child); the
 * child's output is dispatched from that point on.
 *
 * Requests have no deadline here: a caller bounds one with its `signal`, and
 * aborting a written request tells the server with `notifications/cancelled`.
 */
export class StdioUpstream implements MCPTransport {
	readonly #spec: McpStdioSpec;
	readonly #pending = new Map<string | number, PendingRequest>();
	readonly #exit = Promise.withResolvers<McpUpstreamExit>();
	#child: ManagedChild | undefined;
	#decoder = new JsonLineDecoder();
	#lastId = 0;
	#stderr: Buffer = Buffer.alloc(0);
	#stderrTruncated = false;
	#connected = false;
	#reaped = false;
	#closing: Promise<void> | undefined;

	onClose?: () => void;
	onError?: (error: Error) => void;
	onNotification?: (method: string, params: unknown) => void;
	onRequest?: (method: string, params: unknown) => Promise<unknown>;

	constructor(spec: McpStdioSpec) {
		this.#spec = spec;
	}

	get connected(): boolean {
		return this.#connected;
	}

	/** Pid of the child's main process; undefined before {@link connect} or {@link adopt}. */
	get pid(): number | undefined {
		return this.#child?.pid;
	}

	/** Settles once a started child is gone, with its exit status and stderr tail. Never rejects. */
	get exited(): Promise<McpUpstreamExit> {
		return this.#exit.promise;
	}

	/** Safe tail of stderr; a truncated credential line is omitted rather than exposed without its redaction prefix. */
	stderrTail(maxChars = MCP_STDERR_TAIL_BYTES): string {
		let text = this.#stderr.toString("utf8");
		const truncated = this.#stderrTruncated || text.length > maxChars;
		if (text.length > maxChars) text = text.slice(-maxChars);
		if (truncated) {
			const newline = text.indexOf("\n");
			if (newline === -1) return "[overlong stderr line omitted]";
			text = text.slice(newline + 1);
		}
		return sanitizeDiagnosticText(text, maxChars);
	}

	/**
	 * Spawn the server with `spawn` and start dispatching its output.
	 *
	 * @throws MCPTransportError when the command cannot be resolved or spawned; the abort reason when `signal` aborts first.
	 */
	async connect(spawn: (spec: ChildSpawn) => ManagedChild, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (this.#closing) throw notConnected();
		if (this.#child) return;
		const spec = this.#spec;
		let child: ManagedChild;
		try {
			const argv = await untilAborted(signal, () =>
				resolveStdioSpawnCommand(spec.command, spec.args, {
					cwd: spec.cwd,
					env: spec.spawnEnv,
					signal,
				}),
			);
			// The lookup may outlast the caller's patience, especially on Windows PATHs.
			signal?.throwIfAborted();
			if (this.#closing) throw notConnected();
			const windows = process.platform === "win32";
			child = spawn({
				application: argv[0],
				args: argv.slice(1),
				env: spec.spawnEnv,
				cwd: spec.cwd,
				windowsVerbatimArguments: windows && usesVerbatimStdioArguments(argv),
				windowsHide: windows && !hostHasInheritableConsole(),
			});
		} catch (error) {
			if (signal?.aborted) throw abortReason(signal);
			throw normalizeMCPTransportError(error, { transport: "stdio", stage: "connect" });
		}
		this.#attach(child);
	}

	/** Continue a child that survived a daemon re-exec, from the state {@link snapshot} captured. */
	adopt(child: ManagedChild, state: StdioUpstreamState): void {
		this.#decoder = new JsonLineDecoder(state.remainder);
		this.#lastId = state.lastId;
		this.#attach(child);
	}

	/**
	 * The child handle and stream position for {@link adopt}; undefined when no
	 * child is running. Only consistent while the child's output is paused, as
	 * it is when the daemon snapshots its units.
	 */
	snapshot(): { child: ManagedChildState; state: StdioUpstreamState } | undefined {
		if (!this.#child || !this.#connected) return undefined;
		return {
			child: this.#child.state(),
			state: { remainder: this.#decoder.remainder(), lastId: this.#lastId },
		};
	}

	#attach(child: ManagedChild): void {
		this.#child = child;
		this.#connected = true;
		void child.exited.then(exit => this.#onExit(exit));
		void child.stdoutClosed.then(() => this.#onStdoutClosed(child));
		child.onStderr(chunk => {
			const joined = Buffer.concat([this.#stderr, chunk]);
			if (joined.length > MCP_STDERR_TAIL_BYTES) this.#stderrTruncated = true;
			this.#stderr = joined.subarray(Math.max(0, joined.length - MCP_STDERR_TAIL_BYTES));
		});
		child.onStdout(chunk => {
			for (const line of this.#decoder.push(chunk)) this.#onLine(line);
		});
	}

	async #onStdoutClosed(child: ManagedChild): Promise<void> {
		if (!this.#connected || this.#closing || this.#child !== child) return;
		const grace = Promise.withResolvers<void>();
		const timer = setTimeout(grace.resolve, EXIT_DIAGNOSTIC_GRACE_MS);
		try {
			await Promise.race([child.exited, grace.promise]);
		} finally {
			clearTimeout(timer);
		}
		if (!this.#connected || this.#closing || this.#child !== child) return;
		this.#connected = false;
		const error = this.#eofError();
		for (const pending of this.#pending.values()) pending.reject(error);
		// A server that closed its protocol output is unusable even when its process is still alive.
		void this.close().catch(closeError => logger.debug("MCP stdio EOF cleanup failed", { error: closeError }));
	}

	#onLine(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			// Servers do print banners on stdout; a line that is not JSON is not a message.
			logger.debug("MCP stdio upstream wrote a non-JSON line", { command: this.#spec.command });
			return;
		}
		if (Array.isArray(message)) {
			for (const entry of message) this.#onMessage(entry);
		} else {
			this.#onMessage(message);
		}
	}

	#onMessage(message: unknown): void {
		if (!isRecord(message)) return;
		const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
		if (typeof message.method === "string") {
			if (id !== undefined) {
				void this.#answer(id, message.method, message.params);
				return;
			}
			routeProgressNotification(message.method, message.params, token => this.#pending.get(token)?.onProgress);
			try {
				this.onNotification?.(message.method, message.params);
			} catch (error) {
				logger.debug("MCP stdio notification handler failed", { method: message.method, error });
			}
			return;
		}
		if (id === undefined) return;
		const pending = this.#pending.get(id);
		if (pending) settleJsonRpcResponse(pending, message, "stdio");
	}

	/**
	 * Answer a server-to-client request through `onRequest`. Only a
	 * handshake-era session installs that handler: a 2026-07-28 client must
	 * never write a JSON-RPC response, so without one the request is dropped.
	 */
	async #answer(id: string | number, method: string, params: unknown): Promise<void> {
		const onRequest = this.onRequest;
		if (!onRequest) {
			logger.debug("Ignored a server request on a modern MCP upstream", { method, command: this.#spec.command });
			return;
		}
		const response = await answerServerRequest(onRequest, id, method, params);
		// A dead child has no use for the response.
		if (this.#connected) {
			try {
				this.#child?.write(encodeJsonLine(response));
			} catch (error) {
				logger.debug("MCP stdio server response write failed", { method, error });
			}
		}
	}

	#eofError(exit?: ChildExit): MCPTransportError {
		const stderr = this.stderrTail(STDERR_DIAGNOSTIC_CHARS);
		const summary =
			exit?.exitCode !== undefined
				? `MCP subprocess exited with code ${exit.exitCode} before responding`
				: exit?.signal !== undefined
					? `MCP subprocess was killed by signal ${exit.signal} before responding`
					: "MCP subprocess closed stdout before responding";
		return new MCPTransportError({
			transport: "stdio",
			stage: "receive",
			failure: "eof",
			message: `${summary}${stderr ? `\nStderr tail${this.#stderrTruncated ? " (truncated)" : ""}:\n${stderr}` : ""}`,
			retryable: false,
			code: exit?.exitCode ?? exit?.signal,
			cause: exit,
		});
	}

	#onExit(exit: ChildExit): void {
		this.#reaped = true;
		this.#connected = false;
		const error = this.#closing
			? new MCPTransportError({
					transport: "stdio",
					stage: "receive",
					failure: "closed",
					message: "Transport closed",
					retryable: false,
				})
			: this.#eofError(exit);
		// Every pending request was written to the child, so none may be replayed.
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#exit.resolve({ code: exit.exitCode, signal: exit.signal, stderr: this.stderrTail() });
		const onClose = this.onClose;
		this.onClose = undefined;
		try {
			onClose?.();
		} catch (closeError) {
			logger.debug("MCP stdio onClose callback failed", { error: closeError });
		}
	}

	#nextId(): string | number {
		return this.#spec.requestIdFormat === "string" ? Snowflake.next() : ++this.#lastId;
	}

	request<T = unknown>(method: string, params?: Record<string, unknown>, options?: MCPRequestOptions): Promise<T> {
		const child = this.#child;
		if (!this.#connected || !child || this.#closing) return Promise.reject(notConnected());
		const signal = options?.signal;
		if (signal?.aborted) return Promise.reject(abortReason(signal));

		const id = this.#nextId();
		let line: string;
		try {
			line = encodeJsonLine({
				jsonrpc: "2.0",
				id,
				method,
				params: options?.onProgress ? withProgressToken(params, id) : (params ?? {}),
			});
		} catch (error) {
			return Promise.reject(
				new MCPTransportError({
					transport: "stdio",
					stage: "send",
					failure: "unknown",
					message: `MCP request could not be serialized: ${error instanceof Error ? error.message : String(error)}`,
					retryable: false,
					cause: error,
				}),
			);
		}
		options?.onRequestId?.(id);
		if (signal?.aborted) return Promise.reject(abortReason(signal));
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const settle = (): void => {
			this.#pending.delete(id);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = (): void => {
			settle();
			reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
			// `initialize` is the one request the handshake era forbids cancelling.
			if (method === "initialize" || !this.#connected) return;
			try {
				child.write(
					encodeJsonLine({
						jsonrpc: "2.0",
						method: "notifications/cancelled",
						params: { requestId: id, reason: "Request cancelled by the client" },
					}),
				);
			} catch {
				// A cancellation cannot be delivered to a pipe the server already closed.
			}
		};
		this.#pending.set(id, {
			onProgress: options?.onProgress,
			resolve: value => {
				settle();
				resolve(value as T);
			},
			reject: error => {
				settle();
				reject(error);
			},
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		// The child queues what the pipe cannot take yet; a child that died in
		// the meantime fails this request through its exit.
		try {
			child.write(line);
		} catch (error) {
			this.#pending
				.get(id)
				?.reject(
					nonRetryableMCPTransportError(normalizeMCPTransportError(error, { transport: "stdio", stage: "send" })),
				);
		}
		return promise;
	}

	async notify(method: string, params?: Record<string, unknown>): Promise<void> {
		if (!this.#connected || !this.#child || this.#closing) throw notConnected();
		this.#child.write(encodeJsonLine({ jsonrpc: "2.0", method, params: params ?? {} }));
	}

	/**
	 * Shut the child down in the specification's order: close its stdin, wait
	 * for it to exit, SIGTERM its process group, then SIGKILL with a final bounded
	 * grace. Native reaping continues independently; descendants a cleanly exited leader left behind are
	 * swept with one group SIGKILL. In-flight requests fail at once with a
	 * non-retryable `closed` error. Idempotent.
	 */
	close(): Promise<void> {
		this.#closing ??= this.#terminate();
		return this.#closing;
	}

	async #terminate(): Promise<void> {
		const child = this.#child;
		if (!child) return;
		const wasRunning = !this.#reaped;
		const wasConnected = this.#connected;
		this.#connected = false;
		if (wasConnected) {
			const error = new MCPTransportError({
				transport: "stdio",
				stage: "receive",
				failure: "closed",
				message: "Transport closed",
				retryable: false,
			});
			for (const pending of this.#pending.values()) pending.reject(error);
		}
		try {
			child.closeInput();
		} catch (error) {
			logger.debug("MCP stdio input close failed; continuing termination", { error });
		}
		const terminate = setTimeout(() => child.kill(), SHUTDOWN_STEP_MS);
		const escalate = setTimeout(() => child.kill("SIGKILL"), 2 * SHUTDOWN_STEP_MS);
		const grace = Promise.withResolvers<false>();
		const deadline = setTimeout(grace.resolve, 2 * SHUTDOWN_STEP_MS + KILL_GRACE_MS, false);
		let reaped: boolean;
		try {
			reaped = await Promise.race([this.#exit.promise.then(() => true), grace.promise]);
		} finally {
			clearTimeout(terminate);
			clearTimeout(escalate);
			clearTimeout(deadline);
		}
		// A child that was gone before this call may have had its group id reused since.
		if (!reaped || !wasRunning || process.platform === "win32") return;
		try {
			// The reaped child no longer takes signals through its handle; its group may still hold descendants.
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// Group already empty.
		}
	}
}
