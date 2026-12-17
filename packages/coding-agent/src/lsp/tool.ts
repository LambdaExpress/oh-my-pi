import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import {
	isEnoent,
	isFsError,
	logger,
	normalizePathForComparison,
	prompt,
	ptree,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { earlierCalls, OBSERVED_BY } from "../tools/earlier-calls";
import { findRepoRoot } from "../capability/fs";
import lspDescription from "../prompts/tools/lsp.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { truncateForPrompt } from "../tools/approval";
import { formatPathRelativeToCwd, resolveSyscallTarget, resolveToCwd } from "../tools/path-utils";
import { replaceTabs } from "../utils/text-width";
import { shortenPath } from "../utils/render-utils";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import { ToolError } from "../tools/tool-errors";
import { clampTimeout, resolveLspTimeouts, TOOL_TIMEOUTS } from "../tools/tool-timeouts";
import {
	applyWorkspaceEditWithLsp,
	clearInitializationFailure,
	ensureFileOpen,
	describeActiveProgress,
	ensureWorkspaceFolders,
	getActiveClients,
	getActiveOrPendingClient,
	getLspClientKey,
	getClientForFile,
	getOrCreateClient,
	isRustAnalyzerClient,
	type LspServerStatus,
	notifyClientWatchedFiles,
	prepareFileForRequest,
	prepareTypeScriptWorkspaceSymbols,
	recordTypeScriptProjectFailure,
	supportsTsserverRequest,
	realPathOf,
	reconcileFileFromDisk,
	reconcileIdleChecker,
	reconcileOpenFilesFromDisk,
	rebuildFile,
	refreshFile,
	reopenFile,
	sendNotification,
	sendRequest,
	shutdownStaleClients,
	supportsDocumentDiagnostics,
	supportsMethod,
	foreignCheckout,
	unservedCheckout,
	waitForProjectLoaded,
	workspaceDocumentPath,
} from "./client";
import { getLinterClient } from "./clients";
import { locationsNotMentioning, missingOccurrencesNote } from "./completeness";
import { configCache, describeMissingServers, getConfig, getServersForFile } from "./config";
import {
	formatLocationWithContext,
	hasRustWorkspaceAncestor,
	MAX_GLOB_DIAGNOSTIC_TARGETS,
	normalizeLocationResult,
	PROJECT_INDEXED_ACTIONS,
	REFERENCE_CONTEXT_LIMIT,
	REFERENCES_RETRY_COUNT,
	REFERENCES_RETRY_DELAY_MS,
	SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	WORKSPACE_SYMBOL_LIMIT,
	waitForDiagnostics,
	waitForRebuiltDiagnostics,
} from "./diagnostics";
import {
	applyEditsThenRename,
	flattenWorkspaceTextEdits,
	type RenameReferenceEdit,
	rangesOverlap,
	sortAndValidateTextEdits,
} from "./edits";
import { detectLspmux } from "./lspmux";
import {
	getLspFileCwd,
	getLspServerForFile,
	getLspServers,
	getLspServersForFile,
	isCsharpLspServer,
	isMethodNotFoundError,
	isProjectAwareLspServer,
	isTypeScriptNoProjectError,
	LSP_READONLY_ACTIONS,
	reloadServer,
} from "./servers";
import {
	type CodeAction,
	type CodeActionContext,
	type Command,
	type Diagnostic,
	type DocumentSymbol,
	FileChangeType,
	type Hover,
	type Location,
	type LocationLink,
	type LspClient,
	lspSchema,
	type ServerConfig,
	type SymbolInformation,
	type TextEdit,
	type WorkspaceEdit,
} from "./types";
import type { LspIdentitySplit } from "./mux/protocol";
import { type LspParams, type LspToolDetails } from "../tools/details/lsp";
import {
	applyCodeAction,
	dedupeWorkspaceSymbols,
	extractHoverText,
	filterWorkspaceSymbols,
	findSymbolInFile,
	formatCodeAction,
	formatDiagnostic,
	formatDiagnosticsSummary,
	formatDocumentSymbol,
	formatLocation,
	formatMatchingDocumentSymbols,
	formatSymbolInformation,
	formatWorkspaceEdit,
	mergeCodeActions,
	parseSymbolSpec,
	resolveDiagnosticTargets,
	resolveSymbolPosition,
	symbolKindToIcon,
	uniqueSortedDiagnostics,
} from "./utils";
import { formatGroupedDiagnosticMessages } from "../tools/output-meta-format";
import { EquivalentUriMap, fileToUri, uriToFile } from "./uri";
import { runWorkspaceDiagnostics } from "./workspace-diagnostics";

import { cfgToolsMaxTimeout } from "../tools/settings";
import { cfgLspRequestTimeout, cfgOperatorLspSources, cfgOperatorLspWorkspaceDiagnostics } from "./settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const MAX_RENAME_PAIRS = 1000;
const DIAGNOSTICS_UNAVAILABLE_SUMMARY = "Diagnostics unavailable";
const LOCATION_REQUEST_METHODS: Readonly<Record<string, true>> = {
	"textDocument/definition": true,
	"textDocument/typeDefinition": true,
	"textDocument/implementation": true,
	"textDocument/references": true,
};

function formatDiagnosticsUnavailableMessage(relPath: string, serverNames: string[]): string {
	const servers = serverNames.length === 1 ? serverNames[0] : serverNames.join(", ");
	return `[warning] [lsp] Diagnostics unavailable for ${relPath}: ${servers} did not provide fresh, complete diagnostics for this file. The file may still contain issues.`;
}

interface FileRenamePair {
	oldUri: string;
	newUri: string;
}

interface FileWorkspaceScope {
	cwd: string;
	servers: Map<string, ServerConfig>;
}

function csharpSemanticScope(serverName: string, config: ServerConfig, cwd: string): string {
	return [
		`[lsp scope] ${serverName}: requested process cwd, rootUri and workspaceFolders = ${cwd}`,
		`Server command: ${config.resolvedCommand ?? config.command}`,
		"MSBuild project graph/loading completeness is not verified by OMP; references may be incomplete, including callers in projects the server has not loaded. Diagnostics are server-reported, not a compiler/build result.",
		"A launcher/wrapper that changes cwd (for example a fixed pushd to the main checkout) can override this scope. OMP cannot correct an arbitrary wrapper; preserve the requested cwd or explicitly select this worktree's solution in the launcher, then reload.",
	].join("\n");
}

const CSHARP_LS_INDEXING_HINT =
	"csharp-ls may not have indexed this project or the file may be outside its loaded MSBuild workspace. Retry after project load completes; if it persists, verify the initialized project root and csharp-ls logs.";

/**
 * Enumerate the {oldUri, newUri} pairs needed for an LSP willRenameFiles/didRenameFiles request.
 * For files this is a single pair. For directories this walks every regular file underneath
 * and produces a parallel pair anchored at the new directory root.
 */
async function enumerateRenamePairs(
	rename: { source: string; dest: string },
	resolved: { source: string; dest: string },
	directory: boolean,
	cwd: string,
): Promise<{ pairs: FileRenamePair[]; workspaceProbes: string[]; exceeded: boolean }> {
	// URIs use the spelling open documents use (`workspaceDocumentPath` of the path as
	// supplied), so `openFiles` lookups and the server's documents match. The final entry
	// is never followed.
	const [documentSource, documentDest] = await Promise.all(
		[rename.source, rename.dest].map(async filePath =>
			path.join(await workspaceDocumentPath(cwd, path.dirname(filePath)), path.basename(filePath)),
		),
	);
	const { source, dest } = resolved;
	// Resolved files for workspace-folder discovery, one per directory.
	const probes = new Map<string, string>();
	const probe = (filePath: string) => {
		if (!probes.has(path.dirname(filePath))) probes.set(path.dirname(filePath), filePath);
	};
	const pairs: FileRenamePair[] = [];
	const add = (rel: string) => {
		probe(path.join(source, rel));
		probe(path.join(dest, rel));
		pairs.push({
			oldUri: fileToUri(path.join(documentSource, rel)),
			newUri: fileToUri(path.join(documentDest, rel)),
		});
	};
	if (!directory) {
		add("");
		return { pairs, workspaceProbes: [...probes.values()], exceeded: false };
	}
	const entries = await fs.promises.readdir(source, { recursive: true, withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (pairs.length >= MAX_RENAME_PAIRS) {
			return { pairs, workspaceProbes: [...probes.values()], exceeded: true };
		}
		const parent = entry.parentPath ?? source;
		add(path.relative(source, path.join(parent, entry.name)));
	}
	return { pairs, workspaceProbes: [...probes.values()], exceeded: false };
}

function formatRenameStatPath(filePath: string, cwd: string): string {
	const relative = formatPathRelativeToCwd(filePath, cwd);
	// formatPathRelativeToCwd normalizes Windows separators. Shorten the
	// original native path first when it stayed absolute so home matching uses
	// the same separator form as os.homedir().
	return replaceTabs(path.isAbsolute(relative) ? shortenPath(filePath) : relative);
}

/** Filesystem error detail safe for model/TUI output: never echo raw paths. */
function formatRenameStatError(error: unknown): string {
	if (!isFsError(error)) return "unknown filesystem error";
	const syscall = error.syscall ? ` during ${replaceTabs(error.syscall)}` : "";
	return `${replaceTabs(error.code)}${syscall}`;
}

/**
 * `shared server split from sha256:afc2…: initializationOptions.tsserver.maxTsServerMemory`:
 * the identity inputs that kept this daemon-shared server from joining one of the same command.
 */
function describeIdentitySplit(split: LspIdentitySplit): string {
	const fieldsWithKeys = new Set(split.keys.map(key => key.slice(0, key.indexOf("."))));
	const inputs = [...split.fields.filter(field => !fieldsWithKeys.has(field)), ...split.keys];
	const from = split.differsFrom.length > 15 ? `${split.differsFrom.slice(0, 15)}…` : split.differsFrom;
	return `shared server split from ${from}: ${inputs.join(", ")}`;
}

/**
 * LSP tool for language server protocol operations.
 */
/** Status glyph for result text. */
function statusSymbol(kind: "success" | "warning" | "error"): string {
	return currentTheme().symbols.symbol(`status.${kind}`);
}

/** The server capability and request method each single-server action needs. */
const ACTION_PROVIDERS: Readonly<Record<string, { capability: string; method: string }>> = {
	definition: { capability: "definitionProvider", method: "textDocument/definition" },
	type_definition: { capability: "typeDefinitionProvider", method: "textDocument/typeDefinition" },
	implementation: { capability: "implementationProvider", method: "textDocument/implementation" },
	references: { capability: "referencesProvider", method: "textDocument/references" },
	hover: { capability: "hoverProvider", method: "textDocument/hover" },
	code_actions: { capability: "codeActionProvider", method: "textDocument/codeAction" },
	symbols: { capability: "documentSymbolProvider", method: "textDocument/documentSymbol" },
	rename: { capability: "renameProvider", method: "textDocument/rename" },
};

/** Whether a started client can serve `provider`; a client with no initialize result is assumed to. */
function clientServes(client: LspClient, provider: { capability: string; method: string } | undefined): boolean {
	if (!provider || client.serverCapabilities === undefined) return true;
	return supportsMethod(client, provider.capability, provider.method);
}

interface SelectedClient {
	name: string;
	config: ServerConfig;
	client: LspClient;
	/** Why each better-ranked candidate was passed over. */
	skipped: string[];
}

/**
 * Pick the first server for the file that advertises the action, starting each
 * candidate in rank order. A lint-only server (e.g. ruff) ranked first for a
 * file would otherwise get definition/references and answer "-32601 Unknown
 * request". When none advertises it, the first that started still gets the
 * request (servers may implement methods they do not advertise). A sole
 * candidate's startup error propagates; with several, each failure becomes a
 * note, and an `unsupported` answer when none started.
 */
async function selectClientForAction(
	candidates: Array<[string, ServerConfig]>,
	action: string,
	cwd: string,
	filePath: string,
	signal: AbortSignal | undefined,
): Promise<SelectedClient | { unsupported: string[] }> {
	const provider = ACTION_PROVIDERS[action];
	const notes: string[] = [];
	let fallback: Omit<SelectedClient, "skipped"> | undefined;
	for (const [name, config] of candidates) {
		let client: LspClient;
		try {
			client = await getClientForFile(
				config,
				filePath ? getLspFileCwd(filePath, config, cwd) : cwd,
				filePath,
				signal,
			);
		} catch (err) {
			if (candidates.length === 1 || err instanceof ToolAbortError || signal?.aborted) throw err;
			notes.push(`${name}: failed to start (${err instanceof Error ? err.message : String(err)})`);
			continue;
		}
		if (clientServes(client, provider)) return { name, config, client, skipped: notes };
		fallback ??= { name, config, client };
		notes.push(`${name}: does not implement ${provider!.method}`);
	}
	return fallback ? { ...fallback, skipped: notes } : { unsupported: notes };
}

/**
 * A note listing returned locations whose line does not mention the queried
 * symbol, with clangd's usual cause when it applies; empty when all do.
 */
async function offTargetNote(
	locations: readonly Location[],
	symbolName: string | undefined,
	serverName: string,
	cwd: string,
): Promise<string> {
	if (!symbolName) return "";
	const misses = await locationsNotMentioning(locations, symbolName);
	if (misses.length === 0) return "";
	const examples = misses
		.slice(0, 3)
		.map(location => formatLocation(location, cwd))
		.join(", ");
	const hasCompileDb = ["compile_commands.json", path.join("build", "compile_commands.json")].some(file =>
		fs.existsSync(path.join(cwd, file)),
	);
	const clangdHint =
		serverName === "clangd" && !hasCompileDb
			? "; clangd has no compile_commands.json and is parsing with fallback flags"
			: "";
	return `\n⚠ ${misses.length} location(s) do not mention ${symbolName} (${examples})${clangdHint}`;
}

type CheckoutAnswer = Location[] | WorkspaceEdit | (CodeAction | Command)[];

function* answerFileUris(answer: CheckoutAnswer): Iterable<string> {
	if (Array.isArray(answer)) {
		for (const item of answer) {
			if ("uri" in item) yield item.uri;
			else if ("edit" in item && item.edit) yield* answerFileUris(item.edit);
		}
		return;
	}
	if (answer.changes) {
		for (const uri in answer.changes) {
			if (answer.changes[uri].length > 0) yield uri;
		}
	}
	if (answer.documentChanges) {
		for (const change of answer.documentChanges) {
			if ("textDocument" in change && change.edits.length > 0) yield change.textDocument.uri;
		}
	}
}

/** Opening one document is not evidence of indexing the checkout; answering from another file is. */
async function answerShowsCheckout(answer: CheckoutAnswer, targetFile: string, checkout: string): Promise<boolean> {
	const queriedFile = await realPathOf(targetFile);
	const seen = new Set([targetFile, queriedFile]);
	for (const uri of answerFileUris(answer)) {
		const file = uriToFile(uri);
		if (!path.isAbsolute(file) || seen.has(file)) continue;
		seen.add(file);
		const resolved = await realPathOf(file);
		if (resolved !== queriedFile && (await findRepoRoot(path.dirname(resolved))) === checkout) return true;
	}
	return false;
}

const RUSTUP_PROXY_PROBE_MS = 5_000;

/**
 * A rustup proxy (`$CARGO_HOME/bin/rust-analyzer`) resolves on PATH even when the
 * active toolchain lacks the component, and then exits at startup. Run it once
 * and return its error, or undefined when it works or is not a rustup proxy.
 */
async function probeRustupProxy(command: string, signal: AbortSignal | undefined): Promise<string | undefined> {
	const cargoBin = path.join(process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"), "bin");
	if (path.dirname(command) !== cargoBin) return undefined;
	const timeout = AbortSignal.timeout(RUSTUP_PROXY_PROBE_MS);
	try {
		const result = await ptree.exec([command, "--version"], {
			stderr: "full",
			allowNonZero: true,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (result.ok) return undefined;
		return (
			(result.stderr || result.stdout).trim().split("\n").slice(0, 2).join(" ") || `exit code ${result.exitCode}`
		);
	} catch {
		return undefined;
	}
}

export class LspTool implements AgentTool<typeof lspSchema, LspToolDetails> {
	readonly #codeActionOnlyByTarget = new Map<string, CodeActionContext["only"]>();
	readonly #fileWorkspaces = new Map<string, FileWorkspaceScope>();
	readonly name = "lsp";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const rawAction = (args as Partial<LspParams>).action;
		const action = typeof rawAction === "string" ? rawAction.toLowerCase() : "";
		return LSP_READONLY_ACTIONS.has(action) ? "read" : "write";
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<LspParams>;
		const lines = [`Action: ${typeof params.action === "string" ? params.action : "(missing)"}`];
		if (typeof params.file === "string" && params.file.length > 0) {
			lines.push(`File: ${truncateForPrompt(params.file)}`);
		}
		return lines;
	};
	readonly label = "LSP";
	readonly loadMode = "discoverable";
	readonly summary = "Query LSP (language server) for diagnostics, hover info, and references";
	readonly parameters = lspSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	get description(): string {
		const maxTimeout = cfgToolsMaxTimeout.get(this.session.settings);
		const defaults = resolveLspTimeouts(undefined, cfgLspRequestTimeout.get(this.session.settings), maxTimeout);
		return prompt.render(lspDescription, {
			defaultTimeoutSec: defaults.call,
			defaultWaitSec: defaults.wait,
			maxTimeoutSec: clampTimeout("lsp", TOOL_TIMEOUTS.lsp.max, maxTimeout),
		});
	}

	static createIf(session: ToolSession): LspTool | null {
		return session.enableLsp === false ? null : new LspTool(session);
	}

	#fileClientCwd(file: string, serverName: string, config: ServerConfig): string {
		const cwd = getLspFileCwd(file, config, this.session.cwd);
		const key = normalizePathForComparison(cwd);
		const workspace = this.#fileWorkspaces.get(key);
		if (workspace) workspace.servers.set(serverName, config);
		else this.#fileWorkspaces.set(key, { cwd, servers: new Map([[serverName, config]]) });
		return cwd;
	}

	/** Include file-activated external servers that do not belong to the session root's config. */
	#workspaceServers(configured: Record<string, ServerConfig>): Map<string, ServerConfig> {
		const servers = new Map(Object.entries(configured));
		for (const workspace of this.#fileWorkspaces.values()) {
			for (const [name, observed] of workspace.servers) {
				if (!servers.has(name)) servers.set(name, observed);
			}
		}
		return servers;
	}

	/**
	 * A server can discover callers without opening them through this client.
	 * Track returned source snapshots too; otherwise a later external caller edit
	 * leaves references at old offsets while context rendering reads new disk text.
	 * Re-query only when announcing those source snapshots changed the server view.
	 */
	async #requestLocations(
		client: LspClient,
		method: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<Location | Location[] | LocationLink | LocationLink[] | null> {
		while (true) {
			const result = (await sendRequest(client, method, params, signal)) as
				| Location
				| Location[]
				| LocationLink
				| LocationLink[]
				| null;
			let sourcesChanged = false;
			const seen = new Set<string>();
			for (const location of normalizeLocationResult(result)) {
				if (!location.uri.startsWith("file:")) continue;
				const filePath = await workspaceDocumentPath(client.cwd, uriToFile(location.uri));
				const sourceUri = fileToUri(filePath);
				if (seen.has(sourceUri)) continue;
				seen.add(sourceUri);
				const previousVersion = client.openFiles.get(sourceUri)?.version;
				await reconcileFileFromDisk(client, filePath, signal);
				if (client.openFiles.get(sourceUri)?.version !== previousVersion) sourcesChanged = true;
			}
			if (!sourcesChanged) return result;
		}
	}

	async execute(
		_toolCallId: string,
		params: LspParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<LspToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<LspToolDetails>> {
		// Diagnostics, hovers and renames see the files as the batch's earlier calls left them.
		const earlier = earlierCalls(context, signal, OBSERVED_BY.read);
		if (earlier) await earlier;
		const { action, file, line, symbol, query, new_name, apply, timeout } = params;
		if (this.session.lspReadOnly && !LSP_READONLY_ACTIONS.has(action)) {
			throw new ToolError(`LSP action ${action} is disabled in this read-only session`);
		}
		const budget = resolveLspTimeouts(
			timeout,
			cfgLspRequestTimeout.get(this.session.settings),
			cfgToolsMaxTimeout.get(this.session.settings),
		);
		const timeoutSec = budget.call;
		const waitMs = budget.wait * 1000;
		const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
		const callerSignal = signal;
		signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
		const rethrowCallAbort = (serverName?: string, cwd?: string): void => {
			if (!signal?.aborted) return;
			const scope = `${serverName ? ` on ${serverName}` : ""}${cwd ? ` in ${cwd}` : ""}`;
			if (timeoutSignal.aborted && !callerSignal?.aborted) {
				throw new ToolError(
					`LSP ${action} timed out after ${timeoutSec}s${scope}. The server may still be indexing; pass timeout=<larger> if needed.`,
				);
			}
			const reason = callerSignal?.reason;
			const message =
				reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "caller aborted";
			throw new ToolAbortError(`LSP ${action} cancelled${scope}: ${message}`, { cause: reason });
		};
		rethrowCallAbort();
		throwIfAborted(signal);
		/**
		 * Rethrow an abort; return for any other error. A caller cancel stays a
		 * ToolAbortError, while the call's own deadline becomes a ToolError naming the
		 * budget and server instead of an opaque "Operation aborted".
		 */
		const rethrowAbort = (err: unknown, serverName?: string): void => {
			if (!(err instanceof ToolAbortError) && !signal?.aborted) return;
			if (timeoutSignal.aborted && !callerSignal?.aborted) {
				if (err instanceof ToolError) throw err;
				const server = serverName ? ` on ${serverName}` : "";
				throw new ToolError(
					`LSP ${action} timed out after ${timeoutSec}s${server}. The server may still be indexing; try again or pass timeout=<larger>.`,
				);
			}
			throw new ToolAbortError();
		};

		const sourcePolicy = cfgOperatorLspSources.get(this.session.settings);
		const config = getConfig(this.session.cwd, sourcePolicy);

		// Status action doesn't need a file
		if (action === "status") {
			const configuredServers = this.#workspaceServers(config.servers);
			const configuredNames = [...configuredServers.keys()];
			const lspmuxState = await detectLspmux();
			const lspmuxStatus = lspmuxState.available
				? lspmuxState.running
					? "lspmux: active (multiplexing enabled)"
					: "lspmux: installed but server not running"
				: "";

			// `Object.keys(config.servers)` reflects what is *configured & resolvable
			// on PATH* — it does NOT prove the server actually starts. A wrapper
			// binary that exits immediately (e.g. rustup without the rust-analyzer
			// component) still appears here. Distinguish "configured" from
			// "started" (have a live in-process client) so callers cannot mistake
			// presence-on-PATH for a working server.
			const startedClients = getActiveClients();
			const startedByConfigName = new Map<string, LspServerStatus[]>();
			const sessionRoot = normalizePathForComparison(this.session.cwd);
			for (const [name, serverConfig] of configuredServers) {
				const matched = startedClients.filter(client => {
					const cwd = client.cwd ?? this.session.cwd;
					const workspaceKey = normalizePathForComparison(cwd);
					const relative = path.relative(sessionRoot, workspaceKey);
					const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
					const observed = this.#fileWorkspaces.get(workspaceKey)?.servers.get(name);
					if (outside && !observed) return false;
					return client.clientKey === getLspClientKey(observed ?? serverConfig, cwd);
				});
				if (matched.length > 0) startedByConfigName.set(name, matched);
			}

			const lines: string[] = [];
			if (configuredNames.length === 0) {
				lines.push("No language servers configured for this project");
			} else {
				const labelled = await Promise.all(
					configuredNames.map(async name => {
						const started = startedByConfigName.get(name);
						if (started) {
							const statuses = started.map(client => {
								const unavailable = client.semanticProjects?.some(project => project.status === "unavailable");
								const state = unavailable
									? "semantic unavailable"
									: client.status === "ready" && client.progress
										? `indexing: ${client.progress}`
										: client.status;
								const relative = client.cwd ? path.relative(this.session.cwd, client.cwd) : "";
								const split = client.identitySplit ? `; ${describeIdentitySplit(client.identitySplit)}` : "";
								return `${state}${relative ? ` in ${relative}` : ""}${split}`;
							});
							return `${name} (${statuses.join("; ")})`;
						}
						const serverConfig = configuredServers.get(name)!;
						const proxyError = await probeRustupProxy(
							serverConfig.resolvedCommand ?? serverConfig.command,
							signal,
						);
						return proxyError ? `${name} (unusable: ${proxyError})` : `${name} (configured, not started)`;
					}),
				);
				lines.push(`Language servers: ${labelled.join(", ")}`);
				lines.push(
					"  note: 'configured, not started' means the binary resolves but no client is live; 'ready' means the initialize handshake completed, not that every file has semantic service; 'indexing' means project analysis is still running. TypeScript semantic availability is checked per requested project.",
				);
				for (const [name, started] of startedByConfigName) {
					for (const client of started) {
						for (const project of client.semanticProjects ?? []) {
							lines.push(
								`  [${name}] ${project.project ?? project.file}: semantic ${project.status} (file ${project.file}; workspace ${client.cwd ?? this.session.cwd})`,
							);
							if (project.error) lines.push(project.error);
						}
					}
				}
			}
			if (lspmuxStatus) lines.push(lspmuxStatus);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { action, success: true, request: params },
			};
		}

		// Diagnostics can be batch or single-file - queries all applicable servers
		if (action === "diagnostics") {
			if (file === "*") {
				if (!cfgOperatorLspWorkspaceDiagnostics.get(this.session.settings)) {
					return {
						content: [
							{
								type: "text",
								text: 'Workspace diagnostics are disabled (lsp.workspaceDiagnostics). Pass a file path or glob instead of "*".',
							},
						],
						details: { action, success: false, request: params },
					};
				}
				// `*` => run workspace diagnostics across all configured servers
				const result = await runWorkspaceDiagnostics(this.session.cwd, signal).catch(err => {
					rethrowAbort(err);
					throw err;
				});
				return {
					content: [
						{
							type: "text",
							text: `Workspace diagnostics (${result.projectType.description}):\n${result.output}`,
						},
					],
					details: { action, success: true, request: params },
				};
			}

			if (!file) {
				return {
					content: [
						{
							type: "text",
							text: "Error: file parameter required. Use `*` for workspace-wide diagnostics or a path/glob for specific files.",
						},
					],
					details: { action, success: false, request: params },
				};
			}

			let truncatedGlobTargets = false;
			const resolvedTargets = await resolveDiagnosticTargets(file, this.session.cwd, MAX_GLOB_DIAGNOSTIC_TARGETS);
			const targets = resolvedTargets.matches;
			truncatedGlobTargets = resolvedTargets.truncated;

			if (targets.length === 0) {
				return {
					content: [{ type: "text", text: `No files matched pattern: ${file}` }],
					details: { action, success: true, request: params },
				};
			}

			const detailed = targets.length > 1 || truncatedGlobTargets;
			const results: string[] = [];
			const allServerNames = new Set<string>();
			let diagnosticsUnavailable = false;
			let totalServerAttempts = 0;
			let totalServerFailures = 0;
			if (truncatedGlobTargets) {
				results.push(
					`${statusSymbol("warning")} Pattern matched more than ${MAX_GLOB_DIAGNOSTIC_TARGETS} files; showing first ${MAX_GLOB_DIAGNOSTIC_TARGETS}. Narrow the glob or use workspace diagnostics.`,
				);
			}

			for (const [index, target] of targets.entries()) {
				if (detailed && timeoutSignal.aborted && !callerSignal?.aborted) {
					results.push(
						`${statusSymbol("warning")} Deadline reached; unverified: ${targets.slice(index).join(", ")}`,
					);
					break;
				}
				rethrowCallAbort(undefined, target);
				throwIfAborted(signal);
				const resolved = resolveToCwd(target, this.session.cwd);
				const servers = getServersForFile(config, resolved);
				if (servers.length === 0) {
					results.push(`${statusSymbol("error")} ${target}: ${describeMissingServers(config, resolved)}`);
					continue;
				}

				const documentPath = await workspaceDocumentPath(this.session.cwd, resolved);
				const uri = fileToUri(documentPath);
				const relPath = formatPathRelativeToCwd(resolved, this.session.cwd);
				const allDiagnostics: Diagnostic[] = [];
				const unavailableServerNames: string[] = [];
				const failedServers: string[] = [];
				const scopeNotes: string[] = [];
				const reportedServers: string[] = [];
				let succeededServers = 0;
				// Servers with no fresh report within the wait: the file is unverified, not clean.
				const unreportedServers: string[] = [];
				// Servers still importing/indexing the project when they answered, with their progress.
				const indexingServers = new Map<string, string>();

				// Query all applicable servers for this file
				for (const [index, [serverName, serverConfig]] of servers.entries()) {
					allServerNames.add(serverName);
					totalServerAttempts++;
					const serverCwd = this.#fileClientCwd(documentPath, serverName, serverConfig);
					if (isCsharpLspServer(serverName, serverConfig)) {
						scopeNotes.push(csharpSemanticScope(serverName, serverConfig, serverCwd));
					}
					let diagnosticsClient: LspClient | undefined;
					try {
						throwIfAborted(signal);
						if (serverConfig.createClient) {
							const linterClient = getLinterClient(serverName, serverConfig, serverCwd);
							const diagnostics = await linterClient.lint(documentPath, signal);
							allDiagnostics.push(...diagnostics);
							succeededServers++;
							reportedServers.push(serverName);
							continue;
						}
						const client = await getClientForFile(serverConfig, serverCwd, resolved, signal);
						diagnosticsClient = client;
						// Sync open dependencies, then make the server compute the target's
						// diagnostics against current disk state. A report cached from an earlier
						// call cannot be trusted: a dependency OMP never opened may have changed.
						await reconcileOpenFilesFromDisk(client, signal, uri, "close");
						const minVersion = client.diagnosticsVersion;
						// Set when clangd was asked to rebuild: its report is final only once its
						// build status settles.
						let rebuildStatusSeq: number | undefined;
						if (supportsDocumentDiagnostics(client)) {
							await reconcileFileFromDisk(client, documentPath, signal);
						} else if (client.buildStatus) {
							// clangd with build status: rebuild the main file in place, keeping the
							// headers it can reuse, rather than paying a full rebuild on reopen.
							const sinceSeq = client.buildStatusSeq ?? 0;
							if (await rebuildFile(client, documentPath, signal)) rebuildStatusSeq = sinceSeq;
						} else if (client.publishesDocumentVersions) {
							// A push server need not republish unchanged text (clangd does not), but
							// it does on open, and the echoed version identifies that report at once.
							await reopenFile(client, documentPath, signal);
						} else {
							// Without echoed versions a reopen's report cannot be told apart from the
							// empty one its close may publish; resend the text instead.
							await refreshFile(client, documentPath, signal);
						}
						const expectedDocumentVersion = client.openFiles.get(uri)?.version;
						// Project-aware servers (Roslyn, tsserver, …) compute pull diagnostics
						// on demand; their first response routinely overruns the 3s single-file
						// budget, which would otherwise surface as a false "OK". An explicit
						// diagnostics request can afford to wait: `lsp.requestTimeout`, or the
						// call's `timeout`, bounded by the tool timeout.
						const waitCapMs = isProjectAwareLspServer(serverConfig) ? waitMs : SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS;
						const timeoutMs = Math.min(waitCapMs, timeoutSec * 1000);
						const diagnostics =
							rebuildStatusSeq !== undefined && expectedDocumentVersion !== undefined
								? await waitForRebuiltDiagnostics(client, uri, {
										version: expectedDocumentVersion,
										sinceSeq: rebuildStatusSeq,
										timeoutMs,
										signal,
									})
								: await waitForDiagnostics(client, uri, {
										timeoutMs,
										signal,
										minVersion,
										expectedDocumentVersion,
										// Decided per pull, not above: a server can register pulls after this call began.
										afterProjectLoad: isProjectAwareLspServer(serverConfig),
									});
						if (diagnostics === undefined) {
							unreportedServers.push(serverName);
							continue;
						}
						// A server mid-import has not analyzed the file yet: an empty report is
						// unverified, not clean, and a non-empty one may be incomplete.
						const progress = describeActiveProgress(client);
						if (progress !== undefined) {
							indexingServers.set(serverName, progress);
							if (diagnostics.length === 0) {
								unreportedServers.push(serverName);
								continue;
							}
						}
						allDiagnostics.push(...diagnostics);
						succeededServers++;
						reportedServers.push(serverName);
					} catch (err) {
						if (detailed && timeoutSignal.aborted && !callerSignal?.aborted) {
							unreportedServers.push(...servers.slice(index).map(([name]) => name));
							break;
						}
						rethrowCallAbort(serverName, serverCwd);
						// Server failed; record it so a total failure is not reported as clean.
						const errorMessage =
							err instanceof ToolAbortError
								? `server operation cancelled independently of this request: ${err.message}`
								: err instanceof Error
									? err.message
									: String(err);
						failedServers.push(`${serverName}: ${errorMessage}`);
						if (diagnosticsClient && supportsTsserverRequest(diagnosticsClient.serverCapabilities)) {
							unavailableServerNames.push(serverName);
							diagnosticsUnavailable = true;
						}
						totalServerFailures++;
						logger.debug("LSP diagnostics server failed", {
							server: serverName,
							file: relPath,
							error: errorMessage,
						});
					}
				}

				const uniqueDiagnostics = uniqueSortedDiagnostics(allDiagnostics);

				const notes: string[] = [];
				const silentServers = unreportedServers.filter(name => !indexingServers.has(name));
				if (silentServers.length > 0) {
					const hint = "retry once it finishes analyzing";
					notes.push(
						`${statusSymbol("warning")} ${relPath}: no diagnostics report yet from ${silentServers.join(", ")}; ${hint}`,
					);
				}
				for (const [name, progress] of indexingServers) {
					const effect = unreportedServers.includes(name)
						? "diagnostics not available yet"
						: "diagnostics may be incomplete";
					notes.push(
						`${statusSymbol("warning")} ${relPath}: ${name} is still indexing (${progress}); ${effect}, retry once it finishes`,
					);
				}
				if (failedServers.length > 0 && (succeededServers > 0 || unreportedServers.length > 0)) {
					notes.push(`${statusSymbol("warning")} ${relPath}: some servers failed (${failedServers.join(", ")})`);
				}
				const lines: string[] = [];
				if (succeededServers === 0 && unreportedServers.length === 0) {
					lines.push(
						`${statusSymbol("error")} ${relPath}: all language servers failed (${failedServers.join(", ")})`,
					);
				} else if (uniqueDiagnostics.length > 0) {
					const summary = formatDiagnosticsSummary(uniqueDiagnostics);
					lines.push(detailed ? `${statusSymbol("error")} ${relPath}: ${summary}` : `${summary}:`);
					lines.push(formatGroupedDiagnosticMessages(uniqueDiagnostics.map(d => formatDiagnostic(d, relPath))));
				} else if (
					succeededServers > 0 &&
					(unreportedServers.length > 0 || failedServers.length > 0 || indexingServers.size > 0)
				) {
					// Clean so far, but not verified until the pending servers report.
					const partial = `no issues from ${reportedServers.join(", ")}`;
					lines.push(detailed ? `${statusSymbol("warning")} ${relPath}: ${partial}` : partial);
				} else if (succeededServers > 0) {
					lines.push(detailed ? `${statusSymbol("success")} ${relPath}: no issues` : "OK");
				}
				if (unavailableServerNames.length > 0) {
					lines.push(
						`${DIAGNOSTICS_UNAVAILABLE_SUMMARY}:\n${formatGroupedDiagnosticMessages([formatDiagnosticsUnavailableMessage(relPath, unavailableServerNames)])}`,
					);
				}
				lines.push(...notes, ...scopeNotes);

				if (!detailed) {
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						// Unverified is not failed: success unless every server errored.
						details: {
							action,
							serverName: Array.from(allServerNames).join(", "),
							success:
								(succeededServers > 0 || unreportedServers.length > 0) && unavailableServerNames.length === 0,
						},
					};
				}
				results.push(...lines);
			}

			const allServersFailed = totalServerAttempts > 0 && totalServerFailures === totalServerAttempts;
			return {
				content: [{ type: "text", text: results.join("\n") }],
				details: {
					action,
					serverName: Array.from(allServerNames).join(", "),
					success: !allServersFailed && !diagnosticsUnavailable,
				},
			};
		}

		if (action === "rename_file") {
			if (!file || !new_name) {
				return {
					content: [
						{
							type: "text",
							text: "Error: rename_file requires both `file` (source path) and `new_name` (destination path)",
						},
					],
					details: { action, success: false, request: params },
				};
			}

			const source = resolveToCwd(file, this.session.cwd);
			// A bare name renames in place: it stays next to the source.
			const dest = /[\\/]/.test(new_name)
				? resolveToCwd(new_name, this.session.cwd)
				: path.join(path.dirname(source), new_name);

			if (source === dest) {
				return {
					content: [{ type: "text", text: "Error: source and destination paths are identical" }],
					details: { action, success: false, request: params },
				};
			}

			let sourceStat: fs.Stats;
			try {
				sourceStat = await fs.promises.lstat(source);
			} catch (err) {
				// Only ENOENT means "missing". Reporting EACCES/ELOOP/EIO as a
				// missing path sends the caller hunting the wrong problem — and
				// silently invites them to recreate a file that is already there.
				const relSource = formatRenameStatPath(source, this.session.cwd);
				return {
					content: [
						{
							type: "text",
							text: isEnoent(err)
								? `Error: source path does not exist: ${relSource}`
								: `Error: cannot read source path ${relSource}: ${formatRenameStatError(err)}`,
						},
					],
					details: { action, success: false, request: params },
				};
			}

			try {
				await fs.promises.lstat(dest);
				return {
					content: [
						{
							type: "text",
							text: `Error: destination already exists: ${formatRenameStatPath(dest, this.session.cwd)}`,
						},
					],
					details: { action, success: false, request: params },
				};
			} catch (err) {
				// ENOENT is the success case: the destination is free. Any other
				// failure means we never established that, so renaming onto it
				// could clobber a file we simply could not see.
				if (!isEnoent(err)) {
					return {
						content: [
							{
								type: "text",
								text: `Error: cannot read destination path ${formatRenameStatPath(dest, this.session.cwd)}: ${formatRenameStatError(err)}`,
							},
						],
						details: { action, success: false, request: params },
					};
				}
			}

			// Rename follows ancestors, but moves the final directory entry, even a dangling symlink.
			const [renameSource, renameDest] = await Promise.all([
				resolveSyscallTarget(source, false),
				resolveSyscallTarget(dest, false),
			]);
			if (renameSource === null || renameDest === null) {
				throw new ToolError("Cannot resolve the parent directory of the rename source or destination");
			}
			const enumerated = await enumerateRenamePairs(
				{ source, dest },
				{ source: renameSource, dest: renameDest },
				sourceStat.isDirectory(),
				this.session.cwd,
			);
			if (enumerated.exceeded) {
				return {
					content: [
						{
							type: "text",
							text: `Error: directory contains more than ${MAX_RENAME_PAIRS} files; rename in smaller batches to keep LSP edits accurate`,
						},
					],
					details: { action, success: false, request: params },
				};
			}
			const { pairs, workspaceProbes } = enumerated;
			if (pairs.length === 0) {
				return {
					content: [{ type: "text", text: "Error: no files to rename" }],
					details: { action, success: false, request: params },
				};
			}

			const lspParams = { files: pairs };
			// Filter to servers whose fileTypes match either the source or any
			// destination path. Asking every configured server about a .md/.sql/.txt
			// rename used to stack up willRenameFiles requests against irrelevant
			// language servers and hit the wall-clock timeout. A server only has
			// something useful to say about a rename if it understands one of the
			// affected file extensions.
			const relevantServers = new Map<string, [string, ServerConfig, string]>();
			const collectRelevant = (filePath: string, sourcePath: string) => {
				for (const [name, serverConfig] of getLspServersForFile(config, filePath)) {
					const cwd = this.#fileClientCwd(sourcePath, name, serverConfig);
					relevantServers.set(getLspClientKey(serverConfig, cwd), [name, serverConfig, cwd]);
				}
			};
			for (const pair of pairs) {
				const sourcePath = uriToFile(pair.oldUri);
				collectRelevant(sourcePath, sourcePath);
				collectRelevant(uriToFile(pair.newUri), sourcePath);
			}
			const servers = [...relevantServers.values()];
			const respondingServers = new Set<string>();
			const perServerEdits: Array<{ serverName: string; edit: WorkspaceEdit; primary: boolean }> = [];
			const serverNotes: string[] = [];
			// Servers that support workspace/willRenameFiles (i.e. did not reply
			// method-not-found) but failed the request. Their semantic edits are
			// owed but missing, so on apply the rename MUST NOT mutate the workspace
			// — moving the path without those edits leaves dangling references
			// (issue #8380).
			const hardFailures: string[] = [];
			// Relevant servers that do not implement workspace/willRenameFiles: they rewrite no imports.
			const nonRenamingServers: string[] = [];

			for (const [serverName, serverConfig, serverCwd] of servers) {
				throwIfAborted(signal);
				let client: LspClient;
				// A server that never received the rename's checkouts answers without them.
				let folderError: unknown;
				let supportsRename = false;
				try {
					client = await getOrCreateClient(serverConfig, serverCwd, undefined, signal);
					// Per renamed file, both sides, not per directory: a rename can span checkouts.
					// One file per directory is enough, and one notification adds them all.
					try {
						await ensureWorkspaceFolders(client, workspaceProbes, signal, { canonical: true });
					} catch (err) {
						if (err instanceof ToolAbortError || signal?.aborted) throw err;
						folderError = err;
					}
					// Watcher-only clients receive lifecycle events without a semantic rename/indexing request.
					if (!client.serverCapabilities?.workspace?.fileOperations?.willRename) {
						nonRenamingServers.push(serverName);
						continue;
					}
					supportsRename = true;
					if (
						folderError === undefined &&
						!client.serverCapabilities?.workspace?.workspaceFolders?.changeNotifications
					) {
						for (const filePath of workspaceProbes) {
							const checkout = await foreignCheckout(client, filePath);
							if (checkout) {
								folderError = new Error(`server does not support workspace-folder changes for ${checkout}`);
								break;
							}
						}
					}
					if (isProjectAwareLspServer(serverConfig)) {
						await waitForProjectLoaded(client, signal);
						throwIfAborted(signal);
					}
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					// Once support is known, a project-load failure also leaves owed edits missing.
					const msg = err instanceof Error ? err.message : String(err);
					serverNotes.push(`  ${serverName}: ${msg}`);
					if (supportsRename) hardFailures.push(serverName);
					continue;
				}
				try {
					// Edits are computed against the server's documents: sync any changed on disk first.
					await reconcileOpenFilesFromDisk(client, signal, undefined, "throw");
					const result = (await sendRequest(
						client,
						"workspace/willRenameFiles",
						lspParams,
						signal,
					)) as WorkspaceEdit | null;
					respondingServers.add(serverName);
					if (folderError !== undefined) {
						// Its edits leave out the checkout it never loaded; method-not-found
						// (below) means it has no rename edits to miss.
						const msg = folderError instanceof Error ? folderError.message : String(folderError);
						serverNotes.push(`  ${serverName}: could not add the rename's checkout to its workspace: ${msg}`);
						hardFailures.push(serverName);
					} else if (result && (result.changes || result.documentChanges)) {
						perServerEdits.push({ serverName, edit: result, primary: isProjectAwareLspServer(serverConfig) });
					}
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					// method-not-found means the server doesn't implement the request.
					// Any other error is a genuine failure from a server that supports
					// willRenameFiles.
					if (isMethodNotFoundError(err)) {
						nonRenamingServers.push(serverName);
					} else {
						const msg = err instanceof Error ? err.message : String(err);
						serverNotes.push(`  ${serverName}: ${msg}`);
						hardFailures.push(serverName);
					}
				}
			}

			const sourceLabel = formatPathRelativeToCwd(source, this.session.cwd);
			const destLabel = formatPathRelativeToCwd(dest, this.session.cwd);
			const fileCountLabel = sourceStat.isDirectory()
				? `${pairs.length} file${pairs.length !== 1 ? "s" : ""} under ${sourceLabel}`
				: sourceLabel;

			// Nothing will update imports when no relevant server implements willRenameFiles.
			const importsNote =
				respondingServers.size === 0
					? `imports NOT rewritten: ${
							nonRenamingServers.length > 0
								? `${nonRenamingServers.join(", ")} ${nonRenamingServers.length === 1 ? "does" : "do"} not implement workspace/willRenameFiles`
								: "no language server handles these files"
						}`
					: undefined;

			const shouldApply = apply !== false;
			if (!shouldApply) {
				const lines: string[] = [];
				lines.push(`Rename preview: ${fileCountLabel} → ${destLabel}${importsNote ? `; ${importsNote}` : ""}`);
				if (perServerEdits.length === 0) {
					lines.push("  No LSP edits would be applied");
				} else {
					for (const { serverName, edit } of perServerEdits) {
						const edits = formatWorkspaceEdit(edit, this.session.cwd);
						if (edits.length === 0) continue;
						lines.push(`  ${serverName}:`);
						for (const e of edits) {
							lines.push(`    ${e}`);
						}
					}
				}
				if (serverNotes.length > 0) {
					lines.push("  Server notes:");
					lines.push(...serverNotes);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						action,
						serverName: Array.from(respondingServers).join(", "),
						success: true,
						request: params,
					},
				};
			}

			// A relevant server that supports willRenameFiles failed. Applying
			// partial edits and moving the path would leave references dangling,
			// so abort before any mutation and surface the failure (issue #8380).
			if (hardFailures.length > 0) {
				const lines: string[] = [
					`Error: aborted rename; workspace/willRenameFiles failed on ${hardFailures.join(", ")}, so semantic references would not be updated. No files were moved.`,
				];
				lines.push("  Server notes:");
				lines.push(...serverNotes);
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						action,
						serverName: Array.from(respondingServers).join(", "),
						success: false,
						request: params,
					},
				};
			}

			const summary: string[] = [];

			// Coalesce per-URI edits across servers before applying. Each server
			// computed positions against the pre-edit file content, so applying
			// server A then re-reading for server B yields stale positions and
			// produces malformed imports. Group all text edits by URI, prefer the
			// project-primary (project-aware) server on overlap, and apply once
			// per URI from a single snapshot.
			interface AcceptedBucket {
				primaryServer: string;
				primary: boolean;
				edits: TextEdit[];
				discarded: number;
				conflictServers: Set<string>;
			}
			const acceptedByUri = new Map<string, AcceptedBucket>();
			for (const { serverName, edit, primary: incomingPrimary } of perServerEdits) {
				const flat = flattenWorkspaceTextEdits(edit);
				for (const [uri, edits] of flat) {
					const existing = acceptedByUri.get(uri);
					if (!existing) {
						acceptedByUri.set(uri, {
							primaryServer: serverName,
							primary: incomingPrimary,
							edits: [...edits],
							discarded: 0,
							conflictServers: new Set(),
						});
						continue;
					}
					if (incomingPrimary && !existing.primary) {
						// Promote incoming to primary; keep existing edits that don't overlap.
						const keptOld: TextEdit[] = [];
						let discardedOld = 0;
						for (const oe of existing.edits) {
							if (edits.some(ne => rangesOverlap(ne.range, oe.range))) discardedOld++;
							else keptOld.push(oe);
						}
						if (discardedOld > 0) existing.conflictServers.add(existing.primaryServer);
						existing.discarded += discardedOld;
						existing.primaryServer = serverName;
						existing.primary = incomingPrimary;
						existing.edits = [...edits, ...keptOld];
					} else {
						// Existing wins; discard incoming edits that overlap any accepted edit.
						let discardedNew = 0;
						for (const ne of edits) {
							if (existing.edits.some(ae => rangesOverlap(ae.range, ne.range))) {
								discardedNew++;
							} else {
								existing.edits.push(ne);
							}
						}
						if (discardedNew > 0) {
							existing.conflictServers.add(serverName);
							existing.discarded += discardedNew;
						}
					}
				}
			}

			// Validate every accepted bucket (overlap + snippet-format rejection)
			// before writing any file, so a snippet edit in a later URI cannot
			// leave earlier files half-applied.
			for (const bucket of acceptedByUri.values()) {
				sortAndValidateTextEdits(bucket.edits);
			}

			const referenceEdits: RenameReferenceEdit[] = [];
			for (const [uri, bucket] of acceptedByUri) {
				const filePath = uriToFile(uri);
				referenceEdits.push({ filePath, edits: bucket.edits });
				const rel = formatPathRelativeToCwd(filePath, this.session.cwd);
				summary.push(`  ${bucket.primaryServer}: applied ${bucket.edits.length} edit(s) to ${rel}`);
				if (bucket.discarded > 0) {
					const others = Array.from(bucket.conflictServers).join(", ");
					summary.push(
						`    note: discarded ${bucket.discarded} overlapping edit(s) from ${others} (kept ${bucket.primaryServer})`,
					);
					logger.warn(
						`lsp rename_file: discarded ${bucket.discarded} overlapping edit(s) from ${others} on ${rel}; kept ${bucket.primaryServer}`,
					);
				}
			}

			// Apply the reference edits and move as one unit: a failed move rolls
			// the reference edits back so the source, destination, and every
			// reference file are left unchanged.
			throwIfAborted(signal);
			await applyEditsThenRename(referenceEdits, renameSource, renameDest);
			summary.push(`  Renamed ${sourceLabel} → ${destLabel}`);

			const watchedRenameChanges = pairs.flatMap(({ oldUri, newUri }) => [
				{ filePath: uriToFile(oldUri), type: FileChangeType.Deleted },
				{ filePath: uriToFile(newUri), type: FileChangeType.Created },
			]);
			for (const [serverName, serverConfig, serverCwd] of servers) {
				try {
					const client = await getOrCreateClient(serverConfig, serverCwd, undefined, signal);
					for (const { oldUri } of pairs) {
						if (client.openFiles.has(oldUri)) {
							await sendNotification(client, "textDocument/didClose", { textDocument: { uri: oldUri } }, signal);
							client.openFiles.delete(oldUri);
							client.diagnostics.delete(oldUri);
							client.pulledDiagnostics.delete(oldUri);
							client.publishedDiagnostics.delete(oldUri);
						}
					}
					if (client.serverCapabilities?.workspace?.fileOperations?.didRename) {
						await sendNotification(client, "workspace/didRenameFiles", lspParams, signal);
					} else {
						await notifyClientWatchedFiles(client, watchedRenameChanges, signal);
					}
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					const msg = err instanceof Error ? err.message : String(err);
					serverNotes.push(`  ${serverName}: ${msg}`);
				}
			}

			if (serverNotes.length > 0) {
				summary.push("  Server notes:");
				summary.push(...serverNotes);
			}

			const header = `Renamed ${fileCountLabel} → ${destLabel}${importsNote ? `; ${importsNote}` : ""}`;
			return {
				content: [{ type: "text", text: `${header}\n${summary.join("\n")}` }],
				details: {
					action,
					serverName: Array.from(respondingServers).join(", "),
					success: true,
					request: params,
				},
			};
		}

		if (action === "capabilities") {
			const resolvedTarget =
				file && file !== "*"
					? await workspaceDocumentPath(this.session.cwd, resolveToCwd(file, this.session.cwd))
					: null;
			let serverList: Array<[string, ServerConfig]>;
			if (resolvedTarget) {
				serverList = getLspServersForFile(config, resolvedTarget);
				if (serverList.length === 0) {
					return {
						content: [{ type: "text", text: "No language server found for this file" }],
						details: { action, success: false, request: params },
					};
				}
			} else {
				serverList = getLspServers(config);
			}

			if (serverList.length === 0) {
				return {
					content: [{ type: "text", text: "No language servers configured" }],
					details: { action, success: false, request: params },
				};
			}

			const sections: string[] = [];
			const respondingServers = new Set<string>();
			for (const [serverName, serverConfig] of serverList) {
				throwIfAborted(signal);
				try {
					const cwd = resolvedTarget
						? this.#fileClientCwd(resolvedTarget, serverName, serverConfig)
						: this.session.cwd;
					const client = await getOrCreateClient(serverConfig, cwd, undefined, signal);
					respondingServers.add(serverName);
					const caps = client.serverCapabilities ?? {};
					sections.push(`${serverName}:`);
					sections.push(`  capabilities: ${JSON.stringify(caps, null, 2).split("\n").join("\n  ")}`);
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					const msg = err instanceof Error ? err.message : String(err);
					sections.push(`${serverName}: failed to start (${msg})`);
				}
			}

			return {
				content: [{ type: "text", text: sections.join("\n") }],
				details: {
					action,
					serverName: Array.from(respondingServers).join(", "),
					success: true,
					request: params,
				},
			};
		}

		if (action === "request") {
			const method = query?.trim();
			if (!method) {
				return {
					content: [
						{
							type: "text",
							text: "Error: action=request requires `query` to specify the LSP method name (e.g., 'rust-analyzer/expandMacro')",
						},
					],
					details: { action, success: false, request: params },
				};
			}

			let chosenServer: [string, ServerConfig] | null = null;
			let resolvedTarget: string | null = null;
			if (file && file !== "*") {
				resolvedTarget = await workspaceDocumentPath(this.session.cwd, resolveToCwd(file, this.session.cwd));
				chosenServer = getLspServerForFile(config, resolvedTarget);
				if (!chosenServer) {
					return {
						content: [{ type: "text", text: "No language server found for this file" }],
						details: { action, success: false, request: params },
					};
				}
			} else {
				const all = getLspServers(config);
				if (all.length === 0) {
					return {
						content: [{ type: "text", text: "No language servers configured" }],
						details: { action, success: false, request: params },
					};
				}
				chosenServer = all[0];
			}

			const [chosenName, chosenConfig] = chosenServer;
			const documentPath = resolvedTarget ? await workspaceDocumentPath(this.session.cwd, resolvedTarget) : null;
			let requestParams: unknown;
			const payload = params.payload;
			const hasExplicitPayload = payload !== undefined;
			if (hasExplicitPayload) {
				try {
					requestParams = JSON.parse(payload);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text", text: `Error: invalid JSON in payload: ${msg}` }],
						details: { action, serverName: chosenName, success: false, request: params },
					};
				}
			} else if (documentPath) {
				requestParams = { textDocument: { uri: fileToUri(documentPath) } };
			} else {
				requestParams = {};
			}

			try {
				const requestCwd = resolvedTarget
					? this.#fileClientCwd(resolvedTarget, chosenName, chosenConfig)
					: this.session.cwd;
				const client = resolvedTarget
					? await getClientForFile(chosenConfig, this.session.cwd, resolvedTarget, signal)
					: await getOrCreateClient(chosenConfig, requestCwd, undefined, signal);
				if (documentPath) {
					await prepareFileForRequest(client, documentPath, { signal });
					if (!hasExplicitPayload) {
						if (line !== undefined) {
							const resolvedPosition = await resolveSymbolPosition(documentPath, line, symbol);
							requestParams = {
								textDocument: { uri: fileToUri(documentPath) },
								position: { line: resolvedPosition.line - 1, character: resolvedPosition.character },
							};
						}
					}
				}
				const result = LOCATION_REQUEST_METHODS[method]
					? await this.#requestLocations(client, method, requestParams, signal)
					: await sendRequest(client, method, requestParams, signal);
				const formatted =
					result === null || result === undefined
						? "null"
						: typeof result === "string"
							? result
							: JSON.stringify(result, null, 2);
				return {
					content: [{ type: "text", text: `${chosenName} ← ${method}:\n${formatted}` }],
					details: { action, serverName: chosenName, success: true, request: params },
				};
			} catch (err) {
				if (err instanceof ToolAbortError || signal?.aborted) {
					throw new ToolAbortError();
				}
				const msg = err instanceof Error ? err.message : String(err);
				// Echo a (truncated) preview of the params we sent so the caller can
				// tell parse / shape errors (e.g. nested args dropped, missing field)
				// apart from genuine server errors without spinning up another debug call.
				const previewRaw = JSON.stringify(requestParams ?? null);
				const preview = previewRaw.length > 400 ? `${previewRaw.slice(0, 397)}...` : previewRaw;
				return {
					content: [
						{ type: "text", text: `LSP error from ${chosenName} on ${method}: ${msg}\n  params: ${preview}` },
					],
					details: { action, serverName: chosenName, success: false, request: params },
				};
			}
		}

		// `*` means workspace scope for symbols/reload; other actions need a concrete file.
		const isWorkspace = file === "*";
		const requiresFile = !file && action !== "reload";

		if (requiresFile) {
			return {
				content: [
					{
						type: "text",
						text: "Error: file parameter required. Use `*` for workspace scope where supported.",
					},
				],
				details: { action, success: false },
			};
		}

		const resolvedFile =
			file && !isWorkspace
				? await workspaceDocumentPath(this.session.cwd, resolveToCwd(file, this.session.cwd))
				: null;
		if (action === "symbols" && (isWorkspace || !resolvedFile)) {
			const normalizedQuery = query?.trim();
			if (!normalizedQuery) {
				return {
					content: [{ type: "text", text: "Error: query parameter required for workspace symbol search" }],
					details: { action, success: false, request: params },
				};
			}
			const servers = [...this.#workspaceServers(config.servers)].filter(
				([, serverConfig]) => !serverConfig.createClient,
			);
			if (servers.length === 0) {
				return {
					content: [{ type: "text", text: "No language server found for this action" }],
					details: { action, success: false, request: params },
				};
			}
			const aggregatedSymbols: SymbolInformation[] = [];
			const respondingServers = new Set<string>();
			const serverFailures: string[] = [];
			const scopeNotes: string[] = [];
			const startedClients = getActiveClients();
			const sessionRoot = normalizePathForComparison(this.session.cwd);
			const workspaceSymbolProvider = { capability: "workspaceSymbolProvider", method: "workspace/symbol" };
			const nonProviders: string[] = [];
			for (const [workspaceServerName, workspaceServerConfig] of servers) {
				throwIfAborted(signal);
				const workspaces = startedClients.filter(client => {
					if (!client.cwd) return false;
					const workspaceKey = normalizePathForComparison(client.cwd);
					const relative = path.relative(sessionRoot, workspaceKey);
					const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
					const observed = this.#fileWorkspaces.get(workspaceKey)?.servers.get(workspaceServerName);
					if (outside && !observed) return false;
					return client.clientKey === getLspClientKey(observed ?? workspaceServerConfig, client.cwd);
				});
				if (workspaces.length === 0) {
					scopeNotes.push(
						`  ${workspaceServerName}: no active workspace; open a source file to activate its project`,
					);
				}
				for (const workspace of workspaces) {
					throwIfAborted(signal);
					const workspaceCwd = workspace.cwd!;
					const scope = `${workspaceServerName} (${path.relative(this.session.cwd, workspaceCwd) || "."})`;
					try {
						const scopeConfig =
							this.#fileWorkspaces
								.get(normalizePathForComparison(workspaceCwd))
								?.servers.get(workspaceServerName) ?? workspaceServerConfig;
						const workspaceClient = await getActiveOrPendingClient(scopeConfig, workspaceCwd, signal);
						if (!workspaceClient || workspaceClient.status !== "ready") {
							scopeNotes.push(`  ${scope}: workspace client is no longer available`);
							continue;
						}
						if (!clientServes(workspaceClient, workspaceSymbolProvider)) {
							nonProviders.push(scope);
							scopeNotes.push(`  ${scope}: workspace/symbol is not supported`);
							continue;
						}
						await reconcileOpenFilesFromDisk(workspaceClient, signal, undefined, "close");
						const unavailable = await prepareTypeScriptWorkspaceSymbols(workspaceClient, signal);
						if (unavailable) {
							scopeNotes.push(`  ${scope}: ${replaceTabs(unavailable)}`);
							continue;
						}
						await waitForProjectLoaded(workspaceClient, signal);
						throwIfAborted(signal);
						// Project loading can outlast an external edit to an open caller.
						await reconcileOpenFilesFromDisk(workspaceClient, signal, undefined, "close");
						const workspaceResult = (await sendRequest(
							workspaceClient,
							"workspace/symbol",
							{ query: normalizedQuery },
							signal,
						)) as SymbolInformation[] | null;
						respondingServers.add(workspaceServerName);
						if (workspaceResult && workspaceResult.length > 0) {
							aggregatedSymbols.push(...filterWorkspaceSymbols(workspaceResult, normalizedQuery));
						}
					} catch (err) {
						if (err instanceof ToolAbortError || signal?.aborted) throw err;
						const message = replaceTabs(err instanceof Error ? err.message : String(err));
						serverFailures.push(`  ${scope}: ${message}`);
					}
				}
			}
			const serverFailureSection =
				serverFailures.length > 0 ? `\nServer failures:\n${serverFailures.join("\n")}` : "";
			const scopeNoteSection = scopeNotes.length > 0 ? `\nSkipped scopes:\n${scopeNotes.join("\n")}` : "";
			const scopeSections = serverFailureSection + scopeNoteSection;
			if (respondingServers.size === 0) {
				const reason =
					serverFailures.length === 0
						? `no configured language server implements workspace/symbol (${nonProviders.join(", ")})`
						: "all language servers failed";
				return {
					content: [
						{
							type: "text",
							text: `Workspace symbol search unavailable: ${reason}${scopeSections}`,
						},
					],
					details: { action, serverName: "", success: false, request: params },
				};
			}
			const dedupedSymbols = dedupeWorkspaceSymbols(aggregatedSymbols);
			if (dedupedSymbols.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `No symbols matching "${normalizedQuery}"${scopeSections}`,
						},
					],
					details: {
						action,
						serverName: Array.from(respondingServers).join(", "),
						success: true,
						request: params,
					},
				};
			}
			const limitedSymbols = dedupedSymbols.slice(0, WORKSPACE_SYMBOL_LIMIT);
			const lines = limitedSymbols.map(s => formatSymbolInformation(s, this.session.cwd));
			const truncationLine =
				dedupedSymbols.length > WORKSPACE_SYMBOL_LIMIT
					? `\n[…${dedupedSymbols.length - WORKSPACE_SYMBOL_LIMIT} symbols elided…]`
					: "";
			return {
				content: [
					{
						type: "text",
						text:
							"Found " +
							dedupedSymbols.length +
							' symbol(s) matching "' +
							normalizedQuery +
							'":\n' +
							lines.map(line => `  ${line}`).join("\n") +
							truncationLine +
							scopeSections,
					},
				],
				details: {
					action,
					serverName: Array.from(respondingServers).join(", "),
					success: true,
					request: params,
				},
			};
		}

		if (action === "reload" && (isWorkspace || !resolvedFile)) {
			// `reload *` is the user's explicit request to re-read config from
			// disk. Drop the per-cwd cache entry so `.omp/lsp.json`, root markers,
			// and plugin configs added after the first LSP call become visible —
			// otherwise `getConfig` returns the first observation for the rest of
			// the process lifetime (#3546).
			configCache.delete(this.session.cwd);
			const refreshedConfig = getConfig(this.session.cwd, sourcePolicy);
			reconcileIdleChecker();
			const servers = getLspServers(refreshedConfig);
			const workspaces = new Map<string, FileWorkspaceScope>(
				Array.from(this.#fileWorkspaces, ([key, scope]) => [
					key,
					{ cwd: scope.cwd, servers: new Map(scope.servers) },
				]),
			);
			const addWorkspace = (cwd: string, serverName: string, config: ServerConfig): void => {
				const key = normalizePathForComparison(cwd);
				const workspace = workspaces.get(key);
				if (workspace) {
					if (!workspace.servers.has(serverName)) workspace.servers.set(serverName, config);
				} else workspaces.set(key, { cwd, servers: new Map([[serverName, config]]) });
			};
			const sessionRoot = normalizePathForComparison(this.session.cwd);
			const previousServers = getLspServers(config);
			for (const active of getActiveClients()) {
				if (!active.cwd) continue;
				const key = normalizePathForComparison(active.cwd);
				const relative = path.relative(sessionRoot, key);
				const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
				if (outside && !workspaces.has(key)) continue;
				for (const [name, previousConfig] of previousServers) {
					if (active.clientKey === getLspClientKey(previousConfig, active.cwd)) {
						addWorkspace(active.cwd, name, previousConfig);
					}
				}
			}
			for (const [name, serverConfig] of servers) {
				let hasWorkspace = false;
				for (const workspace of workspaces.values()) {
					if (workspace.servers.has(name)) {
						hasWorkspace = true;
						break;
					}
				}
				if (!hasWorkspace) addWorkspace(this.session.cwd, name, serverConfig);
			}
			if (workspaces.size === 0) {
				workspaces.set(sessionRoot, { cwd: this.session.cwd, servers: new Map() });
			}
			// Identity-aware client keys make a changed server resolve to a fresh
			// client below, but the process spawned from the superseded config
			// would stay registered and running otherwise (#8384). This also
			// clears every old client when the refreshed config removes all servers.
			const stopped: string[] = [];
			let hasServers = false;
			for (const workspace of workspaces.values()) {
				for (const name of workspace.servers.keys()) {
					const refreshed = refreshedConfig.servers[name];
					if (!refreshed || refreshed.createClient) workspace.servers.delete(name);
					else workspace.servers.set(name, refreshed);
				}
				const freshConfigs = [...workspace.servers.values()];
				hasServers ||= freshConfigs.length > 0;
				stopped.push(...(await shutdownStaleClients(workspace.cwd, freshConfigs, signal)));
			}
			this.#fileWorkspaces.clear();
			for (const [key, workspace] of workspaces) {
				if (workspace.servers.size > 0) this.#fileWorkspaces.set(key, workspace);
			}
			if (!hasServers) {
				return {
					content: [{ type: "text", text: "No language server found for this action" }],
					details: { action, success: false, request: params },
				};
			}
			const outputs: string[] = [];
			if (stopped.length > 0) {
				outputs.push(`Stopped ${stopped.length} server(s) with superseded configuration: ${stopped.join(", ")}`);
			}
			let success = true;
			const reloadedNames = new Set<string>();
			for (const workspace of workspaces.values()) {
				for (const [workspaceServerName, workspaceServerConfig] of workspace.servers) {
					reloadedNames.add(workspaceServerName);
					rethrowCallAbort(workspaceServerName, workspace.cwd);
					clearInitializationFailure(workspaceServerConfig, workspace.cwd);
					try {
						const workspaceClient = await getOrCreateClient(
							workspaceServerConfig,
							workspace.cwd,
							undefined,
							signal,
						);
						outputs.push(await reloadServer(workspaceClient, workspaceServerName, signal));
					} catch (err) {
						rethrowCallAbort(workspaceServerName, workspace.cwd);
						success = false;
						const errorMessage = err instanceof Error ? err.message : String(err);
						outputs.push(`Failed to reload ${workspaceServerName} in ${workspace.cwd}: ${errorMessage}`);
					}
				}
			}
			return {
				content: [{ type: "text", text: outputs.join("\n") }],
				details: { action, serverName: [...reloadedNames].join(", "), success, request: params },
			};
		}

		const candidates = resolvedFile ? getLspServersForFile(config, resolvedFile) : [];
		if (candidates.length === 0) {
			return {
				content: [
					{
						type: "text",
						text: resolvedFile
							? describeMissingServers(config, resolvedFile)
							: "No language server found for this action",
					},
				],
				details: { action, success: false },
			};
		}

		let [serverName, serverConfig] = candidates[0]!;
		// Candidates passed over for not advertising the action; reported if the one used lacks it too.
		let unsupportedNotes: string[] = [];
		let clientCwd = resolvedFile ? this.#fileClientCwd(resolvedFile, serverName, serverConfig) : this.session.cwd;

		if (action === "reload") clearInitializationFailure(serverConfig, clientCwd);

		let requestedClient: LspClient | undefined;
		try {
			const selected = await selectClientForAction(candidates, action, this.session.cwd, resolvedFile!, signal);
			if ("unsupported" in selected) {
				const ext = path.extname(resolvedFile!) || path.basename(resolvedFile!);
				const notes = selected.unsupported.map(note => `  ${note}`).join("\n");
				return {
					content: [
						{ type: "text", text: `No configured language server for ${ext} supports ${action}:\n${notes}` },
					],
					details: {
						action,
						serverName: candidates.map(([name]) => name).join(", "),
						success: false,
						request: params,
					},
				};
			}
			[serverName, serverConfig] = [selected.name, selected.config];
			const { client } = selected;
			requestedClient = client;
			clientCwd = resolvedFile ? this.#fileClientCwd(resolvedFile, serverName, serverConfig) : client.cwd;
			const serverCommand = path
				.basename(serverConfig.resolvedCommand ?? serverConfig.command)
				.replace(/\.(?:exe|cmd|bat)$/i, "");
			const isCsharpLs = serverName === "csharp-ls" || serverCommand === "csharp-ls";
			unsupportedNotes = selected.skipped;
			const targetFile = resolvedFile;
			const isRustAnalyzerServer = isRustAnalyzerClient(client) || serverName === "rust-analyzer";
			const isProjectIndexed = PROJECT_INDEXED_ACTIONS.has(action);
			const isCrossFile = isProjectIndexed || action === "code_actions";
			const needsProjectIndex = targetFile !== null && isProjectIndexed && isProjectAwareLspServer(serverConfig);
			const rustWorkspaceWait =
				needsProjectIndex && isRustAnalyzerServer && targetFile !== null && hasRustWorkspaceAncestor(targetFile);

			let reconciledFromDisk = false;
			if (targetFile) {
				if (action === "reload") {
					await ensureFileOpen(client, targetFile, signal);
				} else {
					reconciledFromDisk = await prepareFileForRequest(client, targetFile, {
						signal,
						unreadable: action === "rename" || (action === "code_actions" && apply === true) ? "throw" : "close",
					});
				}
			}
			if (rustWorkspaceWait) {
				await waitForProjectLoaded(client, signal);
			}

			// For project-aware servers, semantic lookups without a `symbol`
			// silently falls back to the first non-whitespace column on the line, which
			// frequently points at the wrong identifier (decorator, keyword, parameter)
			// and the server returns plausible-looking but unrelated results. Require
			// `symbol` explicitly so callers cannot accidentally trigger that fallback.
			if (targetFile && !symbol && isProjectIndexed && isProjectAwareLspServer(serverConfig)) {
				throw new ToolError(
					`symbol is required for project-aware ${action}; pass symbol=<name>, optionally symbol#N for repeated occurrences`,
				);
			}
			const uri = targetFile ? fileToUri(targetFile) : "";
			const symbolName = symbol ? parseSymbolSpec(symbol).symbol : undefined;

			let output: string;
			let answer: CheckoutAnswer | undefined;
			// Set on bare empty-lookup outcomes (no definition/references/…): the
			// result carries no information once consumed, so compaction may elide
			// it. Clean diagnostics runs are NOT useless — they are verification
			// evidence.
			let useless = false;

			if (needsProjectIndex && !isRustAnalyzerServer) {
				await waitForProjectLoaded(client, signal);
			}

			// Answers that span files are computed from every open document, and one
			// edited outside OMP still holds its stale overlay: references and
			// definitions then point at old lines, and a rename or code action
			// writes its edits onto them. Sync them all after the waits, right
			// before the request. An action that writes edits fails on an open file
			// it cannot read; a read-only query closes that file and goes on.
			if (isCrossFile) {
				const writesEdits = action === "rename" || (action === "code_actions" && apply === true);
				await reconcileOpenFilesFromDisk(client, signal, undefined, writesEdits ? "throw" : "close");
			}

			// Resolve positions after project-load waits and source reconciliation, not against a pre-load snapshot.
			const usesPosition = action !== "symbols" && action !== "reload";
			// A symbol without a line names its first (or #Nth) whole-word occurrence in the file.
			const located =
				usesPosition && targetFile && line === undefined && symbol
					? await findSymbolInFile(targetFile, symbol)
					: undefined;
			const resolvedLine = located?.line ?? line ?? 1;
			const resolvedPosition =
				located ??
				(targetFile && usesPosition
					? await resolveSymbolPosition(targetFile, resolvedLine, symbol)
					: { line: resolvedLine, character: 0 });
			const position = { line: resolvedPosition.line - 1, character: resolvedPosition.character };

			switch (action) {
				// =====================================================================
				// Standard LSP Operations
				// =====================================================================

				case "definition": {
					let result = (await this.#requestLocations(
						client,
						"textDocument/definition",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Location | Location[] | LocationLink | LocationLink[] | null;

					let locations = normalizeLocationResult(result);
					if (locations.length === 0 && isProjectAwareLspServer(serverConfig)) {
						await waitForProjectLoaded(client, signal);
						throwIfAborted(signal);
						await untilAborted(signal, () => Bun.sleep(REFERENCES_RETRY_DELAY_MS));
						result = (await this.#requestLocations(
							client,
							"textDocument/definition",
							{
								textDocument: { uri },
								position,
							},
							signal,
						)) as Location | Location[] | LocationLink | LocationLink[] | null;
						locations = normalizeLocationResult(result);
					}

					if (locations.length === 0) {
						output = "No definition found";
						useless = true;
					} else {
						answer = locations;
						const lines = await Promise.all(
							locations.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						output = `Found ${locations.length} definition(s):\n${lines.join("\n")}`;
						output += await offTargetNote(locations, symbolName, serverName, this.session.cwd);
					}
					break;
				}

				case "type_definition": {
					const result = (await this.#requestLocations(
						client,
						"textDocument/typeDefinition",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Location | Location[] | LocationLink | LocationLink[] | null;

					const locations = normalizeLocationResult(result);

					if (locations.length === 0) {
						output = "No type definition found";
						useless = true;
					} else {
						answer = locations;
						const lines = await Promise.all(
							locations.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						output = `Found ${locations.length} type definition(s):\n${lines.join("\n")}`;
					}
					break;
				}

				case "implementation": {
					const result = (await this.#requestLocations(
						client,
						"textDocument/implementation",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Location | Location[] | LocationLink | LocationLink[] | null;

					const locations = normalizeLocationResult(result);

					if (locations.length === 0) {
						output = "No implementation found";
						useless = true;
					} else {
						answer = locations;
						const lines = await Promise.all(
							locations.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						output = `Found ${locations.length} implementation(s):\n${lines.join("\n")}`;
					}
					break;
				}
				case "references": {
					let result: Location[] | null = null;
					let previousResultSignature: string | undefined;
					for (let attempt = 0; attempt <= REFERENCES_RETRY_COUNT; attempt++) {
						try {
							result = (await this.#requestLocations(
								client,
								"textDocument/references",
								{
									textDocument: { uri },
									position,
									context: { includeDeclaration: true },
								},
								signal,
							)) as Location[] | null;
						} catch (error) {
							if (!(isCsharpLs && error instanceof Error && error.message.includes("AggregateException")))
								throw error;
							if (attempt === REFERENCES_RETRY_COUNT) {
								throw new Error(`${error.message}. ${CSHARP_LS_INDEXING_HINT}`);
							}
							await waitForProjectLoaded(client, signal);
							throwIfAborted(signal);
							await untilAborted(signal, () => Bun.sleep(REFERENCES_RETRY_DELAY_MS));
							continue;
						}

						const locations = result ?? [];
						if (!isProjectAwareLspServer(serverConfig) || attempt === REFERENCES_RETRY_COUNT) {
							break;
						}
						const resultSignature = locations
							.map(location => {
								const { start, end } = location.range;
								return `${location.uri}:${start.line}:${start.character}:${end.line}:${end.character}`;
							})
							.sort()
							.join("\n");
						if (previousResultSignature === resultSignature) {
							break;
						}
						previousResultSignature = resultSignature;

						await waitForProjectLoaded(client, signal);
						throwIfAborted(signal);
						await untilAborted(signal, () => Bun.sleep(REFERENCES_RETRY_DELAY_MS));
					}

					if (!result || result.length === 0) {
						output = isCsharpLs ? `No references found. ${CSHARP_LS_INDEXING_HINT}` : "No references found";
						const missing = symbolName
							? await missingOccurrencesNote(symbolName, client, targetFile!, [], this.session.cwd, signal)
							: undefined;
						if (missing) output += `\n${missing}`;
						else if (!isCsharpLs) useless = true;
					} else {
						answer = result;
						const contextualReferences = result.slice(0, REFERENCE_CONTEXT_LIMIT);
						const plainReferences = result.slice(REFERENCE_CONTEXT_LIMIT);
						const contextualLines = await Promise.all(
							contextualReferences.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						const plainLines = plainReferences.map(location => `  ${formatLocation(location, this.session.cwd)}`);
						const lines = plainLines.length
							? [
									...contextualLines,
									`  ... ${plainLines.length} additional reference(s) shown without context`,
									...plainLines,
								]
							: contextualLines;
						output = `Found ${result.length} reference(s):\n${lines.join("\n")}`;
						output += await offTargetNote(result, symbolName, serverName, this.session.cwd);
						const missing = symbolName
							? await missingOccurrencesNote(symbolName, client, targetFile!, result, this.session.cwd, signal)
							: undefined;
						if (missing) output += `\n${missing}`;
					}
					break;
				}

				case "hover": {
					const result = (await sendRequest(
						client,
						"textDocument/hover",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Hover | null;

					if (!result?.contents) {
						output = "No hover information";
					} else {
						output = extractHoverText(result.contents);
					}
					break;
				}

				case "code_actions": {
					let diagnostics = client.diagnostics.get(uri)?.diagnostics ?? [];
					// A reconcile dropped the stale diagnostics and pushed a didChange (or
					// reopened a document closed for idleness); the server re-publishes (or a
					// pull answers) asynchronously, so read the map now and quick-fix
					// providers see an empty context.diagnostics.
					// Wait for diagnostics matching the reconciled document version first.
					// Non-diagnostic actions (refactors, source actions) still return if the
					// wait cannot complete, so a diagnostics failure never breaks code_actions.
					if (reconciledFromDisk) {
						try {
							const reported = await waitForDiagnostics(client, uri, {
								timeoutMs: Math.min(
									isProjectAwareLspServer(serverConfig) ? waitMs : SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
									timeoutSec * 1000,
								),
								signal,
								expectedDocumentVersion: client.openFiles.get(uri)?.version,
							});
							// No fresh report: the cached one belongs to an older document version.
							diagnostics = reported ?? [];
						} catch (err) {
							if (err instanceof ToolAbortError || signal?.aborted) throw err;
							diagnostics = client.diagnostics.get(uri)?.diagnostics ?? [];
						}
					}
					const contextKey = `${serverName}\0${uri}\0${position.line}:${position.character}`;
					const only = apply === true ? this.#codeActionOnlyByTarget.get(contextKey) : query ? [query] : undefined;
					const requestActions = async (only: string[] | undefined) => {
						const context: CodeActionContext = { diagnostics, only, triggerKind: 1 };
						return (await sendRequest(
							client,
							"textDocument/codeAction",
							{
								textDocument: { uri },
								range: { start: position, end: position },
								context,
							},
							signal,
						)) as (CodeAction | Command)[] | null;
					};
					// Servers like typescript-language-server return source actions (organize
					// imports, fix all) only when `context.only` asks for them, as VS Code does.
					// The unfiltered set backs both listing and apply (by title or index), so it
					// also requests `source` kinds; a kind query narrows listing to that kind.
					const result =
						only !== undefined
							? ((await requestActions(only)) ?? [])
							: mergeCodeActions(
									...(await Promise.all([requestActions(undefined), requestActions(["source"])])),
								);

					if (apply !== true) this.#codeActionOnlyByTarget.set(contextKey, only);
					if (result.length === 0) {
						output = "No code actions available";
						break;
					}

					if (apply === true) {
						const normalizedQuery = query?.trim() ?? "";
						const parsedIndex = /^\d+$/.test(normalizedQuery) ? Number.parseInt(normalizedQuery, 10) : null;
						// Without a query, apply the one action there is, or the server's one preferred action.
						const preferred = result.filter(actionItem => "isPreferred" in actionItem && actionItem.isPreferred);
						const selectedAction =
							normalizedQuery.length === 0
								? result.length === 1
									? result[0]
									: preferred.length === 1
										? preferred[0]
										: undefined
								: parsedIndex !== null
									? result[parsedIndex]
									: result.find(actionItem =>
											actionItem.title.toLowerCase().includes(normalizedQuery.toLowerCase()),
										);

						if (!selectedAction) {
							const actionLines = result.map((actionItem, index) => `  ${formatCodeAction(actionItem, index)}`);
							const reason =
								normalizedQuery.length === 0
									? "apply=true needs query (an action's title or index) to choose among"
									: `No code action matches "${normalizedQuery}". Available actions:`;
							output = `${reason}\n${actionLines.join("\n")}`;
							break;
						}

						const appliedAction = await applyCodeAction(selectedAction, {
							resolveCodeAction: async actionItem =>
								(await sendRequest(client, "codeAction/resolve", actionItem, signal)) as CodeAction,
							applyWorkspaceEdit: edit => {
								answer = edit;
								return applyWorkspaceEditWithLsp(edit, clientCwd, signal);
							},
							executeCommand: async commandItem => {
								await sendRequest(
									client,
									"workspace/executeCommand",
									{
										command: commandItem.command,
										arguments: commandItem.arguments ?? [],
									},
									signal,
								);
							},
						});

						if (!appliedAction) {
							output = `Action "${selectedAction.title}" has no workspace edit or command to apply`;
							break;
						}

						const summaryLines: string[] = [];
						if (appliedAction.edits.length > 0) {
							summaryLines.push("  Workspace edit:");
							summaryLines.push(...appliedAction.edits.map(item => `    ${item}`));
						}
						if (appliedAction.executedCommands.length > 0) {
							summaryLines.push("  Executed command(s):");
							summaryLines.push(...appliedAction.executedCommands.map(commandName => `    ${commandName}`));
						}

						output = `Applied "${appliedAction.title}":\n${summaryLines.join("\n")}`;
						break;
					}

					answer = result;
					const actionLines = result.map((actionItem, index) => `  ${formatCodeAction(actionItem, index)}`);
					output = `${result.length} code action(s):\n${actionLines.join("\n")}`;
					break;
				}
				case "symbols": {
					if (!targetFile) {
						output = "Error: file parameter required for document symbols";
						break;
					}
					// File-based document symbols
					const result = (await sendRequest(
						client,
						"textDocument/documentSymbol",
						{
							textDocument: { uri },
						},
						signal,
					)) as (DocumentSymbol | SymbolInformation)[] | null;

					if (!result || result.length === 0) {
						if (isCsharpLs) {
							output = `No symbols found. ${CSHARP_LS_INDEXING_HINT}`;
						} else {
							output = "No symbols found";
							useless = true;
						}
					} else {
						const relPath = formatPathRelativeToCwd(targetFile, this.session.cwd);
						const needle = query?.trim().toLowerCase();
						let lines: string[];
						if ("selectionRange" in result[0]) {
							const symbols = result as DocumentSymbol[];
							lines = needle
								? formatMatchingDocumentSymbols(symbols, needle)
								: symbols.flatMap(s => formatDocumentSymbol(s));
						} else {
							lines = (result as SymbolInformation[])
								.filter(
									s =>
										!needle ||
										s.name.toLowerCase().includes(needle) ||
										(s.containerName ?? "").toLowerCase().includes(needle),
								)
								.map(s => {
									const line = s.location.range.start.line + 1;
									const icon = symbolKindToIcon(s.kind);
									return `${icon} ${s.name} @ line ${line}`;
								});
						}
						if (lines.length === 0) {
							output = `No symbols matching "${query?.trim()}" in ${relPath}`;
							useless = true;
						} else {
							const matching = needle ? ` matching "${query?.trim()}"` : "";
							output = `Symbols${matching} in ${relPath}:\n${lines.join("\n")}`;
						}
					}
					break;
				}

				case "rename": {
					if (!new_name) {
						return {
							content: [{ type: "text", text: "Error: new_name parameter required for rename" }],
							details: { action, serverName, success: false },
						};
					}

					// csharp-ls can return a declaration-only rename even after its
					// references handler found callers. Query the same synchronized
					// client before mutation; never synthesize replacement edits from
					// those locations or from a text search.
					let renameReferences: Location[] | undefined;
					if (isCsharpLspServer(serverName, serverConfig)) {
						try {
							renameReferences = normalizeLocationResult(
								(await this.#requestLocations(
									client,
									"textDocument/references",
									{ textDocument: { uri }, position, context: { includeDeclaration: true } },
									signal,
								)) as Location[] | null,
							);
							for (const reference of renameReferences) {
								if (reference.uri.startsWith("file:")) {
									reference.uri = fileToUri(await workspaceDocumentPath(client.cwd, uriToFile(reference.uri)));
								}
							}
						} catch (error) {
							if (!isMethodNotFoundError(error)) throw error;
						}
					}

					const result = (await sendRequest(
						client,
						"textDocument/rename",
						{
							textDocument: { uri },
							position,
							newName: new_name,
						},
						signal,
					)) as WorkspaceEdit | null;

					if (!result) {
						return {
							content: [
								{
									type: "text",
									text: "Rename could not be resolved: the language server returned no workspace edit. Verify that the file belongs to the initialized project and that the requested symbol resolves, then retry.",
								},
							],
							details: { action, serverName, success: false, request: params },
						};
					} else {
						if (isCsharpLspServer(serverName, serverConfig)) {
							// Match application precedence; a legacy changes map must
							// not make ignored callsite edits look covered.
							const textEdits = new EquivalentUriMap<TextEdit[]>();
							for (const [editUri, edits] of flattenWorkspaceTextEdits(
								result.documentChanges ? { documentChanges: result.documentChanges } : result,
							)) {
								const documentUri = editUri.startsWith("file:")
									? fileToUri(await workspaceDocumentPath(client.cwd, uriToFile(editUri)))
									: editUri;
								const existing = textEdits.get(documentUri);
								if (existing) existing.push(...edits);
								else textEdits.set(documentUri, edits);
							}
							const omitted = (renameReferences ?? []).filter(
								reference =>
									!textEdits
										.get(reference.uri)
										?.some(
											edit =>
												(edit.range.start.line < reference.range.start.line ||
													(edit.range.start.line === reference.range.start.line &&
														edit.range.start.character <= reference.range.start.character)) &&
												(edit.range.end.line > reference.range.end.line ||
													(edit.range.end.line === reference.range.end.line &&
														edit.range.end.character >= reference.range.end.character)),
										),
							);
							const declarationEdits = textEdits.get(uri);
							const declarationOnly =
								textEdits.size === 1 &&
								declarationEdits?.length === 1 &&
								(declarationEdits[0].range.start.line < position.line ||
									(declarationEdits[0].range.start.line === position.line &&
										declarationEdits[0].range.start.character <= position.character)) &&
								(declarationEdits[0].range.end.line > position.line ||
									(declarationEdits[0].range.end.line === position.line &&
										declarationEdits[0].range.end.character > position.character));
							let incompleteReason: string | undefined;
							if (omitted.length > 0) {
								incompleteReason = [
									`Rename refused: the language server's workspace edit omits ${omitted.length} reference(s) returned by the same semantic client.`,
									...omitted
										.slice(0, REFERENCE_CONTEXT_LIMIT)
										.map(location => `  ${formatLocation(location, this.session.cwd)}`),
								].join("\n");
							} else if (declarationOnly && !renameReferences?.length) {
								incompleteReason =
									"Rename refused: the C# server returned only the queried declaration, but did not provide references to validate completeness.";
							}
							if (incompleteReason) {
								return {
									content: [
										{
											type: "text",
											text: `${incompleteReason}\nNo files were changed. Check the server's project loading and rename support before retrying.\n${csharpSemanticScope(serverName, serverConfig, clientCwd)}`,
										},
									],
									details: { action, serverName, success: false, request: params },
								};
							}
						}
						answer = result;
						const shouldApply = apply !== false;
						if (shouldApply) {
							const applied = await applyWorkspaceEditWithLsp(result, clientCwd, signal);
							output = `Applied rename:\n${applied.map(a => `  ${a}`).join("\n")}`;
							// Whatever still names the old symbol was not renamed.
							const leftover = symbolName
								? await missingOccurrencesNote(symbolName, client, targetFile!, [], this.session.cwd, signal, {
										where: "remain after the rename",
									})
								: undefined;
							if (leftover) output += `\n${leftover}`;
						} else {
							const preview = formatWorkspaceEdit(result, this.session.cwd);
							output = `Rename preview:\n${preview.map(p => `  ${p}`).join("\n")}`;
						}
					}
					break;
				}

				case "reload": {
					output = await reloadServer(client, serverName, signal);
					break;
				}

				default:
					output = `Unknown action: ${action}`;
			}

			if (located) output = `${symbol} at line ${located.line}:\n${output}`;
			if (isCrossFile && client.activeProgressTokens.size > 0) {
				output += `\nnote: ${serverName} is still indexing; results may be incomplete`;
			}
			if (targetFile && isCrossFile) {
				const checkout = await unservedCheckout(client, targetFile);
				if (checkout && (!answer || !(await answerShowsCheckout(answer, targetFile, checkout)))) {
					output += `\nnote: ${serverName} indexes ${client.cwd} only and cannot load the checkout ${checkout}; these results may describe ${client.cwd}'s copy of the code`;
				}
			}
			if (isCsharpLspServer(serverName, serverConfig)) {
				output += `\n${csharpSemanticScope(serverName, serverConfig, clientCwd)}`;
			}
			return {
				content: [{ type: "text", text: output }],
				details: { serverName, action, success: true, request: params },
				...(useless ? { useless: true } : {}),
			};
		} catch (err) {
			if (err instanceof ToolError) throw err;
			rethrowCallAbort(serverName, clientCwd);
			// An applied code action also sends resolve/executeCommand, whose method-not-found is not the action's.
			const provider = action === "code_actions" && apply === true ? undefined : ACTION_PROVIDERS[action];
			if (provider && isMethodNotFoundError(err)) {
				const ext = path.extname(resolvedFile!) || path.basename(resolvedFile!);
				const notes = [...unsupportedNotes, `${serverName}: does not implement ${provider.method}`];
				const uniqueNotes = [...new Set(notes)].map(note => `  ${note}`).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `No configured language server for ${ext} supports ${action}:\n${uniqueNotes}`,
						},
					],
					details: { serverName, action, success: false, request: params },
				};
			}
			const errorMessage = err instanceof Error ? err.message : String(err);
			// Preserve the original dump and record unavailable semantics; the
			// phrase alone is not evidence of a program-size disable.
			const noProjectHint =
				requestedClient && resolvedFile && isTypeScriptNoProjectError(serverName, serverConfig, err)
					? `\n[${serverName}] ${recordTypeScriptProjectFailure(requestedClient, resolvedFile, errorMessage)}`
					: "";
			const scopeHint = isCsharpLspServer(serverName, serverConfig)
				? `\n${csharpSemanticScope(serverName, serverConfig, clientCwd)}`
				: "";
			return {
				content: [{ type: "text", text: `LSP error: ${errorMessage}${noProjectHint}${scopeHint}` }],
				details: { serverName, action, success: false, request: params },
			};
		}
	}
}
