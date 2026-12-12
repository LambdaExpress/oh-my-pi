import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	handleRpcSessionChange,
	type RpcSessionChangeCommand,
	type RpcSessionChangeResult,
	type RpcSessionChangeSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry, readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type {
	RpcCommand,
	RpcPromptResultFrame,
	RpcReadyFrame,
	RpcResponse,
	RpcSessionEventFrame,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { RpcSubagentFrame, RpcSubagentSubscriptionLevel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { startFakeRpcServer } from "./helpers/ucodingagen23";

const SESSION_FILE = "/tmp/subagent.jsonl";
const tempPaths: string[] = [];
const registries: RpcSubagentRegistry[] = [];

afterEach(() => {
	for (const registry of registries.splice(0)) registry.dispose();
	for (const tempPath of tempPaths.splice(0)) removeSyncWithRetries(tempPath);
});

function tracked(level?: RpcSubagentSubscriptionLevel) {
	const frames: RpcSubagentFrame[] = [];
	const bus = new EventBus();
	const registry = new RpcSubagentRegistry(bus, frame => frames.push(frame));
	registries.push(registry);
	if (level) registry.setSubscriptionLevel(level);
	const lifecycle = (overrides: Partial<SubagentLifecyclePayload> = {}) =>
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile: SESSION_FILE,
			...overrides,
		} satisfies SubagentLifecyclePayload);
	const progress = () =>
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			task: "Do work",
			assignment: "Implement work",
			parentToolCallId: "toolu_parent",
			sessionFile: SESSION_FILE,
			progress: {
				index: 0,
				id: "SubagentA",
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				description: "Worker",
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 0,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			},
		} satisfies SubagentProgressPayload);
	const event = (id = "SubagentA") =>
		bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, { id, event: { type: "agent_start" } } satisfies SubagentEventPayload);
	return { frames, bus, registry, lifecycle, progress, event };
}

