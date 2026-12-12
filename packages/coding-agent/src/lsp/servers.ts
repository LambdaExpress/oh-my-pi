import * as os from "node:os";
import * as path from "node:path";
import { logger, normalizePathForComparison, pathIsWithinLexical } from "@oh-my-pi/pi-utils";
import { throwIfAborted } from "../tools/tool-errors";
import {
	getActiveClients,
	getActiveOrPendingClient,
	getOrCreateClient,
	isRustAnalyzerClient,
	isTypeScriptLanguageServerClient,
	listCargoManifests,
	type LspServerStatus,
	notifySaved,
	reconcileOpenFilesFromDisk,
	refreshFile,
	refreshOpenFiles,
	sendNotification,
	sendRequest,
	shutdownClientServer,
	syncContent,
	WARMUP_TIMEOUT_MS,
} from "./client";
import { getConfig, getServersForFile, hasRootMarkers, type LspConfig, type LspSourcePolicy } from "./config";
import type { LspClient, ServerConfig } from "./types";
import { uriToFile } from "./uri";

/**
 * LSP actions that do not mutate the workspace or language-server state.
 * Anything not in this set (rename, code_actions with apply, rename_file,
 * reload, raw request, etc.) is classified as write-tier.
 */
export const LSP_READONLY_ACTIONS: ReadonlySet<string> = new Set([
	"diagnostics",
	"definition",
	"type_definition",
	"implementation",
	"references",
	"hover",
	"symbols",
	"status",
	"capabilities",
]);

export interface LspStartupServerInfo {
	name: string;
	status: "connecting" | "ready" | "error" | "available";
	fileTypes: string[];
	error?: string;
}

/** Result from warming up LSP servers */
export interface LspWarmupResult {
	servers: Array<LspStartupServerInfo & { status: "ready" | "error" }>;
}

/** Options for warming up LSP servers */
export interface LspWarmupOptions {
	/** Called when starting to connect to servers */
	onConnecting?: (serverNames: string[]) => void;
}

export function discoverStartupLspServers(
	cwd: string,
	sourcePolicy: LspSourcePolicy,
	status: LspStartupServerInfo["status"] = "connecting",
): LspStartupServerInfo[] {
	const config = getConfig(cwd, sourcePolicy);
	return getLspServers(config).map(([name, serverConfig]) => ({
		name,
		status,
		fileTypes: serverConfig.fileTypes,
	}));
}

/**
 * Warm up LSP servers for a directory by connecting to all detected servers.
 * This should be called at startup to avoid cold-start delays.
 *
 * @param cwd - Working directory to detect and start servers for
 * @param options - Optional callbacks for progress reporting
 * @returns Status of each server that was started
 */
export async function warmupLspServers(
	cwd: string,
	sourcePolicy: LspSourcePolicy,
	options?: LspWarmupOptions,
): Promise<LspWarmupResult> {
	const config = getConfig(cwd, sourcePolicy);
	const servers: LspWarmupResult["servers"] = [];
	const lspServers = getLspServers(config);

	// Notify caller which servers we're connecting to
	if (lspServers.length > 0 && options?.onConnecting) {
		options.onConnecting(lspServers.map(([name]) => name));
	}

	// Start all detected servers in parallel with a short timeout
	// Servers that don't respond quickly will be initialized lazily on first use
	const results = await Promise.allSettled(
		lspServers.map(async ([name, serverConfig]) => {
			const client = await getOrCreateClient(serverConfig, cwd, serverConfig.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS);
			return { name, client, fileTypes: serverConfig.fileTypes };
		}),
	);

	for (let i = 0; i < results.length; i++) {
		const result = results[i];
		const [name, serverConfig] = lspServers[i];
		if (result.status === "fulfilled") {
			servers.push({
				name: result.value.name,
				status: "ready",
				fileTypes: result.value.fileTypes,
			});
		} else {
			const errorMsg = result.reason?.message ?? String(result.reason);
			logger.warn("LSP server failed to start", { server: name, error: errorMsg });
			servers.push({
				name,
				status: "error",
				fileTypes: serverConfig.fileTypes,
				error: errorMsg,
			});
		}
	}

	return { servers };
}

