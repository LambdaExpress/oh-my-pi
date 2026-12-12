import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { arkToWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { preloadPluginRoots } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { rejectionOf, trackUnhandled } from "../helpers/rejection";
import { createLspWritethrough, LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import { configCache, getServersForFile, type LspConfig, loadConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { waitForDiagnostics } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import {
	applyTextEditsToString,
	applyWorkspaceEdit,
	type ExecutedWorkspaceChange,
} from "@oh-my-pi/pi-coding-agent/lsp/edits";
import {
	type CodeAction,
	type CreateFile,
	type DeleteFile,
	type Diagnostic,
	type DocumentSymbol,
	FileChangeType,
	type LspClient,
	lspSchema,
	type RenameFile,
	type ServerConfig,
	type SymbolInformation,
	type WorkspaceEdit,
} from "@oh-my-pi/pi-coding-agent/lsp/types";
import type { LspParams, LspToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import {
	applyCodeAction,
	collectGlobMatches,
	dedupeWorkspaceSymbols,
	detectLanguageId,
	filterWorkspaceSymbols,
	hasGlobPattern,
	readLocationContext,
	resolveDiagnosticTargets,
	resolveSymbolColumn,
	resolveSymbolPosition,
} from "@oh-my-pi/pi-coding-agent/lsp/utils";
import { fileToUri, uriToFile } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import { findLspProjectRoot } from "@oh-my-pi/pi-coding-agent/lsp/servers";
import { getConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { clampTimeout } from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import * as piUtils from "@oh-my-pi/pi-utils";
import { getPluginsDir, sanitizeText, TempDir } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import DEFAULTS from "../../src/lsp/defaults.json" with { type: "json" };
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { toolCallText, toolText } from "../helpers/tool-text";
import { getLanguageFromPath } from "@oh-my-pi/pi-coding-agent/utils/lang-from-path";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import * as stdioUpstream from "../../src/mcp/host/stdio-upstream";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const lspTestSettings = Settings.isolated();

/** Minimal LSP tool session: production always supplies `settings`; these tests only need cwd + a default settings stub. */
function makeLspSession(cwd: string): ToolSession {
	return { cwd, settings: lspTestSettings } as ToolSession;
}

/**
 * Race an async read of a FIFO that has no writer. Real kernel FIFO I/O can't be driven by fake
 * timers; if the read is still pending at the bound, a non-blocking writer releases it so the
 * test never leaks a blocked reader.
 */
async function raceFifoRead(operation: Promise<unknown>, fifo: string): Promise<unknown> {
	const settled = operation.then(
		value => value,
		error => error,
	);
	const outcome = await Promise.race([settled, Bun.sleep(1_500).then(() => "HUNG" as const)]);
	if (outcome === "HUNG") {
		try {
			fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
		} catch (error) {
			if (!piUtils.hasFsCode(error, "ENXIO")) throw error;
		}
		await settled;
	}
	return outcome;
}

function fifoRefusal(fifo: string): string {
	return `Cannot open '${fifo}': it is a FIFO, not a regular file or directory.`;
}

interface RpcMessage {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message?: string; data?: unknown };
}

interface FakeLspServer {
	readonly proc: LspClient["proc"];
	/** Each spawn owns its own stream, request IDs, and exit lifecycle. */
	readonly peers: readonly FakeLspServer[];
	/** Parsed JSON-RPC messages the client wrote to the server, in arrival order. */
	readonly received: RpcMessage[];
	/** Server -> client: frame and enqueue a JSON-RPC message onto stdout (`jsonrpc` is filled in). */
	send(message: RpcMessage): void;
	/** Answer the client request `request` with `result`. */
	reply(request: RpcMessage, result: unknown): void;
	/** Resolve the process `exited` promise and close stdout. */
	exit(code?: number): void;
	/** Fail stdout without exiting the process. */
	failStdout(error: Error): void;
	/** Whether the client invoked `proc.kill()` (production's hard-kill fallback). */
	readonly killed: boolean;
	/** Number of subprocesses spawned through this fake. */
	readonly spawnCount: number;
	/** Received messages, optionally only those with `method`. */
	messages(method?: string): RpcMessage[];
	/** Resolve once a received message matches (already-seen or future); a string matches by method. */
	waitFor(
		match: string | ((message: RpcMessage) => boolean),
		options?: number | { timeoutMs?: number; after?: number; label?: string },
	): Promise<RpcMessage>;
	/** Resolve once the client answers the server-initiated request `id`. */
	waitForReply(id: number | string, timeoutMs?: number): Promise<RpcMessage>;
}

type FakeLspHandler = (message: RpcMessage, server: FakeLspServer) => void | Promise<void>;

interface FakeLspOptions {
	killResolvesExit?: boolean;
	stderr?: string;
	stdoutClosesBeforeExit?: boolean;
}

// In-memory LSP transport fake. Replaces the real subprocess (`ptree.spawn`)
// with an in-process JSON-RPC peer so the initialize / shutdown / exit and
// workspace-folder handshakes resolve deterministically -- no subprocess spawn,
// no real-clock latency. Installed by spying on the shared `ptree` namespace
// object (NOT `mock.module`, which would leak across files); the suite's
// `afterEach` `vi.restoreAllMocks()` removes it.
function installFakeLsp(handler: FakeLspHandler, options?: FakeLspOptions): FakeLspServer {
	const peers: FakeLspServer[] = [];
	let spawnCount = 0;
	const createPeer = (): FakeLspServer => {
		const encoder = new TextEncoder();
		const received: RpcMessage[] = [];
		const waiters: Array<{
			predicate: (message: RpcMessage) => boolean;
			resolve: (message: RpcMessage) => void;
			timer: Timer;
		}> = [];
		let exitCode: number | null = null;
		let killed = false;
		let stdoutStopped = false;
		let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
		const { promise: exited, resolve: resolveExited } = Promise.withResolvers<number>();
		const stdoutClosed = Promise.withResolvers<void>();
		const frame = (message: RpcMessage): Uint8Array => {
			const content = JSON.stringify({ jsonrpc: "2.0", ...message });
			return encoder.encode(`Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n${content}`);
		};
		const stdout = new ReadableStream<Uint8Array>({ start: c => (controller = c) });
		const server: FakeLspServer = {
			get proc() {
				return proc;
			},
			peers,
			received,
			send(message) {
				if (controller && exitCode === null && !stdoutStopped) controller.enqueue(frame(message));
			},
			reply(request, result) {
				server.send({ id: request.id, result });
			},
			exit(code = 0) {
				if (exitCode !== null) return;
				if (!stdoutStopped) {
					stdoutStopped = true;
					controller?.close();
					stdoutClosed.resolve();
				}
				if (options?.stdoutClosesBeforeExit) {
					queueMicrotask(() => {
						exitCode = code;
						resolveExited(code);
					});
					return;
				}
				exitCode = code;
				resolveExited(code);
			},
			failStdout(error) {
				if (stdoutStopped) return;
				stdoutStopped = true;
				controller?.error(error);
				stdoutClosed.resolve();
			},
			get killed() {
				return killed;
			},
			get spawnCount() {
				return spawnCount;
			},
			messages(method) {
				return method === undefined ? received : received.filter(message => message.method === method);
			},
			waitFor(match, options) {
				const timeoutMs = typeof options === "number" ? options : (options?.timeoutMs ?? 1_000);
				const after = typeof options === "object" ? (options.after ?? 0) : 0;
				const predicate = typeof match === "string" ? (message: RpcMessage) => message.method === match : match;
				const existing = received.slice(after).find(predicate);
				if (existing) return Promise.resolve(existing);
				const { promise, resolve, reject } = Promise.withResolvers<RpcMessage>();
				// Failure watchdog only: synchronization awaits the framed message, not elapsed time.
				const timer = setTimeout(() => {
					const index = waiters.findIndex(entry => entry.timer === timer);
					if (index >= 0) waiters.splice(index, 1);
					reject(new Error("FakeLspServer.waitFor: timed out"));
				}, timeoutMs);
				waiters.push({ predicate, resolve, timer });
				return promise;
			},
			waitForReply(id, timeoutMs) {
				return server.waitFor(message => message.id === id && message.method === undefined, timeoutMs);
			},
		};
		// Serialise handlers within this transport, never across independent projects.
		let pendingBytes = Buffer.alloc(0);
		let chain: Promise<void> = Promise.resolve();
		const feed = (raw: string | Uint8Array): void => {
			const chunk = typeof raw === "string" ? Buffer.from(raw, "utf-8") : Buffer.from(raw);
			pendingBytes = pendingBytes.length === 0 ? chunk : Buffer.concat([pendingBytes, chunk]);
			chain = chain.then(async () => {
				while (true) {
					const headerEnd = pendingBytes.indexOf("\r\n\r\n");
					if (headerEnd === -1) break;
					const match = /Content-Length: (\d+)/i.exec(pendingBytes.toString("utf-8", 0, headerEnd));
					if (!match) {
						pendingBytes = pendingBytes.subarray(headerEnd + 4);
						continue;
					}
					const start = headerEnd + 4;
					const end = start + Number(match[1]);
					if (pendingBytes.length < end) break;
					const message = JSON.parse(pendingBytes.toString("utf-8", start, end)) as RpcMessage;
					pendingBytes = pendingBytes.subarray(end);
					received.push(message);
					for (let i = waiters.length - 1; i >= 0; i--) {
						if (waiters[i].predicate(message)) {
							clearTimeout(waiters[i].timer);
							waiters[i].resolve(message);
							waiters.splice(i, 1);
						}
					}
					await handler(message, server);
				}
			});
		};
		const proc = {
			stdoutClosed: stdoutClosed.promise,
			get exited() {
				return exited;
			},
			get exitCode() {
				return exitCode;
			},
			stdin: {
				write(chunk: string | Uint8Array) {
					feed(chunk);
					return typeof chunk === "string" ? Buffer.byteLength(chunk, "utf-8") : chunk.byteLength;
				},
				flush: async () => 0,
				end: async () => 0,
			},
			stdout,
			peekStderr: () => options?.stderr ?? "",
			kill() {
				killed = true;
				if (options?.killResolvesExit !== false) server.exit(0);
			},
		} as unknown as LspClient["proc"];
		peers.push(server);
		return server;
	};
	const first = createPeer();
	// This fixture owns the transport boundary; native launcher resolution has its own integration tests.
	vi.spyOn(stdioUpstream, "resolveStdioSpawnCommand").mockImplementation(async (command, args) => [command, ...args]);
	vi.spyOn(piUtils.ptree, "spawn").mockImplementation((() => {
		const peer = spawnCount++ === 0 ? first : createPeer();
		return peer.proc as unknown as piUtils.ptree.ChildProcess<"pipe">;
	}) as typeof piUtils.ptree.spawn);
	return first;
}

/**
 * Fake server for the common case: `handle` sees every message first and returns `true` when it
 * fully handled it; otherwise initialize is answered with `capabilities` and shutdown/exit complete
 * the graceful handshake.
 */
function fakeServer(
	capabilities: Record<string, unknown> = {},
	handle?: (message: RpcMessage, server: FakeLspServer) => boolean | void | Promise<boolean | void>,
	options?: FakeLspOptions,
): FakeLspServer {
	return installFakeLsp(async (message, server) => {
		if (await handle?.(message, server)) return;
		if (message.method === "initialize") server.reply(message, { capabilities });
		else if (message.method === "shutdown") server.reply(message, null);
		else if (message.method === "exit") server.exit(0);
	}, options);
}

/** Read `textDocument.uri` out of a document notification the fake server received. */
function documentUri(params: unknown): string | undefined {
	if (!params || typeof params !== "object" || !("textDocument" in params)) return undefined;
	const doc = params.textDocument;
	if (!doc || typeof doc !== "object" || !("uri" in doc) || typeof doc.uri !== "string") return undefined;
	return doc.uri;
}

/** Longer than the window after which an unused document closes when the next one opens. */
const PAST_DOCUMENT_IDLE_MS = 6 * 60 * 1000;

/** Write `name` under the client's cwd and open it through `client`. */
async function openDocument(client: LspClient, name: string): Promise<string> {
	const filePath = path.join(client.cwd, name);
	await Bun.write(filePath, `export const value = "${name}";\n`);
	await lspClient.ensureFileOpen(client, filePath);
	return filePath;
}

/** Age an open document as if no operation had used it for `idleMs`. */
function ageDocument(client: LspClient, filePath: string, idleMs: number): void {
	const info = client.openFiles.get(fileToUri(filePath));
	if (!info) throw new Error(`${filePath} is not open`);
	info.lastUsedAt = Date.now() - idleMs;
}

type BunSpawnOptions = Bun.SpawnOptions.SpawnOptions<
	Bun.SpawnOptions.Writable,
	Bun.SpawnOptions.Readable,
	Bun.SpawnOptions.Readable
>;

interface BunSpawnCall {
	cmd: string[];
	options?: BunSpawnOptions;
}

interface BunSpawnOutput {
	stdout?: string;
	stderr?: string;
	exitCode?: number;
}

function textStream(text: string): ReadableStream<Uint8Array> {
	const body = new Response(text).body;
	if (!body) throw new Error("Failed to create text stream");
	return body;
}

function completedProcess(stdout = "", stderr = "", exitCode = 0): Subprocess {
	return {
		pid: 12_345,
		stdout: textStream(stdout),
		stderr: textStream(stderr),
		exited: Promise.resolve(exitCode),
		kill: () => {},
	} as Subprocess;
}

function recordBunSpawn(calls: BunSpawnCall[], outputForCommand: (cmd: string[]) => BunSpawnOutput = () => ({})): void {
	vi.spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: BunSpawnOptions) => {
		const recordedCmd = [...cmd];
		calls.push({ cmd: recordedCmd, options });
		const output = outputForCommand(recordedCmd);
		return completedProcess(output.stdout, output.stderr, output.exitCode);
	}) as typeof Bun.spawn);
}

function textResult(result: AgentToolResult<LspToolDetails>): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function cacheWorkspaceConfig(root: string, config: LspConfig): void {
	configCache.delete(root);
	getConfig(root);
	const policies = configCache.get(root);
	if (!policies) throw new Error("LSP config cache was not created");
	for (const policy of policies.keys()) policies.set(policy, config);
}

/** The bundled server defaults as a config. */
const DEFAULT_CONFIG: LspConfig = { servers: DEFAULTS as unknown as Record<string, ServerConfig> };

/** Names of the servers `config` routes `file` to, in priority order. */
function serverNames(file: string, config: LspConfig = DEFAULT_CONFIG): string[] {
	return getServersForFile(config, file).map(([name]) => name);
}

/** Generic fake server config; tests override only the fields they exercise. */
const FAKE_TS: ServerConfig = { command: "fake-lsp", fileTypes: [".ts"], rootMarkers: [] };
const FILE_RENAME_OPTIONS = { filters: [{ scheme: "file", pattern: { glob: "**/*" } }] };
const FILE_OPERATIONS = { willRename: FILE_RENAME_OPTIONS, didRename: FILE_RENAME_OPTIONS };

/** Start (or reuse) a client for `FAKE_TS` + `overrides`, rooted at `root`. */
function startClient(overrides: Partial<ServerConfig> = {}, root = cwd): Promise<LspClient> {
	return lspClient.getOrCreateClient({ ...FAKE_TS, ...overrides }, root, 1_000);
}

/** Make `loadConfig` (and so the LSP tool) see exactly `servers`. */
function useServers(servers: Record<string, ServerConfig>): void {
	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers });
}

/** Run one LSP tool action rooted at `root` and return its text output. */
async function runLsp(params: LspParams, root = cwd): Promise<string> {
	return textResult(await new LspTool(makeLspSession(root)).execute("lsp", params));
}

/** A diagnostic on 0-based `line`, columns 0..6. */
function diag(message: string, line = 0, severity: Diagnostic["severity"] = 1): Diagnostic {
	return { range: { start: { line, character: 0 }, end: { line, character: 6 } }, message, severity };
}

/**
 * `loadConfig` walks the user config directories (~/.omp/agent, ~/.pi/agent,
 * ~/.claude), which resolve from os.homedir(). A developer with a real
 * lsp.json there flips loadConfig off its auto-detect path onto the override
 * path, where their rootMarkers replace the packaged ones — so these tests
 * would assert against that machine's config instead of the defaults. Point
 * HOME at an empty directory so every case sees a pristine environment.
 */
let lspHomeOverride: string | undefined;
let lspOriginalHome: string | undefined;
let sharedLsp: { release(): void };
let restoreLspDirs: () => void;

beforeEach(() => {
	sharedLsp = lspClient.holdSharedLsp(false);
	restoreLspDirs = piUtils.__saveDirsForTests();
	lspOriginalHome = process.env.HOME;
	lspHomeOverride = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lsp-test-home-"));
	process.env.HOME = lspHomeOverride;
	// Bun's os.homedir() reads the passwd entry rather than $HOME, so the env
	// var alone does not redirect the config walk.
	vi.spyOn(os, "homedir").mockReturnValue(lspHomeOverride);
	piUtils.setAgentDir(path.join(lspHomeOverride, ".omp", "agent"));
});

afterEach(() => {
	sharedLsp.release();
	restoreLspDirs();
	if (lspOriginalHome === undefined) delete process.env.HOME;
	else process.env.HOME = lspOriginalHome;
	if (lspHomeOverride) fs.rmSync(lspHomeOverride, { recursive: true, force: true });
	lspHomeOverride = undefined;
	vi.restoreAllMocks();
});

/** Per-test scratch directory; clients, config cache, mocks, and the directory are torn down after each test. */
let tempDir: TempDir;
let cwd: string;

