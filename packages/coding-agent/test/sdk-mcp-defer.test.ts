import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import {
	TOOL_NAME as INSTRUCTION_TOOL_NAME,
	TOOL_RESULT as INSTRUCTION_TOOL_RESULT,
} from "./fixtures/instructions-mcp";
import { manyToolName } from "./fixtures/many-tools-mcp";
import { type } from "@oh-my-pi/omptype";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type MCPLoadResult, MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import {
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionStatusEvent,
} from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPToolDefinition } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const originalAgentDir = getAgentDir();
let kit: LeanSessionKit;
beforeEach(() => {
	kit = new LeanSessionKit("pi-sdk-mcp-defer-");
	// Discovery also reads user-level MCP config through the process agent dir and os.homedir(): point both at an
	// empty home so only the fixtures are discovered.
	fs.mkdirSync(kit.dir.join("home", ".omp", "agent"), { recursive: true });
	setAgentDir(kit.dir.join("home", ".omp", "agent"));
	spyOn(os, "homedir").mockReturnValue(kit.dir.join("home"));
});
afterEach(async () => {
	await kit[Symbol.asyncDispose]();
	MCPManager.resetForTests();
	closeModelCache();
	setAgentDir(originalAgentDir);
	mock.restore();
});

// Contract: a session whose eval tool runs JavaScript starts without connecting Codex Desktop's bundled `node_repl`
// (a second JavaScript kernel inherited from Codex's config), and one whose eval cannot run JavaScript still connects
// it. Regression guard: the session's transform context must reach discovery, or the server is spawned as before.
describe("createAgentSession built-in MCP transforms", () => {
	const PENDING_MCP_TOOL = "mcp__pending_connectingtool";

	it.each<{ lane: string; values: Record<string, unknown>; dropped: string[]; servers: string[] }>([
		{ lane: "drops it while eval runs JavaScript", values: {}, dropped: ["node_repl"], servers: [] },
		{
			lane: "starts it when eval cannot run JavaScript",
			values: { "eval.js": false },
			dropped: [],
			servers: ["node_repl"],
		},
	])("Codex's node_repl: $lane", async ({ values, dropped, servers }) => {
		const project = kit.dir.join("project");
		// The binary does not exist: a session that keeps the server only fails to spawn it.
		await Bun.write(
			kit.dir.join("project", ".codex", "config.toml"),
			'[mcp_servers.node_repl]\ncommand = "/nonexistent/cua_node/bin/node_repl"\n',
		);
		const { mcpManager } = await kit.create({
			cwd: project,
			agentDir: project,
			settings: Settings.isolated({ "browser.enabled": false, "disassembler.backend": "none", ...values }),
			enableMCP: true,
		});
		expect([...mcpManager!.getBuiltinDrops().keys()]).toEqual(dropped);
		expect(mcpManager!.getAllServerNames()).toEqual(servers);
	});

	it("holds MCP startup status until the returned deferred starter runs", async () => {
		fs.writeFileSync(
			kit.dir.join(".mcp.json"),
			JSON.stringify({ mcpServers: { delayed: { type: "stdio", command: process.execPath } } }),
		);
		const eventBus = new EventBus();
		const before: McpConnectionStatusEvent[] = [];
		const unsubscribeEarly = eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event =>
			before.push(event as McpConnectionStatusEvent),
		);
		const discover = spyOn(MCPManager.prototype, "discoverAndConnect").mockImplementation(async options => {
			options?.onStatus?.({ type: "connecting", serverNames: ["delayed"] });
			return {
				tools: [],
				errors: new Map<string, string>(),
				connectedServers: [],
				exaApiKeys: [],
			} satisfies MCPLoadResult;
		});
		const result = await kit.create({
			enableMCP: true,
			hasUI: true,
			deferMCPDiscoveryStart: true,
			eventBus,
			toolNames: ["read"],
		});
		try {
			expect(before).toEqual([]);
			expect(discover).not.toHaveBeenCalled();
			expect(result.startDeferredMCPDiscovery).toEqual(expect.any(Function));
			const status = Promise.withResolvers<McpConnectionStatusEvent>();
			const unsubscribeLate = eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event =>
				status.resolve(event as McpConnectionStatusEvent),
			);
			try {
				result.startDeferredMCPDiscovery!();
				expect(await status.promise).toEqual({ type: "connecting", serverNames: ["delayed"] });
				expect(discover).toHaveBeenCalledTimes(1);
			} finally {
				unsubscribeLate();
			}
		} finally {
			unsubscribeEarly();
			discover.mockRestore();
		}
	});

	it("registers a pending placeholder for an explicit MCP tool when hasUI defers discovery", async () => {
		const { session } = await kit.create({ enableMCP: true, hasUI: true, toolNames: ["read", PENDING_MCP_TOOL] });
		expect(session.getActiveToolNames()).toContain(PENDING_MCP_TOOL);
		await session.refreshMCPTools([
			{
				name: PENDING_MCP_TOOL,
				label: "Connected MCP tool",
				description: "Connected replacement.",
				parameters: type({}),
				mcpServerName: "pending",
				mcpToolName: "connectingtool",
				execute: async () => ({ content: [{ type: "text", text: "connected" }] }),
			},
		]);
		expect(session.getToolByName(PENDING_MCP_TOOL)?.label).toBe("Connected MCP tool");
	});

	it("does not fabricate the MCP tool in non-UI mode (no deferral, no backing server)", async () => {
		const { session } = await kit.create({ enableMCP: true, hasUI: false, toolNames: ["read", PENDING_MCP_TOOL] });
		expect(session.getActiveToolNames()).not.toContain(PENDING_MCP_TOOL);
		expect(session.getActiveToolNames()).toContain("read");
	});
});