/**
 * Get status of currently active LSP servers.
 */
export function getLspStatus(): LspServerStatus[] {
	return getActiveClients();
}

/**
 * Sync in-memory file content to all applicable LSP servers.
 * Sends didOpen (if new) or didChange (if already open).
 *
 * @param absolutePath - Absolute path to the file
 * @param content - The new file content
 * @param cwd - Working directory for LSP config resolution
 * @param servers - Servers to sync to
 */
export async function syncFileContent(
	absolutePath: string,
	content: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	createMissing = true,
): Promise<void> {
	await forEachServerClient(servers, cwd, signal, createMissing, absolutePath, async client => {
		throwIfAborted(signal);
		await syncContent(client, absolutePath, content, signal);
	});
}

/**
 * Notify all LSP servers that a file was saved.
 * Assumes content was already synced via syncFileContent.
 *
 * @param absolutePath - Absolute path to the file
 * @param cwd - Working directory for LSP config resolution
 * @param servers - Servers to notify
 */
export async function notifyFileSaved(
	absolutePath: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	createMissing = true,
): Promise<void> {
	await forEachServerClient(servers, cwd, signal, createMissing, absolutePath, client =>
		notifySaved(client, absolutePath, signal),
	);
}

/**
 * Runs `action` on every LSP server's client, settling all of them: custom linters are
 * skipped, and without `createMissing` only already running or starting clients are used.
 */
async function forEachServerClient(
	servers: Array<[string, ServerConfig]>,
	cwd: string,
	signal: AbortSignal | undefined,
	createMissing: boolean,
	filePath: string,
	action: (client: LspClient) => Promise<void>,
): Promise<void> {
	throwIfAborted(signal);
	await Promise.allSettled(
		servers.map(async ([_serverName, serverConfig]) => {
			throwIfAborted(signal);
			if (serverConfig.createClient) {
				return;
			}
			const serverCwd = getLspFileCwd(filePath, serverConfig, cwd);
			const client = createMissing
				? await getOrCreateClient(serverConfig, serverCwd, undefined, signal)
				: await getActiveOrPendingClient(serverConfig, serverCwd, signal);
			if (!client) return;
			await action(client);
		}),
	);
	throwIfAborted(signal);
}

/**
 * Find a marker-bearing ancestor without leaving the file's Git checkout.
 * Solutions take precedence over individual MSBuild projects so sibling callers
 * are visible. Specific markers (including relocated worktree basenames) take
 * precedence over generic `.`/`.git` roots.
 */
