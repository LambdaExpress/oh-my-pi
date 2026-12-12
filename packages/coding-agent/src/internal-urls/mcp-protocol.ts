import { untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { MCPTransportError } from "../mcp/errors";
import { MCPManager, type MCPManagerApi } from "../mcp/manager";
import { scopeMCPManager } from "../mcp/server-scope";
import type { MCPElicitHandler, MCPResourceReadResult } from "../mcp/types";
import mcpDoc from "../prompts/internal-urls/mcp.md" with { type: "text" };
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext, SchemeHost, SchemeSpec } from "./types";

export interface McpResourceReadOptions {
	/** Match advertised resource URIs only, never URI templates. */
	exact?: boolean;
	/**
	 * Cap, in ms, on waiting for still-connecting servers and their catalogs when no connected server
	 * advertises the URI. A bounded speculative lookup returns undefined if discovery cannot
	 * finish; omitted: wait for readiness and report discovery failures.
	 */
	waitMs?: number;
	signal?: AbortSignal;
	/** Puts the server's elicitations to the user; without it the read declares none. */
	elicit?: MCPElicitHandler;
}

function getUriTemplateMatchScore(
	uri: string,
	uriTemplate: string,
): { literalChars: number; expressionCount: number } | undefined {
	const expressionPattern = /\{[^}]+\}/g;
	const literalSegments = uriTemplate.split(expressionPattern);
	const expressionCount = (uriTemplate.match(expressionPattern) ?? []).length;
	const pattern = literalSegments.map(segment => RegExp.escape(segment)).join("(.*?)");
	const regex = new RegExp(`^${pattern}$`);
	if (!regex.test(uri)) return undefined;
	const literalChars = literalSegments.reduce((total, segment) => total + segment.length, 0);
	return { literalChars, expressionCount };
}

/** The resource URI `url` names; empty for a bare `mcp://`, which lists the catalog instead. */
function extractResourceUri(url: InternalUrl): string {
	const scheme = url.protocol.replace(/:$/, "").toLowerCase();
	if (scheme !== "mcp") {
		// Server-advertised native URI (hierarchical or opaque). Preserve the
		// input byte-for-byte: `resolveTargetServer` matches by exact string
		// equality, so e.g. `catalog://root/` must keep its trailing slash.
		return url.rawHref ?? url.href;
	}
	// Legacy `mcp://<resource-uri>` wrapper: reconstruct the wrapped URI and
	// elide a bare trailing `/` that URL parsing adds to host-only forms.
	const host = url.rawHost || url.hostname;
	const rawPathname = url.rawPathname ?? url.pathname;
	const hasPath = rawPathname && rawPathname !== "/";
	return `${host}${hasPath ? rawPathname : ""}${url.search}${url.hash}`.trim();
}

function resolveTargetServer(mcpManager: MCPManagerApi, uri: string, exact: boolean): string | undefined {
	const servers = mcpManager.getConnectedServers();
	for (const name of servers) {
		const serverResources = mcpManager.getServerResources(name);
		if (serverResources?.resources.some(r => r.uri === uri)) {
			return name;
		}
	}
	if (exact) return undefined;

	let bestTemplateMatch:
		| {
				serverName: string;
				literalChars: number;
				expressionCount: number;
				serverIndex: number;
				templateIndex: number;
		  }
		| undefined;

	for (const [serverIndex, name] of servers.entries()) {
		const serverResources = mcpManager.getServerResources(name);
		if (!serverResources) continue;

		for (const [templateIndex, template] of serverResources.templates.entries()) {
			const match = getUriTemplateMatchScore(uri, template.uriTemplate);
			if (!match) continue;

			const isBetterMatch =
				!bestTemplateMatch ||
				match.literalChars > bestTemplateMatch.literalChars ||
				(match.literalChars === bestTemplateMatch.literalChars &&
					(match.expressionCount < bestTemplateMatch.expressionCount ||
						(match.expressionCount === bestTemplateMatch.expressionCount &&
							(serverIndex < bestTemplateMatch.serverIndex ||
								(serverIndex === bestTemplateMatch.serverIndex &&
									templateIndex < bestTemplateMatch.templateIndex)))));

			if (isBetterMatch) {
				bestTemplateMatch = {
					serverName: name,
					literalChars: match.literalChars,
					expressionCount: match.expressionCount,
					serverIndex,
					templateIndex,
				};
			}
		}
	}

	return bestTemplateMatch?.serverName;
}

function formatAvailableResources(mcpManager: MCPManagerApi): string {
	const available = mcpManager
		.getConnectedServers()
		.flatMap(name => {
			const serverResources = mcpManager.getServerResources(name);
			if (!serverResources) return [];
			const concrete = serverResources.resources.map(r => `  ${r.uri} (${name})`);
			const templates = serverResources.templates.map(t => `  ${t.uriTemplate} (${name}, template)`);
			return [...concrete, ...templates];
		})
		.join("\n");
	return available || "  (none)";
}