describe("RPC subagent registry", () => {
	test("defaults subagent frame emission to off while tracking snapshots", () => {
		const { frames, registry, lifecycle, progress, event } = tracked();
		expect(registry.getSubscriptionLevel()).toBe("off");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		event();
		expect(frames).toHaveLength(0);
		expect(registry.getSubagents()).toMatchObject([
			{ id: "SubagentA", status: "running", sessionFile: SESSION_FILE },
		]);
	});

	test("emits progress frames after explicit progress subscription and snapshots tracked subagents", () => {
		const { frames, registry, lifecycle, progress } = tracked("progress");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		expect(frames.map(frame => frame.type)).toEqual(["subagent_lifecycle", "subagent_progress"]);
		expect(registry.getSubagents()).toMatchObject([
			{
				id: "SubagentA",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				sessionFile: SESSION_FILE,
				parentToolCallId: "toolu_parent",
			},
		]);
	});

	test.each<{ command: RpcSessionChangeCommand; session: Partial<RpcSessionChangeSession>; data: object }>([
		{
			command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
			session: { newSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
			session: { switchSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "branch", entryId: "entry-1" },
			session: { branch: async () => ({ selectedText: "Branch text", selectedImages: [], cancelled: false }) },
			data: { text: "Branch text", cancelled: false },
		},
		{
			command: { type: "fork", entryId: "entry-1" },
			session: { fork: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
			session: { newSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
			session: { switchSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "branch", entryId: "entry-1" },
			session: { branch: async () => ({ selectedText: "", selectedImages: [], cancelled: true }) },
			data: { text: "", cancelled: true },
		},
		{ command: { type: "fork" }, session: { fork: async () => false }, data: { cancelled: true } },
	])("a $command.type with $data clears stale snapshots only when it succeeds", async ({ command, session, data }) => {
		const { registry, lifecycle } = tracked();
		lifecycle();
		const result = await handleRpcSessionChange(session as RpcSessionChangeSession, command, registry);
		expect(result).toEqual({ type: command.type, data } as RpcSessionChangeResult);
		if ("cancelled" in data && data.cancelled) {
			expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA" }]);
			expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(SESSION_FILE);
		} else {
			expect(registry.getSubagents()).toHaveLength(0);
			expect(() => registry.resolveSessionFile({ subagentId: "SubagentA" })).toThrow(
				/Unknown subagent or session file unavailable/,
			);
		}
	});

	test("prunes terminal lifecycle snapshots while retaining transcript selectors", () => {
		const { registry, lifecycle } = tracked();
		lifecycle();
		expect(registry.getSubagents()).toHaveLength(1);
		lifecycle({ status: "completed" });
		expect(registry.getSubagents()).toHaveLength(0);
		expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(SESSION_FILE);
		expect(registry.resolveSessionFile({ sessionFile: SESSION_FILE })).toBe(SESSION_FILE);
	});

	test("gates raw subagent events behind the events subscription level, and stops after dispose", () => {
		const { frames, registry, event } = tracked();
		const counts: number[] = [];
		for (const level of ["off", "events", "progress", "events"] as const) {
			registry.setSubscriptionLevel(level);
			event();
			counts.push(frames.length);
		}
		expect(counts).toEqual([0, 1, 1, 2]);
		expect(frames[0]).toEqual({
			type: "subagent_event",
			payload: { id: "SubagentA", event: { type: "agent_start" } },
		});
		registry.dispose();
		registry.setSubscriptionLevel("events");
		event();
		expect(frames).toHaveLength(2);
	});

	test("forwards nested subagent frames published on the shared observability bus", () => {
		const scopeId = crypto.randomUUID();
		const { frames, lifecycle, event } = tracked("events");
		lifecycle({ scopeId, id: "Kid", index: 1, parentToolCallId: "call-1", sessionFile: undefined });
		lifecycle({ scopeId, id: "Kid.Grandkid", index: 2, parentToolCallId: "call-2", sessionFile: undefined });
		event("Kid.Grandkid");
		expect(frames.map(frame => [frame.type, "id" in frame.payload ? frame.payload.id : undefined])).toEqual([
			["subagent_lifecycle", "Kid"],
			["subagent_lifecycle", "Kid.Grandkid"],
			["subagent_event", "Kid.Grandkid"],
		]);
		expect(frames[1]?.type === "subagent_lifecycle" && frames[1].payload.scopeId).toBe(scopeId);
	});

	test("scopes observability to each root session — another tree's bus stays invisible", () => {
		const a = tracked("events");
		const b = tracked("events");
		const scopeId = crypto.randomUUID();
		b.lifecycle({ scopeId, id: "Kid", index: 1 });
		expect(a.frames).toEqual([]);
		expect(b.frames).toHaveLength(1);
		expect(b.frames[0]?.type === "subagent_lifecycle" && b.frames[0].payload.scopeId).toBe(scopeId);
	});
});

describe("readRpcSubagentTranscript", () => {
	const tempDir = () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-subagent-transcript-"));
		tempPaths.push(dir);
		return dir;
	};

	test("returns complete JSONL entries and byte cursor", async () => {
		const dir = tempDir();
		const sessionFile = path.join(dir, "session.jsonl");
		const timestamp = "2026-06-09T00:00:00.000Z";
		const complete = [
			{ type: "session", id: "s1", timestamp, cwd: dir },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "hello" }] },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		await Bun.write(sessionFile, `${complete}{"type":"message"`);

		const result = await readRpcSubagentTranscript(sessionFile);
		expect(result.entries).toHaveLength(2);
		expect(result.messages).toHaveLength(1);
		expect(result.nextByte).toBe(Buffer.byteLength(complete, "utf8"));
		expect(result.reset).toBe(false);
	});

	test("returns empty cursor result for missing transcript files", async () => {
		const sessionFile = path.join(tempDir(), "missing.jsonl");
		expect(await readRpcSubagentTranscript(sessionFile, 42)).toEqual({
			sessionFile,
			fromByte: 42,
			nextByte: 42,
			reset: false,
			entries: [],
			messages: [],
		});
	});
});

