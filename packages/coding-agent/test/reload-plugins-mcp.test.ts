/**
 * Regressions for `/reload keep` runtime surfaces that must update without a process restart: MCP
 * reconnect/rebinding (#7189) and task-agent descriptions published to existing tools (#7940).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { reconnectMCPServers } from "@oh-my-pi/pi-coding-agent/mcp/reload";
import { cfgMcpEnableProjectConfig } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getProjectDir, removeWithRetries, setProjectDir } from "@oh-my-pi/pi-utils";

const originalProjectDir = getProjectDir();
const EXTENSION_ROOTS: EffectiveExtensionRoots = {
	explicit: [],
	mode: "merge",
	configured: [],
	configuredLevel: "user",
};

/** Runs `/reload keep` against a fake interactive context and returns its spies. */
async function reloadPlugins(
	cwd: string,
	settingsValues: Record<string, unknown> = {},
	errors = new Map<string, string>(),
) {
	const mcpTools: CustomTool[] = [
		{
			name: "mcp__srv_do",
			label: "srv/do",
			description: "Reloaded MCP fixture tool",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "reloaded" }] }),
		},
	];
	const mcpManager = new MCPManager(cwd);
	const disconnectAll = vi.spyOn(mcpManager, "disconnectAll").mockResolvedValue(undefined);
	const discoverAndConnect = vi.spyOn(mcpManager, "discoverAndConnect").mockResolvedValue({
		tools: mcpTools,
		errors,
		connectedServers: errors.size ? [] : ["srv"],
		exaApiKeys: [],
	});
	vi.spyOn(mcpManager, "getTools").mockReturnValue(mcpTools);
	const host = {
		refreshMCPTools: vi.fn(async (_tools: CustomTool[]) => {}),
		setMCPPromptCommands: vi.fn((_commands: unknown) => {}),
	};
	const settings = Settings.isolated(settingsValues);
	const sessionManager = { getCwd: () => cwd };
	const session = {
		agentKind: "main",
		headChangeHeld: false,
		sessionManager,
		settings,
		effectiveExtensionRoots: EXTENSION_ROOTS,
		getEvalPreludes: () => [],
		getActiveToolNames: () => [],
		...host,
		reloadMCPServers: vi.fn(() =>
			reconnectMCPServers(mcpManager, host, {
				enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
				extensionRoots: EXTENSION_ROOTS,
			}),
		),
	};
	const showStatus = vi.fn((_message: string) => {});
	const ctx = {
		mcpManager,
		session,
		sessionManager,
		settings,
		refreshSkillState: vi.fn(async () => {}),
		refreshSlashCommandState: vi.fn(async () => {}),
		showStatus,
		composer: { clearDraft: vi.fn(() => {}) },
	} as never as InteractiveModeContext;
	expect(await executeBuiltinSlashCommand("/reload keep", { ctx })).toBe(true);
	return { disconnectAll, discoverAndConnect, session, mcpTools, showStatus };
}

describe("/reload keep runtime refresh", () => {
	let projectDir = "";

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reload-plugins-mcp-"));
		setProjectDir(projectDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setProjectDir(originalProjectDir);
		await removeWithRetries(projectDir);
	});

	test("reloads through the session's MCP runtime, clearing stale prompts and rebinding tools", async () => {
		const { disconnectAll, discoverAndConnect, session, mcpTools, showStatus } = await reloadPlugins(projectDir);

		expect(session.reloadMCPServers).toHaveBeenCalledTimes(1);
		expect(disconnectAll).toHaveBeenCalledTimes(1);
		expect(discoverAndConnect).toHaveBeenCalledTimes(1);
		expect(session.refreshMCPTools.mock.calls).toEqual([[mcpTools]]);
		expect(session.setMCPPromptCommands.mock.calls).toEqual([[[]]]);
		expect(showStatus).toHaveBeenCalledTimes(1);
		const status = showStatus.mock.calls[0]?.[0];
		expect(status).toContain("Reloaded; the model already has the current context.");
		expect(status).toContain("Extension hooks and tools are unchanged; restart omp");
	});

	test("honors mcp.enableProjectConfig=false so opted-out project servers are not started on reload", async () => {
		const { discoverAndConnect } = await reloadPlugins(projectDir, { "mcp.enableProjectConfig": false });

		expect(discoverAndConnect.mock.calls).toEqual([[expect.objectContaining({ enableProjectConfig: false })]]);
	});

	test("does not report a successful reload when a configured server failed discovery", async () => {
		await expect(reloadPlugins(projectDir, {}, new Map([["srv", "catalog unavailable"]]))).rejects.toThrow(
			"srv: catalog unavailable",
		);
	});

	test("republishes edited agents to an existing task tool", async () => {
		const agentFile = path.join(projectDir, ".omp", "agents", "reload-agent.md");
		const agent = (description: string) =>
			`---\nname: reload-agent\ndescription: ${description}\n---\nReload agent.\n`;
		await Bun.write(agentFile, agent("VERSION_ONE"));
		const taskTool = await TaskTool.create({
			cwd: projectDir,
			hasUI: false,
			settings: Settings.isolated({}),
			effectiveExtensionRoots: () => EXTENSION_ROOTS,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession);
		expect(taskTool.description).toContain("VERSION_ONE");

		await Bun.write(agentFile, agent("VERSION_TWO"));
		await reloadPlugins(projectDir);

		expect(taskTool.description).toContain("VERSION_TWO");
		expect(taskTool.description).not.toContain("VERSION_ONE");
	});
});
