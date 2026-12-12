import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { MockCall, MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { anchorStrReplaceEditorTool } from "@oh-my-pi/pi-coding-agent/tools/anchor-tools";
import { assistantMsg } from "./utilities";

interface AnchorHarness {
	session: AgentSession;
	mock: MockModel;
	auth: AuthStorage;
	dir: string;
	apiSource: string;
}
const harnesses: AnchorHarness[] = [];

/** Every provider request is captured by an isolated real custom API registration. */
async function createAnchorSession(
	options: {
		enabled?: boolean;
		modelId?: string;
		taskDepth?: number;
		resume?: boolean;
		toolNames?: readonly string[];
		settings?: Record<string, unknown>;
		autoApprove?: boolean;
	} = {},
): Promise<AnchorHarness> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "first-turn-anchor-"));
	const api = `anchor-test-${Bun.randomUUIDv7()}`;
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, path.join(dir, "models.yml"));
	const mock = createMockModel({
		provider: "deepseek",
		id: options.modelId ?? "deepseek-v4-pro",
		contextWindow: 1_000_000,
		handler: { content: ["ok"] },
	});
	registerCustomApi(api, (_model, context, streamOptions) => mock.stream(mock, context, streamOptions), api);
	auth.keys.setRuntime("deepseek", "test-key");
	const manager = SessionManager.inMemory(dir);
	if (options.resume) manager.appendMessage(assistantMsg("earlier answer"));
	const model: Model = { ...mock, api };
	const settings = Settings.isolated({
		"experimental.firstTurnAnchor": options.enabled ?? true,
		"tools.format": "native",
		"tools.approvalMode": "yolo",
		"compaction.enabled": false,
		"todo.enabled": false,
		"retry.enabled": false,
		"title.icons": "boring",
		...options.settings,
	});
	try {
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			model,
			sessionManager: manager,
			authStorage: auth,
			modelRegistry: registry,
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: "off",
			autoTitle: false,
			autoApprove: options.autoApprove ?? true,
			...(options.toolNames ? { toolNames: [...options.toolNames] } : {}),
			...(options.taskDepth === undefined
				? {}
				: { taskDepth: options.taskDepth, agentId: `anchor-child-${Bun.randomUUIDv7()}` }),
		});
		const harness = { session, mock, auth, dir, apiSource: api };
		harnesses.push(harness);
		return harness;
	} catch (error) {
		unregisterCustomApis(api);
		auth.close();
		await manager.close();
		await fs.rm(dir, { recursive: true, force: true });
		throw error;
	}
}

