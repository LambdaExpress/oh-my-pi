/**
 * Acceptance-boundary contract (#11079): a subagent whose terminal `yield` was
 * accepted must leave `running` and carry its run lifecycle milestones without
 * any parent message or extra poll — on the initial run, on a follow-up turn,
 * and on an autonomous IRC wake turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AgentBusyError, type AgentEvent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AsyncJobManager, type AsyncJobManagerOptions } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	attachIrcWakeTurnMonitor,
	type IrcWakeTurnMonitorOptions,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, useSessionHarness } from "../helpers/agent-session-9";
import { taskAgent, useExecutorFixture } from "../helpers/ucodingagen9";

const executorFixture = useExecutorFixture();
const sessions = useSessionHarness();
let parentSession: AgentSession;

const AGENT_ID = "accepted-result";
const ACCEPTED = '{"report":"accepted verdict"}';
/** The output schema a structured (yield-returning) agent such as a workpool worker carries; ACCEPTED satisfies it. */
const REPORT_SCHEMA = { type: "object", properties: { report: { type: "string" } }, required: ["report"] };

type WakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

interface SessionHarness {
	session: AgentSession;
	/** Resolves when the executor has dispatched the session's prompt. */
	promptEntered: Promise<void>;
	emitTerminalYield(data: unknown): Promise<void>;
	emitAssistantText(text: string): Promise<void>;
	emitAssistantContent(
		content: AssistantMessage["content"],
		stopReason?: AssistantMessage["stopReason"],
	): Promise<void>;
	/** End the agent loop with every assistant message emitted so far. */
	emitAgentEnd(): Promise<void>;
	emitToolResult(toolName: string, text: string): Promise<void>;
	emitReadResult(): Promise<void>;
	/** The session restarting an ended run with a todo reminder. */
	emitTodoReminder(): Promise<void>;
	/** The session starting a loop on a new prompt; a synthetic prompt is a developer message. */
	emitPrompt(text: string, role?: "user" | "developer"): Promise<void>;
	/** Developer context the agent loop injects mid-turn, such as a tool-call correction. */
	emitLoopContext(text: string): Promise<void>;
	wakeObserver(): WakeObserver | undefined;
}

/**
 * A real session and journal, driven with agent events rather than provider I/O.
 * Registration deliberately omits the run-state mirror: acceptance must still
 * terminalize its ref after the session's actual run closes.
 */
function createHarness(options?: {
	hangPrompt?: boolean;
	asyncJobManager?: AsyncJobManager;
	sessionManager?: SessionManager;
	wakeResponse?: { entered(): void; response: Promise<string> };
}): SessionHarness {
	const wakeResponse = options?.wakeResponse;
	const { session } = sessions.create({
		agentId: AGENT_ID,
		agentKind: "sub",
		agentScopeId: parentSession.getAgentScopeId(),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: options?.asyncJobManager,
		sessionManager: options?.sessionManager,
		mock: wakeResponse
			? {
					handler: async () => {
						wakeResponse.entered();
						return { content: [await wakeResponse.response] };
					},
				}
			: { responses: [] },
		settings: {
			"launch.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.reminders": false,
		},
	});
	// Recovery may run, but an event script's terminal boundary cannot manufacture an unscripted answer.
	if (!wakeResponse) session.agent.setBeforeModelCall(() => ({ stop: true }));
	const promptEntered = Promise.withResolvers<void>();
	const promptReleased = Promise.withResolvers<void>();
	let seq = 0;
	let messageStart = session.messages.length;
	let wakeObserver: WakeObserver | undefined;
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const subscribe = session.subscribe.bind(session);
	vi.spyOn(session, "subscribe").mockImplementation(listener => {
		listeners.add(listener);
		const unsubscribe = subscribe(listener);
		return () => {
			listeners.delete(listener);
			unsubscribe();
		};
	});
	const emit = async (event: AgentEvent): Promise<void> => {
		const received = Promise.withResolvers<void>();
		const unsubscribe = subscribe(observed => {
			if (observed === event) received.resolve();
		});
		try {
			session.agent.emitExternalEvent(event);
			await received.promise;
		} finally {
			unsubscribe();
		}
	};
	const emitToolResult = async (toolName: string, text: string, details?: unknown) => {
		await emit({
			type: "tool_execution_end",
			toolCallId: `${toolName}-${++seq}`,
			toolName,
			result: { content: [{ type: "text", text }], details },
		});
	};
	const emitAssistantContent = async (
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	) => {
		if (!session.model) throw new Error("fixture session has no model");
		await emit({ type: "message_end", message: assistantMessage(session.model, content, { stopReason }) });
	};
	const harness: SessionHarness = {
		session,
		promptEntered: promptEntered.promise,
		emitTerminalYield: data => emitToolResult("yield", "Result submitted.", { status: "success", data }),
		emitAssistantText: text => emitAssistantContent([{ type: "text", text }]),
		emitAssistantContent,
		emitAgentEnd: async () => {
			if (!session.isRunActive) return;
			session.agent.emitExternalEvent({ type: "agent_end", messages: session.messages.slice(messageStart) });
			await session.waitForRunEnd();
		},
		emitToolResult,
		emitReadResult: async () => {
			await emitAssistantContent(
				[
					{ type: "text", text: "Checking." },
					{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
				],
				"toolUse",
			);
			await emit({
				type: "message_end",
				message: {
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: Date.now(),
				},
			});
		},
		emitTodoReminder: async () => {
			// Session-only reminder frames reach the same real subscriptions as core events.
			for (const listener of [...listeners]) {
				listener({ type: "todo_reminder", todos: [], attempt: 1, maxAttempts: 3 });
			}
			await emit({ type: "agent_start" });
		},
		emitPrompt: async (text, role = "user") => {
			messageStart = session.messages.length;
			await emit({ type: "agent_start" });
			await emit({
				type: "message_end",
				message: { role, content: [{ type: "text", text }], timestamp: Date.now() },
			});
		},
		emitLoopContext: text =>
			emit({
				type: "message_end",
				message: { role: "developer", content: [{ type: "text", text }], timestamp: Date.now() },
			}),
		wakeObserver: () =>
			wakeObserver &&
			(records => {
				const finish = wakeObserver?.(records);
				if (!finish) return undefined;
				// This manual observer owns recovery too; the session must not open a second observation.
				const releaseContinuations = session.ownContinuations();
				messageStart = session.messages.length;
				session.agent.emitExternalEvent({ type: "agent_start" });
				return async error => {
					try {
						await harness.emitAgentEnd();
						await finish(error);
					} finally {
						releaseContinuations();
					}
				};
			}),
	};
	vi.spyOn(session, "prompt").mockImplementation(async text => {
		await harness.emitPrompt(text);
		promptEntered.resolve();
		if (options?.hangPrompt) {
			await promptReleased.promise;
			return true;
		}
		await harness.emitAssistantText("submitting");
		await harness.emitTerminalYield({ report: text });
		await harness.emitAgentEnd();
		return true;
	});
	const abort = session.abort.bind(session);
	vi.spyOn(session, "abort").mockImplementation(async options => {
		promptReleased.resolve();
		await abort(options);
	});
	const setObserver = session.setIrcWakeTurnObserver.bind(session);
	vi.spyOn(session, "setIrcWakeTurnObserver").mockImplementation(observer => {
		wakeObserver = observer;
		setObserver(observer);
	});
	sessions.defer(() => promptReleased.resolve());
	return harness;
}

const registerRunning = (session: AgentSession) =>
	AgentRegistry.global().register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		scopeId: session.getAgentScopeId(),
		session,
		sessionFile: session.sessionFile,
		status: "running",
	});