describe("lsp regressions", () => {
	beforeEach(() => {
		tempDir = TempDir.createSync("omp-lsp-");
		cwd = tempDir.path();
	});

	afterEach(async () => {
		await lspClient.shutdownAll();
		configCache.clear();
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	/** A client whose idle `stale.ts` the next document open will close. */
	async function staleDocumentClient() {
		const server = fakeServer();
		const client = await startClient();
		const stalePath = await openDocument(client, "stale.ts");
		ageDocument(client, stalePath, PAST_DOCUMENT_IDLE_MS);
		return { server, client, stalePath, staleUri: fileToUri(stalePath) };
	}

	/** Start opening `new.ts` (which closes the idle document first) under a cancellable signal. */
	function openNewDocument(client: LspClient) {
		const controller = new AbortController();
		const newPath = path.join(cwd, "new.ts");
		const opening = lspClient.syncContent(client, newPath, "export const created = 1;\n", controller.signal);
		return { controller, opening, newPath };
	}

	/** didOpen/didClose methods the server received for `uri`, in order. */
	function documentLifecycle(server: FakeLspServer, uri: string): RpcMessage[] {
		return server.received.filter(
			message =>
				(message.method === "textDocument/didOpen" || message.method === "textDocument/didClose") &&
				documentUri(message.params) === uri,
		);
	}

	function hover(client: LspClient): Promise<unknown> {
		const params = { textDocument: { uri: fileToUri(path.join(cwd, "a.ts")) }, position: { line: 0, character: 0 } };
		return lspClient.sendRequest(client, "textDocument/hover", params, undefined, 50);
	}

	it("detects bracket-style glob patterns", () => {
		expect(hasGlobPattern("src/[ab].ts")).toBe(true);
		expect(hasGlobPattern("src/**/*.ts")).toBe(true);
		expect(hasGlobPattern("src/main.ts")).toBe(false);
	});

	it("supports long LSP timeouts up to the advertised ceiling", () => {
		expect(clampTimeout("lsp")).toBe(20);
		expect(clampTimeout("lsp", 1)).toBe(5);
		expect(clampTimeout("lsp", 120)).toBe(120);
		expect(clampTimeout("lsp", 1000)).toBe(300);
		expect(arkToWireSchema(lspSchema)).toMatchObject({ properties: { timeout: { maximum: 300, minimum: 5 } } });
	});

	it("keeps equivalent LSP configs shared but isolates distinct process and initialization semantics", async () => {
		const base: Partial<ServerConfig> = {
			args: ["--mode", "base"],
			initOptions: { nested: { beta: 2, alpha: 1 } },
			settings: { diagnostics: { enabled: true, severity: "warning" } },
		};
		fakeServer();
		const baseClient = await startClient(base);
		// Object key order is not semantic: a canonically equal config shares the process.
		const equivalent = await startClient({
			...base,
			initOptions: { nested: { alpha: 1, beta: 2 } },
			settings: { diagnostics: { severity: "warning", enabled: true } },
		});
		expect(equivalent).toBe(baseClient);

		for (const variant of [
			{ args: ["--mode", "other"] },
			{ initOptions: { nested: { alpha: 99, beta: 2 } } },
			{ settings: { diagnostics: { enabled: false, severity: "warning" } } },
			{ languageId: "typescriptreact" },
		]) {
			fakeServer();
			expect(await startClient({ ...base, ...variant })).not.toBe(baseClient);
		}
	});

	it("uses a custom server languageId for disk and in-memory document opens", async () => {
		const server = { command: process.execPath, fileTypes: [".gd"], languageId: "gdscript", rootMarkers: [".omp"] };
		await Bun.write(path.join(cwd, ".omp", "lsp.json"), JSON.stringify({ servers: { "fake-gd": server } }));
		const filePath = path.join(cwd, "foo.gd");
		const unsavedPath = path.join(cwd, "unsaved.gd");
		await Bun.write(filePath, "extends Node\n");
		const fake = fakeServer();
		const config = getServersForFile(loadConfig(cwd), filePath)[0]?.[1];
		if (!config) throw new Error("Custom GDScript server was not loaded");

		const client = await lspClient.getOrCreateClient(config, cwd, 1_000);
		await lspClient.ensureFileOpen(client, filePath);
		await lspClient.syncContent(client, unsavedPath, "extends Resource\n");
		await fake.waitFor(message => documentUri(message.params) === fileToUri(unsavedPath));
		expect(fake.messages("textDocument/didOpen").map(message => message.params)).toMatchObject([
			{ textDocument: { uri: fileToUri(filePath), languageId: "gdscript" } },
			{ textDocument: { uri: fileToUri(unsavedPath), languageId: "gdscript" } },
		]);
	});

	it("opens ERB templates in the bundled ruby-lsp as erb, which it would otherwise parse as Ruby", async () => {
		const filePath = path.join(cwd, "_header.html.erb");
		await Bun.write(filePath, "<h1><%= title %></h1>\n");
		expect(serverNames(filePath)).toContain("ruby-lsp");
		const server = fakeServer();
		const client = await lspClient.getOrCreateClient(DEFAULT_CONFIG.servers["ruby-lsp"], cwd, 1_000);
		await lspClient.ensureFileOpen(client, filePath);
		const didOpen = await server.waitFor("textDocument/didOpen");
		expect(didOpen.params).toMatchObject({ textDocument: { languageId: "erb" } });
	});

	it.skipIf(process.platform === "win32").each([
		{ when: "opening a document", swap: false, run: lspClient.ensureFileOpen },
		{
			when: "resolving a symbol",
			swap: false,
			run: (_client: LspClient, fifo: string) => resolveSymbolColumn(fifo, 1),
		},
		{ when: "reconciling an open document swapped for it", swap: true, run: lspClient.reconcileFileFromDisk },
		{ when: "refreshing an open document swapped for it", swap: true, run: lspClient.refreshFile },
	])(
		"rejects a FIFO before $when can block",
		async ({ swap, run }) => {
			const fifo = path.join(cwd, "input.ts");
			fakeServer();
			const client = await startClient();
			if (swap) {
				await Bun.write(fifo, "export const value = 1;\n");
				await lspClient.ensureFileOpen(client, fifo);
				await fs.promises.unlink(fifo);
			}
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const outcome = await raceFifoRead(run(client, fifo), fifo);
			expect(outcome).toBeInstanceOf(Error);
			expect(outcome).toHaveProperty("message", fifoRefusal(fifo));
		},
		10_000,
	);

	it("reads location context from a CRLF file without the carriage returns", async () => {
		const filePath = path.join(cwd, "input.ts");
		await Bun.write(filePath, "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n");
		expect(await readLocationContext(filePath, 2)).toEqual(["1: const a = 1;", "2: const b = 2;", "3: const c = 3;"]);
	});

	it.skipIf(process.platform === "win32")(
		"keeps a FIFO location as a header without reading its context",
		async () => {
			const fifo = path.join(cwd, "input.ts");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			expect(await raceFifoRead(readLocationContext(fifo, 1), fifo)).toEqual([]);
		},
		10_000,
	);

	it("sends the LSP exit notification after shutdown without hard-killing a cleanly exiting server", async () => {
		const server = fakeServer();
		await startClient();
		await lspClient.shutdownAll();
		const methods = server.received.map(message => message.method);
		expect(methods.filter(method => method === "shutdown" || method === "exit")).toEqual(["shutdown", "exit"]);
		expect(server.killed).toBe(false);
	});

	it("tears down a server that stops reading stdin while an idle document closes", async () => {
		const { server, client } = await staleDocumentClient();
		vi.spyOn(client.proc.stdin, "flush").mockImplementation(() => Promise.withResolvers<number>().promise);
		const { controller, opening } = openNewDocument(client);
		await server.waitFor("textDocument/didClose");
		controller.abort();
		await rejectionOf(opening);

		// The close's drain is bounded by the opener's deadline, so the wedged client
		// is killed instead of every later write queueing behind it.
		expect(await client.proc.exited).toBe(0);
		expect(lspClient.getActiveClients()).toEqual([]);
	});

	it("sends an idle document's close even when the opener that chose it is cancelled first", async () => {
		const { server, client, staleUri } = await staleDocumentClient();
		client.diagnostics.set(staleUri, { diagnostics: [], version: 1 });
		const { controller, opening, newPath } = openNewDocument(client);
		controller.abort();
		await rejectionOf(opening);

		await server.waitFor(
			message => message.method === "textDocument/didClose" && documentUri(message.params) === staleUri,
		);
		expect(client.openFiles.has(staleUri)).toBe(false);
		expect(client.diagnostics.has(staleUri)).toBe(false);
		expect(server.received.some(message => documentUri(message.params) === fileToUri(newPath))).toBe(false);
	});

	it("reopens a document whose close outlived its cancelled opener with the disk text and a fresh use", async () => {
		const { server, client, stalePath, staleUri } = await staleDocumentClient();
		const edited = 'export const value = "edited outside omp";\n';
		await Bun.write(stalePath, edited);
		const { controller, opening } = openNewDocument(client);
		// Starts while the stale document's close is still queued behind the aborted opener.
		const reconciling = lspClient.reconcileFileFromDisk(client, stalePath);
		controller.abort();
		await rejectionOf(opening);
		expect(await reconciling).toBe(true);

		const lifecycle = documentLifecycle(server, staleUri);
		expect(lifecycle.map(message => message.method)).toEqual([
			"textDocument/didOpen",
			"textDocument/didClose",
			"textDocument/didOpen",
		]);
		// The server gets the text queries will compute positions from.
		expect(lifecycle[2].params).toMatchObject({ textDocument: { version: 2, text: edited } });
		// The reopen counts as a use, so the next open does not close it again.
		await openDocument(client, "third.ts");
		expect(client.openFiles.has(staleUri)).toBe(true);
	});

	it("refreshes a document whose close outlived its cancelled opener by reopening it", async () => {
		const { server, client, stalePath, staleUri } = await staleDocumentClient();
		client.diagnostics.set(staleUri, { diagnostics: [diag("stale error")], version: 1 });
		const { controller, opening } = openNewDocument(client);
		const refreshing = lspClient.refreshFile(client, stalePath);
		controller.abort();
		await rejectionOf(opening);
		await refreshing;

		// The refresh reaches the server as a reopen, which it answers with fresh diagnostics.
		expect(documentLifecycle(server, staleUri).map(message => message.method)).toEqual([
			"textDocument/didOpen",
			"textDocument/didClose",
			"textDocument/didOpen",
		]);
		expect(client.diagnostics.has(staleUri)).toBe(false);
	});

	it("pulls fresh diagnostics for code actions on a document reopened after an idle close", async () => {
		const error = diag("needs fixing");
		const server = fakeServer({ codeActionProvider: true, diagnosticProvider: true }, (message, srv) => {
			if (message.method === "textDocument/diagnostic") srv.reply(message, { kind: "full", items: [error] });
			else if (message.method === "textDocument/codeAction")
				srv.reply(message, [{ title: "Fix it", kind: "quickfix" }]);
		});
		useServers({ "fake-lsp": { ...FAKE_TS, isLinter: true } });
		const client = await startClient({ isLinter: true });
		const targetPath = await openDocument(client, "target.ts");
		client.diagnostics.set(fileToUri(targetPath), { diagnostics: [error], version: 1 });
		ageDocument(client, targetPath, PAST_DOCUMENT_IDLE_MS);
		await openDocument(client, "next.ts");

		await runLsp({ action: "code_actions", file: targetPath, line: 1 });
		const codeAction = await server.waitFor("textDocument/codeAction");
		expect(codeAction.params).toMatchObject({ context: { diagnostics: [{ message: "needs fixing" }] } });
	});

	it("lists and applies source actions the server only returns when asked for by kind", async () => {
		// Two distinct actions sharing kind and title (different `data`), as servers emit per target.
		const refactors = [1, 2].map(target => ({
			title: "Convert named imports to namespace import",
			kind: "refactor.rewrite",
			data: { target },
		}));
		fakeServer({ codeActionProvider: true }, (message, srv) => {
			if (message.method !== "textDocument/codeAction") return;
			const params = message.params as { textDocument: { uri: string }; context: { only?: string[] } };
			const range = { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } };
			const organize = {
				title: "Organize Imports",
				kind: "source.organizeImports",
				edit: { changes: { [params.textDocument.uri]: [{ range, newText: "organized\n" }] } },
			};
			// Like typescript-language-server: source actions only on an explicit `source` request.
			// The refactors come back regardless of `only`, as from servers that ignore the filter.
			const wantsSource = params.context.only?.some(kind => kind.startsWith("source")) ?? false;
			srv.reply(message, wantsSource ? [...refactors, organize] : refactors);
		});
		useServers({ "fake-lsp": { ...FAKE_TS, isLinter: true } });
		const targetPath = path.join(cwd, "target.ts");
		await Bun.write(targetPath, "export const value = 1;\n");

		expect(await runLsp({ action: "code_actions", file: targetPath, line: 1 })).toBe(
			"3 code action(s):\n  0: [refactor.rewrite] Convert named imports to namespace import\n  1: [refactor.rewrite] Convert named imports to namespace import\n  2: [source.organizeImports] Organize Imports",
		);
		await runLsp({ action: "code_actions", file: targetPath, line: 1, query: "Organize Imports", apply: true });
		expect(await Bun.file(targetPath).text()).toBe("organized\n");
	});

	it("shares an already-starting client and lets a waiter abort without cancelling its initialization", async () => {
		const initialize = Promise.withResolvers<void>();
		const server = fakeServer({}, async message => {
			if (message.method === "initialize") await initialize.promise;
		});
		const starting = startClient();
		await server.waitFor("initialize");
		const controller = new AbortController();
		const aborted = lspClient.getActiveOrPendingClient(FAKE_TS, cwd, controller.signal);
		const waiting = lspClient.getActiveOrPendingClient(FAKE_TS, cwd);
		let settled = false;
		void waiting.then(() => {
			settled = true;
		});
		controller.abort();
		await expect(aborted).rejects.toThrow();
		expect(settled).toBe(false);

		initialize.resolve();
		expect(await waiting).toBe(await starting);
		expect(server.messages("initialize")).toHaveLength(1);
	});

	it("advertises workspace folders and abort-on-failure workspace edits, but not snippet text edits", async () => {
		const server = fakeServer();
		await startClient();
		const { params } = await server.waitFor("initialize");
		expect(params).toMatchObject({
			capabilities: { workspace: { workspaceFolders: true, workspaceEdit: { failureHandling: "abort" } } },
			workspaceFolders: [{ uri: fileToUri(cwd), name: path.basename(cwd) }],
		});
		const { capabilities } = params as { capabilities: { experimental?: { snippetTextEdit?: boolean } } };
		expect(capabilities.experimental?.snippetTextEdit).toBeUndefined();
	});

	it("sends initial workspace configuration after initialized before semantic requests (#5276)", async () => {
		let configured = false;
		const server = fakeServer({ hoverProvider: true }, (message, srv) => {
			if (message.method === "workspace/didChangeConfiguration") configured = true;
			else if (message.method === "textDocument/hover" && configured) srv.reply(message, { contents: "configured" });
		});
		const settings = {
			"typescript-language-server": { preferences: { importModuleSpecifierPreference: "non-relative" } },
		};
		const client = await startClient({ settings });

		expect(await hover(client)).toEqual({ contents: "configured" });
		expect(server.received.slice(0, 4).map(message => message.method)).toEqual([
			"initialize",
			"initialized",
			"workspace/didChangeConfiguration",
			"textDocument/hover",
		]);
		expect(server.received[2].params).toEqual({ settings });
	});

	it("answers workspace/configuration pulls in request order with null for missing sections", async () => {
		// Roslyn pulls right after didChangeConfiguration and aborts on anything but null for a section it lacks.
		const items = [{ section: "razor.format.attribute_indent_style" }, { section: "html.auto_closing_tags" }, {}];
		const server = fakeServer({ hoverProvider: true }, (message, srv) => {
			if (message.method === "workspace/didChangeConfiguration") {
				srv.send({ id: "roslyn-config", method: "workspace/configuration", params: { items } });
			} else if (message.method === "textDocument/hover") {
				srv.reply(message, { contents: "string C.Target" });
			}
		});
		const client = await startClient({ settings: { "html.auto_closing_tags": true } });

		expect((await server.waitForReply("roslyn-config")).result).toEqual([null, true, null]);
		expect(await hover(client)).toEqual({ contents: "string C.Target" });
	});

	it("accepts dynamic capability registration and unregistration before semantic requests", async () => {
		const server = fakeServer({ hoverProvider: true }, (message, srv) => {
			if (message.method === "initialized") {
				const method = "workspace/didChangeWatchedFiles";
				const watchers = [{ globPattern: "**/mix.lock" }, { globPattern: "**/*.{ex,exs}" }];
				const registrations = [{ id: "-42", method, registerOptions: { watchers } }];
				srv.send({ id: 9002, method: "client/registerCapability", params: { registrations } });
				const unregisterations = [{ id: "-42", method }];
				srv.send({
					id: "expert-unregister-1",
					method: "client/unregisterCapability",
					params: { unregisterations },
				});
			} else if (message.method === "textDocument/hover") {
				srv.reply(message, { contents: "Atas.version()" });
			}
		});
		const client = await startClient({ fileTypes: ["ex"] });

		expect((await server.waitForReply(9002)).error).toBeUndefined();
		expect((await server.waitForReply("expert-unregister-1")).error).toBeUndefined();
		expect(await hover(client)).toEqual({ contents: "Atas.version()" });
	});

	it("does not count forwarded workspace file changes as activity for the idle timeout", async () => {
		const server = fakeServer({}, (message, srv) => {
			if (message.method !== "initialized") return;
			const watchers = [{ globPattern: { baseUri: fileToUri(cwd), pattern: "**/*.py" } }];
			const registrations = [
				{ id: "py-files", method: "workspace/didChangeWatchedFiles", registerOptions: { watchers } },
			];
			srv.send({ id: 9003, method: "client/registerCapability", params: { registrations } });
		});
		const client = await startClient({ fileTypes: ["py"] });
		await server.waitForReply(9003);

		// Another process keeps writing in the workspace long after omp last used the server.
		const lastUse = Date.now() - 10 * 60_000;
		const deadline = Date.now() + 5_000;
		for (let attempt = 0; ; attempt++) {
			client.lastActivity = lastUse;
			const probe = path.join(cwd, `probe-${attempt}.py`);
			await Bun.write(probe, "x = 1\n");
			const seen = await server
				.waitFor(
					message =>
						message.method === "workspace/didChangeWatchedFiles" &&
						JSON.stringify(message.params).includes(fileToUri(probe)),
					300,
				)
				.catch(() => undefined);
			if (seen) break;
			if (Date.now() > deadline) throw new Error("the watch never reported a probe file");
		}

		expect(client.lastActivity).toBe(lastUse);
		expect(lspClient.isIdleClient(client, Date.now(), 60_000)).toBe(true);
	});

	it("drains every workspace/configuration pull during lazy cold start when a pull id collides with an in-flight request (#3001)", async () => {
		// pyright-family servers pull configuration repeatedly during cold start, gate analysis on every pull
		// being answered, and draw pull ids from their own id space, so they collide with in-flight client
		// requests. The reader must route by `method` before matching pending ids, or the colliding pull is
		// swallowed as a response, never answered, and the server wedges.
		const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } };
		const symbols = [{ name: "main", kind: 12, location: { uri: fileToUri(path.join(cwd, "main.py")), range } }];
		const unansweredPulls = new Set<number | string | undefined>();
		let symbolRequest: RpcMessage | undefined;
		fakeServer({ documentSymbolProvider: true }, (message, srv) => {
			if (message.method === "textDocument/documentSymbol") {
				symbolRequest = message;
				// One pull takes a fresh id; the other reuses the in-flight request's id and pulls the bare section.
				const pulls = [
					{ id: 8200, items: [{ section: "basedpyright" }] },
					{ id: message.id, items: [{}] },
				];
				for (const { id, items } of pulls) {
					unansweredPulls.add(id);
					srv.send({ id, method: "workspace/configuration", params: { items } });
				}
			} else if (message.method === undefined && unansweredPulls.delete(message.id)) {
				// The gated symbols reply is withheld until every pull is answered, mirroring pyright.
				if (unansweredPulls.size === 0 && symbolRequest) srv.reply(symbolRequest, symbols);
			}
		});
		const client = await startClient();
		const result = await lspClient.sendRequest(
			client,
			"textDocument/documentSymbol",
			{ textDocument: { uri: symbols[0].location.uri } },
			undefined,
			2_000,
		);

		expect(result).toEqual(symbols);
		expect(unansweredPulls.size).toBe(0);
	});

	it("answers defined server→client requests with spec no-op results", async () => {
		// Same failure class as #3029: a defined request needs a spec-shaped reply, not -32601. Headless omp
		// can't surface UI prompts but still owes a defined no-op.
		const refreshes = ["semanticTokens", "inlayHint", "codeLens", "diagnostic", "inlineValue", "foldingRange"];
		const requests: Array<{ method: string; params?: unknown; result: unknown }> = [
			{
				method: "window/showMessageRequest",
				params: { type: 1, message: "x", actions: [{ title: "Cancel" }] },
				result: null,
			},
			{ method: "window/showDocument", params: { uri: "file:///tmp/a.md" }, result: { success: false } },
			...refreshes.map(kind => ({ method: `workspace/${kind}/refresh`, result: null })),
		];
		const server = fakeServer({}, (message, srv) => {
			if (message.method !== "initialized") return;
			for (const [index, { method, params }] of requests.entries()) srv.send({ id: 9100 + index, method, params });
		});
		await startClient();

		for (const [index, { result }] of requests.entries()) {
			const reply = await server.waitForReply(9100 + index);
			expect(reply.error).toBeUndefined();
			expect(reply.result).toEqual(result);
		}
	});

	it("skips rust-analyzer workspace polling for standalone Rust files", async () => {
		const sourcePath = path.join(cwd, "foo.rs");
		await Bun.write(sourcePath, 'fn greet() -> &\'static str { "hi" }\n');
		const range = { start: { line: 0, character: 3 }, end: { line: 0, character: 8 } };
		const server = fakeServer({ definitionProvider: true }, (message, srv) => {
			if (message.method === "rust-analyzer/analyzerStatus") srv.reply(message, "No workspaces");
			else if (message.method === "textDocument/definition")
				srv.reply(message, [{ uri: fileToUri(sourcePath), range }]);
		});
		useServers({
			"rust-analyzer": {
				command: "rust-analyzer",
				resolvedCommand: process.execPath,
				fileTypes: ["rs"],
				rootMarkers: [],
			},
		});

		const output = await runLsp({ action: "definition", file: sourcePath, line: 1, symbol: "greet", timeout: 10 });
		// No Cargo workspace ancestor: the file opens but the analyzerStatus readiness poll is skipped.
		expect(output).toContain("Found 1 definition(s)");
		expect(server.messages("textDocument/didOpen")).toHaveLength(1);
		expect(server.messages("rust-analyzer/analyzerStatus")).toEqual([]);
	});

	it("limits glob collection to avoid large diagnostic stalls", async () => {
		await Promise.all(["a", "b", "c"].map(name => Bun.write(path.join(cwd, `${name}.ts`), "export {};\n")));
		const result = await collectGlobMatches("*.ts", cwd, 2);
		expect(result.matches).toHaveLength(2);
		expect(result.truncated).toBe(true);
	});

	it("treats existing bracket paths as literal diagnostic targets", async () => {
		const target = path.join("app", "runs", "[runId]", "opengraph-image.tsx");
		await Bun.write(path.join(cwd, target), "export default function OpenGraphImage() {}\n");
		expect(await resolveDiagnosticTargets(target, cwd, 10)).toEqual({ matches: [target], truncated: false });
	});

	it("resolves the requested symbol occurrence on a line and rejects missing or out-of-bounds ones", async () => {
		const filePath = path.join(cwd, "symbol.ts");
		await Bun.write(filePath, "foo(bar(foo));\n");
		expect(await resolveSymbolColumn(filePath, 1, "foo")).toBe(0);
		expect(await resolveSymbolColumn(filePath, 1, "foo#2")).toBe(8);
		await expect(resolveSymbolColumn(filePath, 1, "nonexistent_symbol")).rejects.toThrow(
			'Symbol "nonexistent_symbol" not found on line 1',
		);
		await expect(resolveSymbolColumn(filePath, 1, "foo#3")).rejects.toThrow(
			'Symbol "foo" occurrence 3 is out of bounds on line 1 (found 2)',
		);
	});

	it("feeds document symbol identifier lines into references after Javadoc and annotations", async () => {
		const filePath = path.join(cwd, "Example.java");
		const uri = fileToUri(filePath);
		await Bun.write(
			filePath,
			"class Example {\n  /** Docs */\n  @Deprecated\n  void freezeCoupon() {}\n  void call() { freezeCoupon(); }\n}\n",
		);
		fakeServer({ documentSymbolProvider: true, referencesProvider: true }, (message, srv) => {
			if (message.method === "textDocument/documentSymbol") {
				srv.reply(message, [
					{
						name: "freezeCoupon",
						kind: 6,
						range: { start: { line: 1, character: 2 }, end: { line: 3, character: 24 } },
						selectionRange: { start: { line: 3, character: 7 }, end: { line: 3, character: 19 } },
					},
				]);
			} else if (message.method === "textDocument/references") {
				srv.reply(message, [
					{ uri, range: { start: { line: 4, character: 16 }, end: { line: 4, character: 28 } } },
				]);
			}
		});
		useServers({ "fake-jdtls": { command: "fake-jdtls", fileTypes: ["java"], rootMarkers: [] } });
		vi.spyOn(lspClient, "waitForProjectLoaded").mockResolvedValue(undefined);

		const symbols = await runLsp({ action: "symbols", file: filePath });
		const line = Number(symbols.match(/freezeCoupon @ line (\d+)/)?.[1]);
		const references = await runLsp({ action: "references", file: filePath, line, symbol: "freezeCoupon" });
		expect(references).toContain("Found 1 reference(s)");
		expect(references).toContain("Example.java:5");
	});

	it("filters and deduplicates workspace symbols by query", () => {
		const symbol = (name: string, file: string): SymbolInformation => ({
			name,
			kind: 13,
			location: {
				uri: fileToUri(path.join(cwd, file)),
				range: { start: { line: 5, character: 1 }, end: { line: 5, character: 7 } },
			},
		});
		const logger = symbol("logger", "logger.ts");
		// The long name holds "logger" only as a scattered subsequence, which must not match.
		const symbols = [symbol("DisallowOverwritingRegularFilesViaOutputRedirection", "rust.rs"), logger, { ...logger }];

		const filtered = filterWorkspaceSymbols(symbols, "logger");
		expect(filtered).toHaveLength(2);
		expect(dedupeWorkspaceSymbols(filtered)).toEqual([logger]);
	});

	function progress(server: FakeLspServer, token: string, kinds = ["begin", "end"]): void {
		for (const kind of kinds) server.send({ method: "$/progress", params: { token, value: { kind } } });
	}

	function publish(server: FakeLspServer, uri: string, diagnostics: Diagnostic[], version?: number): void {
		server.send({ method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics } });
	}

	/** Full text + version a didOpen/didChange carries. */
	function synced(message: RpcMessage): { text: string; version: number } | undefined {
		if (message.method !== "textDocument/didOpen" && message.method !== "textDocument/didChange") return undefined;
		const params = message.params as {
			textDocument: { text?: string; version: number };
			contentChanges?: Array<{ text: string }>;
		};
		return { text: params.textDocument.text ?? params.contentChanges![0].text, version: params.textDocument.version };
	}

	const CLANGD: ServerConfig = { ...FAKE_TS, fileTypes: ["cpp", "hpp"] };

	/** A clangd-like push server: publishes `diagnose`'s result only when a document's text changed. */
	function clangdServer(
		diagnose: (uri: string, text: string, overlays: Map<string, string>) => Diagnostic[] | undefined,
	): void {
		const overlays = new Map<string, string>();
		fakeServer({}, (message, server) => {
			const uri = documentUri(message.params);
			if (message.method === "textDocument/didClose") overlays.delete(uri!);
			const doc = synced(message);
			if (!doc || doc.text === overlays.get(uri!)) return;
			overlays.set(uri!, doc.text);
			const diagnostics = diagnose(uri!, doc.text, overlays);
			if (diagnostics) publish(server, uri!, diagnostics, doc.version);
		});
		useServers({ clangd: CLANGD });
	}

	it("applies command-only code actions by command and resolves edit-less actions before applying", async () => {
		const zero = { line: 0, character: 0 };
		const edit: WorkspaceEdit = {
			changes: { [fileToUri(path.join(cwd, "example.ts"))]: [{ range: { start: zero, end: zero }, newText: "x" }] },
		};
		const executed: string[] = [];
		const applied: WorkspaceEdit[] = [];
		const dependencies = {
			resolveCodeAction: async (action: CodeAction) => ({ ...action, edit }),
			applyWorkspaceEdit: async (workspaceEdit: WorkspaceEdit) => {
				applied.push(workspaceEdit);
				return ["example.ts: 1 edit"];
			},
			executeCommand: async (command: { command: string }) => {
				executed.push(command.command);
			},
		};

		expect(
			await applyCodeAction({ title: "Organize Imports", command: "source.organizeImports" }, dependencies),
		).toEqual({
			title: "Organize Imports",
			edits: [],
			executedCommands: ["source.organizeImports"],
		});
		expect(await applyCodeAction({ title: "Add import" }, dependencies)).toEqual({
			title: "Add import",
			edits: ["example.ts: 1 edit"],
			executedCommands: [],
		});
		expect(executed).toEqual(["source.organizeImports"]);
		expect(applied).toEqual([edit]);
	});

	it("sanitizes tabs in rendered symbol metadata and diagnostic output", () => {
		const args = { action: "definition", file: "src/example.ts", line: 10, symbol: "foo\tbar\nbaz" } as const;
		const call = sanitizeText(toolCallText(new ToolCall({ id: "call-1", name: "lsp", args })));
		const result = sanitizeText(
			toolText({
				name: "lsp",
				args,
				result: {
					content: [{ type: "text", text: "No definition found" }],
					details: { action: "definition", success: true, request: args },
				},
			}),
		);
		const diagnostics = sanitizeText(
			toolText({
				name: "lsp",
				args: { action: "diagnostics", file: "src/example.go" },
				result: {
					content: [
						{ type: "text", text: "Diagnostics: 1 error(s)\nsrc/example.go:183:41 [error] too many\targuments" },
					],
				},
			}),
		);

		for (const text of [call, result, diagnostics]) expect(text).not.toContain("\t");
		expect(call.replace(/\s+/g, " ")).toContain("foo bar baz");
		expect(result.replace(/\s+/g, " ")).toContain("src/example.ts:10 (foo bar baz)");
		expect(diagnostics.replace(/\s+/g, " ")).toContain("too many arguments");
	});

	it("hang-wraps expanded generic output without tabs or lost text (#7041, #15824)", () => {
		const note =
			"note: 'configured, not started' means the binary resolves on PATH but no request has spawned it yet";
		const width = 80;
		const lines = sanitizeText(
			toolText({
				name: "lsp",
				args: { action: "status" },
				result: { content: [{ type: "text", text: `Error:\nserver\tstderr ${"x".repeat(200)}\n  ${note}` }] },
				expanded: true,
				width,
			}),
		)
			.split("\n")
			.filter(line => line.trim() !== "");
		const text = lines.join("\n");
		expect(text).not.toContain("\t");
		expect(text).not.toContain("…");
		expect(lines.every(line => Bun.stringWidth(line) <= width)).toBe(true);
		expect(text.match(/x/g)?.length).toBe(200);
		// Each row past the header, tree connector and guide rail stripped: the note reads whole across its rows.
		const rowContents = lines.slice(1).map(line => line.replace(/^\s*(?:[├└│]─?)?\s*/, ""));
		expect(rowContents.join(" ").replace(/\s+/g, " ")).toContain(note);
	});

	it("answers repeated push diagnostics for unchanged text from a fresh report, without a project-load delay", async () => {
		await initTheme();
		const target = path.join(cwd, "target.cpp");
		await Bun.write(target, "int value() { return 0; }\n");
		clangdServer((_uri, text) =>
			text.includes("unknown_identifier") ? [diag("undeclared 'unknown_identifier'")] : [],
		);
		const diagnostics = () => runLsp({ action: "diagnostics", file: target, timeout: 5 });

		expect(await diagnostics()).toBe("OK");
		expect(await diagnostics()).toBe("OK");
		await Bun.write(target, "int value() { return unknown_identifier; }\n");
		expect(await diagnostics()).toContain("unknown_identifier");
		expect(await diagnostics()).toContain("unknown_identifier");
		await runLsp({ action: "reload", file: target, timeout: 5 });
		expect(await diagnostics()).toContain("unknown_identifier");
		await Bun.write(target, "int value() { return 0; }\n");
		expect(await diagnostics()).toBe("OK");
	}, 10_000);

	it.each([true, false])(
		"refreshes every importer's push diagnostics after a shared dependency changes or disappears (dependency open: %p)",
		async dependencyOpen => {
			await initTheme();
			const dependency = path.join(cwd, "value.hpp");
			const importers = [path.join(cwd, "first.cpp"), path.join(cwd, "second.cpp")];
			const importerUris = new Set(importers.map(importer => fileToUri(importer)));
			await Bun.write(dependency, "// missing declaration\n");
			for (const importer of importers)
				await Bun.write(importer, '#include "value.hpp"\nint x() { return value; }\n');
			clangdServer((uri, _text, overlays) => {
				if (!importerUris.has(uri)) return undefined;
				// Like clangd, read a dependency from its overlay, or from disk when it is not open.
				const header =
					overlays.get(fileToUri(dependency)) ??
					(fs.existsSync(dependency) ? fs.readFileSync(dependency, "utf8") : "");
				return header.includes("constexpr int value") ? [] : [diag("value is not declared", 1)];
			});
			if (dependencyOpen) await lspClient.ensureFileOpen(await startClient(CLANGD), dependency);
			const diagnostics = (file: string) => runLsp({ action: "diagnostics", file, timeout: 5 });

			// Querying the first importer syncs an open dependency; the second must still see the change.
			for (const importer of importers) expect(await diagnostics(importer)).toContain("value is not declared");
			await Bun.write(dependency, "constexpr int value = 1;\n");
			for (const importer of importers) expect(await diagnostics(importer)).toBe("OK");
			await fsp.unlink(dependency);
			for (const importer of importers) expect(await diagnostics(importer)).toContain("value is not declared");
		},
		15_000,
	);

	it("saves a reopened document so a version-echoing server that checks on save reports it", async () => {
		await initTheme();
		const target = path.join(cwd, "target.cpp");
		const uri = fileToUri(target);
		let overlay = { text: "", version: 0 };
		fakeServer({}, (message, server) => {
			overlay = synced(message) ?? overlay;
			// Validates on save only, echoing the document version.
			if (message.method === "textDocument/didSave") {
				const diagnostics = overlay.text.includes("unknown_identifier")
					? [diag("undeclared 'unknown_identifier'")]
					: [];
				publish(server, uri, diagnostics, overlay.version);
			}
		});
		useServers({ checker: { ...FAKE_TS, fileTypes: ["cpp"] } });
		// An OMP write saves the file, so the server's first report echoes a version.
		await createLspWritethrough(cwd, { enableDiagnostics: true })(target, "int value() { return 0; }\n");
		await Bun.write(target, "int value() { return unknown_identifier; }\n");

		expect(await runLsp({ action: "diagnostics", file: target, timeout: 5 })).toContain("unknown_identifier");
	}, 10_000);

	it.each([
		{
			name: "ServerCancelled with retriggerRequest",
			error: { code: -32802, message: "server cancelled", data: { retriggerRequest: true } },
		},
		{ name: "ContentModified", error: { code: -32801, message: "content modified" } },
	])(
		"retries a diagnostics pull the server declines with $name",
		async ({ error }) => {
			const target = path.join(cwd, "lib.rs");
			await Bun.write(target, 'fn run() { let x: i32 = "str"; }\n');
			let pulls = 0;
			fakeServer({ diagnosticProvider: true }, (message, server) => {
				if (message.method === "textDocument/didOpen") progress(server, "load");
				if (message.method !== "textDocument/diagnostic") return;
				// Like rust-analyzer while it primes caches: decline the first pull.
				pulls++;
				if (pulls === 1) server.send({ id: message.id, error });
				else server.reply(message, { kind: "full", items: [diag("expected i32, found &str")] });
			});
			useServers({ "fake-lsp": { ...FAKE_TS, fileTypes: ["rs"] } });

			expect(await runLsp({ action: "diagnostics", file: target, timeout: 5 })).toContain(
				"expected i32, found &str",
			);
		},
		10_000,
	);

	it.each([false, true])(
		"ends a diagnostics wait at a pull answered with null (publish alongside: %p)",
		async publishes => {
			const target = path.join(cwd, "_header.html.erb");
			const uri = fileToUri(target);
			const published = diag("unclosed <h1>");
			await Bun.write(target, "<h1><%= title %>\n");
			fakeServer({ diagnosticProvider: true }, (message, server) => {
				if (message.method !== "textDocument/diagnostic") return;
				// ruby-lsp answers null for a document it does not diagnose (an ERB template); some servers push instead.
				if (publishes) publish(server, uri, [published]);
				server.reply(message, null);
			});
			const client = await startClient({ fileTypes: [".erb"] });
			await lspClient.ensureFileOpen(client, target);

			const started = Date.now();
			expect(await waitForDiagnostics(client, uri, { timeoutMs: 5_000 })).toEqual(
				publishes ? [published] : undefined,
			);
			expect(Date.now() - started).toBeLessThan(2_500);
		},
		10_000,
	);

	it.each([false, true])(
		"reports pull diagnostics (advertised through dynamic registration: %p)",
		async dynamic => {
			const target = path.join(cwd, "target.ts");
			await Bun.write(target, "const broken: string = 42;\n");
			fakeServer(dynamic ? {} : { diagnosticProvider: true }, (message, server) => {
				if (message.method === "textDocument/didOpen") {
					progress(server, "workspace");
				} else if (dynamic && message.method === "initialized") {
					const registrations = [
						{ id: "pull-diagnostics", method: "textDocument/diagnostic", registerOptions: {} },
					];
					server.send({
						id: "register-diagnostics",
						method: "client/registerCapability",
						params: { registrations },
					});
				} else if (message.method === "textDocument/diagnostic") {
					server.reply(message, {
						kind: "full",
						items: [diag("Type 'number' is not assignable to type 'string'.")],
					});
				}
			});
			useServers({ "fake-lsp": FAKE_TS });

			expect(await runLsp({ action: "diagnostics", file: target, timeout: 20 })).toContain(
				"Type 'number' is not assignable to type 'string'.",
			);
		},
		15_000,
	);

	it("pulls rust-analyzer diagnostics once its workspace has loaded, not when its progress first ends", async () => {
		const target = path.join(cwd, "lib.rs");
		await Bun.write(target, 'fn run() { let x: i32 = "str"; }\n');
		let workspaceLoaded = false;
		const server = fakeServer({ diagnosticProvider: true }, (message, server) => {
			if (message.method === "textDocument/didOpen") {
				// The first progress phase ends long before the workspace is loaded.
				progress(server, "fetch");
			} else if (message.method === "rust-analyzer/analyzerStatus") {
				server.reply(message, workspaceLoaded ? "Workspace root folders: 1" : "No workspaces");
			} else if (message.method === "textDocument/diagnostic") {
				// Until the workspace loads, the file belongs to no crate and reports clean.
				server.reply(message, { kind: "full", items: workspaceLoaded ? [diag("expected i32, found &str")] : [] });
			}
		});
		useServers({
			"rust-analyzer": {
				...FAKE_TS,
				command: "rust-analyzer",
				resolvedCommand: process.execPath,
				fileTypes: ["rs"],
				workspaceReadyTimings: { timeoutMs: 5_000, pollMs: 1, settleMs: 0 },
			},
		});

		const result = runLsp({ action: "diagnostics", file: target, timeout: 5 });
		await server.waitFor("rust-analyzer/analyzerStatus");
		workspaceLoaded = true;

		expect(await result).toContain("expected i32, found &str");
	}, 10_000);

	it("rejects a diagnostics wait cancelled during a rust-analyzer cold load with an abort, leaking no rejection", async () => {
		const target = path.join(cwd, "lib.rs");
		await Bun.write(target, "fn run() {}\n");
		// The workspace load starts on open and never finishes here.
		fakeServer({ diagnosticProvider: true }, (message, server) => {
			if (message.method === "textDocument/didOpen") progress(server, "fetch", ["begin"]);
		});
		const unhandled = trackUnhandled();
		try {
			const client = await startClient({
				command: "rust-analyzer",
				resolvedCommand: process.execPath,
				fileTypes: ["rs"],
			});
			await lspClient.ensureFileOpen(client, target);
			const caller = new AbortController();

			const wait = rejectionOf(
				waitForDiagnostics(client, fileToUri(target), { afterProjectLoad: true, signal: caller.signal }),
			);
			caller.abort();

			expect(await wait).toBeInstanceOf(ToolAbortError);
			await Bun.sleep(0);
			expect(unhandled.capture()).toEqual([]);
		} finally {
			unhandled.release();
		}
	});

	it("refreshes externally edited open dependencies before importer diagnostics", async () => {
		const dependency = path.join(cwd, "types.ts");
		const importer = path.join(cwd, "consumer.ts");
		const dependencyUri = fileToUri(dependency);
		await Bun.write(dependency, "export type Existing = boolean;\n");
		await Bun.write(importer, 'import type { Added } from "./types.js";\nexport const value: Added = true;\n');
		let hasExport = false;
		fakeServer({ diagnosticProvider: true }, (message, server) => {
			if (message.method === "initialize") {
				server.reply(message, { capabilities: { diagnosticProvider: true } });
				// The project is loaded: diagnostics need not wait out the no-progress fallback.
				progress(server, "load");
				return true;
			}
			const doc = synced(message);
			if (doc && documentUri(message.params) === dependencyUri) hasExport = doc.text.includes("type Added");
			if (message.method === "textDocument/diagnostic") {
				server.reply(message, {
					kind: "full",
					items: hasExport ? [] : [diag("Module has no exported member 'Added'.")],
				});
			}
		});
		useServers({ "fake-lsp": FAKE_TS });
		const client = await startClient();
		await lspClient.ensureFileOpen(client, dependency);
		const diagnostics = () => runLsp({ action: "diagnostics", file: importer, timeout: 20 });

		expect(await diagnostics()).toContain("no exported member 'Added'");
		await Bun.write(dependency, "export type Existing = boolean;\nexport type Added = boolean;\n");
		expect(await diagnostics()).toBe("OK");

		await Bun.write(dependency, "export type Existing = boolean;\n");
		await lspClient.reconcileFileFromDisk(client, dependency);
		expect(await diagnostics()).toContain("no exported member 'Added'");
		await Bun.write(dependency, "export type Existing = boolean;\nexport type Added = boolean;\n");
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		expect((await write(importer, await Bun.file(importer).text())).diagnostics?.summary).toBe("OK");
	}, 30_000);

	it("reports a server still importing its project instead of OK, and shows the import in status", async () => {
		const target = path.join(cwd, "Main.kt");
		await Bun.write(target, "fun main() {}\n");
		fakeServer({}, (message, server) => {
			if (message.method === "initialize") {
				server.reply(message, { capabilities: {} });
				const token = "import";
				server.send({
					method: "$/progress",
					params: { token, value: { kind: "begin", title: "Importing Gradle project" } },
				});
				server.send({ method: "$/progress", params: { token, value: { kind: "report", percentage: 45 } } });
				return true;
			}
			// The server answers every open with an empty placeholder report while it imports.
			const doc = synced(message);
			if (doc) publish(server, documentUri(message.params)!, [], doc.version);
		});
		useServers({ "kotlin-lsp": { command: "kotlin-lsp", fileTypes: [".kt"], rootMarkers: [] } });

		const result = await runLsp({ action: "diagnostics", file: target, timeout: 5 });
		expect(result).not.toBe("OK");
		expect(result).toContain(
			"kotlin-lsp is still indexing (Importing Gradle project (45%)); diagnostics not available yet",
		);
		expect(await runLsp({ action: "status" })).toContain("kotlin-lsp (indexing: Importing Gradle project (45%))");
	});

	it("refreshes an open document after a watched module is created", async () => {
		const source = path.join(cwd, "UsesMissing.ts");
		const modulePath = path.join(cwd, "MissingClass.ts");
		const sourceUri = fileToUri(source);
		const missingModule = diag("Cannot find module './MissingClass' or its corresponding type declarations.");
		await Bun.write(source, 'import { MissingClass } from "./MissingClass";\n');
		fakeServer({}, (message, server) => {
			if (message.method === "textDocument/didOpen") publish(server, sourceUri, [missingModule]);
			else if (message.method === "textDocument/didChange") publish(server, sourceUri, []);
		});
		const client = await startClient();
		await lspClient.ensureFileOpen(client, source);
		const fresh = () => waitForDiagnostics(client, sourceUri, { timeoutMs: 1_000, settleMs: 0 });
		expect(await fresh()).toEqual([missingModule]);

		await Bun.write(modulePath, "export class MissingClass {}\n");
		await lspClient.notifyWorkspaceWatchedFiles(cwd, [{ filePath: modulePath, type: FileChangeType.Created }]);

		expect(await fresh()).toEqual([]);
	});

	it("reloads TypeScript projects after create before opening the new module (#12924, #12925)", async () => {
		// tsserver pins a failed import resolution when the new module is opened before its filesystem watcher
		// observes the create. The write path must await reloadProjects, not rely on watcher latency.
		const source = path.join(cwd, "UsesMissing.ts");
		const modulePath = path.join(cwd, "MissingClass.ts");
		const sourceUri = fileToUri(source);
		const moduleUri = fileToUri(modulePath);
		const missingModule: Diagnostic = {
			...diag("Cannot find module './MissingClass' or its corresponding type declarations."),
			code: 2307,
			source: "typescript",
		};
		await Bun.write(source, 'import { MissingClass } from "./MissingClass";\n');
		let projectsReloaded = false;
		let modulePinnedMissing = false;
		const refreshes = ["textDocument/didChange", "textDocument/didSave", "workspace/didChangeWatchedFiles"];
		const server = fakeServer(
			{ executeCommandProvider: { commands: ["typescript.tsserverRequest"] } },
			(message, srv) => {
				const resolved = projectsReloaded && !modulePinnedMissing && fs.existsSync(modulePath);
				if (message.method === "textDocument/didOpen" && documentUri(message.params) === moduleUri) {
					modulePinnedMissing ||= !fs.existsSync(modulePath) || !projectsReloaded;
					publish(srv, moduleUri, []);
				} else if (message.method === "textDocument/didOpen") {
					publish(srv, sourceUri, resolved ? [] : [missingModule]);
				} else if (refreshes.includes(message.method ?? "")) {
					publish(srv, sourceUri, resolved ? [] : [missingModule]);
					publish(srv, moduleUri, []);
				} else if (message.method === "workspace/executeCommand") {
					const { arguments: args } = message.params as { arguments: [string] };
					if (args[0] === "reloadProjects") {
						projectsReloaded = fs.existsSync(modulePath);
						srv.reply(message, { success: projectsReloaded });
					} else if (args[0] === "projectInfo") {
						srv.reply(message, {
							success: true,
							body: { configFileName: path.join(cwd, "tsconfig.json"), languageServiceDisabled: false },
						});
					} else {
						srv.reply(message, {
							success: true,
							body:
								args[0] === "semanticDiagnosticsSync" && !resolved
									? [
											{
												start: { line: 1, offset: 1 },
												end: { line: 1, offset: 7 },
												text: missingModule.message,
												category: "error",
												code: 2307,
											},
										]
									: [],
						});
					}
				}
			},
		);
		useServers({ "fake-lsp": FAKE_TS });
		const client = await startClient();
		await lspClient.ensureFileOpen(client, source);
		const fresh = () => waitForDiagnostics(client, sourceUri, { timeoutMs: 1_000, settleMs: 0 });
		expect(await fresh()).toEqual([missingModule]);

		await createLspWritethrough(cwd, { enableFormat: true, enableDiagnostics: false })(
			modulePath,
			"export class MissingClass {}\n",
		);

		expect(projectsReloaded).toBe(true);
		expect(server.messages("workspace/executeCommand").map(message => message.params)).toContainEqual({
			command: "typescript.tsserverRequest",
			arguments: [
				"reloadProjects",
				{},
				{ executionTarget: 0, expectsResult: true, isAsync: false, lowPriority: false },
			],
		});
		expect(modulePinnedMissing).toBe(false);
		expect(await fresh()).toEqual([]);
	});

	it("does not reuse stale file diagnostics after another URI publishes", async () => {
		fakeServer();
		useServers({ "fake-lsp": FAKE_TS });
		const client = await startClient();
		const target = await openDocument(client, "target.ts");
		const targetUri = fileToUri(target);
		client.resolveProjectLoaded();
		client.diagnostics.set(targetUri, { diagnostics: [diag("stale target error")], version: null });
		// Each poll lands one publish: first for another URI, then the fresh (clean) target report.
		let poll = 0;
		vi.spyOn(Bun, "sleep").mockImplementation(async () => {
			poll++;
			if (poll === 1) {
				client.diagnostics.set(fileToUri(path.join(cwd, "other.ts")), {
					diagnostics: [diag("other file warning", 0, 2)],
					version: 1,
				});
			} else if (poll === 2) {
				client.diagnostics.set(targetUri, { diagnostics: [], version: client.openFiles.get(targetUri)!.version });
			} else {
				throw new Error("waitForDiagnostics polled after the fresh target publish");
			}
			client.diagnosticsVersion += 1;
		});

		expect(await runLsp({ action: "diagnostics", file: target, timeout: 5 })).toBe("OK");
	});

	it("keeps completed diagnostics and identifies unverified targets when the batch deadline expires", async () => {
		await initTheme();
		const deadline = new AbortController();
		useServers({
			lint: {
				...FAKE_TS,
				command: "test-linter",
				createClient: () => ({
					format: async (_file, text) => text,
					lint: async file => {
						if (path.basename(file) === "first.ts") return [diag("Unresolved reference")];
						deadline.abort();
						throw new ToolAbortError();
					},
				}),
			},
		});
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);

		const output = await runLsp({ action: "diagnostics", file: "first.ts;waiting.ts;untouched.ts" });

		expect(output).toContain("Unresolved reference");
		expect(output).toContain("waiting.ts: no diagnostics report");
		expect(output).toContain("unverified: untouched.ts");
	});

	it("reports failure when every applicable diagnostics server fails (#8377)", async () => {
		await initTheme();
		const target = path.join(cwd, "target.ts");
		await Bun.write(target, "export const target = 1;\n");
		useServers({ broken: { ...FAKE_TS, command: "broken-lsp" } });
		vi.spyOn(lspClient, "getOrCreateClient").mockRejectedValue(new Error("server exited with code 7"));

		const result = await new LspTool(makeLspSession(cwd)).execute("lsp", { action: "diagnostics", file: target });

		// A total server failure must not masquerade as a clean file.
		expect(result.details?.success).toBe(false);
		expect(textResult(result)).toContain("all language servers failed");
		expect(textResult(result)).toContain("broken");
	});

	/** Workspace-symbol search over servers (keyed by name) that each throw or answer with symbols. */
	function searchSymbols(answers: Record<string, Error | SymbolInformation[]>, query: string) {
		const servers: Record<string, ServerConfig> = {};
		for (const name in answers) servers[name] = { ...FAKE_TS, command: name };
		useServers(servers);
		const scopedClients = new Map<string, LspClient>();
		for (const config of Object.values(servers)) {
			scopedClients.set(config.command, {
				config,
				cwd,
				status: "ready",
				openFiles: new Map(),
				projectLoaded: Promise.resolve(),
				serverCapabilities: { workspaceSymbolProvider: true },
			} as LspClient);
		}
		vi.spyOn(lspClient, "getActiveClients").mockReturnValue(
			Object.values(servers).map(config => ({
				name: config.command,
				cwd,
				clientKey: lspClient.getLspClientKey(config, cwd),
				status: "ready",
				fileTypes: config.fileTypes,
			})),
		);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async config =>
			scopedClients.get(config.command),
		);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async client => {
			const answer = answers[client.config.command];
			if (answer instanceof Error) throw answer;
			return answer;
		});
		return new LspTool(makeLspSession(cwd)).execute("lsp", { action: "symbols", file: "*", query });
	}

	it("reports failure when every workspace-symbol server fails (#8387)", async () => {
		const result = await searchSymbols(
			{ first: new Error("first exited"), second: new Error("second exited") },
			"Target",
		);

		expect(result.details?.success).toBe(false);
		const output = textResult(result);
		expect(output).toContain("all language servers failed");
		expect(output).toContain("first");
		expect(output).toContain("second");
		expect(output).not.toContain('No symbols matching "Target"');
	});

	it("treats an empty workspace-symbol response as a successful search (#8387)", async () => {
		const result = await searchSymbols({ empty: [] }, "Missing");

		expect(result.details).toMatchObject({ success: true, serverName: "empty" });
		expect(textResult(result)).toBe('No symbols matching "Missing"');
	});

	it("keeps workspace-symbol results and reports partial server failures (#8387)", async () => {
		const location = { uri: fileToUri(path.join(cwd, "target.ts")), range: diag("").range };
		const result = await searchSymbols(
			{ broken: new Error("server exited with code 7"), healthy: [{ name: "TargetSymbol", kind: 12, location }] },
			"Target",
		);

		expect(result.details).toMatchObject({ success: true, serverName: "healthy" });
		const output = textResult(result);
		expect(output).toContain("TargetSymbol");
		expect(output).toContain("Server failures:");
		expect(output).toContain("broken (.): server exited with code 7");
	});

	it.each([
		{ root: "a go.work-only root", use: ["./service"], builds: ["./service/..."] },
		{
			root: "go.work beside go.mod",
			use: [".", "./service", "./tools/helper"],
			builds: ["./...", "./service/...", "./tools/helper/..."],
		},
	])("builds every go.work use module for workspace diagnostics in $root", async ({ use, builds }) => {
		const calls: BunSpawnCall[] = [];
		recordBunSpawn(calls, cmd =>
			cmd.join(" ") === "go work edit -json"
				? { stdout: JSON.stringify({ Use: use.map(DiskPath => ({ DiskPath })) }) }
				: {},
		);
		for (const dir of use) await Bun.write(path.join(cwd, dir, "go.mod"), "module example.com/m\n\ngo 1.22\n");
		await Bun.write(path.join(cwd, "go.work"), `go 1.22\n\nuse (\n${use.map(dir => `\t${dir}\n`).join("")})\n`);

		const output = await runLsp({ action: "diagnostics", file: "*" });

		const buildCalls = calls.filter(call => call.cmd[0] === "go" && call.cmd[1] === "build");
		expect(buildCalls).toHaveLength(1);
		expect(buildCalls[0].cmd.slice(2).sort()).toEqual([...builds]);
		expect(buildCalls[0].options?.cwd).toBe(cwd);
		expect(output).toContain("Workspace diagnostics (");
		expect(output).toContain("go build");
		expect(output).toContain("No issues found");
		expect(output).not.toContain("Cannot detect project type");
	});

	it.skipIf(process.platform !== "win32")("detects Windows local .exe LSP shims in node_modules/.bin", async () => {
		const which = vi.spyOn(Bun, "which").mockReturnValue(null);
		await Bun.write(path.join(cwd, "package.json"), "{}");
		const localTsServer = path.join(cwd, "node_modules", ".bin", "typescript-language-server.exe");
		await Bun.write(localTsServer, "");

		expect(loadConfig(cwd).servers["typescript-language-server"]?.resolvedCommand).toBe(localTsServer);
		expect(which).not.toHaveBeenCalledWith("typescript-language-server");
	});

	/** Write each `relative path → content` entry under `root`. */
	async function writeTree(root: string, files: Record<string, string>): Promise<void> {
		for (const file in files) await Bun.write(path.join(root, file), files[file]);
	}

	// TypeScript 7 dropped lib/tsserver.js (typescript-language-server's backend) and
	// speaks LSP via `tsc --lsp --stdio`; older tsc rejects `--lsp`. Exactly one of the
	// two servers must survive config loading, chosen from the resolved tsc install.
	describe("TypeScript server selection", () => {
		const tsPackage = { "node_modules/typescript/package.json": "{}", "node_modules/typescript/bin/tsc": "" };

		interface Layout {
			layout: string;
			files: Record<string, string>;
			tscLink?: string;
			server?: string;
			fallback?: string;
		}
		it.each<Layout>([
			{ layout: "TypeScript 7 without tsserver.js", files: tsPackage, tscLink: "../typescript/bin/tsc" },
			{
				layout: "tsserver.js present",
				files: { ...tsPackage, "node_modules/typescript/lib/tsserver.js": "", "node_modules/.bin/tsc": "" },
				server: "typescript-language-server",
			},
			{
				layout: "unrecognized tsc install",
				files: { "node_modules/.bin/tsc": "" },
				server: "typescript-language-server",
			},
			{
				// `typescript` aliased to `@typescript/typescript6` (no tsserver.js) while `.bin/tsc` links
				// `@typescript/old`: typescript-language-server used to exit at initialize.
				layout: "aliased typescript package",
				files: {
					"node_modules/typescript/package.json": "{}",
					"node_modules/@typescript/old/package.json": "{}",
					"node_modules/@typescript/old/bin/tsc": "",
					"node_modules/@typescript/old/lib/tsserver.js": "",
				},
				tscLink: "../@typescript/old/bin/tsc",
				server: "typescript-language-server",
				fallback: "node_modules/@typescript/old/lib/tsserver.js",
			},
		])("keeps one TypeScript server for: $layout", async ({ files, tscLink, server, fallback }) => {
			if (tscLink && process.platform === "win32") return;
			vi.spyOn(Bun, "which").mockReturnValue(null);
			await writeTree(cwd, { "package.json": "{}", "node_modules/.bin/typescript-language-server": "", ...files });
			if (tscLink) await fs.promises.symlink(tscLink, path.join(cwd, "node_modules", ".bin", "tsc"));

			const config = loadConfig(cwd);
			if (!server) {
				expect(Object.keys(config.servers)).toEqual(["typescript-native"]);
				expect(config.servers["typescript-native"]).toMatchObject({
					resolvedCommand: path.join(cwd, "node_modules", ".bin", "tsc"),
					args: ["--lsp", "--stdio"],
				});
				return;
			}
			expect(Object.keys(config.servers)).toEqual([server]);
			if (fallback) {
				expect(config.servers[server]?.initOptions?.tsserver).toEqual({
					fallbackPath: path.join(fs.realpathSync(cwd), fallback),
				});
			}
		});

		it("prefers tsc --lsp for a TypeScript 7 install outside any npm layout", async () => {
			// #17659: nixpkgs ships TypeScript 7 without a package.json.
			if (process.platform === "win32") return;
			const tsc = path.join(cwd, "store", "typescript-7.0.2", "bin", "tsc");
			await Bun.write(tsc, "#!/bin/sh\nprintf 'Version 7.0.2\\n'\n");
			await fs.promises.chmod(tsc, 0o755);
			const project = path.join(cwd, "project");
			await Bun.write(path.join(project, "tsconfig.json"), "{}");
			const originalPath = process.env.PATH;
			process.env.PATH = `${path.dirname(tsc)}${path.delimiter}${originalPath ?? ""}`;
			try {
				const config = loadConfig(project);
				expect(Object.keys(config.servers)).toEqual(["typescript-native"]);
				expect(config.servers["typescript-native"]?.resolvedCommand).toBe(tsc);
			} finally {
				if (originalPath === undefined) delete process.env.PATH;
				else process.env.PATH = originalPath;
			}
		});
	});

	it.each([
		{ marker: "pyproject.toml", server: "ruff", binary: "ruff" },
		{ marker: "ruff.toml", server: "ruff", binary: "ruff" },
		{ marker: ".ruff.toml", server: "ruff", binary: "ruff" },
		{ marker: "pyrightconfig.json", server: "pyright", binary: "pyright-langserver" },
		{ marker: "setup.cfg", server: "pylsp", binary: "pylsp" },
	])("detects $server in Windows virtualenv Scripts for a $marker root", async ({ marker, server, binary }) => {
		const originalPlatform = process.platform;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true, writable: true });
		const whichSpy = vi.spyOn(Bun, "which").mockReturnValue(null);
		try {
			const localBin = path.join(cwd, ".venv", "Scripts", `${binary}.exe`);
			await writeTree(cwd, { [marker]: "" });
			await Bun.write(localBin, "");

			expect(loadConfig(cwd).servers[server]?.resolvedCommand).toBe(localBin);
			expect(whichSpy).not.toHaveBeenCalledWith(binary);
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true, writable: true });
		}
	});

	it("starts tlaplus for .tla specs", async () => {
		const resolved = path.join(cwd, "bin", "tlapm_lsp");
		await Bun.write(resolved, "");
		vi.spyOn(piUtils, "$which").mockImplementation(command => (command === "tlapm_lsp" ? resolved : null));
		const spec = path.join(cwd, "Spec.tla");
		await Bun.write(spec, "---- MODULE Spec ----\n====\n");

		const config = loadConfig(cwd);
		expect(serverNames(spec, config)).toEqual(["tlaplus"]);
		expect(config.servers.tlaplus?.resolvedCommand).toBe(resolved);
	});

	it("maps tlaplus and extensionless .emacs files to language ids", () => {
		expect(detectLanguageId("/x/Spec.tla")).toBe("tlaplus");
		expect(detectLanguageId("/x/Spec.tlaplus")).toBe("tlaplus");
		expect(getLanguageFromPath("/x/.emacs")).toBe("emacs-lisp");
		expect(detectLanguageId("/x/.emacs")).toBe("emacs-lisp");
	});

	it("loads config-only marketplace LSP servers from a Claude-format plugin", async () => {
		const home = path.join(cwd, "home");
		const repo = path.join(cwd, "repo");
		const pluginsDir = getPluginsDir(home);
		const pluginRoot = path.join(pluginsDir, "cache", "claude-plugins-official", "csharp-lsp", "1.0.0");
		const plugin = { scope: "user", installPath: pluginRoot, version: "1.0.0" };
		const lspServers = { "csharp-ls": { command: "csharp-ls", extensionToLanguage: { ".cs": "csharp" } } };
		await fs.promises.mkdir(pluginRoot, { recursive: true });
		await Bun.write(path.join(repo, "Example.csproj"), "<Project />\n");
		await Bun.write(
			path.join(pluginsDir, "installed_plugins.json"),
			JSON.stringify({ version: 2, plugins: { "csharp-lsp@claude-plugins-official": [plugin] } }),
		);
		await Bun.write(
			path.join(path.dirname(path.dirname(pluginRoot)), "marketplace.json"),
			JSON.stringify({
				name: "claude-plugins-official",
				owner: { name: "anthropic" },
				plugins: [{ name: "csharp-lsp", version: "1.0.0", source: "./csharp-lsp/1.0.0", lspServers }],
			}),
		);
		const resolved = path.join(cwd, "bin", "csharp-ls");
		await Bun.write(resolved, "");
		vi.spyOn(piUtils, "$which").mockImplementation(command => (command === "csharp-ls" ? resolved : null));

		try {
			await preloadPluginRoots(home, repo);
			const config = loadConfig(repo);
			expect(config.servers["csharp-ls"]).toMatchObject({
				resolvedCommand: resolved,
				rootMarkers: ["*.sln", "*.csproj", ".git"],
			});
			expect(serverNames(path.join(repo, "Program.cs"), config)).toEqual(["csharp-ls"]);
		} finally {
			// The preloaded plugin roots are process-global.
			await preloadPluginRoots(path.join(cwd, "empty-home"), repo);
		}
	});

	/** Route `.ts` files to a fake server answering `workspace/willRenameFiles` with `answer` (a result or an error). */
	function renameServer(answer: Omit<RpcMessage, "id">): FakeLspServer {
		useServers({ "fake-lsp": { ...FAKE_TS, isLinter: true } });
		return fakeServer({ workspace: { fileOperations: FILE_OPERATIONS } }, (message, server) => {
			if (message.method !== "workspace/willRenameFiles") return false;
			server.send({ id: message.id, ...answer });
			return true;
		});
	}

	function renameFile(file: string, newName: string, apply?: boolean): Promise<AgentToolResult<LspToolDetails>> {
		return new LspTool(makeLspSession(cwd)).execute("lsp", { action: "rename_file", file, new_name: newName, apply });
	}

	/** Replaces `'./old'` in `import { value } from './old';`. */
	function importEdit(newText: string) {
		return { range: { start: { line: 0, character: 22 }, end: { line: 0, character: 29 } }, newText };
	}

	const oldImport = "import { value } from './old';\n";

	it("rename_file applies willRenameFiles edits, moves the file, and notifies didRenameFiles", async () => {
		const source = path.join(cwd, "src", "old.ts");
		const dest = path.join(cwd, "src", "new.ts");
		const consumer = path.join(cwd, "src", "consumer.ts");
		await Bun.write(source, "export const value = 42;\n");
		await Bun.write(consumer, `${oldImport}console.log(value);\n`);
		const server = renameServer({ result: { changes: { [fileToUri(consumer)]: [importEdit("'./new'")] } } });

		const output = textResult(await renameFile(source, dest));

		const files = [{ oldUri: fileToUri(source), newUri: fileToUri(dest) }];
		expect(server.messages("workspace/willRenameFiles").map(message => message.params)).toEqual([{ files }]);
		expect(fs.existsSync(source)).toBe(false);
		expect(fs.existsSync(dest)).toBe(true);
		expect(await Bun.file(consumer).text()).toBe("import { value } from './new';\nconsole.log(value);\n");
		expect((await server.waitFor("workspace/didRenameFiles")).params).toEqual({ files });
		expect(output).toContain("Renamed");
	});

	it("rename_file rejects a snippet edit before writing any file", async () => {
		const source = path.join(cwd, "src", "old.ts");
		const dest = path.join(cwd, "src", "new.ts");
		const plain = path.join(cwd, "src", "plain.ts");
		const snippet = path.join(cwd, "src", "snippet.ts");
		await Bun.write(source, "export const value = 42;\n");
		await Bun.write(plain, oldImport);
		await Bun.write(snippet, oldImport);
		// The valid plain bucket must not be written when the snippet bucket rejects.
		renameServer({
			result: {
				changes: {
					[fileToUri(plain)]: [importEdit("'./new'")],
					[fileToUri(snippet)]: [{ ...importEdit("'./new$0'"), insertTextFormat: 2 }],
				},
			},
		});

		await expect(renameFile(source, dest)).rejects.toThrow("snippet-formatted LSP edits are unsupported");
		expect(await Bun.file(plain).text()).toBe(oldImport);
		expect(await Bun.file(snippet).text()).toBe(oldImport);
		expect(fs.existsSync(source)).toBe(true);
		expect(fs.existsSync(dest)).toBe(false);
	});

	// #8380: a server that implements willRenameFiles but fails it must block the move; method-not-found must not.
	it.each([
		{
			name: "aborts before mutation when willRenameFiles fails on a supporting server",
			answer: { error: { code: -32603, message: "internal error: index not ready" } },
			moved: false,
			success: false,
			text: ["aborted rename", "index not ready"],
		},
		{
			name: "skips a server that replies method-not-found and still renames",
			answer: { error: { code: -32601, message: "Method not found" } },
			moved: true,
			success: true,
			text: [],
		},
		{
			name: "with apply:false previews without filesystem changes",
			answer: { result: { documentChanges: [] } },
			apply: false,
			moved: false,
			success: true,
			text: ["Rename preview"],
		},
	])("rename_file $name", async ({ answer, apply, moved, success, text }) => {
		const source = path.join(cwd, "src", "old.ts");
		const dest = path.join(cwd, "src", "new.ts");
		await Bun.write(source, "export const value = 42;\n");
		renameServer(answer);
		const notify = vi.spyOn(lspClient, "sendNotification");

		const result = await renameFile(source, dest, apply);

		expect(fs.existsSync(source)).toBe(!moved);
		expect(fs.existsSync(dest)).toBe(moved);
		expect(notify.mock.calls.some(call => call[1] === "workspace/didRenameFiles")).toBe(moved);
		expect(result.details).toMatchObject({ action: "rename_file", success });
		for (const fragment of text) expect(textResult(result)).toContain(fragment);
	});

	it("rename_file enumerates every file inside a directory rename", async () => {
		const srcDir = path.join(cwd, "old");
		const dstDir = path.join(cwd, "new");
		const relative = ["a.ts", path.join("nested", "b.ts")];
		await writeTree(srcDir, { [relative[0]]: "export const a = 1;\n", [relative[1]]: "export const b = 2;\n" });
		const server = renameServer({ result: null });

		await renameFile(srcDir, dstDir);

		const requests = server.messages("workspace/willRenameFiles");
		expect(requests).toHaveLength(1);
		const { files } = requests[0].params as { files: Array<{ oldUri: string; newUri: string }> };
		const pair = (oldUri: string, newUri: string) => `${oldUri} → ${newUri}`;
		expect(files.map(file => pair(file.oldUri, file.newUri)).sort()).toEqual(
			relative.map(file => pair(fileToUri(path.join(srcDir, file)), fileToUri(path.join(dstDir, file)))).sort(),
		);
		expect(fs.existsSync(srcDir)).toBe(false);
		for (const file of relative) expect(fs.existsSync(path.join(dstDir, file))).toBe(true);
	});

	it("rename_file moves the final symlink itself and names it as the workspace spells it", async () => {
		const actual = path.join(await fs.promises.realpath(cwd), "actual");
		const alias = path.join(cwd, "alias");
		const referent = path.join(cwd, "referent");
		await Bun.write(path.join(referent, "untouched.ts"), "export const value = 42;\n");
		await fs.promises.mkdir(actual);
		await fs.promises.symlink(actual, alias, "junction");
		const source = path.join(alias, "old.ts");
		const dest = path.join(alias, "new.ts");
		await fs.promises.symlink(referent, source, "junction");
		const server = renameServer({ result: null });

		expect(textResult(await renameFile(source, dest))).toContain("Renamed");

		const files = [{ oldUri: fileToUri(source), newUri: fileToUri(dest) }];
		expect(server.messages("workspace/willRenameFiles").map(message => message.params)).toEqual([{ files }]);
		expect((await server.waitFor("workspace/didRenameFiles")).params).toEqual({ files });
		await expect(fs.promises.lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await fs.promises.lstat(dest)).isSymbolicLink()).toBe(true);
		expect(await fs.promises.readdir(actual)).toEqual(["new.ts"]);
		expect(await Bun.file(path.join(referent, "untouched.ts")).text()).toBe("export const value = 42;\n");
	});

	it("rename_file closes the open document when the workspace is reached through a link", async () => {
		const real = path.join(cwd, "real");
		const link = path.join(cwd, "link");
		await fs.promises.mkdir(real);
		await fs.promises.symlink(real, link, "junction");
		const source = path.join(link, "old.ts");
		await Bun.write(source, "export const value = 1;\n");
		const server = renameServer({ result: null });
		const client = await lspClient.getOrCreateClient({ ...FAKE_TS, isLinter: true }, link, 1_000);
		const document = await lspClient.workspaceDocumentPath(link, source);
		await lspClient.ensureFileOpen(client, document);
		const openUri = fileToUri(document);
		expect((await server.waitFor("textDocument/didOpen")).params).toMatchObject({ textDocument: { uri: openUri } });

		const output = await new LspTool(makeLspSession(link)).execute("lsp", {
			action: "rename_file",
			file: "old.ts",
			new_name: "new.ts",
		});

		expect(textResult(output)).toContain("Renamed");
		expect(server.messages("workspace/willRenameFiles").map(message => message.params)).toEqual([
			{ files: [{ oldUri: openUri, newUri: fileToUri(path.join(link, "new.ts")) }] },
		]);
		expect((await server.waitFor("textDocument/didClose")).params).toEqual({ textDocument: { uri: openUri } });
		expect(client.openFiles.has(openUri)).toBe(false);
	});

	it("rename_file moves a dangling final symlink without opening its referent", async () => {
		const source = path.join(cwd, "old.ts");
		const dest = path.join(cwd, "new.ts");
		const missing = path.join(cwd, "missing");
		await fs.promises.symlink(missing, source, "junction");

		expect(textResult(await renameFile(source, dest))).toContain("Renamed");
		await expect(fs.promises.lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await fs.promises.lstat(dest)).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it("request action auto-builds document params, but forwards an explicit payload (even JSON null) verbatim", async () => {
		const file = path.join(cwd, "src", "lib.rs");
		await Bun.write(file, 'fn main() {\n    println!("hi");\n}\n');
		useServers({ "test-rs": { ...FAKE_TS, fileTypes: [".rs"] } });
		const server = fakeServer({}, (message, srv) => {
			if (message.id === undefined || message.method === "initialize" || message.method === "shutdown") return false;
			srv.reply(message, message.method === "rust-analyzer/expandMacro" ? { expansion: "macro_rules!" } : null);
			return true;
		});

		const output = await runLsp({ action: "request", file, line: 2, query: "rust-analyzer/expandMacro" });
		expect(server.messages("rust-analyzer/expandMacro").map(message => message.params)).toEqual([
			{ textDocument: { uri: fileToUri(file) }, position: { line: 1, character: 4 } },
		]);
		expect(output).toContain("rust-analyzer/expandMacro");
		expect(output).toContain('"expansion"');
		expect(output).toContain("macro_rules!");

		const tool = new LspTool(makeLspSession(cwd));
		const args = { action: "request", file, query: "rust-analyzer/reloadWorkspace", payload: "null" };
		const validated = validateToolArguments(tool, { type: "toolCall", id: "null", name: "lsp", arguments: args });
		const nullResult = await tool.execute("null", lspSchema.assert(validated));
		expect(server.messages("rust-analyzer/reloadWorkspace")[0]).toHaveProperty("params", null);
		expect(nullResult.content).toEqual([{ type: "text", text: "test-rs ← rust-analyzer/reloadWorkspace:\nnull" }]);

		const command = { command: "_typescript.organizeImports", arguments: ["a.ts"] };
		await runLsp({ action: "request", query: "workspace/executeCommand", payload: JSON.stringify(command) });
		expect(server.messages("workspace/executeCommand").map(message => message.params)).toEqual([command]);
	});

	it("capabilities action dumps server capabilities", async () => {
		useServers({ "test-lsp": FAKE_TS });
		fakeServer({
			hoverProvider: true,
			executeCommandProvider: { commands: ["_typescript.organizeImports"] },
			experimental: { "rust-analyzer/expandMacro": true },
		});

		const output = await runLsp({ action: "capabilities" });
		for (const fragment of [
			"test-lsp:",
			"hoverProvider",
			"_typescript.organizeImports",
			"rust-analyzer/expandMacro",
		]) {
			expect(output).toContain(fragment);
		}
	});

	/**
	 * Full-sync fake server mirroring each open document's text into `overlays` (by URI); every other
	 * request is answered with `answer(message)`, so answers reflect what the server holds.
	 */
	function overlayServer(
		capabilities: Record<string, unknown>,
		overlays: Map<string, string>,
		answer: (message: RpcMessage) => unknown,
	): FakeLspServer {
		return fakeServer(capabilities, (message, server) => {
			const params = message.params as {
				textDocument: { uri: string; text?: string };
				contentChanges?: [{ text: string }];
			};
			if (message.method === "textDocument/didOpen")
				overlays.set(params.textDocument.uri, params.textDocument.text ?? "");
			else if (message.method === "textDocument/didChange")
				overlays.set(params.textDocument.uri, params.contentChanges?.[0].text ?? "");
			else if (message.id !== undefined && message.method !== "initialize" && message.method !== "shutdown") {
				server.reply(message, answer(message));
			} else return false;
			return true;
		});
	}

	it("synchronizes open document overlays after applying a rename workspace edit", async () => {
		const file = path.join(cwd, "main.go");
		await Bun.write(file, "package main\nfunc OldName() {}\n");
		const overlays = new Map<string, string>();
		const range = (start: number, end: number) => ({
			start: { line: 1, character: start },
			end: { line: 1, character: end },
		});
		overlayServer({ documentSymbolProvider: true, renameProvider: true }, overlays, message => {
			if (message.method === "textDocument/rename") {
				return { changes: { [fileToUri(file)]: [{ range: range(5, 12), newText: "NewName" }] } };
			}
			if (message.method !== "textDocument/documentSymbol") return null;
			const name = overlays.get(fileToUri(file))?.includes("NewName") ? "NewName" : "OldName";
			return [{ name, kind: 12, range: range(0, 17), selectionRange: range(5, 12) }];
		});
		useServers({ "fake-gopls": { ...FAKE_TS, fileTypes: [".go"], isLinter: true } });

		expect(await runLsp({ action: "symbols", file })).toContain("OldName");
		await runLsp({ action: "rename", file, line: 2, symbol: "OldName", new_name: "NewName" });
		expect(await Bun.file(file).text()).toContain("NewName");
		expect(await runLsp({ action: "symbols", file })).toContain("NewName");
	});

	it("reconciles an open document from disk before a semantic query after an external edit", async () => {
		const file = path.join(cwd, "target.py");
		const original = "def target():\n    return 1\ndef wrong():\n    return 2\nvalue = target()\n";
		await Bun.write(file, original);
		const overlays = new Map<string, string>();
		let referenced = "";
		const server = overlayServer({ referencesProvider: true }, overlays, message => {
			if (message.method !== "textDocument/references") return null;
			// The identifier at the queried position in the server's own document: a stale one yields `wrong`.
			const { position } = message.params as { position: { line: number; character: number } };
			const lineText = overlays.get(fileToUri(file))?.split("\n")[position.line] ?? "";
			referenced = /^\w+/.exec(lineText.slice(position.character))?.[0] ?? "";
			return [
				{ uri: fileToUri(file), range: { start: { line: 0, character: 4 }, end: { line: 0, character: 10 } } },
			];
		});
		useServers({ "fake-pyls": { ...FAKE_TS, fileTypes: [".py"], isLinter: true } });

		await runLsp({ action: "references", file, line: 1, symbol: "target" });
		expect(referenced).toBe("target");
		// External edit (not via OMP's tools): `target` moves to line 3, where the stale document has `wrong`.
		await Bun.write(file, `\n\n${original}`);
		await runLsp({ action: "references", file, line: 3, symbol: "target" });

		expect(server.messages("textDocument/didChange")).not.toHaveLength(0);
		expect(overlays.get(fileToUri(file))).toBe(`\n\n${original}`);
		expect(referenced).toBe("target");
	});

	it("syncs open consumers edited outside OMP before references and workspace symbols", async () => {
		const definition = path.join(cwd, "target.py");
		const consumerPath = path.join(cwd, "consumer.py");
		const other = path.join(cwd, "other.py");
		const consumer = "from target import target\nvalue = target()\n";
		await writeTree(cwd, {
			"target.py": "def target():\n    return 1\n",
			"consumer.py": consumer,
			"other.py": "x = 1\n",
		});
		const overlays = new Map<string, string>();
		/** Every `target()` call in the server's documents, at the line it holds them. */
		const occurrences = () =>
			[...overlays].flatMap(([uri, text]) =>
				text.split("\n").flatMap((lineText, line) => {
					const character = lineText.indexOf("target()");
					return character < 0
						? []
						: [{ uri, range: { start: { line, character }, end: { line, character: character + 6 } } }];
				}),
			);
		overlayServer({ referencesProvider: true, workspaceSymbolProvider: true }, overlays, message => {
			if (message.method === "textDocument/references") return occurrences();
			if (message.method === "workspace/symbol")
				return occurrences().map(location => ({ name: "target", kind: 12, location }));
			return null;
		});
		useServers({ "fake-pyls": { ...FAKE_TS, fileTypes: [".py"] } });
		const projectLoad = vi.spyOn(lspClient, "waitForProjectLoaded").mockResolvedValue(undefined);

		// Opens the consumer, then an unrelated file, then the definition file.
		await runLsp({ action: "references", file: consumerPath, line: 2, symbol: "target" });
		await runLsp({ action: "references", file: other, line: 1, symbol: "x" });
		await runLsp({ action: "references", file: definition, line: 1, symbol: "target" });

		// External edits (not through OMP's write/edit tools) move the consumer's call down.
		await Bun.write(consumerPath, `\n\n${consumer}`);
		const symbols = await runLsp({ action: "symbols", file: "*", query: "target" });
		expect(symbols).toContain("consumer.py:4");
		expect(symbols).not.toContain("consumer.py:2");

		// This one lands while the query waits for the project to load, and the
		// unrelated open file is no longer readable: the query still answers.
		await fsp.rm(other);
		await fsp.mkdir(other);
		projectLoad.mockImplementation(async () => {
			await Bun.write(consumerPath, `\n\n\n\n${consumer}`);
		});
		const references = await runLsp({ action: "references", file: definition, line: 1, symbol: "target" });
		expect(references).toContain("consumer.py:6");
		expect(references).not.toContain("consumer.py:4");
	});

	describe("files in another checkout", () => {
		const FOLDER_CHANGES = {
			workspace: {
				workspaceFolders: { supported: true, changeNotifications: true },
				fileOperations: FILE_OPERATIONS,
			},
		};
		const CONTENT_MODIFIED = { code: -32801, message: "content modified" };
		const PY_SOURCE = "def target():\n    return 1\nvalue = target()\n";
		let sessionRoot: string;
		let siblingRoot: string;
		let thirdRoot: string;

		const target = (root: string) => path.join(root, "src", "target.py");

		// Session checkout `main/` plus linked worktrees `feature/` and `third/`, each with `src/target.py`.
		beforeEach(async () => {
			sessionRoot = path.join(cwd, "main");
			await fsp.mkdir(path.join(sessionRoot, ".git"), { recursive: true });
			await Bun.write(target(sessionRoot), PY_SOURCE);
			[siblingRoot, thirdRoot] = await Promise.all(
				["feature", "third"].map(async name => {
					const root = path.join(cwd, name);
					await Bun.write(path.join(root, ".git"), `gitdir: ../main/.git/worktrees/${name}\n`);
					await Bun.write(target(root), PY_SOURCE);
					return fs.realpathSync(root);
				}),
			);
			await Bun.write(path.join(siblingRoot, "src", "other.py"), PY_SOURCE);
		});

		/** Fake server: `onMessage` handles what it returns true for; other requests get `null`. */
		function useServer(
			capabilities: Record<string, unknown> = FOLDER_CHANGES,
			onMessage: (message: RpcMessage, srv: FakeLspServer) => boolean = () => false,
			config: Partial<ServerConfig> = {},
		) {
			const serverConfig = { ...FAKE_TS, command: "fake-ra", fileTypes: ["py"], isLinter: true, ...config };
			useServers({ [serverConfig.command]: serverConfig });
			const server = fakeServer({ referencesProvider: true, ...capabilities }, (message, srv) => {
				if (onMessage(message, srv)) return true;
				if (message.id === undefined || !message.method || message.method === "initialize") return false;
				srv.reply(message, null);
				return true;
			});
			return { server, serverConfig };
		}

		async function serverClient(onMessage?: (message: RpcMessage, srv: FakeLspServer) => boolean) {
			const { server, serverConfig } = useServer(FOLDER_CHANGES, onMessage);
			return { server, client: await lspClient.getOrCreateClient(serverConfig, sessionRoot) };
		}

		const progress = (srv: FakeLspServer, token: string, kind: "begin" | "end") =>
			srv.send({ method: "$/progress", params: { token, value: { kind } } });

		function progressRun(srv: FakeLspServer, token: string) {
			progress(srv, token, "begin");
			progress(srv, token, "end");
		}

		/** A request round trip: the reader has handled every earlier server message once its reply is in. */
		const barrier = (client: LspClient) => lspClient.sendRequest(client, "test/barrier", {});

		const addFolder = (client: LspClient, root: string, signal?: AbortSignal) =>
			lspClient.ensureWorkspaceFolder(client, target(root), signal);

		function watchLoad(client: LspClient) {
			const load = { loaded: false, done: Promise.resolve() };
			load.done = lspClient.waitForProjectLoaded(client).then(() => {
				load.loaded = true;
			});
			return load;
		}

		const folder = (dir: string) => ({ uri: fileToUri(dir), name: path.basename(dir) });
		const folderAdd = (...dirs: string[]) => ({ event: { added: dirs.map(folder), removed: [] } });
		const folderAdds = (server: FakeLspServer) =>
			server.messages("workspace/didChangeWorkspaceFolders").map(message => message.params);
		const methods = (server: FakeLspServer) => server.received.map(message => message.method);

		const references = (file: string, root = sessionRoot) =>
			runLsp({ action: "references", file, line: 1, symbol: "target" }, root);

		function interceptWrites(client: LspClient, intercept: (text: string) => Promise<number> | undefined) {
			const stdin = client.proc.stdin;
			const write = stdin.write.bind(stdin);
			vi.spyOn(stdin, "write").mockImplementation(
				(chunk: string | Uint8Array) =>
					intercept(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")) ?? write(chunk),
			);
		}

		it("initializes the other checkout independently before opening its file", async () => {
			const { server } = useServer();
			const siblingFile = target(siblingRoot);

			await references(target(sessionRoot));
			expect(folderAdds(server)).toEqual([]);

			await references(siblingFile);
			await references(path.join(siblingRoot, "src", "other.py"));
			expect(server.spawnCount).toBe(2);
			const siblingPeer = server.peers[1]!;
			expect(folderAdds(server)).toEqual([]);
			expect(folderAdds(siblingPeer)).toEqual([]);
			expect((await siblingPeer.waitFor("initialize")).params).toMatchObject({
				rootUri: fileToUri(siblingRoot),
				workspaceFolders: [folder(siblingRoot)],
			});
			const siblingOpen = siblingPeer.received.findIndex(
				message =>
					message.method === "textDocument/didOpen" &&
					JSON.stringify(message.params).includes(fileToUri(siblingFile)),
			);
			expect(methods(siblingPeer).indexOf("initialize")).toBeLessThan(siblingOpen);

			server.send({ id: 9002, method: "workspace/workspaceFolders" });
			expect((await server.waitForReply(9002)).result).toEqual([folder(sessionRoot)]);
			siblingPeer.send({ id: 9002, method: "workspace/workspaceFolders" });
			expect((await siblingPeer.waitForReply(9002)).result).toEqual([folder(siblingRoot)]);

			await lspClient.notifyWorkspaceWatchedFiles(sessionRoot, [
				{ filePath: siblingFile, type: FileChangeType.Changed },
			]);
			expect((await siblingPeer.waitFor("workspace/didChangeWatchedFiles")).params).toEqual({
				changes: [{ uri: fileToUri(siblingFile), type: FileChangeType.Changed }],
			});
			expect(server.messages("workspace/didChangeWatchedFiles")).toEqual([]);
		});

		it("initializes the target checkout even without workspace-folder change support", async () => {
			const { server } = useServer({});
			await references(target(siblingRoot));

			expect(server.spawnCount).toBe(1);
			expect(folderAdds(server)).toEqual([]);
			expect((await server.waitFor("initialize")).params).toMatchObject({ rootUri: fileToUri(siblingRoot) });
		});

		it("keeps workspace symbols and status scoped to this tool's requested checkout roots", async () => {
			const { serverConfig } = useServer({ ...FOLDER_CHANGES, workspaceSymbolProvider: true }, (message, srv) => {
				if (message.method === "initialized") {
					progressRun(srv, "load");
					return true;
				}
				if (message.method !== "workspace/symbol") return false;
				const { rootUri } = srv.messages("initialize")[0]!.params as { rootUri: string };
				const root = uriToFile(rootUri);
				srv.reply(message, [
					{
						name: `Target${path.basename(root)}`,
						kind: 12,
						location: { uri: fileToUri(target(root)), range: diag("").range },
					},
				]);
				return true;
			});
			const tool = new LspTool(makeLspSession(sessionRoot));
			for (const root of [sessionRoot, siblingRoot]) {
				await tool.execute("activate-checkout", {
					action: "references",
					file: target(root),
					line: 1,
					symbol: "target",
				});
			}
			await lspClient.getOrCreateClient(serverConfig, thirdRoot);
			const symbols = textResult(
				await tool.execute("owned-symbols", { action: "symbols", file: "*", query: "Target" }),
			);
			expect(symbols).toContain("Targetmain");
			expect(symbols).toContain("Targetfeature");
			expect(symbols).not.toContain("Targetthird");
			const status = textResult(await tool.execute("owned-status", { action: "status" }));
			expect(status).toContain("feature");
			expect(status).not.toContain("third");
		});

		it("watches the files a watchFiles server registers and reports changes made outside omp", async () => {
			const { server } = useServer({}, undefined, { watchFiles: true });
			await references(target(sessionRoot));
			expect((await server.waitFor("initialize")).params).toMatchObject({
				capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } },
			});
			const watchers = [{ globPattern: { baseUri: fileToUri(sessionRoot), pattern: "**/*.py" } }];
			const registration = { id: "py", method: "workspace/didChangeWatchedFiles", registerOptions: { watchers } };
			server.send({ id: 9101, method: "client/registerCapability", params: { registrations: [registration] } });
			await server.waitForReply(9101);
			const watchedChange = (file: string, timeoutMs: number) =>
				server.waitFor(
					message =>
						message.method === "workspace/didChangeWatchedFiles" &&
						JSON.stringify(message.params).includes(fileToUri(file)),
					timeoutMs,
				);

			// Registration can be acknowledged before the OS watcher is live.
			const probe = path.join(sessionRoot, "src", "probe.py");
			const deadline = Date.now() + 5_000;
			for (let attempt = 0; ; attempt++) {
				await Bun.write(probe, `value = ${attempt}\n`);
				if (await watchedChange(probe, 300).catch(() => undefined)) break;
				if (Date.now() > deadline) throw new Error("the watch never reported a probe file");
			}

			// Written behind the client's back, as a shell command or another editor would.
			const created = path.join(sessionRoot, "src", "created.py");
			await Bun.write(created, "value = 2\n");
			// A late probe event may share the batch with the new file.
			expect((await watchedChange(created, 5_000)).params).toEqual({
				changes: expect.arrayContaining([{ uri: fileToUri(created), type: FileChangeType.Created }]),
			});
		});

		it.each([
			{ name: "retries it once the index ends", skew: 0, outcome: { contents: "ok" }, hovers: 2 },
			// The first attempt has used up the whole default 30 s by the time it is cancelled.
			{ name: "gives up when out of time", skew: 30_001, outcome: expect.stringContaining("-32801"), hovers: 1 },
		])("on ContentModified while indexing an added checkout, $name", async ({ skew, outcome, hovers }) => {
			const realNow = Date.now.bind(Date);
			let shift = 0;
			vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
			let calls = 0;
			const { client } = await serverClient((message, srv) => {
				if (message.method !== "textDocument/hover") return false;
				if (++calls > 1) {
					srv.reply(message, { contents: "ok" });
					return true;
				}
				shift = skew;
				srv.send({ id: message.id, error: CONTENT_MODIFIED });
				progressRun(srv, "index");
				return true;
			});
			await addFolder(client, siblingRoot);

			expect(await lspClient.sendRequest(client, "textDocument/hover", {}).catch(String)).toEqual(outcome);
			expect(calls).toBe(hovers);
		});

		it("adds worktrees and checkouts nested in or around the session's, never one holding home", async () => {
			const repo = path.join(cwd, "repo");
			const worktree = path.join(repo, ".worktrees", "feature");
			const vendored = path.join(worktree, "vendor", "lib");
			const home = path.join(cwd, "home");
			const notes = path.join(home, "notes");
			await fsp.mkdir(path.join(repo, ".git"), { recursive: true });
			await Bun.write(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/feature\n");
			await fsp.mkdir(path.join(vendored, ".git"), { recursive: true });
			await fsp.mkdir(path.join(home, ".git"), { recursive: true });
			for (const dir of [repo, worktree, vendored, notes]) await Bun.write(target(dir), PY_SOURCE);
			vi.spyOn(os, "homedir").mockReturnValue(home);
			const { server, serverConfig } = useServer();
			const client = await lspClient.getOrCreateClient(serverConfig, worktree);

			for (const dir of [worktree, repo, notes, vendored]) await lspClient.ensureFileOpen(client, target(dir));

			expect(folderAdds(server)).toEqual([folderAdd(fs.realpathSync(repo)), folderAdd(fs.realpathSync(vendored))]);
			expect(server.spawnCount).toBe(1);
		});

		it("re-checks rust-analyzer's workspace status after adding a checkout", async () => {
			for (const root of [sessionRoot, siblingRoot]) {
				await Bun.write(path.join(root, "Cargo.toml"), '[package]\nname = "x"\nversion = "0.1.0"\n');
				await Bun.write(path.join(root, "src", "lib.rs"), "pub fn target() {}\npub fn caller() { target() }\n");
			}
			const { server, serverConfig } = useServer(
				FOLDER_CHANGES,
				(message, srv) => {
					if (message.method === "initialized" || message.method === "workspace/didChangeWorkspaceFolders") {
						progressRun(srv, "load");
					} else if (message.method === "rust-analyzer/analyzerStatus") {
						srv.reply(message, "Workspaces: 1");
					} else {
						return false;
					}
					return true;
				},
				{
					command: "rust-analyzer",
					fileTypes: ["rs"],
					isLinter: false,
					workspaceReadyTimings: { settleMs: 0, pollMs: 1, timeoutMs: 1_000, statusRequestTimeoutMs: 500 },
				},
			);

			const client = await lspClient.getOrCreateClient(serverConfig, sessionRoot);
			for (const root of [sessionRoot, siblingRoot]) {
				await lspClient.ensureFileOpen(client, path.join(root, "src", "lib.rs"));
				await lspClient.waitForProjectLoaded(client);
			}

			const add = methods(server).indexOf("workspace/didChangeWorkspaceFolders");
			expect(add).toBeGreaterThan(-1);
			expect(methods(server).lastIndexOf("rust-analyzer/analyzerStatus")).toBeGreaterThan(add);
		});

		it("keeps a load wait begun before two adds pending until each added checkout's own progress ends", async () => {
			const { server, client } = await serverClient();
			progress(server, "startup", "begin");
			await barrier(client);
			const load = watchLoad(client);
			await addFolder(client, siblingRoot);
			await addFolder(client, thirdRoot);

			// Progress running before the adds ends before the folders' own begin.
			progress(server, "startup", "end");
			await barrier(client);
			expect(load.loaded).toBe(false);
			progressRun(server, "feature");
			await barrier(client);
			expect(load.loaded).toBe(false);

			progressRun(server, "third");
			// Replacing the wait instead would leave this caller on the 15 s fallback timer.
			await load.done;
		});

		it("initializes the target checkout before diagnostics waits for its project load", async () => {
			const events: string[] = [];
			const { server } = useServer(
				{ ...FOLDER_CHANGES, diagnosticProvider: true },
				(message, srv) => {
					if (message.method === "initialized") {
						events.push("initialized");
						progress(srv, "index", "begin");
					} else if (message.method === "textDocument/didOpen") {
						events.push("indexed");
						progress(srv, "index", "end");
					} else if (message.method === "textDocument/diagnostic") {
						events.push("pull");
						srv.reply(message, { kind: "full", items: [] });
					} else {
						return false;
					}
					return true;
				},
				{ isLinter: false },
			);

			await runLsp({ action: "diagnostics", file: target(siblingRoot) }, sessionRoot);

			expect((await server.waitFor("initialize")).params).toMatchObject({ rootUri: fileToUri(siblingRoot) });
			expect(events).toEqual(["initialized", "indexed", "pull"]);
		});

		it("adds a rename's destination checkout to the source-root client before asking about it", async () => {
			const { server } = useServer();
			const moved = path.join(thirdRoot, "src", "moved.py");

			await runLsp({ action: "rename_file", file: target(siblingRoot), new_name: moved, apply: false }, sessionRoot);

			expect((await server.waitFor("initialize")).params).toMatchObject({ rootUri: fileToUri(siblingRoot) });
			expect(folderAdds(server)).toEqual([folderAdd(thirdRoot)]);
			expect(methods(server).indexOf("workspace/didChangeWorkspaceFolders")).toBeLessThan(
				methods(server).indexOf("workspace/willRenameFiles"),
			);
		});

		it("aborts an applied rename whose checkout could not be added to a renaming server", async () => {
			const { server, client } = await serverClient((message, srv) => {
				if (message.method !== "workspace/willRenameFiles") return false;
				srv.reply(message, { changes: {} });
				return true;
			});
			interceptWrites(client, text => {
				if (text.includes("workspace/didChangeWorkspaceFolders")) throw new Error("EPIPE");
			});
			const source = target(sessionRoot);
			const dest = path.join(siblingRoot, "src", "moved.py");

			const text = await runLsp({ action: "rename_file", file: source, new_name: dest }, sessionRoot);

			expect(text).toContain("aborted rename");
			expect(text).toContain("EPIPE");
			expect(server.messages("workspace/willRenameFiles")).not.toHaveLength(0);
			expect(fs.existsSync(source)).toBe(true);
			expect(fs.existsSync(dest)).toBe(false);
		});

		it("refuses a supporting rename server that cannot load the destination checkout", async () => {
			useServer({ workspace: { fileOperations: FILE_OPERATIONS } });
			const source = target(sessionRoot);
			const dest = path.join(siblingRoot, "src", "moved.py");
			const result = await runLsp({ action: "rename_file", file: source, new_name: dest }, sessionRoot);
			expect(result).toContain("aborted rename");
			expect(result).toContain("does not support workspace-folder changes");
			expect(fs.existsSync(source)).toBe(true);
			expect(fs.existsSync(dest)).toBe(false);
		});

		it("retries ContentModified within the request's timeout and never re-runs a command", async () => {
			let commands = 0;
			const { client } = await serverClient((message, srv) => {
				if (message.method === "workspace/executeCommand") commands++;
				else if (message.method !== "textDocument/hover") return false;
				srv.send({ id: message.id, error: CONTENT_MODIFIED });
				return true;
			});
			// The added checkout's load never reports an end.
			await addFolder(client, siblingRoot);

			const started = Date.now();
			const hover = lspClient.sendRequest(client, "textDocument/hover", {}, undefined, 300);
			expect(String(await rejectionOf(hover))).toContain("-32801");
			expect(Date.now() - started).toBeLessThan(1_500);

			const command = lspClient.sendRequest(client, "workspace/executeCommand", { command: "x" }, undefined, 1_000);
			expect(String(await rejectionOf(command))).toContain("-32801");
			expect(commands).toBe(1);
		});

		it("adds nothing for a caller aborted before delivery; a later abort does not cancel a concurrent add", async () => {
			const { server, client } = await serverClient();
			const signal = AbortSignal.abort();
			const early = lspClient.ensureWorkspaceFolders(client, [target(siblingRoot), target(thirdRoot)], signal);
			expect(await rejectionOf(early)).toBeInstanceOf(Error);
			await barrier(client);
			expect(folderAdds(server)).toEqual([]);

			const aborted = new AbortController();
			const first = rejectionOf(addFolder(client, siblingRoot, aborted.signal));
			aborted.abort();
			await lspClient.ensureWorkspaceFolder(client, path.join(siblingRoot, "src", "other.py"));
			await first;
			expect(folderAdds(server)).toEqual([folderAdd(siblingRoot)]);
		});

		it("does not hold the next add's load for an add whose load ended on the fallback timer", async () => {
			const { server, client } = await serverClient();
			progressRun(server, "startup");
			await barrier(client);
			vi.useFakeTimers();
			try {
				// No progress ever comes for this checkout; the 15 s fallback ends its load.
				await addFolder(client, siblingRoot);
				vi.advanceTimersByTime(15_000);
				await lspClient.waitForProjectLoaded(client);
			} finally {
				vi.useRealTimers();
			}

			await addFolder(client, thirdRoot);
			progressRun(server, "third");
			await lspClient.waitForProjectLoaded(client);
		});

		it("ends the load of a server that never reports progress shortly after its first open", async () => {
			// pyright, ty, ruff, and typescript-language-server never send `$/progress`. The silent window starts at
			// the first open, not `initialized`: a server that starts loading only once a file opens is not loaded yet.
			const { client } = await serverClient();
			const load = watchLoad(client);
			// Real delay: the fake server and the client's init/IO timers share the clock, so fake timers can't prove it.
			await Bun.sleep(2_500);
			expect(load.loaded).toBe(false);

			await lspClient.ensureFileOpen(client, target(sessionRoot));
			const opened = Date.now();
			await lspClient.waitForProjectLoaded(client);
			expect(Date.now() - opened).toBeLessThan(5_000);
		});

		it("undoes the project-load wait of an add whose notification never reached the server", async () => {
			const { server, client } = await serverClient();
			progressRun(server, "load");
			await lspClient.waitForProjectLoaded(client);
			vi.spyOn(client.proc.stdin, "write").mockImplementationOnce(() => {
				throw new Error("EPIPE");
			});

			expect(String(await rejectionOf(addFolder(client, siblingRoot)))).toContain("EPIPE");

			// A load that never started must not hold the session's next query for 15 s.
			await lspClient.waitForProjectLoaded(client);
			expect(folderAdds(server)).toEqual([]);
		});

		it("keeps the load of a delivered add pending when an overlapping add's write fails", async () => {
			const { server, client } = await serverClient();
			progressRun(server, "load");
			await lspClient.waitForProjectLoaded(client);
			// The sibling's notification is written first and fails only once the third checkout's add is requested.
			const siblingWritten = Promise.withResolvers<void>();
			const failSibling = Promise.withResolvers<void>();
			interceptWrites(client, text => {
				if (!text.includes(fileToUri(siblingRoot))) return;
				siblingWritten.resolve();
				return failSibling.promise.then(() => {
					throw new Error("EPIPE");
				});
			});
			// A checkout lookup ends by resolving the home directory; the second one is the third checkout's.
			// Everything that follows it in the same turn (the add being requested) has run by the next macrotask.
			const home = path.join(cwd, "home");
			await fsp.mkdir(home);
			vi.spyOn(os, "homedir").mockReturnValue(home);
			const thirdFound = Promise.withResolvers<void>();
			let homeLookups = 0;
			const realpath = fs.promises.realpath;
			vi.spyOn(fs.promises, "realpath").mockImplementation((async (target: string) => {
				const resolved = await realpath(target);
				if (target === home && ++homeLookups === 2) setImmediate(thirdFound.resolve);
				return resolved;
			}) as typeof fs.promises.realpath);

			const failed = rejectionOf(addFolder(client, siblingRoot));
			await siblingWritten.promise;
			const delivered = addFolder(client, thirdRoot);
			await thirdFound.promise;
			failSibling.resolve();
			expect(String(await failed)).toContain("EPIPE");
			await delivered;
			const load = watchLoad(client);
			await barrier(client);
			expect(load.loaded).toBe(false);

			progressRun(server, "third");
			await load.done;
		});
	});

	it("skips disk reconciliation while an OMP write holds the overlay ahead of disk", async () => {
		const server = fakeServer();
		const client = await startClient();
		const filePath = await openDocument(client, "target.ts");

		// An in-flight OMP write has synced the new text to the server, but disk still holds the old bytes.
		lspClient.beginPendingDiskWrite(filePath);
		await Bun.write(filePath, "export const value = 2;\n");
		expect(await lspClient.reconcileFileFromDisk(client, filePath)).toBe(false);

		// Once the write commits and clears the mark, the next reconcile syncs.
		lspClient.endPendingDiskWrite(filePath);
		expect(await lspClient.reconcileFileFromDisk(client, filePath)).toBe(true);
		await server.waitFor("textDocument/didChange");
		expect(server.messages("textDocument/didChange")).toHaveLength(1);
	});

	it("waits for reconciled diagnostics before building the code-action context", async () => {
		const filePath = path.join(cwd, "target.ts");
		await Bun.write(filePath, "export const a = 1;\n");
		useServers({ fake: { ...FAKE_TS, isLinter: true } });
		// Pull-model diagnostics: only waitForDiagnostics issues the pull, so an unguarded read of the
		// (reconcile-cleared) diagnostics map would see nothing.
		const server = fakeServer({ codeActionProvider: true, diagnosticProvider: true }, (message, srv) => {
			if (message.method === "textDocument/diagnostic") srv.reply(message, { kind: "full", items: [diag("stale")] });
			else if (message.method === "textDocument/codeAction") srv.reply(message, [{ title: "Fix" }]);
			else return false;
			return true;
		});
		await runLsp({ action: "code_actions", file: filePath, line: 1 });

		// External edit: the next query reconciles the document from disk.
		await Bun.write(filePath, "export const a = 1;\nexport const b = 2;\n");
		await runLsp({ action: "code_actions", file: filePath, line: 1 });

		expect(server.messages("textDocument/didChange").at(-1)?.params).toMatchObject({
			textDocument: { version: 2 },
			contentChanges: [{ text: "export const a = 1;\nexport const b = 2;\n" }],
		});
		expect(server.messages("textDocument/codeAction").at(-1)?.params).toMatchObject({
			context: { diagnostics: [{ message: "stale" }] },
		});
	});

	// LSP §3.16.2: documentChanges run in declared order, so text edits queued before a rename land first.
	it.each([
		{
			name: "a descendant of a renamed folder",
			files: [["src/a.ts", "export const a = 1;\n"]],
			edit: { file: "src/a.ts", end: 14, newText: "renamed" },
			rename: { from: "src", to: "src2", overwrite: false },
			result: ["src2/a.ts", "export const renamed = 1;\n"],
		},
		{
			name: "the file a rename replaces",
			files: [
				["old.ts", "export const moved = 1;\n"],
				["new.ts", "export const target = 2;\n"],
			],
			edit: { file: "new.ts", end: 19, newText: "before" },
			rename: { from: "old.ts", to: "new.ts", overwrite: true },
			result: ["new.ts", "export const moved = 1;\n"],
		},
	])("flushes pending edits to $name before the rename", async ({ files, edit, rename, result }) => {
		const { from, to, overwrite } = rename;
		for (const [name, text] of files) await Bun.write(path.join(cwd, name), text);
		const uri = (name: string) => fileToUri(path.join(cwd, name));
		const range = { start: { line: 0, character: 13 }, end: { line: 0, character: edit.end } };

		const { applied } = await applyWorkspaceEdit(
			{
				documentChanges: [
					{ textDocument: { uri: uri(edit.file), version: null }, edits: [{ range, newText: edit.newText }] },
					{ kind: "rename", oldUri: uri(from), newUri: uri(to), options: { overwrite } },
				],
			},
			cwd,
		);

		expect(applied).toHaveLength(2);
		expect(applied[0]).toContain("Applied 1 edit(s)");
		expect(applied[0]).toContain(edit.file);
		expect(applied[1]).toContain("Renamed");
		expect(applied[1]).toContain(to);
		expect(fs.existsSync(path.join(cwd, from))).toBe(false);
		expect(fs.readFileSync(path.join(cwd, result[0]), "utf8")).toBe(result[1]);
	});

	/** A single-line text edit replacing columns `start..end` of `line`. */
	function textEdit(start: number, end: number, newText: string, line = 0) {
		return { range: { start: { line, character: start }, end: { line, character: end } }, newText };
	}

	/** Make `fs.promises[syscall]` fail with EACCES for `target`, with a tab and the absolute path in the message. */
	function denyAccess(syscall: "stat" | "lstat", target: string): void {
		const real = fs.promises[syscall];
		vi.spyOn(fs.promises, syscall).mockImplementation((async (file: fs.PathLike) => {
			if (file !== target) return await real(file);
			throw Object.assign(new Error(`permission denied: ${target}\tsecret`), {
				code: "EACCES",
				path: target,
				syscall,
			});
		}) as typeof fs.promises.stat);
	}

	it.each([
		["dedupes byte-identical non-empty edits", "abc", ["X", "X"], 1, 2, "aXc"],
		["keeps byte-identical zero-width inserts (not idempotent)", "abc", ["X", "X"], 1, 1, "aXXbc"],
		// LSP spec: equal-position inserts land in array order (import + reference insertions rely on this).
		["applies equal-position inserts in array order", "abc", ["X", "Y"], 1, 1, "aXYbc"],
	] as const)("applyTextEditsToString %s", (_, text, newTexts, start, end, expected) => {
		const edits = newTexts.map(newText => textEdit(start, end, newText));
		expect(applyTextEditsToString(text, edits)).toBe(expected);
	});

	it("rejects unexpected snippet text edits without writing their syntax", () => {
		expect(() =>
			applyTextEditsToString("struct S;", [{ ...textEdit(0, 0, "#[derive($0)] "), insertTextFormat: 2 }]),
		).toThrow("snippet-formatted LSP edits are unsupported");
	});

	it("validates every file's edits before writing any workspace-edit file", async () => {
		const okPath = path.join(cwd, "ok.ts");
		const badPath = path.join(cwd, "bad.ts");
		await Bun.write(okPath, "export const ok = 1;\n");
		await Bun.write(badPath, "export const bad = 2;\n");

		const edit: WorkspaceEdit = {
			changes: {
				[fileToUri(okPath)]: [textEdit(13, 15, "changed")],
				[fileToUri(badPath)]: [textEdit(0, 10, "x"), textEdit(5, 12, "y")],
			},
		};
		await expect(applyWorkspaceEdit(edit, cwd)).rejects.toThrow(/overlapping LSP edits/);
		expect(fs.readFileSync(okPath, "utf8")).toBe("export const ok = 1;\n");
	});

	it("round-trips file URIs containing percent and hash characters", () => {
		const tricky = path.resolve(os.tmpdir(), "omp uri", "100% #1.ts");
		const uri = fileToUri(tricky);
		// Percent-encoded so the server cannot misparse a fragment or escape.
		expect(uri).not.toContain("#");
		expect(uri).not.toContain(" ");
		expect(uriToFile(uri)).toBe(tricky);
		// Lax servers sending unencoded paths are tolerated.
		const plain = path.resolve(os.tmpdir(), "omp uri", "plain.ts");
		expect(uriToFile(fileToUri(plain).replaceAll("%20", " "))).toBe(plain);
	});

	it("resolves $-prefixed identifiers past compound matches", async () => {
		// `$store` must match the standalone occurrence (col 16), not the substring inside `bar$store` (col 7).
		const filePath = path.join(cwd, "store.ts");
		await Bun.write(filePath, "let bar$store = $store + 1;\n");
		expect(await resolveSymbolColumn(filePath, 1, "$store")).toBe(16);
		expect(await resolveSymbolColumn(filePath, 1, "bar$store")).toBe(4);
	});

	it("applies a create op followed by a text edit for the same URI in declared order", async () => {
		// "Extract to new file" emits [CreateFile, TextDocumentEdit] for one URI; flushing edits first hit ENOENT.
		const filePath = path.join(cwd, "extracted.ts");
		const uri = fileToUri(filePath);
		const { applied } = await applyWorkspaceEdit(
			{
				documentChanges: [
					{ kind: "create", uri },
					{ textDocument: { uri, version: null }, edits: [textEdit(0, 0, "export const extracted = 42;\n")] },
				],
			},
			cwd,
		);

		expect(fs.readFileSync(filePath, "utf8")).toBe("export const extracted = 42;\n");
		expect(applied).toEqual(["Created extracted.ts", "Applied 1 edit(s) to extracted.ts"]);
	});

	type FileChange = CreateFile | RenameFile | DeleteFile;
	type OptionCase = [string, (uri: (name: string) => string) => FileChange, Record<string, string | null>, Outcome];
	type Outcome = "skipped" | "applied" | "rejects";
	it.each<OptionCase>([
		[
			"CreateFile ignoreIfExists",
			uri => ({ kind: "create", uri: uri("new.ts"), options: { ignoreIfExists: true } }),
			{ "new.ts": "TARGET" },
			"skipped",
		],
		[
			"CreateFile overwrite over ignoreIfExists",
			uri => ({ kind: "create", uri: uri("new.ts"), options: { overwrite: true, ignoreIfExists: true } }),
			{ "new.ts": "" },
			"applied",
		],
		[
			"RenameFile ignoreIfExists",
			uri => ({ kind: "rename", oldUri: uri("old.ts"), newUri: uri("new.ts"), options: { ignoreIfExists: true } }),
			{ "old.ts": "SOURCE", "new.ts": "TARGET" },
			"skipped",
		],
		[
			"RenameFile overwrite over ignoreIfExists",
			uri => ({
				kind: "rename",
				oldUri: uri("old.ts"),
				newUri: uri("new.ts"),
				options: { overwrite: true, ignoreIfExists: true },
			}),
			{ "old.ts": null, "new.ts": "SOURCE" },
			"applied",
		],
		[
			"DeleteFile non-recursive",
			uri => ({ kind: "delete", uri: uri("dir"), options: { recursive: false } }),
			{ "dir/child.ts": "KEEP" },
			"rejects",
		],
		[
			"DeleteFile recursive",
			uri => ({ kind: "delete", uri: uri("dir"), options: { recursive: true } }),
			{ dir: null },
			"applied",
		],
		[
			"DeleteFile ignoreIfNotExists",
			uri => ({ kind: "delete", uri: uri("missing"), options: { ignoreIfNotExists: true } }),
			{},
			"skipped",
		],
	])("honors %s", async (_, change, after, outcome) => {
		await Bun.write(path.join(cwd, "old.ts"), "SOURCE");
		await Bun.write(path.join(cwd, "new.ts"), "TARGET");
		await Bun.write(path.join(cwd, "dir", "child.ts"), "KEEP");
		const edit = { documentChanges: [change(name => fileToUri(path.join(cwd, name)))] };

		if (outcome === "rejects") {
			await expect(applyWorkspaceEdit(edit, cwd)).rejects.toThrow();
		} else {
			const result = await applyWorkspaceEdit(edit, cwd);
			if (outcome === "skipped") expect(result).toMatchObject({ applied: [], executed: [] });
		}
		for (const name in after) {
			const filePath = path.join(cwd, name);
			const content = after[name];
			if (content === null) expect(fs.existsSync(filePath)).toBe(false);
			else expect(fs.readFileSync(filePath, "utf8")).toBe(content);
		}
	});

	it("keeps overlays open when ignoreIfExists skips a rename", async () => {
		// A skipped rename mutates nothing, so reconciliation must not close the old URI or announce file events.
		const server = fakeServer();
		const client = await startClient();
		const oldPath = await openDocument(client, "old.ts");
		const newPath = path.join(cwd, "new.ts");
		await Bun.write(newPath, "TARGET");

		const rename: RenameFile = {
			kind: "rename",
			oldUri: fileToUri(oldPath),
			newUri: fileToUri(newPath),
			options: { overwrite: false, ignoreIfExists: true },
		};
		expect(await lspClient.applyWorkspaceEditWithLsp({ documentChanges: [rename] }, cwd)).toEqual([]);
		expect(fs.existsSync(oldPath)).toBe(true);
		expect(fs.readFileSync(newPath, "utf8")).toBe("TARGET");
		expect(client.openFiles.has(fileToUri(oldPath))).toBe(true);
		expect(server.messages("textDocument/didClose")).toEqual([]);
		expect(server.messages("workspace/didChangeWatchedFiles")).toEqual([]);
	});

	it("closes an open document when a harness delete announces it (#16880)", async () => {
		// The Edit tool's delete only sends didChangeWatchedFiles; servers treat open documents as
		// authoritative, so without didClose the deleted file kept appearing in references and renames.
		const server = fakeServer();
		const client = await startClient();
		const consumer = await openDocument(client, "consumer.ts");
		const kept = await openDocument(client, "kept.ts");

		await fsp.unlink(consumer);
		await lspClient.notifyWorkspaceWatchedFiles(cwd, [{ filePath: consumer, type: FileChangeType.Deleted }]);

		expect(server.messages("textDocument/didClose").map(message => message.params)).toEqual([
			{ textDocument: { uri: fileToUri(consumer) } },
		]);
		expect(client.openFiles.has(fileToUri(consumer))).toBe(false);
		expect(client.openFiles.has(fileToUri(kept))).toBe(true);
	});

	it("reconciles the executed prefix when a workspace edit fails partway", async () => {
		// The edit inside `src/` is flushed before the non-recursive delete of `src/` throws; the error
		// propagates, but the already-written file's overlay must be refreshed, not left stale.
		const server = fakeServer();
		const client = await startClient();
		const filePath = await openDocument(client, "src/a.ts");
		const srcDir = path.dirname(filePath);
		const uri = fileToUri(filePath);
		const edit: WorkspaceEdit = {
			documentChanges: [
				{ textDocument: { uri, version: null }, edits: [textEdit(13, 18, "v2")] },
				{ kind: "delete", uri: fileToUri(srcDir), options: { recursive: false } },
			],
		};
		await expect(lspClient.applyWorkspaceEditWithLsp(edit, cwd)).rejects.toThrow();

		const committed = 'export const v2 = "src/a.ts";\n';
		expect(fs.readFileSync(filePath, "utf8")).toBe(committed);
		expect(fs.existsSync(srcDir)).toBe(true);
		expect((await server.waitFor("textDocument/didChange")).params).toMatchObject({
			textDocument: { uri },
			contentChanges: [{ text: committed }],
		});
	});

	it("does not delete the source when a rename target resolves to the same file", async () => {
		// Case-only renames on case-insensitive filesystems give distinct paths for one inode; a symlinked
		// parent reproduces that anywhere. The overwrite branch must not remove the "destination".
		const filePath = path.join(cwd, "dir", "f.ts");
		await Bun.write(filePath, "SOURCE");
		fs.symlinkSync(path.join(cwd, "dir"), path.join(cwd, "dirlink"));

		const rename: RenameFile = {
			kind: "rename",
			oldUri: fileToUri(filePath),
			newUri: fileToUri(path.join(cwd, "dirlink", "f.ts")),
			options: { overwrite: true },
		};
		await applyWorkspaceEdit({ documentChanges: [rename] }, cwd);
		expect(fs.readFileSync(filePath, "utf8")).toBe("SOURCE");
	});

	it("restores an overwritten rename target when the final rename fails", async () => {
		const oldPath = path.join(cwd, "old.ts");
		const newPath = path.join(cwd, "new.ts");
		await Bun.write(oldPath, "SOURCE");
		await Bun.write(newPath, "TARGET");
		const realRename = fsp.rename;
		// Fail only the source→destination move; displacing and restoring the destination still go through.
		vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			if (from === oldPath)
				throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
			return realRename(from, to);
		});

		const rename: RenameFile = {
			kind: "rename",
			oldUri: fileToUri(oldPath),
			newUri: fileToUri(newPath),
			options: { overwrite: true },
		};
		const executed: ExecutedWorkspaceChange[] = [];
		await expect(
			applyWorkspaceEdit({ documentChanges: [rename] }, cwd, change => executed.push(change)),
		).rejects.toThrow("EXDEV");

		expect(fs.readFileSync(oldPath, "utf8")).toBe("SOURCE");
		expect(fs.readFileSync(newPath, "utf8")).toBe("TARGET");
		expect(fs.readdirSync(cwd).sort()).toEqual(["new.ts", "old.ts"]);
		expect(executed).toEqual([]);
	});

	it("sendRequest uses the signal as the deadline when no explicit timeout is set", async () => {
		fakeServer();
		const client = await startClient();
		const controller = new AbortController();
		const reason = new Error("caller deadline");
		const request = lspClient.sendRequest(client, "test/method", {}, controller.signal);
		controller.abort(reason);
		// The exact caller reason proves the signal owned the deadline, not the 30s fallback.
		await expect(request).rejects.toBe(reason);
	});

	it("rename_file skips the LSP loop when no configured server handles the file extension", async () => {
		const sourceFile = path.join(cwd, "notes.md");
		const destFile = path.join(cwd, "renamed.md");
		await Bun.write(sourceFile, "# heading\n");
		useServers({ "test-ts": FAKE_TS });
		const spies = [
			vi.spyOn(lspClient, "sendRequest"),
			vi.spyOn(lspClient, "sendNotification"),
			vi.spyOn(lspClient, "getOrCreateClient"),
		];

		expect(await runLsp({ action: "rename_file", file: sourceFile, new_name: destFile, timeout: 5 })).toContain(
			"Renamed",
		);
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
		expect(fs.existsSync(sourceFile)).toBe(false);
		expect(fs.existsSync(destFile)).toBe(true);
	});

	it.each([
		["source", "lstat", "old.ts", "cannot read source path old.ts: EACCES during lstat"],
		// A failed destination probe never proved the path free; treating it as absent could overwrite it.
		["destination", "lstat", "new.ts", "cannot read destination path new.ts: EACCES during lstat"],
	] as const)("rename_file reports an unreadable %s as a read failure", async (_, syscall, denied, message) => {
		const sourceFile = path.join(cwd, "old.ts");
		const destFile = path.join(cwd, "new.ts");
		await Bun.write(sourceFile, "export const a = 1;\n");
		denyAccess(syscall, path.join(cwd, denied));

		const result = await new LspTool(makeLspSession(cwd)).execute("rename", {
			action: "rename_file",
			file: sourceFile,
			new_name: destFile,
			timeout: 5,
		});
		const output = textResult(result);
		expect(output).toContain(message);
		expect(output).not.toContain(cwd);
		expect(output).not.toContain("\t");
		expect(output).not.toContain("does not exist");
		expect(result.details).toMatchObject({ action: "rename_file", success: false });
		expect(fs.existsSync(sourceFile)).toBe(true);
	});

	it("rename_file treats a dangling destination symlink as an existing path", async () => {
		const sourceFile = path.join(cwd, "old.ts");
		const destFile = path.join(cwd, "dangling.ts");
		await Bun.write(sourceFile, "export const a = 1;\n");
		fs.symlinkSync(path.join(cwd, "missing.ts"), destFile);

		expect(await runLsp({ action: "rename_file", file: sourceFile, new_name: destFile, timeout: 5 })).toContain(
			"destination already exists: dangling.ts",
		);
		expect(fs.existsSync(sourceFile)).toBe(true);
	});

	it("shortens an outside-cwd home path before separator normalization", async () => {
		if (!lspHomeOverride) throw new Error("Expected isolated home");
		const root = path.join(lspHomeOverride, "project");
		const sourceFile = path.join(lspHomeOverride, "other", "locked.ts");
		const destFile = path.join(lspHomeOverride, "other", "renamed.ts");
		fs.mkdirSync(root, { recursive: true });
		await Bun.write(sourceFile, "export const a = 1;\n");
		denyAccess("lstat", sourceFile);

		const output = await runLsp({ action: "rename_file", file: sourceFile, new_name: destFile, timeout: 5 }, root);
		expect(output).toContain("cannot read source path ~");
		expect(output).not.toContain(lspHomeOverride);
	});

	it("workspace reload replaces a client whose process or initialization config changed", async () => {
		const oldServer = fakeServer();
		const oldClient = await startClient({ args: ["old"], initOptions: { gen: 1 }, settings: { diagnostics: false } });
		const newServer = fakeServer();
		const fresh = { ...FAKE_TS, args: ["new"], initOptions: { gen: 2 }, settings: { diagnostics: true } };
		useServers({ "fake-lsp": fresh });

		const output = await runLsp({ action: "reload", file: "*" });
		const newClient = await lspClient.getActiveOrPendingClient(fresh, cwd);

		expect(newClient).toBeDefined();
		expect(newClient).not.toBe(oldClient);
		expect(oldServer.messages("shutdown")).toHaveLength(1);
		expect(oldServer.messages("exit")).toHaveLength(1);
		expect(newServer.messages("initialize")).toHaveLength(1);
		expect(newServer.messages("workspace/didChangeConfiguration")).toContainEqual(
			expect.objectContaining({ params: { settings: { diagnostics: true } } }),
		);
		expect(output).toContain("Stopped 1 server(s) with superseded configuration: fake-lsp");
		expect(output).toContain("Reloaded fake-lsp");
	});

	it("workspace reload blocks fresh client creation until stale teardown finishes", async () => {
		// Old server holds its shutdown reply until the test releases it.
		const oldServer = fakeServer({}, message => message.method === "shutdown");
		await startClient({ args: ["old"] });
		const newServer = fakeServer();
		const fresh = { ...FAKE_TS, args: ["new"] };
		useServers({ "fake-lsp": fresh });

		const reload = runLsp({ action: "reload", file: "*" });
		const shutdown = await oldServer.waitFor("shutdown");
		const spawnCountBefore = newServer.spawnCount;
		const concurrentFresh = startClient(fresh);
		expect(newServer.spawnCount).toBe(spawnCountBefore);
		expect(newServer.messages("initialize")).toEqual([]);

		oldServer.reply(shutdown, null);
		const [output, freshClient] = await Promise.all([reload, concurrentFresh]);
		expect(freshClient.config.args).toEqual(["new"]);
		expect(newServer.messages("initialize")).toHaveLength(1);
		expect(output).toContain("Reloaded fake-lsp");
	});

	it("workspace reload waits for a stale pending client before starting its replacement", async () => {
		// Old server holds its initialize reply, so the stale client is still pending when reload runs.
		const oldServer = fakeServer({}, message => message.method === "initialize");
		const old = { args: ["old"] };
		const outcome = (client: Promise<LspClient>) => client.then(() => "resolved", String);
		const oldOutcome = outcome(startClient(old));
		const initialize = await oldServer.waitFor("initialize");
		const newServer = fakeServer();
		useServers({ "fake-lsp": { ...FAKE_TS, args: ["new"] } });

		const reload = runLsp({ action: "reload", file: "*" });
		const concurrentOldOutcome = outcome(startClient(old));
		await Bun.sleep(0);
		expect(newServer.messages("initialize")).toEqual([]);
		oldServer.reply(initialize, { capabilities: {} });
		expect(await oldOutcome).toContain("superseded during initialization");
		expect(await concurrentOldOutcome).toContain("superseded during initialization");
		const output = await reload;

		expect(oldServer.killed).toBe(true);
		expect(oldServer.messages("initialize")).toHaveLength(1);
		expect(newServer.messages("initialize")).toHaveLength(1);
		expect(output).toContain("Reloaded fake-lsp");
	});

	it("workspace reload deadline interrupts a stale pending initializer and prevents late publication", async () => {
		const oldServer = installFakeLsp(() => {});
		const oldOutcome = lspClient.getOrCreateClient({ ...FAKE_TS, args: ["old"] }, cwd).then(() => "resolved", String);
		const initialize = await oldServer.waitFor("initialize");
		const controller = new AbortController();
		const cleanup = lspClient.shutdownStaleClients(cwd, [{ ...FAKE_TS, args: ["new"] }], controller.signal);
		await Bun.sleep(0);
		controller.abort(new Error("reload cancelled"));
		await expect(cleanup).rejects.toBeInstanceOf(ToolAbortError);

		// The original caller did not carry the reload signal; the tombstone still blocks its late publish.
		oldServer.reply(initialize, { capabilities: {} });
		expect(await oldOutcome).toContain("superseded during initialization");
	});

	it("reload invalidates the per-cwd config cache so a newly written lsp.json is observed (#3546)", async () => {
		// `getConfig` caches the first `loadConfig` per cwd; creating `.omp/lsp.json` afterwards left the tool
		// stuck on "No language servers configured". Both `reload *` and a bare `reload` must re-read config.
		const server = { ...FAKE_TS, resolvedCommand: "/bin/true" };
		const loadConfigSpy = vi.spyOn(lspConfig, "loadConfig").mockImplementation((): LspConfig => ({
			servers: loadConfigSpy.mock.calls.length === 1 ? {} : { "fake-lsp": server },
		}));
		const client = { proc: { kill: vi.fn() }, config: server, openFiles: new Map() } as unknown as LspClient;
		const getClient = vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "sendNotification").mockResolvedValue(undefined);
		vi.spyOn(lspClient, "getActiveClients").mockReturnValue([]);

		expect(await runLsp({ action: "status" })).toContain("No language servers configured for this project");
		// A second status hits the cache, so the counts below measure invalidation, not a missing cache.
		await runLsp({ action: "status" });
		expect(loadConfigSpy).toHaveBeenCalledTimes(1);

		expect(await runLsp({ action: "reload", file: "*" })).toContain("Reloaded fake-lsp");
		expect(loadConfigSpy).toHaveBeenCalledTimes(2);
		expect(getClient).toHaveBeenCalledWith(server, cwd, undefined, expect.anything());
		expect(await runLsp({ action: "status" })).toContain("fake-lsp (configured, not started)");
		expect(loadConfigSpy).toHaveBeenCalledTimes(2);

		expect(await runLsp({ action: "reload" })).toContain("Reloaded fake-lsp");
		expect(loadConfigSpy).toHaveBeenCalledTimes(3);
	});

	it("status distinguishes configured servers from started clients", async () => {
		// Claiming rust-analyzer 'active' when only tsls was ever spawned was the original bug.
		useServers({
			"rust-analyzer": { command: "rust-analyzer", fileTypes: [".rs"], rootMarkers: ["Cargo.toml"] },
			"typescript-language-server": { command: "typescript-language-server", fileTypes: [".ts"], rootMarkers: [] },
		});
		vi.spyOn(lspClient, "getActiveClients").mockReturnValue([
			{
				name: "typescript-language-server",
				cwd,
				clientKey: lspClient.getLspClientKey(
					{ command: "typescript-language-server", fileTypes: [".ts"], rootMarkers: [] },
					cwd,
				),
				status: "ready",
				fileTypes: [".ts"],
			},
		]);

		const output = await runLsp({ action: "status" });
		expect(output).toContain("rust-analyzer (configured, not started)");
		expect(output).toContain("typescript-language-server (ready)");
	});

	it.skipIf(process.platform === "win32")("status reports a rustup proxy missing the component", async () => {
		const proxy = path.join(cwd, "bin", "rust-analyzer");
		fs.mkdirSync(path.dirname(proxy));
		fs.writeFileSync(
			proxy,
			"#!/bin/sh\necho \"error: Unknown binary 'rust-analyzer' in official toolchain 'stable'\" >&2\nexit 1\n",
			{ mode: 0o755 },
		);
		const previousCargoHome = process.env.CARGO_HOME;
		process.env.CARGO_HOME = cwd;
		try {
			useServers({
				"rust-analyzer": { ...FAKE_TS, command: "rust-analyzer", resolvedCommand: proxy, fileTypes: [".rs"] },
			});
			vi.spyOn(lspClient, "getActiveClients").mockReturnValue([]);
			expect(await runLsp({ action: "status" })).toContain(
				"rust-analyzer (unusable: error: Unknown binary 'rust-analyzer'",
			);
		} finally {
			if (previousCargoHome === undefined) delete process.env.CARGO_HOME;
			else process.env.CARGO_HOME = previousCargoHome;
		}
	});

	it("routes position actions to a server that advertises them and explains when none does", async () => {
		const file = path.join(cwd, "app.py");
		await Bun.write(file, "def target():\n    return 1\n");
		const ruff: ServerConfig = { command: "ruff", fileTypes: [".py"], rootMarkers: [] };
		const pyright: ServerConfig = { command: "pyright", fileTypes: [".py"], rootMarkers: [] };
		const client = (config: ServerConfig, serverCapabilities: LspClient["serverCapabilities"]) =>
			({ name: config.command, cwd, config, openFiles: new Map(), serverCapabilities }) as unknown as LspClient;
		const clients = new Map([
			[ruff, client(ruff, { codeActionProvider: true })],
			[pyright, client(pyright, { referencesProvider: true })],
		]);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async config => clients.get(config)!);
		vi.spyOn(lspClient, "reconcileFileFromDisk").mockResolvedValue(false);
		const requests: string[] = [];
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (client, method) => {
			requests.push(`${client.name} ${method}`);
			if (client.name === "ruff") throw new lspClient.LspResponseError(-32601, undefined, "Unknown request");
			return [];
		});
		const references = { action: "references", file, line: 1, symbol: "target" } as const;

		useServers({ ruff, pyright });
		await runLsp(references);
		expect(requests).toContain("pyright textDocument/references");
		expect(requests).not.toContain("ruff textDocument/references");

		useServers({ ruff });
		configCache.delete(cwd);
		const text = await runLsp(references);
		expect(text).toContain("No configured language server for .py supports references");
		expect(text).toContain("ruff: does not implement textDocument/references");
	});

	describe("reload and truthful teardown", () => {
		for (const scope of ["single-file", "workspace"] as const) {
			it(`restarts typescript-language-server on ${scope} reload without a configuration change (#19238)`, async () => {
				const tempDir = TempDir.createSync("omp-lsp-typescript-restart-");
				const cwd = tempDir.path();
				try {
					const sourcePath = path.join(cwd, "index.ts");
					const source = "export const answer = 42;\n";
					await Bun.write(sourcePath, source);
					const config: ServerConfig = {
						command: "typescript-language-server",
						resolvedCommand: process.execPath,
						args: ["run", path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts")],
						fileTypes: [".ts"],
						rootMarkers: [],
						watchFiles: false,
					};
					const name = scope === "workspace" ? config.command : "custom-typescript";
					vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { [name]: config } });

					const oldClient = await lspClient.getOrCreateClient(config, cwd, 5_000);
					const tool = new LspTool(makeLspSession(cwd));
					const reloaded = await tool.execute("reload-typescript", {
						action: "reload",
						file: scope === "workspace" ? "*" : sourcePath,
					});
					expect(textResult(reloaded)).toContain(`Restarted ${name}`);
					expect(oldClient.proc.exitCode).toBe(0);

					const result = await tool.execute("request-after-typescript-reload", {
						action: "request",
						file: sourcePath,
						query: "test/documentText",
						payload: JSON.stringify({ uri: fileToUri(sourcePath) }),
					});
					expect(textResult(result)).toContain(source);
					const replacement = await lspClient.getActiveOrPendingClient(config, cwd);
					expect(replacement?.proc.pid).toBeGreaterThan(0);
					expect(replacement?.proc.pid).not.toBe(oldClient.proc.pid);
				} finally {
					configCache.delete(cwd);
					await lspClient.shutdownAll();
					tempDir.removeSync();
				}
			}, 15_000);
		}

		it("refreshes open document diagnostics after a generic reload", async () => {
			const sourcePath = path.join(cwd, "UsesMissing.ts");
			const uri = fileToUri(sourcePath);
			await Bun.write(sourcePath, 'import { MissingClass } from "./MissingClass";\n');
			const missing = diag("Cannot find module './MissingClass'");
			fakeServer({}, (message, server) => {
				if (message.method === "textDocument/didOpen" || message.method === "textDocument/didChange") {
					const diagnostics = message.method === "textDocument/didOpen" ? [missing] : [];
					server.send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
				}
			});
			useServers({ "fake-lsp": FAKE_TS });
			const client = await startClient();
			await lspClient.ensureFileOpen(client, sourcePath);
			expect(await waitForDiagnostics(client, uri, { timeoutMs: 1_000, settleMs: 0 })).toEqual([missing]);

			expect(await runLsp({ action: "reload", file: "*" })).toContain("Reloaded fake-lsp");
			expect(await waitForDiagnostics(client, uri, { timeoutMs: 1_000, settleMs: 0 })).toEqual([]);
		});

		it("reloads rust-analyzer in place, restarting it once a new crate appears (#17658)", async () => {
			const server = fakeServer({}, (message, srv) => {
				if (message.method !== "rust-analyzer/reloadWorkspace") return;
				srv.reply(message, null);
				return true;
			});
			useServers({ "rust-analyzer": { ...FAKE_TS, command: "rust-analyzer", fileTypes: [".rs"] } });

			expect(await runLsp({ action: "reload", file: "*" })).toContain("Reloaded rust-analyzer");
			expect(server.messages("rust-analyzer/reloadWorkspace")).not.toHaveLength(0);

			// rust-analyzer discovers crates only at initialize.
			await Bun.write(path.join(cwd, "crate_b", "Cargo.toml"), '[package]\nname = "crate_b"\n');
			expect(await runLsp({ action: "reload", file: "*" })).toContain("Restarted rust-analyzer");
			expect(server.messages("shutdown")).not.toHaveLength(0);
		});

		it("does not send rust-analyzer/reloadWorkspace to a non-rust server that crashes on it (#8571)", async () => {
			const server = fakeServer({}, (message, srv) => {
				if (message.method !== "rust-analyzer/reloadWorkspace") return;
				// Roslyn crashes instead of replying -32601 (dotnet/roslyn#84890).
				srv.exit(82);
				return true;
			});
			const settings = { csharp: { analysis: { backgroundScope: "fullSolution" } } };
			useServers({ csharp: { ...FAKE_TS, command: "roslyn-language-server", fileTypes: [".cs"], settings } });

			expect(await runLsp({ action: "reload", file: "*" })).toContain("Restarted csharp");
			expect(server.peers).toHaveLength(2);
			expect(server.proc.exitCode).toBe(0);
			for (const peer of server.peers) expect(peer.messages("rust-analyzer/reloadWorkspace")).toHaveLength(0);
			expect(server.peers[1]!.messages("workspace/didChangeConfiguration").at(-1)?.params).toEqual({ settings });
			expect(server.killed).toBe(false);
		});

		it("reports rustc pushes alongside pull diagnostics from dual-mode servers (#17657)", async () => {
			const sourcePath = path.join(cwd, "main.rs");
			const uri = fileToUri(sourcePath);
			await Bun.write(sourcePath, "fn main() {}\n");
			const rustc = diag("unused variable: `unused`", 0, 2);
			const syntax = diag("syntax error");
			const publish = (diagnostics: Diagnostic[]) =>
				server.send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
			let pulled = [syntax];
			let pullFails = false;
			const server = fakeServer({ diagnosticProvider: { identifier: "rust-analyzer" } }, (message, srv) => {
				if (message.method === "textDocument/didOpen") publish([rustc]);
				if (message.method !== "textDocument/diagnostic") return;
				if (pullFails) srv.send({ id: message.id, error: { code: -32603, message: "Internal server error" } });
				else srv.reply(message, { kind: "full", items: pulled });
				return true;
			});
			const config = { ...FAKE_TS, fileTypes: [".rs"] };
			useServers({ "fake-lsp": config });
			const diagnostics = () => runLsp({ action: "diagnostics", file: sourcePath });

			expect(await diagnostics()).toContain("syntax error");
			expect(await diagnostics()).toContain("unused variable: `unused`");

			// The server never republishes on didChange: the unversioned rustc push survives the edit.
			pulled = [];
			await Bun.write(sourcePath, "fn main() { let unused = 1; }\n");
			const afterPullFix = await diagnostics();
			expect(afterPullFix).not.toContain("syntax error");
			expect(afterPullFix).toContain("unused variable: `unused`");

			// A later push updates push diagnostics without discarding the pull cache.
			pulled = [syntax];
			await diagnostics();
			publish([rustc]);
			const client = await startClient(config);
			const cached = client.diagnostics.get(uri)?.diagnostics.map(d => d.message);
			expect(cached).toEqual(expect.arrayContaining(["syntax error", "unused variable: `unused`"]));

			// A failed pull falls back to the push.
			pullFails = true;
			const fallback = await waitForDiagnostics(client, uri, { timeoutMs: 50, settleMs: 0 });
			expect(fallback?.map(d => d.message)).toContain("unused variable: `unused`");

			// Clean cargo check: an empty push and an empty pull resolve to OK.
			pullFails = false;
			pulled = [];
			publish([]);
			const clean = await diagnostics();
			expect(clean).toContain("OK");
			expect(clean).not.toContain("unused variable");
			expect(clean).not.toContain("syntax error");
		}, 15_000);

		it("does not let a push older than minVersion stand in for a failed dual-mode pull (#17657)", async () => {
			const sourcePath = path.join(cwd, "main.rs");
			const uri = fileToUri(sourcePath);
			await Bun.write(sourcePath, "fn main() {}\n");
			fakeServer({ diagnosticProvider: { identifier: "rust-analyzer" } }, (message, srv) => {
				if (message.method !== "textDocument/diagnostic") return;
				srv.send({ id: message.id, error: { code: -32603, message: "Internal server error" } });
				return true;
			});
			const client = await startClient({ fileTypes: [".rs"] });
			await lspClient.ensureFileOpen(client, sourcePath);
			const publish = (diagnostics: Diagnostic[]) => {
				client.publishedDiagnostics.set(uri, { diagnostics, version: null });
				client.diagnosticsVersion += 1;
			};

			// A clean flycheck publish from before the edit must not turn a failed pull into "OK".
			publish([]);
			const minVersion = client.diagnosticsVersion;
			await expect(waitForDiagnostics(client, uri, { timeoutMs: 50, minVersion, settleMs: 0 })).rejects.toThrow(
				"Internal server error",
			);

			const rustc = diag("unused variable: `x`", 0, 2);
			publish([rustc]);
			expect(await waitForDiagnostics(client, uri, { timeoutMs: 50, minVersion, settleMs: 0 })).toEqual([rustc]);
		});

		it("resolves undefined on timeout for push-only servers without falling back to stale pushes (#17657)", async () => {
			fakeServer();
			const client = await startClient();
			const uri = fileToUri(await openDocument(client, "test.ts"));

			// Cold empty unversioned publish while version 1 is expected is provisional.
			client.publishedDiagnostics.set(uri, { diagnostics: [], version: null });
			client.diagnostics.set(uri, { diagnostics: [], version: null });
			const options = { timeoutMs: 50, settleMs: 0 };
			expect(await waitForDiagnostics(client, uri, { ...options, expectedDocumentVersion: 1 })).toBeUndefined();

			client.diagnosticsVersion = 5;
			expect(await waitForDiagnostics(client, uri, { ...options, minVersion: 5 })).toBeUndefined();
		});

		it("shutdownClientInstance removes the client by identity and confirms process exit", async () => {
			fakeServer();
			const client = await startClient();
			expect(lspClient.getActiveClients().map(s => s.name)).toContain(FAKE_TS.command);
			expect(await lspClient.shutdownClientInstance(client)).toBe(true);
			expect(lspClient.getActiveClients().map(s => s.name)).not.toContain(FAKE_TS.command);
		});
	});

	describe("reader exit ordering (#7041)", () => {
		it("rejects a request on a stale client with the process exit diagnostic (#19238)", async () => {
			const server = installFakeLsp(
				(message, srv) => {
					if (message.method === "initialize") {
						srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
					}
				},
				{ stderr: "[10:00:00 INF] started\nsimulated LSP crash" },
			);
			const tempDir = TempDir.createSync("omp-lsp-stale-client-");
			try {
				const config: ServerConfig = { command: "fake-lsp", fileTypes: [".ts"], rootMarkers: [] };
				const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
				server.exit(23);
				// Cleanup is registered first. This client's fake stdin still accepts a write
				// after exit, so the request would otherwise wait for its own deadline.
				await client.proc.exited;
				const params = {
					textDocument: { uri: fileToUri(path.join(tempDir.path(), "index.ts")) },
					position: { line: 0, character: 0 },
					context: { includeDeclaration: true },
				};
				const request = lspClient.sendRequest(client, "textDocument/references", params, undefined, 50);
				await expect(request).rejects.toThrow("LSP server exited (code 23): simulated LSP crash");
			} finally {
				await lspClient.shutdownAll();
				tempDir.removeSync();
			}
		});

		it("rejects TypeScript results after the wrapper reports its tsserver child exited (#19238)", async () => {
			let childExited = false;
			installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { referencesProvider: true } } });
				} else if (message.method === "textDocument/references") {
					if (childExited) {
						srv.send({
							jsonrpc: "2.0",
							method: "window/logMessage",
							params: { type: 1, message: "[tsclient] [tsserver] Exited. Code: null. Signal: SIGABRT" },
						});
					}
					srv.send({ jsonrpc: "2.0", id: message.id, result: [] });
				}
			});
			const tempDir = TempDir.createSync("omp-lsp-tsserver-exit-");
			try {
				const config: ServerConfig = { command: "typescript-language-server", fileTypes: [".ts"], rootMarkers: [] };
				const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
				const reference = () =>
					lspClient.sendRequest(
						client,
						"textDocument/references",
						{
							textDocument: { uri: fileToUri(path.join(tempDir.path(), "index.ts")) },
							position: { line: 0, character: 0 },
							context: { includeDeclaration: true },
						},
						undefined,
						1_000,
					);
				expect(await reference()).toEqual([]);
				childExited = true;
				await expect(reference()).rejects.toThrow(/tsserver.*SIGABRT.*lsp reload/);
				await expect(reference()).rejects.toThrow(/tsserver.*SIGABRT/);
				expect(lspClient.getActiveClients().find(server => server.name === config.command)?.status).toBe("error");
			} finally {
				await lspClient.shutdownAll();
				tempDir.removeSync();
			}
		});

		it("surfaces the process diagnostic when stdout closes before exit publication", async () => {
			installFakeLsp(
				(message, server) => {
					if (message.method === "initialize") server.exit(23);
				},
				{ stdoutClosesBeforeExit: true, stderr: "simulated rust-analyzer crash" },
			);
			await expect(startClient()).rejects.toThrow("LSP server exited (code 23): simulated rust-analyzer crash");
		});

		it("kills and evicts a client whose stdout reader fails while the process is alive", async () => {
			const server = installFakeLsp((message, fake) => {
				if (message.method === "initialize") fake.failStdout(new Error("simulated reader failure"));
			});
			await expect(startClient()).rejects.toThrow("LSP connection closed: Error: simulated reader failure");
			expect(server.killed).toBe(true);
			expect(lspClient.getActiveClients().map(client => client.name)).not.toContain(FAKE_TS.command);
		});
	});

	// Before the fix a wedged server hung past the tool's deadline: `initialize` fell back to the 30s
	// internal timer, and notification writes had no timeout, so a stuck flush blocked the write queue.
	describe("lsp cold-start and notification writes honor caller signal (#3962)", () => {
		it("aborts a wedged cold-start initialize on the caller signal without negative-caching it", async () => {
			const server = installFakeLsp(() => {});
			const controller = new AbortController();
			const reason = new Error("caller deadline");
			const pending = lspClient.getOrCreateClient(FAKE_TS, cwd, undefined, controller.signal);
			await server.waitFor("initialize");
			controller.abort(reason);
			await expect(pending).rejects.toBe(reason);

			const probe = lspClient.getOrCreateClient(FAKE_TS, cwd, undefined, AbortSignal.abort(new Error("probe")));
			await expect(probe).rejects.not.toThrow("failed to initialize recently");
		});

		it("does not tear down when a caller aborts before its queued write reaches flush", async () => {
			const server = fakeServer();
			const client = await startClient();
			await server.waitFor("initialized");
			const firstFlush = Promise.withResolvers<number>();
			vi.spyOn(client.proc.stdin, "flush").mockImplementationOnce(() => firstFlush.promise);
			const write = vi.spyOn(client.proc.stdin, "write");

			const first = lspClient.sendNotification(client, "workspace/didChangeConfiguration", { settings: {} });
			await Bun.sleep(0);
			const controller = new AbortController();
			const second = lspClient.sendNotification(client, "textDocument/didOpen", {}, controller.signal);
			controller.abort();

			// The caller is released while the earlier slot stays wedged; aborting a not-yet-started write keeps the client.
			await expect(second).rejects.toBeInstanceOf(Error);
			expect(server.killed).toBe(false);
			firstFlush.resolve(0);
			await first;
			expect(server.killed).toBe(false);
			expect(write).toHaveBeenCalledTimes(1);
		});

		it("surfaces an asynchronous stdin write rejection instead of resolving the notification", async () => {
			fakeServer();
			const client = await startClient();
			const epipe = Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE", syscall: "write" });
			vi.spyOn(client.proc.stdin, "write").mockImplementationOnce(() => Promise.reject(epipe));
			const changes = [{ uri: "file:///tmp/example.ts", type: 2 }];
			await expect(lspClient.sendNotification(client, "workspace/didChangeWatchedFiles", { changes })).rejects.toBe(
				epipe,
			);
		});

		it("bounds a wedged notification flush on the caller signal and tears down the client", async () => {
			const server = fakeServer();
			const client = await startClient();
			const flushStarted = Promise.withResolvers<number>();
			// A server that stopped draining stdin: flush never settles.
			vi.spyOn(client.proc.stdin, "flush").mockImplementation(() => {
				flushStarted.resolve(0);
				return Promise.withResolvers<number>().promise;
			});

			const controller = new AbortController();
			const notification = lspClient.sendNotification(client, "textDocument/didOpen", {}, controller.signal);
			await flushStarted.promise;
			controller.abort();
			await expect(notification).rejects.toBeInstanceOf(Error);

			// The aborted write kills the client so the next getOrCreateClient spawns a fresh server.
			expect(server.killed).toBe(true);
			expect(lspClient.getActiveClients().map(s => s.name)).not.toContain(FAKE_TS.command);
		});
	});

	describe("bundled server defaults", () => {
		it("routes CUDA, Elixir, and Python files to their servers in priority order", () => {
			expect(serverNames("kernel.cu")).toContain("clangd");
			expect(serverNames("kernel.cuh")).toContain("clangd");
			expect(serverNames("app.pyi")).toContain("ty");

			const elixir = serverNames("lib/app.ex");
			expect(elixir.indexOf("elixirls")).toBeGreaterThanOrEqual(0);
			expect(elixir.indexOf("elixirls")).toBeLessThan(elixir.indexOf("expert"));

			// ty sorts behind every existing Python primary; ruff (linter) sorts after ty.
			const python = serverNames("app.py");
			for (const primary of ["pyright", "basedpyright", "pylsp"]) {
				expect(python).toContain(primary);
				expect(python.indexOf(primary)).toBeLessThan(python.indexOf("ty"));
			}
			expect(python.indexOf("ty")).toBeLessThan(python.indexOf("ruff"));
		});

		it("auto-detects ty as primary and ruff as linter in a pyproject project", async () => {
			const resolved = (command: string) => path.join(cwd, "bin", command);
			await Promise.all(["ty", "ruff"].map(command => Bun.write(resolved(command), "")));
			vi.spyOn(piUtils, "$which").mockImplementation(command =>
				command === "ty" || command === "ruff" ? resolved(command) : null,
			);
			await Bun.write(path.join(cwd, "pyproject.toml"), '[project]\nname = "demo"\n');
			const config = loadConfig(cwd);
			expect(config.servers.ty?.resolvedCommand).toBe(resolved("ty"));
			expect(config.servers.ruff?.resolvedCommand).toBe(resolved("ruff"));
			expect(config.servers.ruff?.isLinter).toBe(true);
			expect(config.servers.ty?.isLinter).toBeFalsy();
			const names = serverNames(path.join(cwd, "app.py"), config);
			expect(names.indexOf("ty")).toBeLessThan(names.indexOf("ruff"));
		});

		it("auto-detects ty in a ty.toml-only project, resolving via project-local venv bin", async () => {
			// ty.toml alone must pass the root-marker gate; $which never succeeds, so only LOCAL_BIN_PATHS can find ty.
			const resolvedTy = path.join(cwd, process.platform === "win32" ? ".venv/Scripts" : ".venv/bin", "ty");
			vi.spyOn(piUtils, "$which").mockImplementation(() => null);
			await Bun.write(path.join(cwd, "ty.toml"), "[configuration]\n");
			await Bun.write(resolvedTy, '#!/bin/sh\nexec ty "$@"\n');
			const ty = loadConfig(cwd).servers.ty;
			expect(ty?.resolvedCommand).toBe(resolvedTy);
			expect(ty?.command).toBe("ty");
			expect(ty?.args).toEqual(["server"]);
		});
	});
});

