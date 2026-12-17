import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as mesh from "@oh-my-pi/pi-coding-agent/irc/mesh";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readText, sessionJsonl, userMessage } from "../helpers/ucodingagen8";

let tempDir: TempDir;
let rootSessionFile: string;
let artifactsDir: string;

function liveSession(messages: unknown[]): AgentSession {
	return { messages, sessionManager: { getArtifactsDir: () => artifactsDir } } as unknown as AgentSession;
}

function assistantText(text: string) {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 1 };
}

function yieldResult(type: string | string[] | undefined, data: unknown): unknown {
	return {
		role: "toolResult",
		toolCallId: `yield-${JSON.stringify(type)}`,
		toolName: "yield",
		content: [{ type: "text", text: "Result submitted." }],
		details: { data, status: "success", type },
		isError: false,
		timestamp: 2,
	};
}

function registerSub(id: string, parentId: string, session: AgentSession, status: "running" | "idle" = "running") {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId,
		session,
		sessionFile: path.join(artifactsDir, `${id}.jsonl`),
		status,
	});
}

async function read(url: string, settings = Settings.isolated()): Promise<string> {
	const session: ToolSession = {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => rootSessionFile,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => ({
			id: "agent-read",
			path: path.join(artifactsDir, `agent-read.log`),
		}),
		settings,
	};
	const result = await new ReadTool(session).execute("agent-read", { path: url });
	return readText(result);
}

function reset() {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	IrcBus.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
}