function createSubagentRpcProcess(scopeId: string): RpcAgentProcess {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const exit = Promise.withResolvers<number>();
	let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
	let closed = false;
	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			stdoutController = controller;
		},
	});
	const output = (frame: RpcReadyFrame | RpcPromptResultFrame | RpcResponse | RpcSessionEventFrame): void => {
		if (!closed) stdoutController.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	};

	queueMicrotask(() => {
		output({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: 1024 * 1024,
			maxReassembledFrameBytes: 64 * 1024 * 1024,
		});
	});

	return {
		stdin: {
			write(data) {
				const command = JSON.parse(typeof data === "string" ? data : decoder.decode(data)) as RpcCommand;
				switch (command.type) {
					case "negotiate_protocol":
						output({
							id: command.id,
							type: "response",
							command: "negotiate_protocol",
							success: true,
							data: { protocolVersion: 2 },
						});
						break;
					case "set_subagent_subscription":
						output({
							id: command.id,
							type: "response",
							command: "set_subagent_subscription",
							success: true,
							data: { level: command.level },
						});
						break;
					case "get_subagents":
						output({
							id: command.id,
							type: "response",
							command: "get_subagents",
							success: true,
							data: {
								subagents: [
									{
										id: "SubagentA",
										index: 0,
										agent: "task",
										agentSource: "bundled",
										status: "running",
										lastUpdate: 1,
									},
								],
							},
						});
						break;
					case "get_subagent_messages":
						output({
							id: command.id,
							type: "response",
							command: "get_subagent_messages",
							success: true,
							data: {
								sessionFile: command.sessionFile ?? "/tmp/subagent.jsonl",
								fromByte: command.fromByte ?? 0,
								nextByte: 0,
								reset: false,
								entries: [],
								messages: [],
							},
						});
						break;
					case "prompt": {
						output({ id: command.id, type: "response", command: "prompt", success: true });
						output({ type: "notice", level: "info", message: "subagent test" });
						output({
							type: "subagent_lifecycle",
							payload: {
								id: "SubagentA",
								index: 0,
								agent: "task",
								agentSource: "bundled",
								scopeId,
								status: "started",
								sessionFile: "/tmp/subagent.jsonl",
							},
						});
						output({
							type: "subagent_progress",
							payload: {
								index: 0,
								agent: "task",
								agentSource: "bundled",
								task: "Do work",
								assignment: "Implement work",
								scopeId,
								sessionFile: "/tmp/subagent.jsonl",
								progress: {
									index: 0,
									id: "SubagentA",
									agent: "task",
									agentSource: "bundled",
									status: "running",
									task: "Do work",
									assignment: "Implement work",
									recentTools: [],
									recentOutput: [],
									toolCount: 0,
									requests: 0,
									tokens: 0,
									cost: 0,
									durationMs: 0,
								},
							},
						});
						output({
							type: "subagent_event",
							payload: { id: "SubagentA", event: { type: "agent_start" } },
						});
						output({ type: "agent_end", messages: [], isTerminal: true, yielded: true });
						output({
							type: "prompt_result",
							id: command.id,
							agentInvoked: true,
							status: "completed",
							sessionSettled: true,
						});
						break;
					}
					default:
						output({
							id: command.id,
							type: "response",
							command: command.type,
							success: false,
							error: `Unexpected command: ${command.type}`,
						});
				}
			},
		},
		stdout,
		peekStderr: () => "",
		kill() {
			if (closed) return;
			closed = true;
			stdoutController.close();
			exit.resolve(0);
		},
		exited: exit.promise,
	};
}

describe("RpcClient subagent frames", () => {
	test("dispatches subagent frames and session-specific events", async () => {
		const sessionScopeId = crypto.randomUUID();
		using client = new RpcClient({ spawn: () => createSubagentRpcProcess(sessionScopeId) });
		const lifecycle = Promise.withResolvers<SubagentLifecyclePayload>();
		const progress = Promise.withResolvers<SubagentProgressPayload>();
		const rawEvent = Promise.withResolvers<SubagentEventPayload>();
		const notice = Promise.withResolvers<string>();
		const agentEnd = Promise.withResolvers<void>();
		client.onSubagentLifecycle(lifecycle.resolve);
		client.onSubagentProgress(progress.resolve);
		client.onSubagentEvent(rawEvent.resolve);
		client.onSessionEvent(event => {
			if (event.type === "notice") notice.resolve(event.message);
		});
		client.onEvent(event => {
			if (event.type === "agent_end") agentEnd.resolve();
		});

		await client.start();
		// Plain await, not `.resolves`: on Windows Bun's in-place promise wait never services the child pipe.
		expect(await client.setSubagentSubscription("events")).toBe("events");
		const prompt = client.prompt("Trigger subagent frames");
		const [, lifecyclePayload, progressPayload, rawEventPayload, noticeMessage] = await Promise.all([
			prompt,
			lifecycle.promise,
			progress.promise,
			rawEvent.promise,
			notice.promise,
			agentEnd.promise,
		]);
		expect(await client.getSubagents()).toHaveLength(1);
		expect(await client.getSubagentMessages({ sessionFile: "/tmp/subagent.jsonl" })).toMatchObject({
			sessionFile: "/tmp/subagent.jsonl",
		});

		expect(lifecyclePayload).toMatchObject({ id: "SubagentA", scopeId: sessionScopeId });
		expect(progressPayload).toMatchObject({ task: "Do work", scopeId: sessionScopeId });
		expect(rawEventPayload).toMatchObject({ id: "SubagentA", event: { type: "agent_start" } });
		expect(noticeMessage).toBe("subagent test");
	});
});