function registerPeer(id: string, parentId = "Parent"): AgentSession {
	const { session } = sessions.create({
		agentId: id,
		agentKind: "sub",
		agentScopeId: parentSession.getAgentScopeId(),
		agentRegistry: AgentRegistry.global(),
		settings: { "launch.enabled": false, "compaction.enabled": false, "retry.enabled": false },
	});
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId,
		scopeId: session.getAgentScopeId(),
		session,
		status: "idle",
	});
	return session;
}

/** Register the harness as an idle child of "Parent" with a wake monitor and return its wake observer. */
function idleChild(
	harness: SessionHarness,
	artifactsDir?: string,
	monitor: Partial<IrcWakeTurnMonitorOptions> = {},
): WakeObserver {
	AgentRegistry.global().register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		parentId: "Parent",
		scopeId: harness.session.getAgentScopeId(),
		session: harness.session,
		status: "idle",
	});
	if (artifactsDir)
		harness.session.sessionManager.adoptArtifactManager(
			new ArtifactManager(path.join(artifactsDir, "local"), artifactsDir),
		);
	attachIrcWakeTurnMonitor(harness.session, { ...monitor, id: AGENT_ID, agent: taskAgent, artifactsDir });
	const observer = harness.wakeObserver();
	if (!observer) throw new Error("wake-turn observer was not registered");
	return observer;
}

/** Observes the child's lifecycle frames on `eventBus` as the tray card and the fleet receipt do. */
function statusObserver(eventBus: EventBus) {
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(eventBus, eventBus);
	return {
		status: () => observers.getSession(AGENT_ID)?.status,
		[Symbol.dispose]: () => observers.dispose(),
	};
}

function ircRecord(from: string, body: string, id = `msg-${from}`): AgentMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: body,
		display: false,
		details: { id, from, message: body, scopeId: parentSession.getAgentScopeId() },
		attribution: "agent",
		timestamp: Date.now(),
	};
}

const parentToolSession = (manager: AsyncJobManager) =>
	({
		cwd: parentSession.sessionManager.getCwd(),
		hasUI: false,
		settings: parentSession.settings,
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => "Parent",
		getAgentScopeId: () => parentSession.getAgentScopeId(),
		getSessionFile: () => parentSession.sessionFile ?? null,
		getSessionSpawns: () => "*",
	}) satisfies ToolSession;

async function writeAccepted(dir: string, md = ACCEPTED, json: string | undefined = ACCEPTED) {
	await Bun.write(path.join(dir, `${AGENT_ID}.md`), md);
	if (json !== undefined) await Bun.write(path.join(dir, `${AGENT_ID}.json`), json);
}

async function expectAcceptedKept(dir: string) {
	expect(await Bun.file(path.join(dir, `${AGENT_ID}.md`)).text()).toBe(ACCEPTED);
	expect(await Bun.file(path.join(dir, `${AGENT_ID}.json`)).text()).toBe(ACCEPTED);
}