export function findLspProjectRoot(filePath: string, rootMarkers: string[]): string | null {
	const ancestors: string[] = [];
	for (let dir = path.dirname(path.resolve(filePath)); ;) {
		ancestors.push(dir);
		// Linked worktrees have a .git *file*, ordinary checkouts a directory.
		// Neither may inherit a project from an enclosing checkout.
		if (hasRootMarkers(dir, [".git"])) break;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const markers = rootMarkers.map(marker => marker.replaceAll("\\", "/"));
	const generic = markers.filter(marker => marker === "." || marker === ".git");
	const specific = markers.filter(marker => marker !== "." && marker !== ".git");
	const solution = (marker: string): boolean => /\.(?:sln|slnx|slnf)$/i.test(marker);
	const findRoot = (candidates: string[]): string | undefined =>
		candidates.length > 0 ? ancestors.find(dir => hasRootMarkers(dir, candidates)) : undefined;
	for (const candidates of [specific.filter(solution), specific.filter(marker => !solution(marker))]) {
		const exactRoot = findRoot(candidates);
		if (exactRoot) return exactRoot;
		// A main-checkout-relative prefix need not exist in a separate worktree.
		// Keep explicit basenames ahead of broad wildcard fallbacks.
		const basenames = candidates
			.filter(marker => marker.includes("/"))
			.map(marker => marker.slice(marker.lastIndexOf("/") + 1))
			.filter(marker => marker !== "" && marker !== "." && marker !== ".." && marker !== ".git");
		for (const glob of [false, true]) {
			const fallbackRoot = findRoot(basenames.filter(marker => marker.includes("*") === glob));
			if (fallbackRoot) return fallbackRoot;
		}
	}
	return findRoot(generic) ?? null;
}

/** Resolve every concrete tool target independently, never into an unrelated session checkout. */
export function getLspFileCwd(filePath: string, config: ServerConfig, sessionCwd: string): string {
	const root = findLspProjectRoot(filePath, config.rootMarkers) ?? findLspProjectRoot(filePath, [".git"]);
	if (root) {
		const normalizedRoot = normalizePathForComparison(root);
		// Touching a dotfiles checkout must not make an unrelated server index home.
		if (
			!pathIsWithinLexical(normalizedRoot, normalizePathForComparison(os.homedir())) ||
			normalizedRoot === normalizePathForComparison(sessionCwd)
		)
			return root;
	}
	const relative = path.relative(path.resolve(sessionCwd), path.resolve(filePath));
	return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
		? path.dirname(path.resolve(filePath))
		: sessionCwd;
}

function isCustomLinter(serverConfig: ServerConfig): boolean {
	return Boolean(serverConfig.createClient);
}

export function splitServers(servers: Array<[string, ServerConfig]>): {
	lspServers: Array<[string, ServerConfig]>;
	customLinterServers: Array<[string, ServerConfig]>;
} {
	const lspServers: Array<[string, ServerConfig]> = [];
	const customLinterServers: Array<[string, ServerConfig]> = [];
	for (const entry of servers) {
		if (isCustomLinter(entry[1])) {
			customLinterServers.push(entry);
		} else {
			lspServers.push(entry);
		}
	}
	return { lspServers, customLinterServers };
}

export function getLspServers(config: LspConfig): Array<[string, ServerConfig]> {
	return (Object.entries(config.servers) as Array<[string, ServerConfig]>).filter(
		([, serverConfig]) => !isCustomLinter(serverConfig),
	);
}

export function getLspServersForFile(config: LspConfig, filePath: string): Array<[string, ServerConfig]> {
	return getServersForFile(config, filePath).filter(([, serverConfig]) => !isCustomLinter(serverConfig));
}

export function getLspServerForFile(config: LspConfig, filePath: string): [string, ServerConfig] | null {
	const servers = getLspServersForFile(config, filePath);
	return servers.length > 0 ? servers[0] : null;
}

export function isProjectAwareLspServer(serverConfig: ServerConfig): boolean {
	return !serverConfig.createClient && !serverConfig.isLinter;
}

export function isCsharpLspServer(serverName: string, config: ServerConfig): boolean {
	return (
		serverName === "csharp-ls" ||
		config.languageId === "csharp" ||
		config.fileTypes.some(fileType => /^\.?csx?$/i.test(fileType))
	);
}

/** True when an LSP error indicates the server doesn't implement the requested method. */
export function isMethodNotFoundError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const msg = err.message.toLowerCase();
	return (
		msg.includes("method not found") ||
		msg.includes("unhandled method") ||
		msg.includes("not supported") ||
		msg.includes("-32601")
	);
}

/**
 * True when an LSP error is the TypeScript server's "No Project." failure.
 *
 * tsserver raises it when the queried file has no ScriptInfo in the server or
 * when the project that owns the file has its language service disabled — a
 * JavaScript project over the server's non-TS file-size budget, for example.
 * typescript-language-server 6.x does not forward `projectLanguageServiceState`;
 * OMP checks its advertised projectInfo command before semantic requests, but
 * older/custom servers can still expose only the raw failure. Match on message
 * text alone is too broad (any server can say "no project"), so the server identity
 * must look like tsserver underneath: the packaged names, or a command basename
 * of `typescript-language-server`/`tsc`/`tsgo`.
 */
