import { afterEach, describe, expect, it, vi } from "bun:test";
import type { TSchema } from "@oh-my-pi/pi-ai";
import type { CustomTool } from "../../src/extensibility/custom-tools/types";
import { MCPManager } from "../../src/mcp/manager";
import { intersectMCPServers, scopeMCPManager, unscopeMCPManager } from "../../src/mcp/server-scope";
import type { MCPToolDetails } from "../../src/tools/details/mcp";
import type { MCPStdioServerConfig } from "../../src/mcp/types";
import { FakeHost } from "../mcp-host/link-fake-host";

function mcpTool(server: string, tool: string): CustomTool<TSchema, MCPToolDetails> {
	return { name: `mcp__${server}_${tool}`, mcpServerName: server, mcpToolName: tool } as unknown as CustomTool<
		TSchema,
		MCPToolDetails
	>;
}

function baseManager() {
	const manager = new MCPManager(process.cwd());
	vi.spyOn(manager, "getTools").mockReturnValue([
		mcpTool("jira", "createIssue"),
		mcpTool("github", "search"),
		mcpTool("slack", "send"),
	]);
	vi.spyOn(manager, "getConnectedServers").mockReturnValue(["github", "jira", "slack"]);
	vi.spyOn(manager, "getServerInstructions").mockReturnValue(
		new Map([
			["github", "gh"],
			["jira", "atlassian"],
		]),
	);
	const read = vi
		.spyOn(manager, "readServerResource")
		.mockResolvedValue({ contents: [{ uri: "x://1", text: "secret" }] });
	return { manager, read };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("scopeMCPManager", () => {
	it("does not wait on or report an ungranted server's pending connection", async () => {
		const host = new FakeHost();
		const forbidden = Promise.withResolvers<never>();
		const forbiddenStarted = Promise.withResolvers<void>();
		const resolve = host.resolve.bind(host);
		host.resolve = spec => {
			if (spec.transport === "stdio" && spec.command === "forbidden") {
				forbiddenStarted.resolve();
				return forbidden.promise;
			}
			return resolve(spec);
		};
		host.answer = (request, tunnel) => {
			if (request.method === "server/discover")
				tunnel.push({
					id: request.id,
					result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
				});
			else if (request.method === "subscriptions/listen") tunnel.acknowledge(request);
			else if (request.method === "tools/list") tunnel.push({ id: request.id, result: { tools: [] } });
		};
		const manager = new MCPManager(process.cwd(), undefined, 0, host);
		const config = (command: string): MCPStdioServerConfig => ({ type: "stdio", command });
		let startup: Promise<unknown> | undefined;
		try {
			await manager.connectServers({ allowed: config("allowed") }, {}, undefined, 0);
			startup = manager.connectServers({ forbidden: config("forbidden") }, {}, undefined, 0);
			await forbiddenStarted.promise;
			await scopeMCPManager(manager, ["allowed"]).waitForPendingConnections({ timeoutMs: 0 });
			await scopeMCPManager(manager, []).waitForPendingConnections({ timeoutMs: 0 });
			expect(manager.getConnectedServers()).toEqual(["allowed"]);
		} finally {
			await manager.disconnectAll();
			await startup;
		}
	});

	it("hides every surface of out-of-scope servers", async () => {
		const { manager, read } = baseManager();
		const scoped = scopeMCPManager(manager, ["github"]);

		expect(scoped.getTools().map(tool => tool.name)).toEqual(["mcp__github_search"]);
		expect(scoped.getConnectedServers()).toEqual(["github"]);
		expect([...scoped.getServerInstructions().keys()]).toEqual(["github"]);
		expect(await scoped.readServerResource("jira", "x://1")).toBeUndefined();
		expect(read).not.toHaveBeenCalled();
		await expect(scoped.restartServer("jira")).rejects.toThrow('MCP server "jira" is not available to this agent');
	});

	it("never widens when a scoped view is scoped again", () => {
		const { manager } = baseManager();
		const grandchild = scopeMCPManager(scopeMCPManager(manager, ["github", "jira"]), ["jira", "slack"]);

		expect(grandchild.getTools().map(tool => tool.name)).toEqual(["mcp__jira_createIssue"]);
		// Crossing a spawn boundary carries the process manager plus the narrowed scope as data.
		expect(unscopeMCPManager(grandchild)).toEqual({ manager, servers: ["jira"] });
	});
});

describe("intersectMCPServers", () => {
	it("keeps a spawner's scope for a child that declares none", () => {
		expect(intersectMCPServers(["jira"], undefined)).toEqual(["jira"]);
	});

	it("grants nothing under a spawner limited to no server", () => {
		expect(intersectMCPServers([], ["jira"])).toEqual([]);
	});
});