describe("LSP preserved project, freshness and ownership regressions", () => {
	it("finds the nearest marker-bearing LSP project root", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-server-cwd-");
		try {
			const workspaceRoot = path.join(tempDir.path(), "workspace");
			const externalRoot = path.join(tempDir.path(), "external");
			const nestedProject = path.join(externalRoot, "packages", "app");
			const server: ServerConfig = {
				command: "fake-lsp-root",
				fileTypes: [".ts"],
				rootMarkers: ["tsconfig.json", "package.json"],
			};
			await Bun.write(path.join(workspaceRoot, "nested", "tsconfig.json"), "{}\n");
			await Bun.write(path.join(externalRoot, "package.json"), "{}\n");
			await Bun.write(path.join(nestedProject, "tsconfig.json"), "{}\n");

			expect(findLspProjectRoot(path.join(workspaceRoot, "nested", "file.ts"), server.rootMarkers)).toBe(
				path.join(workspaceRoot, "nested"),
			);
			expect(findLspProjectRoot(path.join(nestedProject, "src", "file.ts"), server.rootMarkers)).toBe(nestedProject);
		} finally {
			tempDir.removeSync();
		}
	});

	it("rearms idle cleanup after shutdown and stops it for inactive or explicitly disabled clients (#8389)", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-rearm-");
		const config: ServerConfig = {
			command: "fake-lsp-rearm",
			fileTypes: ["ts"],
			rootMarkers: [],
		};
		try {
			cacheWorkspaceConfig(tempDir.path(), { servers: { [config.command]: config }, idleTimeoutMs: 60_000 });
			lspClient.setIdleTimeout(60_000);

			fakeServer();
			await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);

			await lspClient.shutdownAll();

			getConfig(tempDir.path());

			fakeServer();
			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);

			// An explicit disabled override wins over the workspace timeout.
			lspClient.setIdleTimeout(0);

			client.lastActivity = Date.now() - 61_000;
			await lspClient.checkIdleClients();
			expect(lspClient.getActiveClients().map(active => active.name)).toContain(config.command);

			// Removing the override restores workspace-driven cleanup.
			lspClient.setIdleTimeout(null);

			await lspClient.checkIdleClients();
			expect(lspClient.getActiveClients().map(active => active.name)).not.toContain(config.command);
		} finally {
			lspClient.setIdleTimeout(null);
			configCache.delete(tempDir.path());
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("reclaims unused indexes by default while honoring a workspace idle opt-out", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-default-idle-");
		const config: ServerConfig = {
			command: "fake-lsp-default-idle",
			fileTypes: [".ts"],
			rootMarkers: [],
		};
		try {
			lspClient.setIdleTimeout(null);
			cacheWorkspaceConfig(tempDir.path(), { servers: {} });
			const server = fakeServer();
			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			client.lastActivity = Date.now() - 30 * 60_000;

			cacheWorkspaceConfig(tempDir.path(), { servers: {}, idleTimeoutMs: 0 });
			await lspClient.checkIdleClients();
			expect(client.proc.exitCode).toBeNull();
			expect(lspClient.getActiveClients().some(active => active.name === config.command)).toBe(true);

			cacheWorkspaceConfig(tempDir.path(), { servers: {} });
			await lspClient.checkIdleClients();
			expect(client.proc.exitCode).toBe(0);
			expect(lspClient.getActiveClients().some(active => active.name === config.command)).toBe(false);
			expect(server.killed).toBe(false);

			fakeServer();
			const replacement = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			expect(replacement).not.toBe(client);
			expect(replacement.status).toBe("ready");
			expect(replacement.proc.exitCode).toBeNull();
		} finally {
			await lspClient.shutdownAll();
			configCache.delete(tempDir.path());
			tempDir.removeSync();
		}
	});

	it("starts a fresh idle window after a long background indexing cycle", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-index-idle-");
		try {
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
					srv.send({ jsonrpc: "2.0", method: "$/progress", params: { token: "index", value: { kind: "begin" } } });
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const config: ServerConfig = { command: "fake-index-idle", fileTypes: [".ts"], rootMarkers: [] };
			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			client.lastActivity = Date.now() - 30 * 60_000;
			server.send({ jsonrpc: "2.0", method: "$/progress", params: { token: "index", value: { kind: "end" } } });
			await client.projectLoaded;

			expect(client.activeProgressTokens.size).toBe(0);
			expect(lspClient.isIdleClient(client, Date.now(), 60_000)).toBe(false);
		} finally {
			await lspClient.shutdownAll();
			configCache.delete(tempDir.path());
			tempDir.removeSync();
		}
	});

	it("workspace reload applies timeout-only config changes without restarting the client (#8389)", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-rearm-config-");
		const config: ServerConfig = {
			command: "fake-lsp-rearm-config",
			fileTypes: ["ts"],
			rootMarkers: [".lsp.json"],
		};
		const configPath = path.join(tempDir.path(), ".lsp.json");
		const workspaceConfig: LspConfig = { servers: { [config.command]: config } };

		try {
			vi.spyOn(piUtils, "$which").mockImplementation(command =>
				command === config.command ? process.execPath : null,
			);
			await Bun.write(configPath, JSON.stringify(workspaceConfig));
			const server = fakeServer();
			const client = await lspClient.getOrCreateClient(
				getConfig(tempDir.path()).servers[config.command],
				tempDir.path(),
				1_000,
			);
			const tool = new LspTool(makeLspSession(tempDir.path()));

			await Bun.write(configPath, JSON.stringify({ ...workspaceConfig, idleTimeoutMs: 5_000 }));
			await tool.execute("reload-add-timeout", { action: "reload" });

			await Bun.write(configPath, JSON.stringify(workspaceConfig));
			await tool.execute("reload-remove-timeout", { action: "reload", file: "*" });
			client.lastActivity = Date.now() - 6_000;
			await lspClient.checkIdleClients();
			expect(lspClient.getActiveClients().map(active => active.name)).toContain(config.command);
			expect(server.proc.exitCode).toBeNull();

			await Bun.write(configPath, JSON.stringify({ ...workspaceConfig, idleTimeoutMs: 5_000 }));
			await tool.execute("reload-restore-timeout", { action: "reload", file: "*" });
			client.lastActivity = Date.now() - 6_000;
			await lspClient.checkIdleClients();
			expect(lspClient.getActiveClients().map(active => active.name)).not.toContain(config.command);
			expect(server.proc.exitCode).toBe(0);
		} finally {
			lspClient.setIdleTimeout(null);
			configCache.delete(tempDir.path());
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("reuses a client and tears down stale configuration across equivalent workspace paths", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-path-identity-");
		try {
			const config: ServerConfig = { command: "fake-path-identity", fileTypes: [".ts"], rootMarkers: [] };
			fakeServer();
			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			const aliases = [`${tempDir.path()}${path.sep}.`];
			if (process.platform === "win32") {
				aliases.push(tempDir.path().replaceAll("\\", "/"), tempDir.path().toUpperCase());
			}
			for (const cwd of aliases) {
				expect(await lspClient.getOrCreateClient(config, cwd, 1_000)).toBe(client);
			}
			expect(lspClient.getActiveClients().filter(active => active.name === config.command)).toHaveLength(1);

			const replacementConfig: ServerConfig = { ...config, args: ["--fresh-config"] };
			expect(await lspClient.shutdownStaleClients(aliases.at(-1)!, [replacementConfig])).toEqual([config.command]);
			expect(client.proc.exitCode).toBe(0);
			fakeServer();
			const replacement = await lspClient.getOrCreateClient(replacementConfig, tempDir.path(), 1_000);
			expect(replacement).not.toBe(client);
			expect(lspClient.getActiveClients().filter(active => active.name === config.command)).toHaveLength(1);
		} finally {
			await lspClient.shutdownAll();
			configCache.delete(tempDir.path());
			tempDir.removeSync();
		}
	});

	it("目录分支和嵌套花括号选择真实文件，并准确处理文件限制边界", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-directory-braces-");
		try {
			const expected = [
				"src/chat/read-tool-group.ts",
				"src/tools/fetch.ts",
				"src/tools/line-ranges.ts",
				"src/tools/read.ts",
			];
			await Promise.all(expected.map(file => Bun.write(path.join(tempDir.path(), file), "export {};\n")));
			await Bun.write(path.join(tempDir.path(), ".gitignore"), "src/tools/read.ts\n");
			await fsp.mkdir(path.join(tempDir.path(), "src/tools/placeholder.ts"), { recursive: true });
			await Bun.write(path.join(tempDir.path(), "src/tools/placeholder.ts/nested.ts"), "export {};\n");
			const pattern = "src/{tools/{line-ranges,read,fetch,placeholder},chat/read-tool-group}.ts";

			const exact = await resolveDiagnosticTargets(pattern, tempDir.path(), 4);
			expect(exact.matches.map(file => file.replaceAll("\\", "/")).sort()).toEqual(expected);
			expect(exact.truncated).toBe(false);

			const limited = await resolveDiagnosticTargets(pattern, tempDir.path(), 3);
			expect(limited.matches).toHaveLength(3);
			expect(limited.matches.every(file => expected.includes(file.replaceAll("\\", "/")))).toBe(true);
			expect(limited.truncated).toBe(true);

			const alternatives = await resolveDiagnosticTargets(
				"src/{tools/read,chat/read-tool-group}.ts",
				tempDir.path(),
				4,
			);
			expect(alternatives.matches.map(file => file.replaceAll("\\", "/")).sort()).toEqual([
				"src/chat/read-tool-group.ts",
				"src/tools/read.ts",
			]);
			expect(alternatives.truncated).toBe(false);

			const absolute = await resolveDiagnosticTargets(path.join(tempDir.path(), pattern), tempDir.path(), 4);
			expect(absolute.matches.every(file => path.isAbsolute(file))).toBe(true);
			expect(absolute.matches.map(file => path.relative(tempDir.path(), file).replaceAll("\\", "/")).sort()).toEqual(
				expected,
			);
			expect(absolute.truncated).toBe(false);

			const directChildren = await collectGlobMatches("src/tools/*.ts", tempDir.path(), 4);
			expect(directChildren.matches.map(file => file.replaceAll("\\", "/")).sort()).toEqual(expected.slice(1));
			expect(directChildren.truncated).toBe(false);

			const missing = await resolveDiagnosticTargets("missing/**/*.ts", tempDir.path(), 4);
			expect(missing).toEqual({ matches: [], truncated: false });
			await expect(collectGlobMatches("*.ts", path.join(tempDir.path(), expected[0]), 4)).rejects.toHaveProperty(
				"code",
				"ENOTDIR",
			);
		} finally {
			tempDir.removeSync();
		}
	});

	it("resolves a unique symbol on a bounded adjacent line", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-adjacent-symbol-");
		try {
			const filePath = path.join(tempDir.path(), "symbol.ts");
			await Bun.write(filePath, "@first\n@second\n@third\nexport default class HomeScreen {}\n");

			expect(await resolveSymbolPosition(filePath, 1, "HomeScreen")).toEqual({ line: 4, character: 21 });
		} finally {
			tempDir.removeSync();
		}
	});

	it("resolves through a bounded declaration comment prefix", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-commented-symbol-");
		try {
			const filePath = path.join(tempDir.path(), "symbol.ts");
			await Bun.write(filePath, "/** screen */\n// exported screen\nclass HomeScreen {}\n");

			expect(await resolveSymbolPosition(filePath, 1, "HomeScreen")).toEqual({ line: 3, character: 6 });
		} finally {
			tempDir.removeSync();
		}
	});

	it("does not cross to ambiguous adjacent occurrences", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-ambiguous-symbol-");
		try {
			const filePath = path.join(tempDir.path(), "symbol.ts");
			await Bun.write(filePath, "const target = 1;\n// declaration line\nconst target = 2;\n");

			await expect(resolveSymbolPosition(filePath, 2, "target")).rejects.toThrow(
				'Symbol "target" not found on line 2',
			);
		} finally {
			tempDir.removeSync();
		}
	});

	it("does not cross unrelated code to an adjacent same-name symbol", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-unrelated-symbol-");
		try {
			const filePath = path.join(tempDir.path(), "symbol.ts");
			await Bun.write(filePath, "// requested line\nconst unrelated = true;\nclass HomeScreen {}\n");

			expect(resolveSymbolPosition(filePath, 1, "HomeScreen")).rejects.toThrow(
				'Symbol "HomeScreen" not found on line 1',
			);
		} finally {
			tempDir.removeSync();
		}
	});

	it("keeps adjacent-line fallback bounded", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-bounded-symbol-");
		try {
			const filePath = path.join(tempDir.path(), "symbol.ts");
			await Bun.write(filePath, "// requested line\n// comment\n// comment\n// comment\nclass HomeScreen {}\n");

			expect(resolveSymbolPosition(filePath, 1, "HomeScreen")).rejects.toThrow(
				'Symbol "HomeScreen" not found on line 1',
			);
		} finally {
			tempDir.removeSync();
		}
	});

	it("preserves occurrence selectors when resolving adjacent lines", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-adjacent-occurrence-");
		try {
			const filePath = path.join(tempDir.path(), "symbol.ts");
			await Bun.write(filePath, "// declaration line\nfoo(bar(foo));\n");

			expect(await resolveSymbolPosition(filePath, 1, "foo#2")).toEqual({ line: 2, character: 8 });
		} finally {
			tempDir.removeSync();
		}
	});

	it("uses the displayed document-symbol line unchanged for references", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-symbol-reference-line-");
		try {
			const sourcePath = path.join(tempDir.path(), "screen.ts");
			await Bun.write(sourcePath, "@first\n@second\n@third\nexport default class HomeScreen {}\n");

			const referencePositions: Array<{ line: number; character: number }> = [];
			installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
					srv.send({
						jsonrpc: "2.0",
						method: "$/progress",
						params: { token: "workspace", value: { kind: "end" } },
					});
				} else if (message.method === "textDocument/documentSymbol") {
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: [
							{
								name: "HomeScreen",
								kind: 5,
								range: {
									start: { line: 0, character: 0 },
									end: { line: 3, character: 35 },
								},
								selectionRange: {
									start: { line: 3, character: 21 },
									end: { line: 3, character: 31 },
								},
							},
						],
					});
				} else if (message.method === "textDocument/references") {
					const params = message.params as { position: { line: number; character: number } };
					referencePositions.push(params.position);
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: [
							{
								uri: fileToUri(sourcePath),
								range: {
									start: { line: 3, character: 21 },
									end: { line: 3, character: 31 },
								},
							},
						],
					});
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});

			const server: ServerConfig = {
				command: "fake-lsp",
				resolvedCommand: process.execPath,
				fileTypes: ["ts"],
				rootMarkers: [],
				isLinter: false,
			};
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: { "fake-lsp": server },
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["fake-lsp", server]]);

			const tool = new LspTool(makeLspSession(tempDir.path()));
			const symbols = await tool.execute("symbols-selection-line", {
				action: "symbols",
				file: sourcePath,
			});
			const displayedLine = Number(/HomeScreen @ line (\d+)/.exec(textResult(symbols))?.[1]);
			expect(displayedLine).toBe(4);

			const references = await tool.execute("references-selection-line", {
				action: "references",
				file: sourcePath,
				line: displayedLine,
				symbol: "HomeScreen",
			});

			expect(textResult(references)).toContain("Found 1 reference(s)");
			expect(referencePositions.length).toBeGreaterThan(0);
			expect(referencePositions.every(position => position.line === 3 && position.character === 21)).toBe(true);
			const referenceRequestCount = referencePositions.length;

			const missing = await tool.execute("references-missing-symbol", {
				action: "references",
				file: sourcePath,
				line: displayedLine,
				symbol: "MissingSymbol",
			});
			expect(textResult(missing)).toContain('LSP error: Symbol "MissingSymbol" not found on line 4');
			expect(referencePositions).toHaveLength(referenceRequestCount);
		} finally {
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("refreshes an open document from disk before resolving a reference position", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-reference-overlay-");
		try {
			const sourcePath = path.join(tempDir.path(), "overlay.ts");
			const oldText = "const target = 1;\nconsole.log(target);\n";
			const newText = "const unrelated = 0;\nconst freshSymbol = 1;\nconsole.log(freshSymbol);\n";
			await Bun.write(sourcePath, oldText);
			const openText = (params: unknown): string => {
				if (!params || typeof params !== "object" || !("textDocument" in params)) {
					throw new Error("Expected didOpen textDocument params");
				}
				const textDocument = params.textDocument;
				if (!textDocument || typeof textDocument !== "object" || !("text" in textDocument)) {
					throw new Error("Expected didOpen document text");
				}
				if (typeof textDocument.text !== "string") throw new Error("Expected didOpen text to be a string");
				return textDocument.text;
			};
			const changedText = (params: unknown): string => {
				if (!params || typeof params !== "object" || !("contentChanges" in params)) {
					throw new Error("Expected didChange contentChanges params");
				}
				const changes = params.contentChanges;
				if (!Array.isArray(changes) || !changes[0] || typeof changes[0] !== "object" || !("text" in changes[0])) {
					throw new Error("Expected didChange document text");
				}
				if (typeof changes[0].text !== "string") throw new Error("Expected didChange text to be a string");
				return changes[0].text;
			};
			const requestPosition = (params: unknown): { line: number; character: number } => {
				if (!params || typeof params !== "object" || !("position" in params)) {
					throw new Error("Expected references position params");
				}
				const position = params.position;
				if (
					!position ||
					typeof position !== "object" ||
					!("line" in position) ||
					typeof position.line !== "number" ||
					!("character" in position) ||
					typeof position.character !== "number"
				) {
					throw new Error("Expected numeric references position");
				}
				return { line: position.line, character: position.character };
			};

			let overlay = "";
			const events: Array<{ method: string; text?: string; position?: { line: number; character: number } }> = [];
			const fakeServer = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { referencesProvider: true } } });
					srv.send({
						jsonrpc: "2.0",
						method: "$/progress",
						params: { token: "overlay-project", value: { kind: "begin" } },
					});
					srv.send({
						jsonrpc: "2.0",
						method: "$/progress",
						params: { token: "overlay-project", value: { kind: "end" } },
					});
				} else if (message.method === "textDocument/didOpen") {
					overlay = openText(message.params);
					events.push({ method: message.method, text: overlay });
				} else if (message.method === "textDocument/didChange") {
					overlay = changedText(message.params);
					events.push({ method: message.method, text: overlay });
				} else if (message.method === "textDocument/references") {
					const position = requestPosition(message.params);
					events.push({ method: message.method, position });
					const fresh = overlay === newText;
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: [
							{
								uri: fileToUri(sourcePath),
								range: fresh
									? { start: { line: 2, character: 12 }, end: { line: 2, character: 23 } }
									: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
							},
						],
					});
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});

			const server: ServerConfig = {
				command: "fake-overlay-lsp",
				resolvedCommand: process.execPath,
				fileTypes: ["ts"],
				rootMarkers: [],
				isLinter: false,
			};
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: { "fake-overlay-lsp": server },
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["fake-overlay-lsp", server]]);

			const tool = new LspTool(makeLspSession(tempDir.path()));
			const initialCursor = fakeServer.received.length;
			const initialRequest = tool.execute("open-reference-overlay", {
				action: "references",
				file: sourcePath,
				line: 1,
				symbol: "target",
			});
			const initialOpen = await fakeServer.waitFor(message => message.method === "textDocument/didOpen", {
				after: initialCursor,
				label: "initial didOpen",
			});
			expect(openText(initialOpen.params)).toBe(oldText);
			await fakeServer.waitFor(
				message =>
					message.method === "textDocument/references" &&
					requestPosition(message.params).line === 0 &&
					requestPosition(message.params).character === 6,
				{ after: initialCursor, label: "initial references" },
			);
			await initialRequest;
			expect(events[0]).toEqual({ method: "textDocument/didOpen", text: oldText });

			await Bun.write(sourcePath, newText);
			const refreshCursor = fakeServer.received.length;
			const refreshedRequest = tool.execute("refresh-reference-overlay", {
				action: "references",
				file: sourcePath,
				line: 2,
				symbol: "freshSymbol",
			});
			const didChange = await fakeServer.waitFor(message => message.method === "textDocument/didChange", {
				after: refreshCursor,
				label: "external-disk didChange",
			});
			expect(changedText(didChange.params)).toBe(newText);
			await fakeServer.waitFor(
				message =>
					message.method === "textDocument/references" &&
					requestPosition(message.params).line === 1 &&
					requestPosition(message.params).character === 6,
				{ after: refreshCursor, label: "refreshed references" },
			);
			const refreshed = await refreshedRequest;

			const changeIndex = events.findIndex(event => event.method === "textDocument/didChange");
			const refreshedRequestIndex = events.findIndex(
				(event, index) =>
					index > changeIndex &&
					event.method === "textDocument/references" &&
					event.position?.line === 1 &&
					event.position.character === 6,
			);
			expect(changeIndex).toBeGreaterThanOrEqual(0);
			expect(events[changeIndex]?.text).toBe(newText);
			expect(refreshedRequestIndex).toBeGreaterThan(changeIndex);
			expect(textResult(refreshed)).toContain("console.log(freshSymbol)");
			expect(textResult(refreshed)).not.toContain("const unrelated = 0");

			const unchangedCursor = fakeServer.received.length;
			const unchangedRequest = tool.execute("unchanged-reference-overlay", {
				action: "references",
				file: sourcePath,
				line: 2,
				symbol: "freshSymbol",
			});
			await fakeServer.waitFor(
				message =>
					message.method === "textDocument/references" &&
					requestPosition(message.params).line === 1 &&
					requestPosition(message.params).character === 6,
				{ after: unchangedCursor, label: "unchanged references" },
			);
			await unchangedRequest;
			expect(events.filter(event => event.method === "textDocument/didChange")).toHaveLength(1);
		} finally {
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("reuses the listed code action kind when applying by title", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-code-action-context-");
		try {
			const sourcePath = path.join(tempDir.path(), "main.ts");
			await Bun.write(sourcePath, 'import { b, a } from "./values";\n');

			const requestedKinds: Array<string[] | undefined> = [];
			const executedCommands: string[] = [];
			installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							capabilities: {
								codeActionProvider: true,
								executeCommandProvider: { commands: ["_typescript.organizeImports"] },
							},
						},
					});
				} else if (message.method === "textDocument/codeAction") {
					const params = message.params as { context: { only?: string[] } };
					requestedKinds.push(params.context.only);
					const isOrganizeImports = params.context.only?.includes("source.organizeImports") === true;
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: isOrganizeImports
							? [
									{
										title: "Organize Imports",
										kind: "source.organizeImports.ts",
										command: {
											title: "Organize Imports",
											command: "_typescript.organizeImports",
											arguments: [sourcePath],
										},
									},
								]
							: [{ title: "Move to a new file", kind: "refactor.move.newFile" }],
					});
				} else if (message.method === "codeAction/resolve") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: message.params });
				} else if (message.method === "workspace/executeCommand") {
					const params = message.params as { command: string };
					executedCommands.push(params.command);
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});

			const server: ServerConfig = {
				command: "fake-lsp",
				resolvedCommand: process.execPath,
				fileTypes: ["ts"],
				rootMarkers: [],
			};
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: { "fake-lsp": server },
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["fake-lsp", server]]);

			const tool = new LspTool(makeLspSession(tempDir.path()));
			const listed = await tool.execute("list-organize-imports", {
				action: "code_actions",
				file: sourcePath,
				line: 1,
				symbol: "import",
				query: "source.organizeImports",
				apply: false,
			});
			expect(textResult(listed)).toContain("[source.organizeImports.ts] Organize Imports");

			const applied = await tool.execute("apply-organize-imports", {
				action: "code_actions",
				file: sourcePath,
				line: 1,
				symbol: "import",
				query: "Organize Imports",
				apply: true,
			});

			expect(textResult(applied)).toContain('Applied "Organize Imports"');
			expect(requestedKinds).toEqual([["source.organizeImports"], ["source.organizeImports"]]);
			expect(executedCommands).toEqual(["_typescript.organizeImports"]);
		} finally {
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("rename_file uses watched-file events when the server does not advertise file operations", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-rename-file-watched-");
		try {
			const sourceFile = path.join(tempDir.path(), "old.ts");
			const destFile = path.join(tempDir.path(), "new.ts");
			await Bun.write(sourceFile, "export const value = 42;\n");

			const sourceUri = fileToUri(sourceFile);
			const destUri = fileToUri(destFile);
			const peer = fakeServer();
			const server: ServerConfig = { command: "test-lsp", fileTypes: ["ts"], rootMarkers: [] };
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: { "test-lsp": server },
				idleTimeoutMs: undefined,
			});
			const client = await lspClient.getOrCreateClient(server, tempDir.path(), 1_000);
			await lspClient.ensureFileOpen(client, sourceFile);
			await peer.waitFor(message => message.method === "textDocument/didOpen");
			const cursor = peer.received.length;

			vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);

			const tool = new LspTool(makeLspSession(tempDir.path()));
			await tool.execute("rename-file-watched-test", {
				action: "rename_file",
				file: sourceFile,
				new_name: destFile,
				timeout: 5,
			});

			const watched = await peer.waitFor(message => message.method === "workspace/didChangeWatchedFiles", {
				after: cursor,
			});
			const messages = peer.received.slice(cursor);
			expect(messages.some(message => message.method === "workspace/willRenameFiles")).toBe(false);
			expect(messages).toContainEqual({
				jsonrpc: "2.0",
				method: "textDocument/didClose",
				params: { textDocument: { uri: sourceUri } },
			});
			expect(watched.params).toEqual({
				changes: [
					{ uri: sourceUri, type: 3 },
					{ uri: destUri, type: 1 },
				],
			});
			expect(messages.some(message => message.method === "workspace/didRenameFiles")).toBe(false);
			expect(fs.existsSync(sourceFile)).toBe(false);
			expect(fs.existsSync(destFile)).toBe(true);
		} finally {
			await lspClient.shutdownAll();
			configCache.delete(tempDir.path());
			vi.restoreAllMocks();
			tempDir.removeSync();
		}
	});

	it("request action forwards explicit JSON payload verbatim, including null for concrete files", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-request-payload-");
		try {
			const filePath = path.join(tempDir.path(), "index.ts");
			await Bun.write(filePath, "export const value = 1;\n");
			const server: ServerConfig = { command: "test-lsp", fileTypes: ["ts"], rootMarkers: [] };
			fakeServer();
			const client = await lspClient.getOrCreateClient(server, tempDir.path(), 1_000);

			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: { "test-lsp": server },
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
			const ensureFileOpenSpy = vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();

			const captured: Array<{ method: string; params: unknown }> = [];
			vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_c, method, requestParams) => {
				captured.push({ method, params: requestParams });
				return null;
			});

			const tool = new LspTool(makeLspSession(tempDir.path()));
			await tool.execute("request-payload", {
				action: "request",
				query: "workspace/executeCommand",
				payload: JSON.stringify({ command: "_typescript.organizeImports", arguments: ["a.ts"] }),
				timeout: 5,
			});

			expect(captured).toHaveLength(1);
			expect(captured[0]?.method).toBe("workspace/executeCommand");
			expect(captured[0]?.params).toEqual({
				command: "_typescript.organizeImports",
				arguments: ["a.ts"],
			});

			await tool.execute("request-null-payload", {
				action: "request",
				file: filePath,
				query: "shutdown",
				payload: "null",
				timeout: 5,
			});

			expect(captured).toHaveLength(2);
			expect(captured[1]).toEqual({ method: "shutdown", params: null });
			expect(ensureFileOpenSpy).toHaveBeenCalledTimes(1);
			expect(ensureFileOpenSpy.mock.calls[0]?.slice(0, 2)).toEqual([client, filePath]);
		} finally {
			vi.restoreAllMocks();
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("keeps the target's newer overlay in includeText saves after a dependency refresh", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-save-overlay-");
		try {
			const target = path.join(tempDir.path(), "main.ts");
			const dependency = path.join(tempDir.path(), "dependency.ts");
			const diskTarget = 'import { value } from "./dependency";\nvalue;\n';
			const overlayTarget = 'import { value } from "./dependency";\nconst latest = value;\n';
			const updatedDependency = "export const value = 2;\n";
			await Bun.write(target, diskTarget);
			await Bun.write(dependency, "export const value = 1;\n");
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: { capabilities: { textDocumentSync: { save: { includeText: true } } } },
					});
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const config: ServerConfig = { command: "save-overlay-lsp", fileTypes: [".ts"], rootMarkers: [] };
			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			await lspClient.ensureFileOpen(client, target);
			await lspClient.ensureFileOpen(client, dependency);
			await lspClient.syncContent(client, target, overlayTarget);
			await server.waitFor(message => message.method === "textDocument/didChange");
			await Bun.write(dependency, updatedDependency);
			const cursor = server.received.length;

			await lspClient.prepareFileForRequest(client, target, { preserveTargetOverlay: true });
			const saved = await server.waitFor(message => message.method === "textDocument/didSave", { after: cursor });
			expect(saved.params).toEqual({ textDocument: { uri: fileToUri(target) }, text: overlayTarget });
			const changes = server.received.slice(cursor).filter(message => message.method === "textDocument/didChange");
			expect(changes.map(message => message.params)).toEqual([
				{
					textDocument: { uri: fileToUri(dependency), version: 2 },
					contentChanges: [{ text: updatedDependency }],
				},
			]);
			expect(await Bun.file(target).text()).toBe(diskTarget);
		} finally {
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it.each([false, true])("serializes a save behind a pending content sync (includeText: %s)", async includeText => {
		const tempDir = TempDir.createSync("@omp-lsp-save-sync-order-");
		const releaseSync = Promise.withResolvers<void>();
		let syncing: Promise<void> | undefined;
		let saving: Promise<void> | undefined;
		try {
			const target = path.join(tempDir.path(), "main.ts");
			const diskContent = "export const value = 1;\n";
			const overlayContent = "export const value = 2;\n";
			await Bun.write(target, diskContent);
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: { capabilities: { textDocumentSync: { save: { includeText } } } },
					});
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const config: ServerConfig = { command: "save-sync-order-lsp", fileTypes: [".ts"], rootMarkers: [] };
			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			await lspClient.ensureFileOpen(client, target);
			const flushEntered = Promise.withResolvers<void>();
			let blockNextFlush = true;
			vi.spyOn(server.proc.stdin, "flush").mockImplementation(async () => {
				if (blockNextFlush) {
					blockNextFlush = false;
					flushEntered.resolve();
					await releaseSync.promise;
				}
				return 0;
			});
			syncing = lspClient.syncContent(client, target, overlayContent);
			await flushEntered.promise;
			if (!includeText) await fs.promises.unlink(target);
			saving = lspClient.notifySaved(client, target);
			await Promise.resolve();
			releaseSync.resolve();
			await Promise.all([syncing, saving]);

			const saved = await server.waitFor(message => message.method === "textDocument/didSave");
			expect(saved.params).toEqual({
				textDocument: { uri: fileToUri(target) },
				...(includeText ? { text: overlayContent } : {}),
			});
			if (includeText) expect(await Bun.file(target).text()).toBe(diskContent);
		} finally {
			releaseSync.resolve();
			await Promise.allSettled([syncing, saving]);
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("status does not mark an unstarted same-command server as ready", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-status-cache-key-");
		try {
			const jsonServer: ServerConfig = {
				command: "shared-wrapper",
				args: ["json-ls", "--stdio"],
				fileTypes: [".json"],
				rootMarkers: ["."],
			};
			const csharpServer: ServerConfig = {
				command: "shared-wrapper",
				args: ["csharp-ls", "--stdio"],
				fileTypes: [".cs"],
				rootMarkers: ["."],
			};
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: {
					"vscode-json-language-server": jsonServer,
					"csharp-ls": csharpServer,
				},
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspClient, "getActiveClients").mockReturnValue([
				{
					name: "shared-wrapper",
					clientKey: lspClient.getLspClientKey(jsonServer, tempDir.path()),
					status: "ready",
					fileTypes: [".json"],
				},
			]);

			const result = await new LspTool(makeLspSession(tempDir.path())).execute("status-cache-key", {
				action: "status",
			});
			const output = result.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");

			expect(output).toContain("vscode-json-language-server (ready)");
			expect(output).toContain("csharp-ls (configured, not started)");
		} finally {
			vi.restoreAllMocks();
			tempDir.removeSync();
		}
	});

	it("uses rust-analyzer/reloadWorkspace for a rust-analyzer client", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-reload-rust-analyzer-");
		try {
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
				} else if (message.method === "rust-analyzer/reloadWorkspace") {
					expect(message.params).toBeUndefined();
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const config: ServerConfig = { command: "rust-analyzer", fileTypes: [".rs"], rootMarkers: [] };
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { rust: config }, idleTimeoutMs: undefined });

			await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			const genericNotificationsBeforeReload = server.received.filter(
				message => message.method === "workspace/didChangeConfiguration",
			).length;

			const tool = new LspTool(makeLspSession(tempDir.path()));
			const result = await tool.execute("reload-rust-analyzer", { action: "reload", file: "*" });

			expect(textResult(result)).toContain("Reloaded rust");
			expect(server.received.filter(message => message.method === "rust-analyzer/reloadWorkspace")).toHaveLength(1);
			expect(server.received.filter(message => message.method === "workspace/didChangeConfiguration")).toHaveLength(
				genericNotificationsBeforeReload,
			);
			expect(server.killed).toBe(false);
		} finally {
			vi.restoreAllMocks();
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("file reload sends tsgo only the generic reload notification", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-reload-tsgo-file-");
		try {
			fs.writeFileSync(path.join(tempDir.path(), "main.ts"), "export const value = 1;\n");
			let sawRustReload = false;
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
				} else if (message.method === "rust-analyzer/reloadWorkspace") {
					sawRustReload = true;
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						error: { code: -32_600, message: "Invalid Request" },
					});
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const config: ServerConfig = { command: "tsgo", fileTypes: [".ts"], rootMarkers: [] };
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { tsgo: config }, idleTimeoutMs: undefined });

			const tool = new LspTool(makeLspSession(tempDir.path()));
			const result = await tool.execute("reload-tsgo-file", { action: "reload", file: "main.ts" });
			await server.waitFor(message => message.method === "workspace/didChangeConfiguration");

			expect(sawRustReload).toBe(false);
			expect(textResult(result)).toContain("Reloaded tsgo");
			expect(server.killed).toBe(false);
		} finally {
			vi.restoreAllMocks();
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("file reload reconciles stale dependency overlays before notifying tsgo", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-reload-tsgo-overlay-");
		try {
			const mainFile = path.join(tempDir.path(), "main.ts");
			const dependencyFile = path.join(tempDir.path(), "dependency.ts");
			const oldDependency = "export function startCreate(): void {}\n";
			const newDependency = "export function startCreate(initialPrompt?: string): void {}\n";
			await Bun.write(mainFile, 'import { startCreate } from "./dependency";\nstartCreate("prompt");\n');
			await Bun.write(dependencyFile, oldDependency);

			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const config: ServerConfig = { command: "tsgo", fileTypes: [".ts"], rootMarkers: [] };
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { tsgo: config }, idleTimeoutMs: undefined });

			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);
			await lspClient.ensureFileOpen(client, dependencyFile);
			await Bun.write(dependencyFile, newDependency);
			const reloadCursor = server.received.length;

			const result = await new LspTool(makeLspSession(tempDir.path())).execute("reload-tsgo-overlay", {
				action: "reload",
				file: "main.ts",
			});
			const reloadMessages = server.received.slice(reloadCursor);
			const dependencyChange = reloadMessages.find(message => {
				if (message.method !== "textDocument/didChange") return false;
				const params = message.params as { textDocument?: { uri?: string } } | undefined;
				return params?.textDocument?.uri === fileToUri(dependencyFile);
			});
			const changeIndex = reloadMessages.indexOf(dependencyChange!);
			const reloadIndex = reloadMessages.findIndex(message => message.method === "workspace/didChangeConfiguration");

			expect(textResult(result)).toContain("Reloaded tsgo");
			expect(dependencyChange?.params).toMatchObject({ contentChanges: [{ text: newDependency }] });
			expect(changeIndex).toBeGreaterThanOrEqual(0);
			expect(reloadIndex).toBeGreaterThan(changeIndex);
		} finally {
			vi.restoreAllMocks();
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("forces teardown when the exit notification cannot drain", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-exit-drain-");
		try {
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				}
			});
			const config: ServerConfig = { command: "fake-exit-drain", fileTypes: [".ts"], rootMarkers: [] };
			const client = await lspClient.getOrCreateClient(config, tempDir.path());
			const deadline = new AbortController();
			vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
			const blocked = Promise.withResolvers<void>();
			vi.spyOn(server.proc.stdin, "flush").mockImplementation(() =>
				server.received.at(-1)?.method === "exit" ? blocked.promise : 0,
			);

			const shutdown = lspClient.shutdownClientInstance(client);
			await server.waitFor(message => message.method === "exit");
			deadline.abort(new Error("shutdown deadline"));

			expect(await shutdown).toBe(true);
			expect(server.killed).toBe(true);
			expect(lspClient.getActiveClients().some(active => active.name === config.command)).toBe(false);
			blocked.resolve();
		} finally {
			vi.restoreAllMocks();
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});

	it("retries jdtls once when the first initialization exits cleanly", async () => {
		const first = installFakeLsp((message, server) => {
			if (message.method === "initialize") server.exit(0);
		});
		const second = installFakeLsp((message, server) => {
			if (message.method === "initialize") {
				server.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
			} else if (message.method === "shutdown") {
				server.send({ jsonrpc: "2.0", id: message.id, result: null });
			} else if (message.method === "exit") {
				server.exit(0);
			}
		});
		const spawn = vi.spyOn(piUtils.ptree, "spawn");
		spawn.mockReset();
		spawn
			.mockReturnValueOnce(first.proc as unknown as piUtils.ptree.ChildProcess<"pipe">)
			.mockReturnValue(second.proc as unknown as piUtils.ptree.ChildProcess<"pipe">);
		const tempDir = TempDir.createSync("@omp-lsp-jdtls-clean-exit-");
		try {
			const config: ServerConfig = { command: "jdtls", fileTypes: [".java"], rootMarkers: [] };

			const client = await lspClient.getOrCreateClient(config, tempDir.path(), 1_000);

			expect(client.status).toBe("ready");
			expect(spawn).toHaveBeenCalledTimes(2);
			expect(first.received.some(message => message.method === "initialize")).toBe(true);
			expect(second.received.some(message => message.method === "initialize")).toBe(true);
		} finally {
			await lspClient.shutdownAll();
			tempDir.removeSync();
		}
	});
});