describe("agent:// for agents without a published output", () => {
	beforeEach(async () => {
		reset();
		tempDir = TempDir.createSync("omp-agent-live-");
		rootSessionFile = path.join(tempDir.path(), "session.jsonl");
		artifactsDir = rootSessionFile.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		AgentRegistry.global().register({
			id: "Main",
			displayName: "main",
			kind: "main",
			session: liveSession([]),
			sessionFile: rootSessionFile,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		reset();
		tempDir.removeSync();
	});

	it("reads a running agent with no output artifact as its status and latest text", async () => {
		registerSub("Builder", "Main", liveSession([assistantText("compiling the folder sources")]));

		const text = await read("agent://Builder");

		expect(text).toContain("Builder (running)");
		expect(text).toContain("compiling the folder sources");
	});

	it("reads a live dotted child id with no output artifact", async () => {
		registerSub("Builder", "Main", liveSession([]));
		registerSub("Builder.Child", "Builder", liveSession([assistantText("child is scanning")]));

		const text = await read("agent://Builder.Child");
		expect(text).toContain("Builder.Child (running)");
		expect(text).toContain("child is scanning");
	});

	it("shows every accepted non-terminal yield section of a running agent", async () => {
		registerSub(
			"CodeBuildFolderSources",
			"Main",
			liveSession([
				yieldResult(["code-ready"], { files: ["src/a.ts", "src/b.ts"] }),
				yieldResult(["findings"], { title: "missing export" }),
			]),
		);

		const text = await read("agent://CodeBuildFolderSources");

		expect(text).toContain("code-ready");
		expect(text).toContain('"src/b.ts"');
		expect(text).toContain("findings");
		expect(text).toContain('"missing export"');
	});

	it("reads a parked agent's progress from its retained session file", async () => {
		const transcript = path.join(artifactsDir, "Parked.jsonl");
		await Bun.write(
			transcript,
			sessionJsonl("parked", [
				{ type: "message", id: "m1", message: userMessage("go") },
				{ type: "message", id: "m2", message: yieldResult(["code-ready"], { files: ["src/parked.ts"] }) },
				{ type: "message", id: "m3", message: { ...assistantText("parked mid-run"), stopReason: "stop" } },
			]),
		);
		AgentRegistry.global().register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: transcript,
			status: "parked",
		});

		const text = await read("agent://Parked");

		expect(text).toContain("Parked (parked)");
		expect(text).toContain('"src/parked.ts"');
		expect(text).toContain("parked mid-run");
	});

	// Regression: a main agent never writes `<id>.md`, yet its progress view said its run
	// would publish one and its JSON-path read said the output was "not published yet".
	it("reads the main agent without promising an output it never publishes", async () => {
		const text = await read("agent://Main");

		expect(text).toContain("Main (running)");
		expect(text).not.toMatch(/No final output yet|until the run publishes/);
		await expect(
			InternalUrlRouter.instance().resolve("agent://Main/files", { sessionFile: rootSessionFile }),
		).rejects.toThrow("Main is a main agent; it publishes no output");
	});

	it("reads another instance's main agent without promising an output it never publishes", async () => {
		const peerSession = path.join(tempDir.path(), "peer.jsonl");
		await Bun.write(
			peerSession,
			sessionJsonl("peer", [{ type: "message", id: "m1", message: assistantText("peer is working") }]),
		);
		const peer = { pid: 4242, status: "running", sessionFile: peerSession, agents: [] };
		vi.spyOn(mesh, "agentMesh").mockReturnValue({
			peer: (pid: number) => (pid === peer.pid ? peer : undefined),
		} as never);

		const text = await read("agent://4242", Settings.isolated({ "task.crossInstance": true }));

		expect(text).toContain("peer is working");
		expect(text).not.toMatch(/No final output yet|until the run publishes/);
		// history:// reads this instance's agents only; `history://4242` would report an unknown agent.
		expect(text).not.toContain("history://");
	});

	it("serves the published output over progress once <id>.md exists", async () => {
		registerSub("Builder", "Main", liveSession([assistantText("still talking")]), "idle");
		await Bun.write(path.join(artifactsDir, "Builder.md"), "final report");

		const resource = await InternalUrlRouter.instance().resolve("agent://Builder", { sessionFile: rootSessionFile });

		expect(resource.content).toBe("final report");
	});

	it("reads a plain Markdown report field with the same line coordinates as the bare output", async () => {
		const lines = Array.from({ length: 220 }, (_, index) =>
			index === 0 ? "## Summary" : `Finding ${index + 1}: inspect source-${index + 1}.ts`,
		);
		await Bun.write(path.join(artifactsDir, "EquipmentQueryTrace.md"), lines.join("\n"));

		const report = await read("agent://EquipmentQueryTrace/report:raw:190-196");
		const bare = await read("agent://EquipmentQueryTrace:raw:190-196");

		expect(report).toBe(`${lines.slice(189, 196).join("\n")}\n`);
		expect(bare).toBe(report);
		await expect(read("agent://EquipmentQueryTrace/report/missing")).rejects.toThrow(/not valid JSON/);
		await expect(read("agent://EquipmentQueryTrace/summary")).rejects.toThrow(/not valid JSON/);
	});

	it("keeps structured report fields and nested array selectors separate from the Markdown alias", async () => {
		await Bun.write(
			path.join(artifactsDir, "Structured.md"),
			JSON.stringify({
				report: "first line\nsecond line\nthird line",
				sections: [{ report: "nested first\nnested second\nnested third" }],
				metadata: { count: 3 },
			}),
		);

		expect(await read("agent://Structured/report:raw:2-3")).toBe("second line\nthird line");
		expect(await read("agent://Structured/sections/0/report:raw:2-3")).toBe("nested second\nnested third");
		expect(JSON.parse(await read("agent://Structured/metadata"))).toEqual({ count: 3 });
		expect(await read("agent://Structured/sections/2/report")).toBe("null");
	});

	it("prefers a structured sidecar report and only falls back after a missing or invalid sidecar", async () => {
		const markdown = "## Report\nMarkdown body";
		const sidecar = path.join(artifactsDir, "Sidecar.json");
		await Bun.write(path.join(artifactsDir, "Sidecar.md"), markdown);
		await Bun.write(sidecar, JSON.stringify({ report: "sidecar report", results: [{ count: 4 }] }));

		expect(await read("agent://Sidecar/report")).toBe("sidecar report");
		expect(await read("agent://Sidecar/results/0/count")).toBe("4");

		await Bun.write(sidecar, "{unfinished");
		expect(await read("agent://Sidecar/report")).toBe(markdown);
		await fs.rm(sidecar);
		expect(await read("agent://Sidecar/report")).toBe(markdown);

		await fs.mkdir(sidecar);
		await expect(read("agent://Sidecar/report")).rejects.toMatchObject({ code: "EISDIR" });
	});

	it("routes an empty orphaned output to an explicit unavailable error instead of an empty file read", async () => {
		await Bun.write(path.join(artifactsDir, "BatchScheduling.md"), "");
		const target = await InternalUrlRouter.instance().target("agent://BatchScheduling", {
			sessionFile: rootSessionFile,
		});

		expect(target?.kind).toBe("resource");
		await expect(read("agent://BatchScheduling")).rejects.toThrow(/BatchScheduling.*unavailable.*empty/i);
		await expect(read("agent://BatchScheduling/report")).rejects.toThrow(/BatchScheduling.*unavailable.*empty/i);
	});

	it("shows current progress rather than an empty artifact for a live running agent", async () => {
		const session = liveSession([assistantText("continuing the local analysis")]);
		Object.defineProperty(session, "isStreaming", { value: true });
		registerSub("BatchScheduling", "Main", session);
		await Bun.write(path.join(artifactsDir, "BatchScheduling.md"), "");

		const text = await read("agent://BatchScheduling");

		expect(text).toContain("BatchScheduling (running)");
		expect(text).toContain("continuing the local analysis");
		expect(text).not.toContain("PREVIOUS run");
	});

	it("reports an unavailable stale registration without claiming its recorded running state is live", async () => {
		AgentRegistry.global().register({
			id: "BatchScheduling",
			displayName: "BatchScheduling",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: path.join(artifactsDir, "missing-session.jsonl"),
			status: "running",
		});

		await expect(read("agent://BatchScheduling")).rejects.toThrow(
			/BatchScheduling.*unavailable.*last recorded status: running/i,
		);
	});

	it("rejects a missing agent through the read consumer instead of returning an empty success", async () => {
		await expect(read("agent://MissingAgent")).rejects.toThrow(/Not found: MissingAgent/);
		AgentRegistry.resetGlobalForTests();
		await expect(InternalUrlRouter.instance().resolve("agent://MissingAgent")).rejects.toThrow(/unavailable/i);
	});

	it("rejects JSON-path extraction until the agent publishes its output", async () => {
		registerSub("Builder", "Main", liveSession([yieldResult(["code-ready"], { files: [] })]));

		await expect(
			InternalUrlRouter.instance().resolve("agent://Builder/files", { sessionFile: rootSessionFile }),
		).rejects.toThrow(/not published yet/);
	});

	it("suggests only near ids for an unknown id instead of every output", async () => {
		for (let i = 0; i < 200; i++) await Bun.write(path.join(artifactsDir, `Unrelated${i}.md`), "x");
		registerSub("CodeBuildFolderSources", "Main", liveSession([]));

		const error = await InternalUrlRouter.instance()
			.resolve("agent://CodeBuildFolderSrcs", { sessionFile: rootSessionFile })
			.then(
				() => undefined,
				(err: unknown) => err as Error,
			);

		expect(error?.message.split("\n")[0]).toBe("Not found: CodeBuildFolderSrcs");
		expect(error?.message).toContain("CodeBuildFolderSources");
		expect(error?.message).not.toContain("Unrelated");
	});
	it("keeps the captured old root's artifact when the same main id is replaced during the real read", async () => {
		const rootA = path.join(tempDir.path(), "root-a.jsonl");
		const rootB = path.join(tempDir.path(), "root-b.jsonl");
		const oldArtifacts = rootA.slice(0, -6);
		const newArtifacts = rootB.slice(0, -6);
		await fs.mkdir(oldArtifacts, { recursive: true });
		await fs.mkdir(newArtifacts, { recursive: true });
		await Bun.write(rootA, sessionJsonl("root-a", []));
		await Bun.write(rootB, sessionJsonl("root-b", []));
		await Bun.write(path.join(oldArtifacts, "Shared.md"), "original root report");
		await Bun.write(path.join(newArtifacts, "Shared.md"), "replacement root report");
		const registry = AgentRegistry.global();
		registry.register({
			id: "Main",
			displayName: "old root",
			kind: "main",
			scopeId: "root-a",
			session: liveSession([]),
			sessionFile: rootA,
		});
		let currentFile = rootA;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readdir = fs.readdir;
		const io = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
			if (path.resolve(String(args[0])) === path.resolve(oldArtifacts)) {
				entered.resolve();
				await release.promise;
			}
			return readdir(...args);
		}) as typeof fs.readdir);
		const tool = new ReadTool({
			cwd: tempDir.path(),
			hasUI: false,
			settings: Settings.isolated(),
			agentRegistry: registry,
			getSessionFile: () => currentFile,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => currentFile.slice(0, -6),
		});
		const reading = tool.execute("captured-root", { path: "agent://Shared" });
		try {
			await entered.promise;
			currentFile = rootB;
			registry.register({
				id: "Main",
				displayName: "new root",
				kind: "main",
				scopeId: "root-b",
				session: liveSession([]),
				sessionFile: rootB,
			});
			release.resolve();
			const result = await readText(await reading);
			expect(result).toContain("original root report");
			expect(result).not.toContain("replacement root report");
		} finally {
			release.resolve();
			io.mockRestore();
			await reading.catch(() => {});
		}
	});

	it("passes the captured sender scope to actual bus send and never injects a same-id replacement root", async () => {
		const registry = AgentRegistry.global();
		const delivered: string[] = [];
		registry.register({
			id: "Sender",
			displayName: "Sender",
			kind: "sub",
			scopeId: "scope-a",
			parentId: "OldParent",
			session: liveSession([]),
		});
		const originalRecipient = liveSession([]);
		originalRecipient.deliverIrcMessage = async () => "injected";
		registry.register({
			id: "Recipient",
			displayName: "Recipient",
			kind: "sub",
			scopeId: "scope-a",
			session: originalRecipient,
		});
		let scopeId = "scope-a";
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const capture = vi.spyOn(bus, "send").mockImplementation(async message => {
			scopeId = "scope-b";
			registry.register({
				id: "Sender",
				displayName: "Sender",
				kind: "sub",
				scopeId,
				parentId: "NewParent",
				session: liveSession([]),
			});
			const replacementRecipient = liveSession([]);
			replacementRecipient.deliverIrcMessage = async message => {
				delivered.push(message.body);
				return "injected";
			};
			registry.register({
				id: "Recipient",
				displayName: "Recipient",
				kind: "sub",
				scopeId,
				session: replacementRecipient,
			});
			return send(message);
		});
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			settings: Settings.isolated(),
			agentRegistry: registry,
			getAgentId: () => "Sender",
			getAgentScopeId: () => scopeId,
			getSessionFile: () => rootSessionFile,
			getSessionSpawns: () => "*",
			taskDepth: 1,
		};
		try {
			const result = await new WriteTool(session).execute("old-root-send", {
				path: "agent://Recipient",
				content: "only the original root may receive this",
			});
			expect(capture.mock.calls[0]?.[0]).toMatchObject({ from: "Sender", to: "Recipient", scopeId: "scope-a" });
			expect(result.isError).toBe(true);
			expect(delivered).toEqual([]);
			expect(bus.inbox("Recipient", { peek: true, scopeId: "scope-b" })).toEqual([]);
		} finally {
			capture.mockRestore();
		}
	});

	it.each(["matching", "foreign-job", "foreign-recipient"] as const)(
		"guards actual starting-job park against %s ownership",
		async kind => {
			const registry = AgentRegistry.global();
			await Bun.write(rootSessionFile, sessionJsonl("sender-root", []));
			registry.register({
				id: "Sender",
				displayName: "Sender",
				kind: "sub",
				scopeId: "scope-a",
				session: liveSession([]),
			});
			if (kind === "foreign-recipient")
				registry.register({
					id: "Queued",
					displayName: "Queued",
					kind: "sub",
					scopeId: "scope-b",
					session: null,
					status: "running",
				});
			const manager = new AsyncJobManager({});
			const finish = Promise.withResolvers<string>();
			manager.register("task", "Queued", () => finish.promise, {
				id: "Queued",
				agentId: "Queued",
				ownerId: "Sender",
				queued: true,
				scopeId: kind === "foreign-job" ? "scope-b" : "scope-a",
			});
			const session: ToolSession = {
				cwd: tempDir.path(),
				hasUI: false,
				settings: Settings.isolated(),
				agentRegistry: registry,
				asyncJobManager: manager,
				getAgentId: () => "Sender",
				getAgentScopeId: () => "scope-a",
				getSessionFile: () => rootSessionFile,
				getSessionSpawns: () => "*",
				taskDepth: 1,
			};
			try {
				const result = await new WriteTool(session).execute("starting-scope", {
					path: "agent://Queued",
					content: "original root instructions",
				});
				const bus = IrcBus.global();
				if (kind === "matching") {
					expect(result.isError).toBeFalsy();
					expect(bus.take("Queued", undefined, "scope-a")).toMatchObject({
						from: "Sender",
						to: "Queued",
						body: "original root instructions",
						scopeId: "scope-a",
					});
				} else {
					expect(result.isError).toBe(true);
					expect(bus.inbox("Queued", { peek: true, scopeId: "scope-a" })).toEqual([]);
				}
				expect(bus.inbox("Queued", { peek: true, scopeId: "scope-b" })).toEqual([]);
			} finally {
				finish.resolve("closed");
				await manager.dispose();
			}
		},
	);
});
