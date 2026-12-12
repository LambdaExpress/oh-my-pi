import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import { isReadOnlyAgent } from "@oh-my-pi/pi-coding-agent/task/read-only-policy";
import { createTools, resolveBuiltinToolPlan, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as piUtils from "@oh-my-pi/pi-utils";
import { scopeMCPManager } from "@oh-my-pi/pi-coding-agent/mcp/server-scope";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { SSHHost } from "@oh-my-pi/pi-coding-agent/ssh/host-registry";

afterEach(() => vi.restoreAllMocks());

const scout = () => {
	const found = loadBundledAgents().find(agent => agent.name === "scout");
	if (!found) throw new Error("Bundled scout is unavailable");
	return found;
};
function session(cwd: string, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		settings: Settings.isolated({ "lsp.enabled": true, "find.enabled": false, "astGrep.enabled": false }),
		...extra,
	};
}

describe("delegated read-only capability boundaries", () => {
	it("classifies bundled scout and fail-closes on exec or unknown tool grants", () => {
		expect(isReadOnlyAgent(scout())).toBe(true);
		for (const name of ["task", "sonic", "reviewer"]) {
			const agent = loadBundledAgents().find(agent => agent.name === name);
			if (!agent) throw new Error(`Missing ${name}`);
			expect(isReadOnlyAgent(agent)).toBe(false);
		}
		expect(isReadOnlyAgent({ ...scout(), tools: ["read", "grep", "wait", "yield"] })).toBe(true);
		for (const tool of ["bash", "ssh", "write", "unknown"])
			expect(isReadOnlyAgent({ ...scout(), tools: ["read", tool] })).toBe(false);
	});
	it("does not expand a restricted built-in plan or mount exec transports", async () => {
		using dir = TempDir.createSync("scout-capabilities-");
		const restricted = session(dir.path(), {
			restrictToolNames: true,
			enableLsp: true,
			lspReadOnly: true,
			taskDepth: 1,
			skipPythonPreflight: true,
		});
		const plan = await resolveBuiltinToolPlan(restricted, ["read", "grep", "lsp"]);
		expect(plan.names).toEqual(["read", "grep", "lsp"]);
		const tools = await createTools(restricted, ["read", "grep", "lsp"]);
		expect(tools.map(tool => tool.name)).toEqual(["read", "grep", "lsp"]);
		expect(restricted.toolCommands).toBeUndefined();
		expect(restricted.toolRegistry?.has("ssh")).toBe(false);
	});
	it("keeps navigation available but refuses every mutable LSP action before process or file access", async () => {
		using dir = TempDir.createSync("scout-lsp-");
		const source = dir.join("source.ts");
		await Bun.write(source, "export const source=1;\n");
		const tool = new LspTool(session(dir.path(), { enableLsp: true, lspReadOnly: true }));
		const spawned = vi.spyOn(piUtils.ptree, "spawn").mockImplementation(() => {
			throw new Error("Must not spawn a read-only mutation");
		});
		for (const action of ["rename", "rename_file", "code_actions", "reload", "request"] as const) {
			await expect(
				tool.execute(action, { action, file: source, line: 1, symbol: "source", new_name: "changed" }),
			).rejects.toThrow("disabled in this read-only session");
		}
		expect(tool.approval({ action: "references" })).toBe("read");
		expect(tool.approval({ action: "definition" })).toBe("read");
		expect(spawned).not.toHaveBeenCalled();
		expect(await Bun.file(source).text()).toBe("export const source=1;\n");
	});
	it("does not turn configured SSH aliases into exec or workspace-write grants", async () => {
		using dir = TempDir.createSync("scout-ssh-");
		const host: SSHHost = {
			name: "RemoteEvidence",
			host: "192.0.2.10",
			username: "reader",
			_source: { provider: "test", providerName: "Test", path: dir.join("ssh.json"), level: "project" },
		};
		const restricted = session(dir.path(), {
			restrictToolNames: true,
			enableLsp: false,
			getSessionSshHosts: async () => [host],
		});
		const tools = await createTools(restricted, ["read", "grep"]);
		expect(tools.map(tool => tool.name)).toEqual(["read", "grep"]);
		for (const name of ["write", "edit", "ssh", "bash", "lsp"])
			expect(restricted.toolRegistry?.has(name)).toBe(false);
		expect(await Bun.file(dir.join("report.txt")).exists()).toBe(false);
	});
	it("preserves a narrowed MCP server scope across nested delegated views", async () => {
		const manager = new MCPManager(process.cwd());
		vi.spyOn(manager, "getConnectedServers").mockReturnValue(["allowed", "forbidden"]);
		const read = vi.spyOn(manager, "readServerResource");
		const child = scopeMCPManager(manager, ["allowed"]);
		const nested = scopeMCPManager(child, ["allowed", "forbidden"]);
		expect(nested.getConnectedServers()).toEqual(["allowed"]);
		expect(await nested.readServerResource("forbidden", "x://private")).toBeUndefined();
		expect(read).not.toHaveBeenCalled();
	});
});