/** Load only this manager view's catalogs, preserving each failure instead of reporting an empty list. */
async function loadConnectedCatalogs(
	mcpManager: MCPManagerApi,
	signal?: AbortSignal,
	deadline?: number,
): Promise<Error[]> {
	signal?.throwIfAborted();
	const servers = mcpManager.getConnectedServers();
	const catalogs = await Promise.allSettled(
		servers.map(name =>
			mcpManager.ensureServerResources(name, {
				signal,
				...(deadline === undefined ? {} : { timeoutMs: Math.max(0, deadline - Date.now()) }),
			}),
		),
	);
	signal?.throwIfAborted();
	return catalogs.flatMap((result, index) => {
		if (result.status === "fulfilled") return [];
		const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
		return [
			new Error(`MCP server "${servers[index]}" resource catalog is unavailable: ${message}`, {
				cause: result.reason,
			}),
		];
	});
}

/** Load connected catalogs first so an unrelated pending server cannot delay an already-advertised URI. */
async function settleCatalogs(
	mcpManager: MCPManagerApi,
	uri: string,
	exact: boolean,
	signal?: AbortSignal,
	deadline?: number,
): Promise<Error[]> {
	const errors = await loadConnectedCatalogs(mcpManager, signal, deadline);
	if (resolveTargetServer(mcpManager, uri, exact)) return errors;
	try {
		await mcpManager.waitForPendingConnections({
			signal,
			...(deadline === undefined ? {} : { timeoutMs: Math.max(0, deadline - Date.now()) }),
		});
	} catch (error) {
		signal?.throwIfAborted();
		errors.push(error instanceof Error ? error : new Error(String(error)));
	}
	errors.push(...(await loadConnectedCatalogs(mcpManager, signal, deadline)));
	return errors;
}

function resourceDiscoveryFailure(uri: string, errors: Error[]): Error {
	return Object.assign(
		new Error(
			`MCP resource "${uri}" is unavailable because server discovery did not complete.\n` +
				errors.map(error => error.message).join("\n") +
				"\nCheck the MCP server and backing application logs before retrying this resource read.",
			{ cause: new AggregateError(errors, "MCP resource discovery failed") },
		),
		{ code: "EIO" },
	);
}

/** Bare mcp://: a failed readiness wait is not an empty catalog. */
async function listMcpResources(
	mcpManager: MCPManagerApi,
	url: InternalUrl,
	signal: AbortSignal | undefined,
): Promise<InternalResource<string>> {
	const errors: Error[] = [];
	try {
		await mcpManager.waitForPendingConnections({ signal });
	} catch (error) {
		signal?.throwIfAborted();
		errors.push(error instanceof Error ? error : new Error(String(error)));
	}
	errors.push(...(await loadConnectedCatalogs(mcpManager, signal)));
	if (errors.length > 0) throw resourceDiscoveryFailure("catalog", errors);
	const content = `MCP resources (read one with mcp://<uri>; fill a template's {placeholders} first):\n${formatAvailableResources(mcpManager)}`;
	return {
		url: url.href,
		content,
		contentType: "text/plain",
		size: Buffer.byteLength(content, "utf-8"),
	};
}

/**
 * Read the MCP resource `url` names (see {@link extractResourceUri}) from the connected server that
 * advertises it. Undefined when no server does after pending connects and catalog loads settle.
 * Explicit reads report incomplete discovery rather than claiming a resource does not exist.
 * Speculative callers pass `waitMs` to bound the wait, including timeout-triggered reconnect
 * ladders; an aborted `signal` also ends it early (shared work stays in flight for the manager).
 */