interface FundServer {
	server: Bun.Server<undefined>;
	/** Swaps the served tools and notifies every notification stream. */
	announce(next: MCPToolDefinition[]): void;
}

/** A streamable-HTTP MCP server whose `tools/list` serves `tools`. */
function serveFundTools(tools: MCPToolDefinition[]): FundServer {
	const encoder = new TextEncoder();
	const listChanged = encoder.encode(
		`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`,
	);
	const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
	let changed = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.method === "GET") {
				// Announce a changed catalog on every notification stream, including one opened after the change.
				let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						stream = controller;
						streams.add(controller);
						controller.enqueue(changed ? listChanged : encoder.encode(": open\n\n"));
					},
					cancel() {
						if (stream) streams.delete(stream);
					},
				});
				return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
			}
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const message = (await request.json()) as { id?: number | string; method: string };
			if (message.id === undefined) return new Response(null, { status: 202 });
			const result =
				message.method === "initialize"
					? {
							protocolVersion: "2025-11-25",
							capabilities: { tools: { listChanged: true } },
							serverInfo: { name: "fund", version: "1" },
						}
					: { tools };
			return Response.json({ jsonrpc: "2.0", id: message.id, result });
		},
	});
	return {
		server,
		announce(next: MCPToolDefinition[]) {
			tools = next;
			changed = true;
			for (const stream of streams) stream.enqueue(listChanged);
		},
	};
}