export function isTypeScriptNoProjectError(serverName: string, serverConfig: ServerConfig, err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const commandPath = serverConfig.resolvedCommand ?? serverConfig.command;
	const command = path.basename(commandPath).replace(/\.(?:exe|cmd|bat)$/i, "");
	const isTypeScriptServer =
		serverName === "typescript-language-server" ||
		serverName === "typescript-native" ||
		command === "typescript-language-server" ||
		command === "tsc" ||
		command === "tsgo";
	if (!isTypeScriptServer) return false;
	// tsserver sends `No Project.` embedded in a server stack dump; match the
	// phrase while tolerating case and inner whitespace.
	return /\bno\s+project\b/i.test(err.message);
}

/**
 * Build the params for the generic `workspace/didChangeConfiguration` reload.
 *
 * The handshake in `client.ts` pushes `{ settings: config.settings ?? {} }` right
 * after `initialized`, so a reload has to echo those same settings back. A bare
 * `{}` is well-formed LSP, but it means "the configuration is now empty" — the
 * opposite of a refresh. Servers that key behaviour off their configuration
 * (formatter options, analysis toggles, per-workspace overrides) silently drop it
 * and serve the rest of the session on defaults, so `lsp reload` ends up erasing
 * the configured settings instead of re-applying them (issue #8383).
 */
export function reloadConfigurationParams(config: ServerConfig): { settings: Record<string, unknown> } {
	return { settings: config.settings ?? {} };
}

export async function reloadServer(client: LspClient, serverName: string, signal?: AbortSignal): Promise<string> {
	throwIfAborted(signal);
	await reconcileOpenFilesFromDisk(client, signal, undefined, "close");
	if (isCsharpLspServer(serverName, client.config)) {
		const files = Array.from(client.openFiles.keys(), uriToFile);
		await restartServer(client, serverName);
		throwIfAborted(signal);
		const replacement = await getOrCreateClient(client.config, client.cwd, undefined, signal);
		for (const file of files) await refreshFile(replacement, file, signal);
		return `Restarted ${serverName} in ${client.cwd}`;
	}
	if (serverName === "typescript-language-server" || isTypeScriptLanguageServerClient(client)) {
		// The wrapper can still acknowledge writes after its tsserver child dies.
		// Replacing the wrapper, not refreshing its settings, recovers that child.
		return restartServer(client, serverName);
	}
	// Gate on the binary: some servers (Roslyn) crash on an unknown method (#8571).
	if (isRustAnalyzerClient(client) || serverName === "rust-analyzer") {
		// reloadWorkspace refreshes only the projects found at initialize; a new crate needs a restart.
		const [initial, current] = await Promise.all([client.cargoManifests, listCargoManifests(client.cwd, signal)]);
		if (initial === undefined || initial !== current) return restartServer(client, serverName);
		try {
			await sendRequest(client, "rust-analyzer/reloadWorkspace", undefined, signal);
			return `Reloaded ${serverName}`;
		} catch (err) {
			// A cancel must propagate, never read as an unsupported method (#6369).
			throwIfAborted(signal);
			if (!isMethodNotFoundError(err)) throw err;
		}
	}
	// workspace/didChangeConfiguration is a notification per spec; sending it
	// as a request hangs until the tool deadline on servers that route it to
	// the notification handler and never respond.
	try {
		const params = reloadConfigurationParams(client.config);
		await sendNotification(client, "workspace/didChangeConfiguration", params, signal);
	} catch {
		throwIfAborted(signal);
		// The reload notification could not be delivered — the connection is
		// wedged or the process already died. A restart must confirm teardown.
		return restartServer(client, serverName);
	}
	await refreshOpenFiles(client, signal);
	return `Reloaded ${serverName}`;
}

async function restartServer(client: LspClient, serverName: string): Promise<string> {
	if (!(await shutdownClientServer(client))) {
		throw new Error(`Failed to restart ${serverName}: server process did not exit after kill`);
	}
	return `Restarted ${serverName}`;
}
