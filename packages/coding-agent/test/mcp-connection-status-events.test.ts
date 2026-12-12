import { expect, it } from "bun:test";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { mcpUpstreams } from "@oh-my-pi/pi-coding-agent/mcp/host/peers";
import { McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import { TempDir } from "@oh-my-pi/pi-utils";

it("reports connecting, success, and failure from discovered servers, with the failure's source path", async () => {
	const dir = TempDir.createSync("omp-mcp-status-");
	const host = new LocalMcpHost({ store: McpStore.memory(), upstreams: mcpUpstreams });
	const manager = new MCPManager(dir.path(), undefined, undefined, host);
	const events: McpConnectionStatusEvent[] = [];
	const sourcePath = dir.join(".codex", "config.toml");
	try {
		const result = await manager.connectServers(
			{
				alpha: {
					type: "stdio",
					command: process.execPath,
					args: [`${import.meta.dir}/fixtures/many-tools-mcp.ts`],
				},
				invalid: { type: "stdio", command: "" },
				missing: { type: "stdio", command: dir.join("missing-mcp-server") },
			},
			{ missing: { provider: "codex", providerName: "Codex", path: sourcePath, level: "project" } },
			event => events.push(event),
			0, // Wait for every fixture to settle.
		);
		const invalid = result.errors.get("invalid") ?? "";
		const missing = result.errors.get("missing") ?? "";
		expect(result.connectedServers).toEqual(["alpha"]);
		expect([...result.errors.keys()].sort()).toEqual(["invalid", "missing"]);
		expect(events[0]).toEqual({ type: "connecting", serverNames: ["alpha", "invalid", "missing"] });
		expect(events).toHaveLength(4);
		expect(events.slice(1)).toEqual(
			expect.arrayContaining([
				{ type: "connected", serverName: "alpha" },
				{ type: "failed", serverName: "invalid", error: invalid },
				{ type: "failed", serverName: "missing", error: missing, sourcePath },
			]),
		);
	} finally {
		await manager.disconnectAll();
		await host.dispose();
		await dir.remove();
	}
});