function expectTerminalized() {
	const settled = AgentRegistry.global().get(AGENT_ID);
	expect(settled?.status).not.toBe("running");
	expect(settled?.lifecycle?.responseAt).toBeNumber();
	expect(settled?.lifecycle?.acceptedAt).toBeNumber();
	expect(settled?.lifecycle?.terminalAt).toBeNumber();
	return settled;
}

describe("runSubprocess result acceptance", () => {
	let tempDir: TempDir;
	let artifactsDir: string;
	const managers: AsyncJobManager[] = [];
	const manager = (options: AsyncJobManagerOptions = {}) => {
		const created = new AsyncJobManager(options);
		managers.push(created);
		return created;
	};
	const resetGlobals = () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	};

	beforeEach(() => {
		resetGlobals();
		tempDir = TempDir.createSync("omp-agent-result-");
		artifactsDir = tempDir.path();
		parentSession = sessions.create({
			agentId: "Parent",
			agentKind: "main",
			agentRegistry: AgentRegistry.global(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: { "launch.enabled": false, "compaction.enabled": false, "retry.enabled": false },
		}).session;
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "main",
			scopeId: parentSession.getAgentScopeId(),
			session: parentSession,
			status: "running",
		});
		registerPeer("OtherAgent");
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		for (const ref of AgentRegistry.global().list()) await ref.session?.dispose();
		for (const created of managers.splice(0)) await created.dispose({ timeoutMs: 1000 });
		vi.restoreAllMocks();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
		AsyncJobManager.resetForTests();
		resetGlobals();
		tempDir.removeSync();
	});

	const runOnce = (signal?: AbortSignal, structured = true) =>
		runSubprocess(
			executorFixture.options({
				cwd: tempDir.path(),
				agent: taskAgent,
				task: "do the work",
				description: "fixture work",
				index: 0,
				id: AGENT_ID,
				signal,
				artifactsDir,
				outputSchema: structured ? REPORT_SCHEMA : undefined,
				settings: Settings.isolated({
					"launch.enabled": false,
					"task.agentIdleTtlMs": 0,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.reminders": false,
				}),
			}),
		);

	it("terminalizes the ref and stamps the run lifecycle when the yield is accepted", async () => {
		const harness = createHarness();
		let ref: AgentRef | undefined;
		executorFixture.mockSession(() => {
			// Session creation registers the spawned agent.
			ref = registerRunning(harness.session);
			return harness.session;
		});

		expect((await runOnce()).exitCode).toBe(0);
		const settled = expectTerminalized();
		expect(AgentRegistry.global().staleAcceptedRuns()).toEqual([]);
		// Launch milestone is the registration timestamp the acceptance must not move.
		expect(settled?.createdAt).toBe(ref!.createdAt);
	});

	it.each(["no assistant message", "a reasoning-only stop"])(
		"fails a first run that ends after a tool result with %s",
		async ending => {
			const harness = createHarness();
			vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
				await harness.emitPrompt("read without answering");
				await harness.emitReadResult();
				if (ending === "a reasoning-only stop") {
					await harness.emitAssistantContent([{ type: "thinking", thinking: "I read the file." }]);
				}
				await harness.emitAgentEnd();
				return true;
			});
			executorFixture.mockSession(() => {
				registerRunning(harness.session);
				return harness.session;
			});

			expect(await runOnce(undefined, false)).toMatchObject({
				exitCode: 1,
				error: expect.stringContaining("ended after a tool result without answering"),
			});
			expect(harness.session.prompt).toHaveBeenCalledTimes(1);
			expect(
				harness.session.messages.filter(
					message => message.role === "toolResult" && message.toolCallId === "read-1",
				),
			).toHaveLength(1);
		},
	);

	it("settles the owning task job when Agent Hub tombstones a running subagent", async () => {
		const harness = createHarness({ hangPrompt: true });
		let ref: AgentRef | undefined;
		executorFixture.mockSession(() => {
			// Session creation registers the spawned agent.
			ref = registerRunning(harness.session);
			return harness.session;
		});
		const delivered = Promise.withResolvers<{ id: string; text: string }>();
		const jobs = manager({ onJobComplete: (id, text) => delivered.resolve({ id, text }) });
		const jobId = jobs.register("task", AGENT_ID, async ({ signal }) => {
			const result = await runOnce(signal);
			if (result.exitCode !== 0) throw new Error(result.abortReason ?? result.error ?? "Task failed");
			return result.output;
		});

		await harness.promptEntered;
		await harness.session.abort();
		await AgentLifecycleManager.global().release(AGENT_ID, ref!, { tombstone: true });
		const job = jobs.getJob(jobId);
		if (!job) throw new Error("job vanished");
		await job.promise;

		expect(job.status).toBe("failed");
		expect(await delivered.promise).toMatchObject({ id: jobId });
	});

	it("waits for an actual paused run boundary before installing the follow-up yield contract", async () => {
		const harness = createHarness({ hangPrompt: true });
		registerRunning(harness.session);
		const descendant = registerPeer("pending-descendant", AGENT_ID);
		sessions.defer(AgentRegistry.global().syncSessionStatus("pending-descendant", descendant));
		descendant.agent.emitExternalEvent({ type: "agent_start" });
		await harness.emitPrompt("an existing paused wake");
		await harness.emitAssistantText("waiting for the descendant");
		const paused = Promise.withResolvers<void>();
		const unsubscribe = harness.session.subscribe(event => {
			if (event.type === "agent_pause" && event.awaiting) paused.resolve();
		});
		sessions.defer(unsubscribe);
		harness.session.agent.emitExternalEvent({ type: "agent_end", messages: [...harness.session.messages] });
		await paused.promise;
		expect(harness.session.isStreaming).toBe(false);
		expect(harness.session.isRunActive).toBe(true);
		const reached = Promise.withResolvers<void>();
		const wait = harness.session.waitForRunEnd.bind(harness.session);
		vi.spyOn(harness.session, "waitForRunEnd").mockImplementation(async () => {
			reached.resolve();
			await wait();
		});
		const install = vi.spyOn(harness.session, "setWorkPoolYieldItems");
		const prompt = vi.spyOn(harness.session, "prompt");
		const following = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: taskAgent,
			message: "continue after the paused run",
			outputSchema: REPORT_SCHEMA,
		});
		await reached.promise;
		expect(install).not.toHaveBeenCalled();
		descendant.agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await descendant.waitForRunEnd();
		await harness.promptEntered;
		await harness.emitAssistantText("follow-up accepted");
		await harness.emitTerminalYield({ report: "follow-up accepted" });
		expect((await following).exitCode).toBe(0);
		expect(install).toHaveBeenCalled();
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("writes final follow-up history against the captured real session file", async () => {
		const created: { harness?: SessionHarness } = {};
		executorFixture.mockSession(({ sessionManager }) => {
			if (!sessionManager) throw new Error("executor did not provide its session manager");
			const harness = createHarness({ sessionManager });
			created.harness = harness;
			registerRunning(harness.session);
			return harness.session;
		});
		expect((await runOnce()).exitCode).toBe(0);
		const harness = created.harness;
		if (!harness) throw new Error("executor did not create its session");
		const sessionManager = harness.session.sessionManager;
		const ref = AgentRegistry.global().get(AGENT_ID);
		if (!ref?.sessionFile) throw new Error("initial run did not capture its persisted session file");
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("initial run did not persist its session file");
		expect(file).toBe(path.join(artifactsDir, `${AGENT_ID}.jsonl`));
		expect(ref.sessionFile).toBe(file);
		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: taskAgent,
			message: "finish the owned file",
			outputSchema: REPORT_SCHEMA,
			artifactsDir,
		});
		expect(result.exitCode).toBe(0);
		expect(AgentRegistry.global().get(AGENT_ID)).toBe(ref);
		expect(ref.sessionFile).toBe(file);
		expect(ref.history?.outputPath).toBe(result.outputPath);
		expect(result.outputPath).toBe(path.join(artifactsDir, `${AGENT_ID}.md`));
		await harness.session.settleInFlightMessagePersistence();
		await sessionManager.close();
		const reopened = await SessionManager.open(
			ref.sessionFile,
			path.dirname(ref.sessionFile),
			sessionManager.getStorage(),
			{ throwIfMissing: true },
		);
		try {
			expect(reopened.getSessionFile()).toBe(file);
			const prompts = reopened.buildSessionContext().messages.filter(message => message.role === "user");
			expect(prompts).toHaveLength(2);
			expect(JSON.stringify(prompts[0]?.content)).toContain("do the work");
			expect(prompts[1]?.content).toEqual([{ type: "text", text: "finish the owned file" }]);
			expect(reopened.buildSessionContext().messages.filter(message => message.role === "assistant")).toHaveLength(
				2,
			);
		} finally {
			await reopened.close();
		}
	});

	it("terminalizes an existing ref on a follow-up turn whose run-state mirror omits idle", async () => {
		const registry = AgentRegistry.global();
		const settings = Settings.isolated({
			"launch.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.reminders": false,
		});
		const yieldTool = new YieldTool({
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			outputSchema: REPORT_SCHEMA,
		});
		let providerCalls = 0;
		const { session } = sessions.create({
			agentId: AGENT_ID,
			agentKind: "sub",
			agentScopeId: parentSession.getAgentScopeId(),
			agentRegistry: registry,
			settings,
			tools: [yieldTool],
			toolRegistry: new Map([[yieldTool.name, yieldTool]]),
			streamFn: model => {
				providerCalls++;
				const stream = new AssistantMessageEventStream();
				const toolCall: ToolCall = {
					type: "toolCall",
					id: "yield-result",
					name: "yield",
					arguments: { data: { report: "continued" } },
				};
				const message = assistantMessage(model, [toolCall]);
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
					stream.push({
						type: "toolcall_delta",
						contentIndex: 0,
						delta: JSON.stringify(toolCall.arguments),
						partial: message,
					});
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
					stream.push({ type: "done", reason: "toolUse", message });
				});
				return stream;
			},
		});
		const ref = registerRunning(session);
		const boundaries: Array<{
			isRunActive: boolean;
			isStreaming: boolean;
			runStartedAt: number | undefined;
			hasPendingWake: boolean;
		}> = [];
		const accept = registry.markResultAccepted.bind(registry);
		vi.spyOn(registry, "markResultAccepted").mockImplementation((id, expected, responseAt) => {
			boundaries.push({
				isRunActive: session.isRunActive,
				isStreaming: session.isStreaming,
				runStartedAt: session.runStartedAt,
				hasPendingWake: session.hasPendingWake,
			});
			return accept(id, expected, responseAt);
		});

		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: taskAgent,
			message: "continue",
			outputSchema: REPORT_SCHEMA,
		});
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toEqual({ report: "continued" });
		expect(providerCalls).toBe(1);
		expect(boundaries).toEqual([
			{ isRunActive: false, isStreaming: false, runStartedAt: undefined, hasPendingWake: false },
		]);
		expect(session.isRunActive).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(registry.get(AGENT_ID)).toBe(ref);
		expectTerminalized();
	});

	it("keeps a follow-up active in the observer when the wake that won its prompt race reports after going idle", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		const eventBus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(eventBus, eventBus);
		const session = harness.session;
		const settled: SubagentLifecyclePayload = {
			id: AGENT_ID,
			index: 0,
			agent: taskAgent.name,
			agentSource: "bundled",
			status: "completed",
		};
		// As in AgentSession: the wake's loop has ended once the session idles, but its observer settles
		// this id only afterwards, behind the turn's artifact write (a later macrotask).
		let wakeReported: Promise<void> | undefined;
		const waitForIdle = session.waitForIdle.bind(session);
		vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
			await waitForIdle();
			wakeReported ??= setImmediate().then(() => eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, settled));
		});
		const waitForTurnObservations = session.waitForTurnObservations.bind(session);
		vi.spyOn(session, "waitForTurnObservations").mockImplementation(async () => {
			await waitForTurnObservations();
			await wakeReported;
		});
		let attempts = 0;
		let statusDuringTurn: string | undefined;
		vi.spyOn(session, "prompt").mockImplementation(async text => {
			attempts += 1;
			if (attempts === 1) throw new AgentBusyError();
			// The follow-up turn outlasts the wake's report.
			await wakeReported;
			statusDuringTurn = observers.getSession(AGENT_ID)?.status;
			await harness.emitPrompt(text);
			await harness.emitAssistantText("submitting");
			await harness.emitTerminalYield({ report: text });
			await harness.emitAgentEnd();
			return true;
		});

		try {
			const result = await runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: taskAgent,
				message: "continue",
				eventBus,
				outputSchema: REPORT_SCHEMA,
			});
			expect(result.exitCode).toBe(0);
			expect(attempts).toBe(2);
			expect(statusDuringTurn).toBe("active");
		} finally {
			observers.dispose();
		}
	});

	it("terminalizes the ref when an autonomous wake turn's yield is accepted", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: taskAgent, outputSchema: REPORT_SCHEMA });
		const finish = harness.wakeObserver()?.([
			{
				role: "custom",
				customType: "irc:incoming",
				content: "wake",
				display: false,
				attribution: "user",
				timestamp: Date.now(),
			},
		]);
		if (!finish) throw new Error("wake turn was not observed");

		await harness.emitTerminalYield({ report: "answered while woken" });
		await finish(undefined);

		expectTerminalized();
	});

	it("delivers every yield of a woken agent to its parent as a job completion", async () => {
		const jobs = manager();
		const delivered: string[] = [];
		jobs.registerDeliverySink("Parent", (_jobId, text) => {
			delivered.push(text);
		});
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, undefined, { outputSchema: REPORT_SCHEMA });

		for (const report of ["followup-done", "broadcast-ok"]) {
			const finish = observer([ircRecord("Parent", "follow up", `msg-${report}`)]);
			await harness.emitTerminalYield({ report });
			// Pending from acceptance until finalization: the parent's `wait` can block on it.
			expect(jobs.getRunningJobs({ ownerId: "Parent" }).map(job => job.agentId)).toEqual([AGENT_ID]);
			await finish?.(undefined);
			await jobs.waitForAll();
			await jobs.drainDeliveries({ timeoutMs: 1000 });
		}

		expect(delivered).toHaveLength(2);
		expect(delivered[0]).toContain("followup-done");
		expect(delivered[1]).toContain("broadcast-ok");
	});

	it("reads the latest message-result completion after an IRC wake instead of the first result", async () => {
		const harness = createHarness();
		const observer = idleChild(harness, artifactsDir);
		// A completed first run left a structured payload on disk.
		const round1 = '{"reports":[{"verdict":"round-1"}]}';
		await writeAccepted(artifactsDir, round1, round1);

		const finish = observer([ircRecord("Parent", "review the revised patch")]);
		await harness.emitAssistantText('{"reports":[{"verdict":"round-2"}]}');
		await finish?.(undefined);
		AgentRegistry.global().setStatus(AGENT_ID, "idle");

		const resolved = await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}`);
		expect(resolved.content).toBe('{"reports":[{"verdict":"round-2"}]}');
		const reader = new ReadTool({
			cwd: artifactsDir,
			hasUI: false,
			getArtifactsDir: () => artifactsDir,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getAgentScopeId: () => parentSession.getAgentScopeId(),
			settings: Settings.isolated(),
		});
		const read = JSON.stringify((await reader.execute("latest-result", { path: `agent://${AGENT_ID}` })).content);
		expect(read).toContain("round-2");
		expect(read).not.toContain("round-1");
		// The previous structured sidecar must not shadow the new message result.
		expect((await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}/reports/0/verdict`)).content).toBe(
			"round-2",
		);
	});

	it("preserves the accepted message result and sidecar when a peer wakes the agent", async () => {
		const harness = createHarness();
		const observer = idleChild(harness, artifactsDir);
		await writeAccepted(artifactsDir);

		const finish = observer([ircRecord("OtherAgent", "is line 42 fine?")]);
		await harness.emitAssistantText("line 42 is fine");
		await finish?.(undefined);

		await expectAcceptedKept(artifactsDir);
	});

	it("delivers a user-resumed message result when all execution slots are occupied", async () => {
		const jobs = manager({ maxRunningJobs: 1 });
		const blocker = Promise.withResolvers<string>();
		jobs.register("bash", "busy", () => blocker.promise, { ownerId: "Other" });
		expect(jobs.atCapacity).toBe(true);
		const delivered: string[] = [];
		jobs.registerDeliverySink("Parent", (_jobId, text) => {
			delivered.push(text);
		});
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, artifactsDir);
		// The initial run died on a provider error before reporting.
		await writeAccepted(artifactsDir, "", undefined);

		try {
			const finish = observer([
				{
					role: "user",
					content: "credits are back, finish the report",
					attribution: "user",
					timestamp: Date.now(),
				},
			]);
			await harness.emitAssistantText("## Report\nroot cause found");
			await finish?.(undefined);
			expect(jobs.atCapacity).toBe(true);
			await jobs.drainDeliveries({ timeoutMs: 1000 });
			AgentRegistry.global().setStatus(AGENT_ID, "idle");

			expect((await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}`)).content).toBe(
				"## Report\nroot cause found",
			);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toContain("root cause found");
		} finally {
			blocker.resolve("finished");
			await jobs.waitForAll();
		}
	});

	it("keeps the accepted artifact and sidecar when the parent cancels its wake job before finalization", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, artifactsDir);
		await writeAccepted(artifactsDir);

		const finish = observer([ircRecord("Parent", "recheck")]);
		await harness.emitAssistantText("cancelled answer");
		expect(jobs.cancel(AGENT_ID)).toBe(true);
		await finish?.(undefined);

		await expectAcceptedKept(artifactsDir);
	});

	it("gives a turn the owner woke a job whose widget reads the turn's tool calls and whose progress wait reads", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, artifactsDir);

		const finish = observer([ircRecord("Parent", "label every bash output")]);
		await harness.emitToolResult("bash", "BENCH tok_s_stream=171");
		const inputs = jobs.getJob(AGENT_ID)?.widgetInputs;
		const [tools] = inputs?.sources() ?? [];
		expect(tools?.id).toBe("tools");
		expect(tools?.read(0).text).toContain("» bash\nBENCH tok_s_stream=171");
		expect(inputs?.brief()).toMatchObject({ kind: "task", task: "label every bash output" });

		await harness.emitAssistantText("labelled");
		await finish?.(undefined);
		expect(jobs.getJob(AGENT_ID)?.latestDetails?.progress).toMatchObject([{ id: AGENT_ID }]);
	});

	it("keeps the accepted artifact and sidecar when an unstructured follow-up starts aborted", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			await harness.emitAssistantText("cancelled replacement");
			return true;
		});
		await writeAccepted(artifactsDir);

		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: taskAgent,
			message: "continue",
			artifactsDir,
			signal: AbortSignal.abort("cancelled"),
		});

		expect(result.aborted).toBe(true);
		await expectAcceptedKept(artifactsDir);
	});

	it.each([true, false])(
		"reports an IRC-only wake accurately to the parent (already messaged: %s)",
		async alreadyMessaged => {
			const jobs = manager();
			const harness = createHarness({ asyncJobManager: jobs });
			const eventBus = new EventBus();
			using observed = statusObserver(eventBus);
			const observer = idleChild(harness, undefined, { eventBus });

			const finish = observer([ircRecord("Parent", "report your findings")]);
			if (alreadyMessaged) {
				const reply = IrcBus.global().wait("Parent", { from: AGENT_ID }, 1000, undefined, {
					scopeId: parentSession.getAgentScopeId(),
				});
				const receipt = await IrcBus.global().send({
					from: AGENT_ID,
					to: "Parent",
					body: "Found the cause.",
					scopeId: harness.session.getAgentScopeId(),
				});
				expect(receipt.outcome).not.toBe("failed");
				expect((await reply)?.body).toBe("Found the cause.");
			}
			const waiting = new WaitTool(parentToolSession(jobs)).execute("parent-wait", {});
			// No yield or assistant prose: only the optional IRC message above.
			await finish?.(undefined);
			const job = (await waiting).details?.jobs?.[0];

			expect(job?.status).toBe("completed");
			// An empty final message does not fail a turn nothing asked for a result.
			expect(observed.status()).toBe("completed");
			expect(job?.resultText).toContain(`history://${AGENT_ID}`);
			expect(job?.resultText?.includes("produced no output")).toBe(!alreadyMessaged);
			if (alreadyMessaged) expect(job?.resultText).toContain(`${AGENT_ID} sent a message during this turn`);
		},
	);

	it.each(["Parent", "OtherAgent"])(
		"delivers an unanswered tool result as a failure to the parent (waker: %s)",
		async waker => {
			const jobs = manager();
			const delivered: string[] = [];
			jobs.registerDeliverySink("Parent", (_jobId, text) => {
				delivered.push(text);
			});
			const harness = createHarness({ asyncJobManager: jobs });
			const eventBus = new EventBus();
			using observed = statusObserver(eventBus);
			const finish = idleChild(harness, undefined, { eventBus })([ircRecord(waker, "check the file")]);
			await harness.emitReadResult();
			if (waker === "Parent") await harness.emitAssistantContent([]);
			await harness.emitAgentEnd();
			await finish?.(undefined);
			await jobs.drainDeliveries({ timeoutMs: 1000 });

			expect(jobs.getAllJobs({ ownerId: "Parent" }).map(job => job.status)).toEqual(["failed"]);
			expect(observed.status()).toBe("failed");
			expect(delivered).toEqual([expect.stringContaining("ended after a tool result without answering")]);
			expect(delivered[0]).toContain(`history://${AGENT_ID}`);
			expect(
				harness.session.messages.filter(
					message => message.role === "toolResult" && message.toolCallId === "read-1",
				),
			).toHaveLength(1);
		},
	);

	it("relays the failure to the parent when there is no job manager", async () => {
		const harness = createHarness();
		const finish = idleChild(harness)([ircRecord("OtherAgent", "check the file")]);
		const notice = IrcBus.global().wait("Parent", { from: AGENT_ID }, 1000, undefined, {
			scopeId: parentSession.getAgentScopeId(),
		});
		await harness.emitReadResult();
		await harness.emitAgentEnd();
		await finish?.(undefined);
		expect((await notice)?.body).toContain("ended after a tool result without answering");
	});

	it("blocks the parent's wait on a turn its message woke and returns the turn's answer once", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness);

		const finish = observer([ircRecord("Parent", "fix the mask path too")]);
		const waiting = new WaitTool(parentToolSession(jobs)).execute("parent-wait", {});
		await harness.emitReadResult();
		// A conversational answer: the turn ends without a yield.
		await harness.emitAssistantText("mask path fixed too");
		await finish?.(undefined);

		expect((await waiting).details?.jobs?.[0]).toMatchObject({
			id: AGENT_ID,
			status: "completed",
			resultText: "mask path fixed too",
		});
		// The job carries the answer; a relay message would deliver it twice.
		expect(IrcBus.global().take("Parent", undefined, parentSession.getAgentScopeId())).toBeUndefined();
	});

	it.each(["Parent", "OtherAgent"])(
		"settles a structured agent's prose answer to a wake from %s as completed, delivers it, and keeps its accepted result",
		async waker => {
			const jobs = manager();
			const eventBus = new EventBus();
			using observed = statusObserver(eventBus);
			const harness = createHarness({ asyncJobManager: jobs });
			const observer = idleChild(harness, artifactsDir, { outputSchema: REPORT_SCHEMA, eventBus });
			await writeAccepted(artifactsDir);
			const relay =
				waker === "OtherAgent"
					? IrcBus.global().wait("OtherAgent", { from: AGENT_ID }, 1000, undefined, {
							scopeId: parentSession.getAgentScopeId(),
						})
					: undefined;

			const finish = observer([ircRecord(waker, "which finding matters most?")]);
			// A conversational answer: nothing asked this undriven turn for a new structured result.
			await harness.emitAssistantText("finding 2 matters most");
			await finish?.(undefined);
			await jobs.waitForAll();

			expect(observed.status()).toBe("completed");
			await expectAcceptedKept(artifactsDir);
			const owned = jobs.getAllJobs({ ownerId: "Parent" });
			if (waker === "Parent") {
				// The parent's wake job carries the answer.
				expect(owned).toMatchObject([{ status: "completed", resultText: "finding 2 matters most" }]);
			} else {
				// A peer has no job: the wake relay delivers the answer to it.
				expect(owned).toEqual([]);
				expect((await relay)?.body).toBe("finding 2 matters most");
			}
		},
	);

	it("owes the parent no reply once the wake job its message started has delivered the turn's answer", async () => {
		const jobs = manager();
		const entered = Promise.withResolvers<void>();
		const response = Promise.withResolvers<string>();
		const harness = createHarness({
			asyncJobManager: jobs,
			wakeResponse: { entered: () => entered.resolve(), response: response.promise },
		});
		sessions.defer(() => response.resolve("cancelled fixture wake"));
		idleChild(harness);
		// This message uses the session's real bridge, wake loop, and turn observation.
		const parent = parentToolSession(jobs);

		const receipt = await IrcBus.global().send({
			from: "Parent",
			to: AGENT_ID,
			body: "fix the mask path too",
			scopeId: parentSession.getAgentScopeId(),
		});
		expect(receipt.outcome).toBe("woken");
		await entered.promise;
		const waiting = new WaitTool(parent).execute("parent-wait", {});
		response.resolve("mask path fixed too");
		await harness.session.waitForRunEnd();
		await harness.session.waitForTurnObservations();
		expect((await waiting).details?.jobs?.[0]).toMatchObject({
			id: AGENT_ID,
			status: "completed",
			resultText: "mask path fixed too",
		});

		// The job carried the answer: the child is not silent, and nothing is owed.
		const again = await new WaitTool(parent).execute("parent-wait-again", {});
		expect(again.content[0]).toMatchObject({
			text: expect.stringContaining("no agent you messaged this run owes a reply"),
		});
		expect(IrcBus.global().take("Parent", undefined, parentSession.getAgentScopeId())).toBeUndefined();
	});

	/** Wake an idle agent from a peer, play `turn`, and return the relay body the peer receives. */
	async function peerWakeRelay(turn: (harness: SessionHarness) => void | Promise<void>): Promise<string | undefined> {
		const harness = createHarness();
		const finish = idleChild(harness)([ircRecord("OtherAgent", "is line 42 fine?")]);
		const relay = IrcBus.global().wait("OtherAgent", { from: AGENT_ID }, 1000, undefined, {
			scopeId: parentSession.getAgentScopeId(),
		});
		await turn(harness);
		await harness.emitAgentEnd();
		await finish?.(undefined);
		return (await relay)?.body;
	}

	it("relays only a woken agent's final report, not the narration before its tool calls", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantContent([
				{ type: "text", text: "Checking." },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
			]);
			await harness.emitAssistantText("Answer.");
		});
		expect(body).toBe("Answer.");
	});

	it("keeps the report a woken agent ended on when its todo-reminder reply only marks todos done", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([
				{ type: "text", text: "Marking it done." },
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			await harness.emitAssistantText("Todo marked done; the answer above stands.");
		});
		expect(body).toBe("Line 42 is fine.\n\nTodo marked done; the answer above stands.");
	});

	// Regression: a reminder reply's failed, empty or commentary-only first message ended the reply,
	// so the `todo` call that followed counted as new work and the closing line replaced the report.
	// The loop corrects a DSML tool call the model wrote as text and re-samples past its commentary.
	it.each([
		["a failed attempt", [], "error", undefined],
		["an empty stop", [], "stop", undefined],
		[
			"commentary the loop re-samples after a correction",
			[{ type: "text", text: "Marking it done." }],
			"stop",
			"The todo call was malformed; call todo again.",
		],
	] as const)(
		"keeps a woken agent's report when its todo-reminder reply continues after %s",
		async (_label, content, stop, correction) => {
			const body = await peerWakeRelay(async harness => {
				await harness.emitAssistantText("Line 42 is fine.");
				await harness.emitTodoReminder();
				await harness.emitAssistantContent([...content], stop);
				if (correction) await harness.emitLoopContext(correction);
				await harness.emitAssistantContent([
					{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
				]);
				await harness.emitAssistantText("Todo marked done.");
			});
			expect(body).toBe("Line 42 is fine.\n\nTodo marked done.");
		},
	);

	it("keeps each closing line when a second todo reminder follows a todo-only reply", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			await harness.emitAssistantText("Marked line 42 done.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-2", name: "todo", arguments: { op: "done", task: "Check line 43" } },
			]);
			await harness.emitAssistantText("Marked line 43 done.");
		});
		expect(body).toBe("Line 42 is fine.\n\nMarked line 42 done.\n\nMarked line 43 done.");
	});

	it("relays a todo-reminder reply alone when it restates the report it follows", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			await harness.emitAssistantText("Marked done. Line 42 is fine.");
		});
		expect(body).toBe("Marked done. Line 42 is fine.");
	});

	// Regression: an aborted reminder reply stayed open, so the next prompt's `todo` call read as
	// reconciling the list and its report was appended to the previous one.
	it("relays the next prompt's own report after a todo-reminder reply is aborted", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([{ type: "text", text: "Mark" }], "aborted");
			await harness.emitPrompt("Now check line 43.");
			await harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-2", name: "todo", arguments: { op: "init", items: ["Check line 43"] } },
			]);
			await harness.emitAssistantText("Line 43 overflows on empty input.");
		});
		expect(body).toBe("Line 43 overflows on empty input.");
	});

	// Regression: a synthetic prompt (the forced wrap-up after a soft budget stop) is a developer
	// message, so it left the reminder reply open and the wrap-up was appended to the old report.
	it("relays a synthetic wrap-up prompt's own report after a todo-reminder reply", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			await harness.emitAssistantText("Marked done.");
			await harness.emitPrompt("Wrap up now.", "developer");
			await harness.emitAssistantText("Line 42 is fine; nothing else changed.");
		});
		expect(body).toBe("Line 42 is fine; nothing else changed.");
	});

	// Regression: a failed reminder-reply message was skipped whole, so a Cursor-resolved call it had
	// already run kept the reply open and the continuation's report was appended to the stale one.
	it("relays only the continuation's report after a failed todo-reminder reply ran a Cursor-resolved call", async () => {
		const body = await peerWakeRelay(async harness => {
			const resolvedCall: ToolCall & CursorExecResolvedCarrier = {
				type: "toolCall",
				id: "exec-1",
				name: "edit",
				arguments: { path: "src/a.ts" },
			};
			resolvedCall[kCursorExecResolved] = true;
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([resolvedCall], "error");
			await harness.emitAssistantText("Line 42 now handles empty input.");
		});
		expect(body).toBe("Line 42 now handles empty input.");
	});

	it("relays a todo-reminder reply's new report once the reply does more work", async () => {
		const body = await peerWakeRelay(async harness => {
			await harness.emitAssistantText("Line 42 is fine.");
			await harness.emitTodoReminder();
			await harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
			]);
			await harness.emitAssistantText("Line 42 overflows on empty input.");
		});
		expect(body).toBe("Line 42 overflows on empty input.");
	});

	it("does not relay narration that preceded a woken agent's last Cursor-resolved call", async () => {
		const body = await peerWakeRelay(async harness => {
			const resolvedCall: ToolCall & CursorExecResolvedCarrier = {
				type: "toolCall",
				id: "exec-1",
				name: "bash",
				arguments: { command: "bun test" },
			};
			resolvedCall[kCursorExecResolved] = true;
			await harness.emitAssistantContent([{ type: "text", text: "Running the tests." }, resolvedCall]);
		});
		expect(body).not.toContain("Running the tests.");
		expect(body).toContain("produced no output");
	});
});