afterEach(async () => {
	for (const { session, auth, dir, apiSource } of harnesses.splice(0).reverse()) {
		try {
			await session.dispose();
		} finally {
			unregisterCustomApis(apiSource);
			auth.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
	vi.restoreAllMocks();
});

function expectRegular(call: MockCall): void {
	expect(call.context.tools?.some(tool => tool.name === "str_replace_editor") ?? false).toBe(false);
	expect(call.options?.maxTokens).not.toBe(256000);
}
function textOf(result: AgentToolResult): string {
	const block = result.content[0];
	if (block?.type !== "text") throw new Error("expected text");
	return block.text;
}

describe("first user request projection", () => {
	it("projects only the first request, restores later requests and keeps full model history", async () => {
		const { session, mock } = await createAnchorSession();
		const fullPrompt = [...session.agent.state.systemPrompt];
		const fullTools = session.agent.state.tools.map(tool => tool.name);
		await session.prompt("Investigate the repository");
		const first = mock.calls[0]!;
		expect(first.context.tools?.map(tool => tool.name)).toEqual(["bash", "str_replace_editor"]);
		expect(first.options?.maxTokens).toBe(256000);
		expect(first.context.messages.every(message => message.role === "user")).toBe(true);
		expect(session.agent.state.messages.some(message => message.role === "assistant")).toBe(true);
		expect(session.agent.state.systemPrompt).toEqual(fullPrompt);
		expect(session.agent.state.tools.map(tool => tool.name)).toEqual(fullTools);
		await session.prompt("Continue the investigation");
		expectRegular(mock.calls[1]!);
		expect(mock.calls[1]!.context.tools?.some(tool => tool.name === "read")).toBe(true);
		expect(mock.calls[1]!.context.tools?.some(tool => tool.name === "bash")).toBe(true);
		expect(mock.calls[1]!.context.messages.some(message => message.role === "assistant")).toBe(true);
		expect(session.agent.state.systemPrompt).toEqual(fullPrompt);
	});

	it.each([
		{ enabled: false },
		{ modelId: "ordinary-model" },
		{ resume: true },
		{ taskDepth: 1 },
		{ toolNames: ["read", "bash"] },
		{ toolNames: ["read", "edit"] },
	])("leaves legitimate non-projecting requests unchanged (%j)", async options => {
		const { session, mock } = await createAnchorSession(options);
		await session.prompt("Inspect the repository");
		expectRegular(mock.calls[0]!);
		if ("resume" in options)
			expect(mock.calls[0]!.context.messages.some(message => message.role === "assistant")).toBe(true);
	});

	it("does not consume the projection or output cap on a side request", async () => {
		const { session, mock } = await createAnchorSession();
		const history = structuredClone(session.agent.state.messages);
		await session.runEphemeralTurn({ promptText: "Side question", maxTokens: 321, tools: false });
		expectRegular(mock.calls[0]!);
		expect(mock.calls[0]!.options?.maxTokens).toBe(321);
		expect(session.agent.state.messages).toEqual(history);
		await session.prompt("Primary question");
		expect(mock.calls[1]!.context.tools?.map(tool => tool.name)).toEqual(["bash", "str_replace_editor"]);
		expect(mock.calls[1]!.options?.maxTokens).toBe(256000);
	});

	it("does not consume the projection with a real title request", async () => {
		const { session, mock } = await createAnchorSession();
		const model = session.model;
		if (!model) throw new Error("fixture has no model");
		vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([model]);
		session.settings.setModelRole("tiny", `${model.provider}/${model.id}`);
		mock.push({ content: ["<title>Investigate repository</title>"] });
		expect(await session.generateTitle("Investigate the repository")).toBe("Investigate repository");
		expect(mock.calls).toHaveLength(1);
		expectRegular(mock.calls[0]!);
		await session.prompt("Primary investigation");
		const primary = mock.calls.at(-1)!;
		expect(primary.context.tools?.map(tool => tool.name)).toEqual(["bash", "str_replace_editor"]);
		expect(primary.options?.maxTokens).toBe(256000);
	});

	it("executes the projected editor through the actual tool approval boundary and clears it next request", async () => {
		const { session, mock, dir } = await createAnchorSession();
		const file = path.join(dir, "notes.txt");
		mock.push({
			content: [
				{
					type: "toolCall",
					name: "str_replace_editor",
					arguments: { command: "create", path: file, file_text: "created by the real editor" },
				},
			],
		});
		mock.push({ content: ["done"] });
		await session.prompt("Create the requested note");
		expect(await Bun.file(file).text()).toBe("created by the real editor");
		expectRegular(mock.calls[1]!);
		const results = session.agent.state.messages.filter(message => message.role === "toolResult");
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ toolName: "str_replace_editor", isError: false });
	});

	it("does not let the projected editor bypass an explicit operator denial", async () => {
		const { session, mock, dir } = await createAnchorSession({
			settings: { "tools.approval": { str_replace_editor: "deny" } },
		});
		const file = path.join(dir, "denied.txt");
		mock.push({
			content: [
				{
					type: "toolCall",
					name: "str_replace_editor",
					arguments: { command: "create", path: file, file_text: "must not be written" },
				},
			],
		});
		mock.push({ content: ["denied"] });
		await session.prompt("Try creating the note");
		expect(mock.calls[0]!.context.tools?.map(tool => tool.name)).toEqual(["bash", "str_replace_editor"]);
		expect(await Bun.file(file).exists()).toBe(false);
		const result = session.agent.state.messages.find(message => message.role === "toolResult");
		expect(result).toMatchObject({ toolName: "str_replace_editor", isError: true });
	});

	it("fails closed when a projected write requires unavailable interactive approval", async () => {
		const { session, mock, dir } = await createAnchorSession({
			autoApprove: false,
			settings: { "tools.approvalMode": "always-ask" },
		});
		const file = path.join(dir, "unapproved.txt");
		mock.push({
			content: [
				{
					type: "toolCall",
					name: "str_replace_editor",
					arguments: { command: "create", path: file, file_text: "must not be written" },
				},
			],
		});
		mock.push({ content: ["approval unavailable"] });
		await session.prompt("Create only after approval");
		expect(await Bun.file(file).exists()).toBe(false);
		const result = session.agent.state.messages.find(message => message.role === "toolResult");
		expect(result).toMatchObject({ toolName: "str_replace_editor", isError: true });
	});
});