export async function readMcpResource(
	mcpManager: MCPManagerApi,
	url: InternalUrl,
	options?: McpResourceReadOptions,
): Promise<InternalResource<string | Buffer> | undefined> {
	const { exact = false, waitMs, signal, elicit } = options ?? {};
	signal?.throwIfAborted();
	const uri = extractResourceUri(url);
	if (!uri) throw new Error("mcp:// URL requires a resource URI: mcp://<resource-uri>");
	let targetServer = resolveTargetServer(mcpManager, uri, exact);
	let discoveryErrors: Error[] = [];
	if (!targetServer) {
		// A server may already be connected but have an unloaded catalog, while another is still
		// handshaking after the startup race. Check connected catalogs first so unrelated pending
		// work cannot delay an advertised resource; then wait for late servers and retry.
		const settling = settleCatalogs(
			mcpManager,
			uri,
			exact,
			signal,
			waitMs === undefined ? undefined : Date.now() + waitMs,
		);
		const waitError = new Error("MCP wait budget spent");
		discoveryErrors = await untilAborted(
			signal,
			waitMs === undefined
				? settling
				: withTimeout(settling, waitMs, waitError).catch(error => {
						if (error !== waitError) throw error;
						return [];
					}),
		).catch(error => {
			if (error instanceof Error && error.name === "AbortError" && error.cause === signal?.reason) {
				signal?.throwIfAborted();
			}
			throw error;
		});
		signal?.throwIfAborted();
		targetServer = resolveTargetServer(mcpManager, uri, exact);
	}
	if (!targetServer) {
		if (waitMs === undefined && discoveryErrors.length > 0) {
			throw resourceDiscoveryFailure(uri, discoveryErrors);
		}
		return undefined;
	}

	let result: MCPResourceReadResult | undefined;
	try {
		result = await mcpManager.readServerResource(targetServer, uri, { signal, elicit });
	} catch (error) {
		if (signal?.aborted && !(error instanceof MCPTransportError)) signal.throwIfAborted();
		if (error instanceof Error && error.name === "AbortError") throw error;
		const message = error instanceof Error ? error.message : String(error);
		throw Object.assign(new Error(`MCP resource read error: ${message}`, { cause: error }), { code: "EIO" });
	}

	if (!result) {
		throw Object.assign(new Error(`Server "${targetServer}" returned no content for "${uri}".`), { code: "EIO" });
	}

	// A lone binary part is the resource's bytes, typed by the server's MIME type.
	const [only] = result.contents;
	if (result.contents.length === 1 && (only.text === undefined || only.text === null) && only.blob) {
		const bytes = Buffer.from(only.blob, "base64");
		return {
			url: url.href,
			content: bytes,
			contentType: only.mimeType ?? "application/octet-stream",
			size: bytes.length,
			notes: [`MCP server: ${targetServer}`],
		};
	}
	const textParts: string[] = [];
	for (const item of result.contents) {
		if (item.text !== undefined && item.text !== null) {
			textParts.push(item.text);
		} else if (item.blob) {
			textParts.push(`[Binary content: ${item.mimeType ?? "unknown"}, base64 length ${item.blob.length}]`);
		}
	}

	const content = textParts.length > 0 ? textParts.join("\n---\n") : "(empty resource)";
	return {
		url: url.href,
		content,
		contentType: "text/plain",
		size: Buffer.byteLength(content, "utf-8"),
		notes: [`MCP server: ${targetServer}`],
	};
}

/** No connected MCP server advertises the requested resource URI. */
export class McpResourceNotFoundError extends Error {
	readonly code = "ENOENT";
	constructor(message: string) {
		super(message);
		this.name = "McpResourceNotFoundError";
	}
}

/**
 * Protocol handler for MCP resources.
 *
 * URL forms:
 * - mcp:// (bare): lists connected servers' resources and URI templates
 * - mcp://<resource-uri> (e.g. mcp://test://notes, mcp://ibkr://portfolio/positions)
 * - A resource's native URI when its scheme has no OMP handler (e.g. ags://capabilities/current-host)
 */
export class McpProtocolHandler implements ProtocolHandler {
	readonly scheme = "mcp";
	readonly spec: SchemeSpec = { backing: "remote", selectors: "opaque", immutable: true };

	/**
	 * Advertised whether or not servers are connected yet: the system prompt is built before MCP discovery settles
	 * (`MCPManager.instance()` and its server set are populated asynchronously),
	 * so there is no reliable synchronous "has servers" signal at prompt time.
	 * Only an agent limited to no MCP server (`mcp: none`) leaves it out.
	 */
	promptDoc(host: SchemeHost): string | undefined {
		return host.mcpUriAccess === false ? undefined : mcpDoc.trim();
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource<string | Buffer>> {
		context?.signal?.throwIfAborted();
		const scope = context?.session?.mcpServers;
		if (context?.session?.enableMCP === false || scope?.length === 0) {
			throw new McpResourceNotFoundError("This agent has no MCP servers (`mcp: none`).");
		}
		const loaded = await untilAborted(context?.signal, () =>
			context?.session?.mcpManager ? Promise.resolve(context.session.mcpManager) : MCPManager.load(),
		).catch(error => {
			if (error instanceof Error && error.name === "AbortError" && error.cause === context?.signal?.reason) {
				context?.signal?.throwIfAborted();
			}
			throw error;
		});
		const mcpManager = loaded && scopeMCPManager(loaded, scope);
		if (!mcpManager) {
			throw Object.assign(new Error("No MCP manager available. MCP servers may not be configured."), {
				code: "EIO",
			});
		}
		const signal = context?.signal;
		const uri = extractResourceUri(url);
		if (!uri) return listMcpResources(mcpManager, url, signal);
		const resource = await readMcpResource(mcpManager, url, { signal, elicit: context?.elicit });
		if (resource) return resource;
		throw new McpResourceNotFoundError(
			`No MCP server has resource "${uri}".\n\nAvailable resources:\n${formatAvailableResources(mcpManager)}`,
		);
	}
}