// Contract: on the non-deferred (SDK/RPC) path, MCP tools that change while extension factories load, before the
// session installs its catalog listener, are adopted before `createAgentSession` returns.
describe("createAgentSession MCP catalog handoff", () => {
	const INITIAL_TOOL: MCPToolDefinition = {
		name: "probe",
		description: "Initial fund tool",
		inputSchema: { type: "object", properties: {} },
	};
	let fund: FundServer | undefined;

	afterEach(() => fund?.server.stop(true));

	// Replacement keeps the catalog size, so only a per-tool comparison sees it; removal shrinks it, so only a size
	// comparison sees it.
	it.each<{ change: string; next: MCPToolDefinition[]; expected: string | undefined }>([
		{
			change: "replaced",
			next: [{ ...INITIAL_TOOL, description: "Replacement fund tool" }],
			expected: "Replacement fund tool",
		},
		{ change: "removed", next: [], expected: undefined },
	])(
		"exposes the tool list after the server $change a tool while extensions loaded",
		async ({ next, expected }) => {
			fund = serveFundTools([INITIAL_TOOL]);
			fs.writeFileSync(
				kit.dir.join(".mcp.json"),
				JSON.stringify({ mcpServers: { fund: { type: "http", url: `${fund.server.url}mcp` } } }),
			);
			const changeToolsDuringLoad: ExtensionFactory = async () => {
				const manager = MCPManager.instance();
				if (!(manager instanceof MCPManager)) throw new Error("MCP manager is not installed while extensions load");
				// Return only once the manager holds the changed catalog, so the change lands inside the covered window.
				const adopted = Promise.withResolvers<void>();
				const unsubscribe = manager.addToolsChangedListener(() => {
					const probe = manager.getTools().find(tool => tool.name === "mcp__fund_probe");
					if (probe?.description === expected) adopted.resolve();
				});
				fund!.announce(next);
				await adopted.promise;
				unsubscribe();
			};
			const session = await kit.start({
				// A zero startup window waits for the fixture to connect, so its change lands while extensions load.
				settings: Settings.isolated({ "mcp.enableProjectConfig": true, "mcp.startupTimeoutMs": 0 }),
				hasUI: false,
				enableMCP: true,
				extensions: [changeToolsDuringLoad],
				rules: [],
			});
			expect(session.getToolByName("mcp__fund_probe")?.description).toBe(expected);
		},
		20_000,
	);
	describe("owned SDK MCP reload", () => {
		it("reconnects changed configuration and commits session tools before startup handoff returns", async () => {
			const daemon = await IsolatedDaemon.create();
			try {
				const config = kit.dir.join(".mcp.json");
				fs.writeFileSync(
					config,
					JSON.stringify({
						mcpServers: {
							first: {
								type: "stdio",
								command: process.execPath,
								args: [path.join(import.meta.dir, "fixtures", "many-tools-mcp.ts")],
							},
						},
					}),
				);
				const { session, mcpManager } = await kit.create({
					enableMCP: true,
					hasUI: false,
					toolNames: ["read", "bash"],
					settings: Settings.isolated({ "memory.backend": "off" }),
				});
				// Initial discovery may return while tools/list is still running; drain its owner catalog handoff.
				expect(await mcpManager!.waitForStartup(0)).toEqual({ connected: ["first"], pending: [], failed: [] });
				const previous = createMCPToolName("first", manyToolName(0));
				expect(session.getToolByName(previous)).toBeDefined();
				fs.writeFileSync(
					config,
					JSON.stringify({
						mcpServers: {
							second: {
								type: "stdio",
								command: process.execPath,
								args: [path.join(import.meta.dir, "fixtures", "instructions-mcp.ts")],
							},
						},
					}),
				);

				const loaded = await session.reloadMCPServers();
				expect(loaded).toBeDefined();
				// The reload result is a discovery snapshot; readiness drains this same owned manager's catalog callbacks.
				expect(await mcpManager!.waitForStartup(0)).toEqual({ connected: ["second"], pending: [], failed: [] });
				expect(loaded!.errors.size).toBe(0);
				expect(session.getToolByName(previous)).toBeUndefined();
				const current = createMCPToolName("second", INSTRUCTION_TOOL_NAME);
				const tool = session.getToolByName(current);
				expect(tool).toBeDefined();
				const called = await tool!.execute("after-reload", {});
				expect(called.content).toContainEqual({ type: "text", text: INSTRUCTION_TOOL_RESULT });
				expect(session.getSelectedMCPToolNames()).not.toContain(previous);
			} finally {
				await kit.disposeSessions();
				await daemon.dispose();
			}
		}, 60_000);
	});
});
