import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	CONTEXT_INJECTION_ENTRY_TYPE,
	type ContextInjectionItem,
	contextInjectionItemsFromData,
} from "@oh-my-pi/pi-coding-agent/session/transcript/context-injection";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const AGENTS_MD = "# Project rules\nAlways run bun check.\n";

describe("context injection recording", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	const managers: SessionManager[] = [];

	beforeAll(() => {
		sharedDir = TempDir.createSync("pi-context-injection-shared-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, sharedDir.join("models.yml"));
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		model = bundled;
	});

	afterAll(async () => {
		authStorage.close();
		await sharedDir.remove();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-context-injection-");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		for (const manager of managers.splice(0)) await manager.close();
		await tempDir.remove();
	});

	/** Journaled injection records on the current branch, in append order. */
	function recordedInjections(): ContextInjectionItem[][] {
		const records: ContextInjectionItem[][] = [];
		for (const entry of session!.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === CONTEXT_INJECTION_ENTRY_TYPE) {
				records.push(contextInjectionItemsFromData(entry.data));
			}
		}
		return records;
	}

	async function createSession(contextFiles?: ReadonlyArray<{ path: string; content: string }>): Promise<void> {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		managers.push(manager);
		session = (
			await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager: manager,
				agentRegistry: new AgentRegistry(),
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"advisor.enabled": false,
					"compaction.enabled": false,
					"memory.backend": "off",
				}),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				// Omitted entirely so the session discovers context files from disk and
				// re-reads them on every rebuild.
				...(contextFiles
					? { contextFiles: contextFiles.map(file => ({ ...file, level: "project" as const })) }
					: {}),
				workspaceTree: {
					rootPath: tempDir.path(),
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			})
		).session;
	}

	it("journals the instruction files the prompt build injected", async () => {
		await createSession([{ path: "/project/AGENTS.md", content: AGENTS_MD }]);

		const records = recordedInjections();
		expect(records).toHaveLength(1);
		expect(records[0]!.map(item => `${item.kind}:${item.label}`)).toEqual(["context-file:AGENTS.md"]);
		expect(records[0]![0]!.preview).toBe(AGENTS_MD.trim());
	});

	it("stays silent when a rebuild injects the same set", async () => {
		await createSession([{ path: "/project/AGENTS.md", content: AGENTS_MD }]);
		expect(recordedInjections()).toHaveLength(1);

		await session!.proposeHeadRefresh();

		expect(recordedInjections()).toHaveLength(1);
	});

	it("announces a changed source set to subscribers", async () => {
		await createSession([{ path: "/project/AGENTS.md", content: AGENTS_MD }]);
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));

		session!.recordContextInjection([
			{ kind: "context-file", label: "AGENTS.md", detail: "1 KB · /project/AGENTS.md" },
			{ kind: "skill", label: "Skills", count: 3 },
		]);

		expect(recordedInjections()).toHaveLength(2);
		expect(recordedInjections()[1]!.map(item => item.label)).toEqual(["AGENTS.md", "Skills"]);
		// Subscriber fan-out is gated behind the extension emit: drain microtasks
		// until the event lands instead of sleeping on the wall clock.
		for (let attempt = 0; attempt < 100 && events.length === 0; attempt++) await Promise.resolve();
		expect(events.filter(event => event.type === "context_injected")).toHaveLength(1);
	});

	it("persists the journal before publishing an event without appending an LLM message", async () => {
		await createSession([{ path: "/project/AGENTS.md", content: AGENTS_MD }]);
		await session!.sessionManager.ensureOnDisk();
		const received = Promise.withResolvers<{ records: ContextInjectionItem[][]; file: string }>();
		const before = [...session!.agent.state.messages];
		const items: ContextInjectionItem[] = [{ kind: "skill", label: "Skills", count: 3 }];
		const unsubscribe = session!.subscribe(event => {
			if (event.type !== "context_injected") return;
			try {
				received.resolve({ records: recordedInjections(), file: fs.readFileSync(session!.sessionFile!, "utf8") });
			} catch (error) {
				received.reject(error);
			}
		});
		try {
			session!.recordContextInjection(items);
			const observed = await received.promise;

			expect(observed.records).toHaveLength(2);
			expect(observed.records.at(-1)).toEqual(items);
			const entries = observed.file
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line));
			expect(
				entries.filter(entry => entry.type === "custom" && entry.customType === CONTEXT_INJECTION_ENTRY_TYPE).at(-1)
					.data.items,
			).toEqual(items);
			expect(session!.agent.state.messages).toEqual(before);
			expect(session!.sessionManager.buildSessionContext().messages).not.toContainEqual(
				expect.objectContaining({ customType: CONTEXT_INJECTION_ENTRY_TYPE }),
			);
		} finally {
			unsubscribe();
		}
	});

	it("refreshes changed file content after a user command without announcing the same file", async () => {
		await Bun.write(path.join(tempDir.path(), "AGENTS.md"), "# v1\n");
		await createSession();
		const before = recordedInjections();
		expect(before).toHaveLength(1);
		expect(before[0]!.some(item => item.preview === "# v1")).toBe(true);

		await Bun.write(path.join(tempDir.path(), "AGENTS.md"), "# v2\n\nRun bun check before pushing.\n");
		await session!.executeBash("echo ok");
		await session!.runToolRegistryMutation(async () => {});
		expect(session!.systemPrompt.join("\n")).toContain("Run bun check before pushing.");
		expect(recordedInjections()).toEqual(before);
	});

	it("only announces inventory changes, including removal and return of the last source", async () => {
		await createSession([]);
		const memory: ContextInjectionItem = { kind: "memory", label: "Memory", detail: "707B" };
		const refreshed = { ...memory, detail: "5.6KB", preview: "new instructions" };
		const skills: ContextInjectionItem = { kind: "skill", label: "Skills", count: 31 };
		const events: ContextInjectionItem[][] = [];
		const done = Promise.withResolvers<void>();
		const stop = session!.subscribe(event => {
			if (event.type !== "context_injected") return;
			events.push(event.items);
			if (event.items[0]?.label === "MCP server") done.resolve();
		});
		const server: ContextInjectionItem = { kind: "guidance", label: "MCP server" };
		const changes = [[memory, skills], [refreshed], [], [refreshed], [server, refreshed]];
		try {
			session!.recordContextInjection([memory, skills]);
			session!.recordContextInjection([refreshed, skills]);
			session!.recordContextInjection([refreshed, { ...skills, count: 32 }]);
			session!.recordContextInjection([refreshed]);
			await session!.proposeHeadRefresh();
			expect(recordedInjections().at(-1)).toEqual([]);
			session!.recordContextInjection([]);
			session!.recordContextInjection([refreshed]);
			session!.recordContextInjection([server, refreshed]);
			await done.promise;
			expect(events).toEqual(changes);
			expect(recordedInjections()).toEqual(changes);
		} finally {
			stop();
		}
	});
	it("stays silent when a reconnect reorders the same MCP and non-MCP source set", async () => {
		await createSession([{ path: "/project/AGENTS.md", content: AGENTS_MD }]);
		const items: ContextInjectionItem[] = [
			{ kind: "context-file", label: "AGENTS.md", detail: "root", preview: AGENTS_MD.trim() },
			{ kind: "guidance", label: "MCP first", detail: "1 tool", preview: "search" },
			{ kind: "guidance", label: "MCP second", detail: "1 tool", preview: "query" },
		];
		const emitted = Promise.withResolvers<void>();
		const unsubscribe = session!.subscribe(event => {
			if (event.type === "context_injected") emitted.resolve();
		});
		session!.recordContextInjection(items);
		await emitted.promise;
		unsubscribe();
		const count = recordedInjections().length;
		const events: AgentSessionEvent[] = [];
		const stop = session!.subscribe(event => events.push(event));
		const reordered = [items[2]!, items[0]!, items[1]!];
		session!.recordContextInjection(reordered);
		expect(recordedInjections()).toHaveLength(count);
		expect(events.filter(event => event.type === "context_injected")).toEqual([]);
		expect(reordered).toEqual([items[2], items[0], items[1]]);
		stop();
	});
});