describe("lsp TypeScript semantic project readiness", () => {
	interface ProjectFixture {
		tool: LspTool;
		server: FakeLspServer;
		source: string;
		project: string;
		tsserverPath: string;
		setDisabled(disabled: boolean): void;
	}

	async function withProject(
		options: {
			disabled?: boolean;
			referencesError?: string;
			serverName?: string;
			advertiseProjectInfo?: boolean;
			abortProjectInfo?: AbortController;
		},
		run: (fixture: ProjectFixture) => Promise<void>,
	): Promise<void> {
		const tempDir = TempDir.createSync("@omp-lsp-semantic-project-");
		const root = tempDir.path();
		try {
			const projectRoot = path.join(root, "client");
			const source = path.join(projectRoot, "src", "service.js");
			const consumer = path.join(projectRoot, "src", "consumer.js");
			const project = path.join(projectRoot, "jsconfig.json");
			const tsserverPath = path.join(root, "compiler", "tsserver.js");
			await Bun.write(path.join(root, "package.json"), "{}\n");
			await Bun.write(path.join(root, "other", "package.json"), "{}\n");
			await Bun.write(project, '{"include":["src/**/*.js"]}\n');
			await Bun.write(source, "export const updateRegion = () => {};\n");
			await Bun.write(consumer, 'import { updateRegion } from "./service.js";\nupdateRegion();\n');

			const advertiseProjectInfo = options.advertiseProjectInfo ?? true;
			let disabled = options.disabled ?? false;
			let workspaceUri = "";
			let semanticProjectLoaded = !advertiseProjectInfo;
			const openDocuments = new Set<string>();
			const server = installFakeLsp((message, srv) => {
				if (message.method === "initialize") {
					workspaceUri = (message.params as { rootUri: string }).rootUri;
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							capabilities: {
								executeCommandProvider: {
									commands: advertiseProjectInfo ? ["typescript.tsserverRequest"] : ["unrelated.command"],
								},
							},
						},
					});
					if (advertiseProjectInfo) {
						srv.send({
							jsonrpc: "2.0",
							method: "window/logMessage",
							params: {
								type: 3,
								message: `Using Typescript version (user-setting) 5.9.3 from path "${tsserverPath}"`,
							},
						});
						srv.send({
							jsonrpc: "2.0",
							method: "$/typescriptVersion",
							params: { version: "5.9.3", source: "user-setting" },
						});
					}
					// Initial progress has finished before didOpen. It cannot establish
					// that the lazily opened file has a usable semantic project.
					srv.send({
						jsonrpc: "2.0",
						method: "$/progress",
						params: { token: "startup", value: { kind: "end" } },
					});
				} else if (message.method === "textDocument/didOpen") {
					const uri = documentUri(message.params);
					if (uri) openDocuments.add(uri);
				} else if (message.method === "workspace/executeCommand") {
					const params = message.params as {
						command: string;
						arguments: [string, unknown, { executionTarget?: number }];
					};
					if (options.abortProjectInfo) {
						options.abortProjectInfo.abort();
						return;
					}
					if (
						!advertiseProjectInfo ||
						params.command !== "typescript.tsserverRequest" ||
						params.arguments[0] !== "projectInfo" ||
						params.arguments[2]?.executionTarget !== 0
					) {
						srv.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unsupported" } });
					} else if (workspaceUri !== fileToUri(projectRoot) || !openDocuments.has(fileToUri(source))) {
						srv.send({ jsonrpc: "2.0", id: message.id, error: { code: 1, message: "No Project." } });
					} else {
						semanticProjectLoaded = true;
						srv.send({
							jsonrpc: "2.0",
							id: message.id,
							result: { body: { configFileName: project, languageServiceDisabled: disabled } },
						});
					}
				} else if (message.method === "textDocument/references") {
					if (disabled || !semanticProjectLoaded || options.referencesError) {
						srv.send({
							jsonrpc: "2.0",
							id: message.id,
							error: { code: 1, message: options.referencesError ?? "<semantic> No Project." },
						});
					} else {
						srv.send({
							jsonrpc: "2.0",
							id: message.id,
							result: [
								{
									uri: fileToUri(source),
									range: { start: { line: 0, character: 13 }, end: { line: 0, character: 25 } },
								},
								{
									uri: fileToUri(consumer),
									range: { start: { line: 1, character: 0 }, end: { line: 1, character: 12 } },
								},
							],
						});
					}
				} else if (message.method === "textDocument/documentSymbol") {
					srv.send({
						jsonrpc: "2.0",
						id: message.id,
						result: [
							{
								name: "updateRegion",
								kind: 13,
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 37 } },
								selectionRange: { start: { line: 0, character: 13 }, end: { line: 0, character: 25 } },
							},
						],
					});
				} else if (message.method === "shutdown") {
					srv.send({ jsonrpc: "2.0", id: message.id, result: null });
				} else if (message.method === "exit") {
					srv.exit(0);
				}
			});
			const serverName = options.serverName ?? "typescript-language-server";
			const serverConfig: ServerConfig = {
				command: serverName,
				resolvedCommand: serverName,
				fileTypes: [".js"],
				rootMarkers: ["jsconfig.json", "package.json"],
			};
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { [serverName]: serverConfig } });
			const tool = new LspTool(makeLspSession(root));
			await run({
				tool,
				server,
				source,
				project,
				tsserverPath,
				setDisabled(value) {
					disabled = value;
				},
			});
		} finally {
			await lspClient.shutdownAll();
			configCache.delete(root);
			tempDir.removeSync();
		}
	}

	const referencesParams = {
		action: "references" as const,
		file: "client/src/service.js",
		line: 1,
		symbol: "updateRegion",
		timeout: 20,
	};

	function projectStates(project: string) {
		return lspClient.getActiveClients().find(client => client.cwd === path.dirname(project))?.semanticProjects;
	}

	it("returns cross-file references after opening the nested client's semantic project", async () => {
		await withProject({}, async ({ tool, source, project }) => {
			const result = await tool.execute("nested-js-references", referencesParams);
			const output = textResult(result).replaceAll("\\", "/");
			expect(result.details?.success).toBe(true);
			expect(output).toContain("client/src/service.js");
			expect(output).toContain("client/src/consumer.js");
			expect(output).toContain("updateRegion();");
			expect(projectStates(project)).toMatchObject([
				{ file: source, project, status: "available", languageServiceDisabled: false },
			]);
		});
	});

	it("identifies a disabled project before issuing references and reports its nested status", async () => {
		await withProject({ disabled: true }, async ({ tool, server, source, project, tsserverPath }) => {
			const result = await tool.execute("disabled-js-references", referencesParams);
			expect(result.details?.success).toBe(false);
			expect(textResult(result)).toContain(project);
			expect(textResult(result)).toContain(tsserverPath);
			expect(server.received.filter(message => message.method === "textDocument/references")).toHaveLength(0);
			expect(projectStates(project)).toMatchObject([
				{ file: source, project, status: "unavailable", languageServiceDisabled: true },
			]);
			const status = await tool.execute("disabled-project-status", { action: "status" });
			expect(textResult(status)).toContain("semantic unavailable in client");
			expect(textResult(status)).toContain(project);
			expect(textResult(status)).not.toContain("configured, not started)");

			// Disabling semantics must not disable the server's syntax-only surface.
			const symbols = await tool.execute("disabled-project-syntax", {
				action: "symbols",
				file: referencesParams.file,
			});
			expect(symbols.details?.success).toBe(true);
			expect(textResult(symbols)).toContain("updateRegion @ line 1");
			expect(projectStates(project)?.[0]?.languageServiceDisabled).toBe(true);
		});
	});

	it("rechecks the project after its semantic service is re-enabled", async () => {
		await withProject({ disabled: true }, async ({ tool, source, project, setDisabled }) => {
			const unavailable = await tool.execute("disabled-before-config-change", referencesParams);
			expect(unavailable.details?.success).toBe(false);
			setDisabled(false);
			const available = await tool.execute("enabled-after-config-change", referencesParams);
			expect(available.details?.success).toBe(true);
			expect(textResult(available).replaceAll("\\", "/")).toContain("client/src/consumer.js");
			expect(projectStates(project)).toMatchObject([
				{ file: source, project, status: "available", languageServiceDisabled: false },
			]);
		});
	});

	it("preserves a real No Project diagnosis and does not retry the failing references", async () => {
		const diagnosis =
			"<semantic> TypeScript Server Error (5.9.3)\nno   PROJECT\n    at getReferences (tsserver.js:1:1)";
		await withProject({ referencesError: diagnosis }, async ({ tool, server, source, project }) => {
			const result = await tool.execute("unavailable-real-diagnosis", referencesParams);
			expect(result.details?.success).toBe(false);
			expect(textResult(result).startsWith(`LSP error: LSP error 1: ${diagnosis}`)).toBe(true);
			expect(server.received.filter(message => message.method === "textDocument/references")).toHaveLength(1);
			expect(projectStates(project)).toMatchObject([
				{
					file: source,
					project,
					status: "unavailable",
					languageServiceDisabled: undefined,
					error: `LSP error 1: ${diagnosis}`,
				},
			]);
		});
	});

	for (const serverName of ["typescript-native", "csharp-ls"]) {
		it(`keeps ${serverName} references working without a TLS-specific command`, async () => {
			await withProject({ serverName, advertiseProjectInfo: false }, async ({ tool, server }) => {
				const result = await tool.execute("other-server-references", referencesParams);
				expect(result.details?.success).toBe(true);
				expect(textResult(result).replaceAll("\\", "/")).toContain("client/src/consumer.js");
				expect(server.received.filter(message => message.method === "workspace/executeCommand")).toHaveLength(0);
			});
		});
	}

	it("honors caller cancellation while waiting for semantic projectInfo", async () => {
		const controller = new AbortController();
		await withProject({ abortProjectInfo: controller }, async ({ tool, server }) => {
			await expect(tool.execute("abort-project-info", referencesParams, controller.signal)).rejects.toBeInstanceOf(
				ToolAbortError,
			);
			expect(server.received.filter(message => message.method === "textDocument/references")).toHaveLength(0);
		});
	});
});

describe("LSP ty executable discovery", () => {
	it("auto-detects ty when its binary and Python root markers are present", async () => {
		const tempDir = TempDir.createSync("@omp-lsp-ty-detect-");
		const resolvedTy = path.join(tempDir.path(), "bin", "ty");
		await Bun.write(resolvedTy, "");
		vi.spyOn(piUtils, "$which").mockImplementation(command => (command === "ty" ? resolvedTy : null));
		try {
			await Bun.write(path.join(tempDir.path(), "pyproject.toml"), '[project]\nname = "demo"\n');
			const config = loadConfig(tempDir.path());
			expect(config.servers.ty?.resolvedCommand).toBe(resolvedTy);
			expect(config.servers.ty?.command).toBe("ty");
			expect(config.servers.ty?.args).toEqual(["server"]);
			expect(serverNames(path.join(tempDir.path(), "module.py"), config)).toContain("ty");
		} finally {
			tempDir.removeSync();
		}
	});
});