describe("projected editor file behavior", () => {
	it("implements str_replace_editor with dsh semantics", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "first-turn-anchor-tool-"));
		try {
			const filePath = path.join(tempDir, "notes.txt");
			await fs.writeFile(filePath, "line one\nline two\nline three");
			const tool = anchorStrReplaceEditorTool;

			// view: cat -n line-number format.
			const view = textOf(await tool.execute("view-1", { command: "view", path: filePath }));
			expect(view).toContain(`Here's the content of ${filePath} with line numbers (which has a total of 3 lines)`);
			expect(view).toContain("     1  line one\n     2  line two\n     3  line three");

			// view with view_range [2, -1] shows from line 2 to the end.
			const ranged = textOf(await tool.execute("view-2", { command: "view", path: filePath, view_range: [2, -1] }));
			expect(ranged).toContain("with view_range=[2, -1]");
			expect(ranged).toContain("     2  line two\n     3  line three");

			// view of a directory lists non-hidden entries with type prefixes.
			const listing = textOf(await tool.execute("view-3", { command: "view", path: tempDir }));
			expect(listing).toContain(
				`Here're the files and directories up to 2 levels deep in ${tempDir}, excluding hidden items, node_modules, and Python cache directories:`,
			);
			expect(listing).toContain(`d\t${tempDir}`);
			expect(listing).toContain(`f\t${filePath}`);

			// str_replace with a unique match edits the file.
			const replaced = textOf(
				await tool.execute("replace-1", {
					command: "str_replace",
					path: filePath,
					old_str: "line two",
					new_str: "line TWO",
				}),
			);
			expect(replaced).toBe(`The file ${filePath} has been edited successfully.`);
			expect(await fs.readFile(filePath, "utf8")).toBe("line one\nline TWO\nline three");

			// str_replace with multiple occurrences is rejected with dsh's message.
			await fs.writeFile(filePath, "dup\ndup\n");
			await expect(
				tool.execute("replace-2", { command: "str_replace", path: filePath, old_str: "dup", new_str: "x" }),
			).rejects.toThrow(
				"No replacement was performed. Multiple occurrences of old_str `dup` in lines [1, 2]. Please ensure it is unique",
			);

			// Non-absolute paths are rejected before any fs access.
			const relativePathError =
				"The path notes.txt is not an absolute path, it should start with `/`. Maybe you meant /notes.txt?";
			await expect(tool.execute("view-4", { command: "view", path: "notes.txt" })).rejects.toThrow(
				relativePathError,
			);
			await expect(
				tool.execute("replace-3", { command: "str_replace", path: "notes.txt", old_str: "dup", new_str: "x" }),
			).rejects.toThrow(relativePathError);

			// create refuses to overwrite an existing file.
			await expect(
				tool.execute("create-1", { command: "create", path: filePath, file_text: "overwrite" }),
			).rejects.toThrow(`File already exists at: ${filePath}. Cannot overwrite files using command \`create\`.`);

			// create writes a new file.
			const newFilePath = path.join(tempDir, "new.txt");
			const created = textOf(
				await tool.execute("create-2", { command: "create", path: newFilePath, file_text: "fresh" }),
			);
			expect(created).toBe(`New file created successfully at: ${newFilePath}`);
			expect(await fs.readFile(newFilePath, "utf8")).toBe("fresh");

			// insert adds new_str AFTER the given line.
			const inserted = textOf(
				await tool.execute("insert-1", { command: "insert", path: filePath, insert_line: 1, new_str: "between" }),
			);
			expect(inserted).toBe(`The file ${filePath} has been edited successfully.`);
			expect(await fs.readFile(filePath, "utf8")).toBe("dup\nbetween\ndup\n");

			// insert out of range is rejected with dsh's message.
			await expect(
				tool.execute("insert-2", { command: "insert", path: filePath, insert_line: 99, new_str: "x" }),
			).rejects.toThrow(
				"Invalid `insert_line` parameter: 99. It should be within the range of lines of the file: [0, 4]",
			);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
});
