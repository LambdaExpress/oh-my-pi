import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError, type AgentEvent, type AgentTelemetryConfig, type Tracer } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ExecutorOptions,
	finalizeSubprocessOutput,
	type FollowUpTurnOptions,
	runSubagentFollowUpTurn,
	runSubprocess,
	SUBAGENT_WARNING_EMPTY_MESSAGE,
	SUBAGENT_WARNING_MISSING_YIELD,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { logger } from "@oh-my-pi/pi-utils";
import { type SessionOptions, useSessionHarness } from "../helpers/agent-session-9";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { bundledModel, useExecutorFixture } from "../helpers/ucodingagen9";

const sessionHarness = useSessionHarness();
const executorFixture = useExecutorFixture();

type ScriptedEvent = AgentEvent | Extract<AgentSessionEvent, { type: "agent_pause" }>;

interface PromptCtx {
	text: string;
	options?: PromptOptions;
	promptIndex: number;
	emit: (event: ScriptedEvent) => Promise<void>;
}

const YIELD_ERROR = "result must be an object containing either data or error";
let toolCallSeq = 0;

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

function yieldEnd(
	details: Record<string, unknown>,
	isError = false,
): Extract<AgentEvent, { type: "tool_execution_end" }> {
	const text = isError ? String(details.error) : "Result submitted.";
	return {
		type: "tool_execution_end",
		toolCallId: `tool-${++toolCallSeq}`,
		toolName: "yield",
		result: { content: [{ type: "text", text }], details },
		isError,
	};
}

const yieldOk = (data: unknown = { ok: true }) => yieldEnd({ status: "success", data });
const yieldMalformed = () => yieldEnd({ status: "error", error: YIELD_ERROR }, true);

/** The real agent records the assistant message before the session publishes it. */
async function stop({ emit }: PromptCtx, message: string | AssistantMessage): Promise<void> {
	const msg = typeof message === "string" ? assistant(message) : message;
	await emit({ type: "message_end", message: msg });
}

/** Script only prompt input and events; identity, state, persistence, tools, and run ownership stay real. */
function createScriptedSession(
	onPrompt: (ctx: PromptCtx) => void | Promise<void>,
	options: SessionOptions = {},
	onAbort?: () => void | Promise<void>,
): AgentSession {
	const { session } = sessionHarness.create({
		agentKind: "sub",
		mock: { responses: [] },
		settings: {
			"launch.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.reminders": false,
		},
		...options,
	});
	// Recovery may run, but an event script's terminal boundary cannot manufacture an unscripted answer.
	session.agent.setBeforeModelCall(() => ({ stop: true }));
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
	const dispatch = async (event: ScriptedEvent): Promise<void> => {
		if (event.type === "agent_pause") {
			for (const listener of [...listeners]) listener(event);
			return;
		}
		if (event.type === "agent_end") {
			session.agent.emitExternalEvent(event);
			await session.waitForRunEnd();
			return;
		}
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
	let promptIndex = 0;
	let cancelled = false;
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		cancelled = false;
		const messageStart = session.messages.length;
		let started = false;
		let ended = false;
		const begin = async (): Promise<void> => {
			if (started || cancelled) return;
			started = true;
			await dispatch({ type: "agent_start" });
			await dispatch({
				type: "message_end",
				message: {
					role: "user",
					content: [{ type: "text", text }],
					attribution: options?.attribution,
					timestamp: Date.now(),
				},
			});
		};
		const emit = async (event: ScriptedEvent): Promise<void> => {
			await begin();
			if (event.type === "agent_end") ended = true;
			await dispatch(event);
		};
		try {
			await onPrompt({ text, options, promptIndex: ++promptIndex, emit });
			await begin();
			return true;
		} finally {
			if (started && !ended && session.isRunActive) {
				await dispatch({ type: "agent_end", messages: session.messages.slice(messageStart) });
			}
		}
	});
	const abort = session.abort.bind(session);
	vi.spyOn(session, "abort").mockImplementation(async options => {
		cancelled = true;
		const cleanup = onAbort?.();
		await abort(options);
		await cleanup;
	});
	return session;
}

const yieldingSession = (data?: unknown) => createScriptedSession(({ emit }) => emit(yieldOk(data)));

const baseAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const baseOptions = {
	agent: baseAgent,
	task: "do work",
	description: "fixture work",
	index: 0,
	id: "subagent-1",
	settings: Settings.isolated({ "launch.enabled": false, "task.agentIdleTtlMs": 0 }),
	enableLsp: false,
	outputSchema: {},
};
/** Runs `session` as a fresh subagent; `opts` is what createAgentSession received. */
async function run(session: AgentSession | undefined, overrides: Partial<ExecutorOptions> = {}) {
	const spy = session
		? executorFixture.mockSession(session)
		: vi.spyOn(sdkModule, "createAgentSession").mockRejectedValue(new Error("Unexpected session creation"));
	const result = await runSubprocess(executorFixture.options({ ...baseOptions, ...overrides }));
	return { result, opts: spy.mock.calls[0]?.[0], calls: spy.mock.calls.length };
}
/** Drives a pooled follow-up turn for `id`, registering `session` for the duration. */
async function followUp(id: string, session?: AgentSession, extra: Partial<FollowUpTurnOptions> = {}) {
	if (session)
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			scopeId: session.getAgentScopeId(),
			status: "idle",
			session,
		});
	try {
		const { steps: _steps, ...options } = executorFixture.options({ ...baseOptions, id });
		return await runSubagentFollowUpTurn({
			...options,
			message: "batch work",
			...extra,
		});
	} finally {
		AgentRegistry.global().unregister(id);
	}
}

function systemPromptOf(opts: { systemPrompt?: unknown } | undefined, base: string[]): string[] {
	const builder = opts?.systemPrompt;
	if (typeof builder !== "function") throw new Error("Expected system prompt builder");
	return builder(base);
}

/** Observe the real ownership boundary and contract mutation, without replacing either. */
function trackPooledSession(session: AgentSession, calls: string[], tag = "") {
	const waitEntered = Promise.withResolvers<void>();
	const wait = session.waitForRunEnd.bind(session);
	vi.spyOn(session, "waitForRunEnd").mockImplementation(async () => {
		calls.push(`waitForRunEnd${tag}`);
		waitEntered.resolve();
		await wait();
	});
	const install = session.setWorkPoolYieldItems.bind(session);
	vi.spyOn(session, "setWorkPoolYieldItems").mockImplementation(async items => {
		calls.push(`setYield${tag}`);
		await install(items);
	});
	return waitEntered.promise;
}

/** A real worker whose first provider response can be held while another caller acquires it. */
function pooledSession(report: string, holdWake = false) {
	const streamEntered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let responses = 0;
	const { session } = sessionHarness.create({
		agentKind: "sub",
		settings: {
			"launch.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.reminders": false,
		},
		mock: {
			handler: async () => {
				if (holdWake && responses++ === 0) {
					streamEntered.resolve();
					await released.promise;
					return { content: ["The wake finished."] };
				}
				return { content: [report] };
			},
		},
	});
	sessionHarness.defer(() => released.resolve());
	return { session, streamEntered: streamEntered.promise, release: () => released.resolve() };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runSubprocess", () => {
	it("waits for session_start extension user messages before prompting the subagent", async () => {
		let messageInFlight = false;
		let sendStarted = false;
		const sendEntered = Promise.withResolvers<void>();
		const sendReleased = Promise.withResolvers<void>();
		const settings = Settings.isolated({
			"launch.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory(sessionHarness.dir.path());
		const extensionRunner = await sessionHarness.extensions(pi => {
			pi.on("session_start", () => {
				pi.sendUserMessage("hello", { deliverAs: "followUp" });
			});
		}, sessionManager);
		const yieldTool = new YieldTool({
			cwd: sessionHarness.dir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			outputSchema: {},
		});
		const { session, mock } = sessionHarness.create({
			agentKind: "sub",
			awaitingAssignment: true,
			sessionManager,
			extensionRunner,
			settings,
			tools: [yieldTool],
			toolRegistry: new Map([["yield", yieldTool]]),
			mock: {
				handler: context => {
					const assigned = context.messages.some(
						message =>
							message.role === "user" &&
							(typeof message.content === "string"
								? message.content.includes("do work")
								: message.content.some(block => block.type === "text" && block.text.includes("do work"))),
					);
					return assigned
						? { content: [{ type: "toolCall", name: "yield", arguments: { data: { ok: true } } }] }
						: { content: ["Hello received."] };
				},
			},
		});
		const prompt = session.prompt.bind(session);
		const promptSpy = vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			if (messageInFlight) throw new AgentBusyError();
			return prompt(text, options);
		});
		const sendUserMessage = session.sendUserMessage.bind(session);
		vi.spyOn(session, "sendUserMessage").mockImplementation(async (content, options) => {
			sendStarted = true;
			messageInFlight = true;
			sendEntered.resolve();
			try {
				await sendReleased.promise;
				await sendUserMessage(content, options);
				await session.waitForRunEnd();
			} finally {
				messageInFlight = false;
			}
		});
		sessionHarness.defer(() => sendReleased.resolve());

		const running = run(session);
		await sendEntered.promise;
		expect(promptSpy).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(0);
		expect(session.isRunActive).toBe(false);
		sendReleased.resolve();
		const { result } = await running;

		expect(sendStarted).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
	});

	it("appends the per-spawn subagent prompt after the default blocks so the static prefix stays shared", async () => {
		let userPrompt = "";
		const session = createScriptedSession(async ({ text, emit }) => {
			userPrompt = text;
			await emit(yieldOk());
		});
		const { opts } = await run(session);

		const systemPrompt = systemPromptOf(opts, ["system", "<project-context>\ncwd\n</project-context>"]);
		expect(systemPrompt.slice(0, 2)).toEqual(["system", "<project-context>\ncwd\n</project-context>"]);
		expect(systemPrompt).toHaveLength(3);
		expect(systemPrompt[2]).toContain(baseAgent.systemPrompt);
		// Subagents get their background inside the assignment, never a parent-conversation CONTEXT dump.
		expect(systemPrompt[2]).not.toMatch(/CONTEXT\n=+/);
		expect(userPrompt).not.toMatch(/CONTEXT\n=+/);
	});

	it("resets yield state after an intervening wake wins the follow-up prompt race", async () => {
		let prompts = 0;
		let wakeEmitted = false;
		const yieldTool = new YieldTool({
			cwd: sessionHarness.dir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			outputSchema: {},
		});
		const session = createScriptedSession(
			async ({ emit }) => {
				// An IRC wake owns the session when the follow-up first dispatches.
				if (++prompts === 1) throw new AgentBusyError("wake turn is running");
				await emit(yieldOk({ batch: true }));
			},
			{
				tools: [yieldTool],
				toolRegistry: new Map([["yield", yieldTool]]),
			},
		);
		const waitForIdle = session.waitForIdle.bind(session);
		vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
			// The wake's real run happens while the batch monitor is detached.
			if (!wakeEmitted) {
				wakeEmitted = true;
				const ended = Promise.withResolvers<void>();
				const unsubscribe = session.subscribe(event => {
					if (event.type === "agent_end") ended.resolve();
				});
				try {
					session.agent.emitExternalEvent({ type: "agent_start" });
					session.agent.emitExternalEvent(yieldOk({ intruder: true }));
					await yieldTool.execute("wake-section", { type: ["findings"], data: "wake section" });
					session.agent.emitExternalEvent({ type: "agent_end", messages: [...session.messages] });
					await ended.promise;
				} finally {
					unsubscribe();
				}
			}
			await waitForIdle();
		});

		const result = await followUp("subagent-race", session, { outputSchema: {} });

		expect(prompts).toBe(2);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"batch": true');
		expect(result.output).not.toContain("intruder");
		await expect(yieldTool.execute("empty-after-race", { type: "result" })).rejects.toThrow(/and there are none/);
	});

	it("waits out a running turn before installing the pooled contract", async () => {
		// Installing pooled items under the running wake would reject its in-flight calls.
		const calls: string[] = [];
		const worker = pooledSession('{"batch": true}', true);
		const wake = worker.session.prompt("an existing wake");
		await worker.streamEntered;
		expect(worker.session.isRunActive).toBe(true);
		const waitEntered = trackPooledSession(worker.session, calls);
		const following = followUp("subagent-prewait", worker.session, { outputSchema: undefined });
		await waitEntered;
		expect(calls).toEqual(["waitForRunEnd"]);
		worker.release();
		await wake;
		const result = await following;
		expect(calls.slice(0, 2)).toEqual(["waitForRunEnd", "setYield"]);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"batch": true');
	});

	it("fails the follow-up when a wake takes every real ownership boundary", async () => {
		// Three ended runs are not ownership if another wake starts before each install.
		const calls: string[] = [];
		const { session } = pooledSession("must not be prompted");
		session.agent.emitExternalEvent({ type: "agent_start" });
		const wait = session.waitForRunEnd.bind(session);
		vi.spyOn(session, "waitForRunEnd").mockImplementation(async () => {
			calls.push("waitForRunEnd");
			session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await wait();
			session.agent.emitExternalEvent({ type: "agent_start" });
		});
		const install = vi.spyOn(session, "setWorkPoolYieldItems");
		try {
			await expect(followUp("subagent-wedged", session, { outputSchema: undefined })).rejects.toThrow(
				"stayed busy through 3 ownership waits",
			);
			expect(calls).toEqual(["waitForRunEnd", "waitForRunEnd", "waitForRunEnd"]);
			expect(install).not.toHaveBeenCalled();
			expect(session.isRunActive).toBe(true);
		} finally {
			session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await wait();
		}
	});

	it("cancels ownership acquisition without installing under a permanently held run", async () => {
		const calls: string[] = [];
		const worker = pooledSession("must not be prompted", true);
		const wake = worker.session.prompt("a held wake");
		await worker.streamEntered;
		const waitEntered = trackPooledSession(worker.session, calls);
		const cancel = new AbortController();
		const following = followUp("subagent-held", worker.session, {
			outputSchema: undefined,
			signal: cancel.signal,
		});
		await waitEntered;
		cancel.abort("cancel ownership acquisition");
		try {
			await expect(following).rejects.toThrow();
			expect(calls).toEqual(["waitForRunEnd"]);
			expect(worker.session.isRunActive).toBe(true);
		} finally {
			worker.release();
			await wake;
		}
	});

	it.each([
		// The idle TTL fires during the install rebuild: drive the revived replacement, not the corpse.
		[
			"drives the reacquired session when parking replaces the worker mid-install",
			0,
			["setYield:stale", "setYield:revived"],
		],
		// An IRC delivery revives the replacement straight into a wake: wait it out before installing.
		[
			"waits out a wake running on the replacement worker before reinstalling",
			1,
			["setYield:stale", "waitForRunEnd:revived", "setYield:revived"],
		],
	])("%s", async (_name, revivedStreamingWaits, expectedCalls) => {
		const calls: string[] = [];
		const { session: stale } = pooledSession("must not be prompted");
		const worker = pooledSession('{"revived": true}', revivedStreamingWaits === 1);
		const revived = worker.session;
		trackPooledSession(stale, calls, ":stale");
		const waitEntered = trackPooledSession(revived, calls, ":revived");
		const wake = revivedStreamingWaits ? revived.prompt("replacement wake") : undefined;
		if (wake) await worker.streamEntered;
		const ensureLive = vi
			.spyOn(AgentLifecycleManager.global(), "ensureLive")
			.mockResolvedValueOnce(stale)
			.mockResolvedValue(revived);

		const following = followUp("subagent-revive", undefined, { outputSchema: undefined });
		if (wake) {
			await waitEntered;
			expect(calls).toEqual(["setYield:stale", "waitForRunEnd:revived"]);
			worker.release();
			await wake;
		}
		const result = await following;

		expect(ensureLive).toHaveBeenCalledTimes(3);
		expect(calls).toEqual(expectedCalls);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"revived": true');
	});

	it("fails fast when parking replaces the worker on every install", async () => {
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive");
		for (let i = 0; i < 4; i++) {
			ensureLive.mockResolvedValueOnce(pooledSession("must not be prompted").session);
		}
		await expect(followUp("subagent-churn", undefined)).rejects.toThrow("was replaced during every install attempt");
		expect(ensureLive).toHaveBeenCalledTimes(4);
	});

	it("returns the final message verbatim, with no yield tool or reminders, when unstructured", async () => {
		const report = "## Summary\nAuth lives in `src/auth.ts:10-40`.";
		let prompts = 0;
		const session = createScriptedSession(async ctx => {
			prompts++;
			const working = assistant("Looking at auth first.", { stopReason: "toolUse" });
			working.content.push({ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } });
			const final = assistant(report);
			await stop(ctx, working);
			await stop(ctx, final);
			await ctx.emit({ type: "agent_end", messages: [working, final] });
		});

		const { result, opts } = await run(session, {
			agent: { ...baseAgent, tools: ["read", "yield"] },
			outputSchema: undefined,
		});

		expect(opts?.requireYieldTool).toBe(false);
		expect(opts?.toolNames).toEqual(["read"]);
		expect(systemPromptOf(opts, ["system"]).at(-1)).toContain("your final message is your result");
		expect(prompts).toBe(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("returns only the text after Cursor's last server-resolved tool call", async () => {
		const report = "## Result\nThe auth lookup is complete.";
		const session = createScriptedSession(async ctx => {
			const final = assistant("Checking auth.", { api: "cursor-agent", provider: "cursor" });
			for (const name of ["edit", "read"]) {
				const call = { type: "toolCall" as const, id: name, name, arguments: {}, [kCursorExecResolved]: true };
				final.content.push(call);
			}
			final.content.push({ type: "text", text: report });
			await stop(ctx, final);
			await ctx.emit({ type: "agent_end", messages: [final] });
		});
		const { result } = await run(session, { outputSchema: undefined });
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("collects each stopped loop's output once across pauses and the run end", async () => {
		const session = createScriptedSession(async ctx => {
			if (ctx.promptIndex > 1) return;
			let lastLoopMessage: AssistantMessage | undefined;
			for (const [text, yielded] of [
				["First.", false],
				["Second.", true],
			] as const) {
				const msg = assistant(text);
				lastLoopMessage = msg;
				await ctx.emit({ type: "agent_start" });
				await stop(ctx, msg);
				await ctx.emit({ type: "agent_pause", messages: [msg], yielded, awaiting: yielded });
			}
			// Nothing woke the paused run: it ends with the paused loop's messages again.
			if (!lastLoopMessage) throw new Error("fixture emitted no stopped loop");
			await ctx.emit({ type: "agent_end", messages: [lastLoopMessage] });
		});
		const { result } = await run(session, { outputSchema: {} });
		// Accumulated loop output is only the fallback of a yield-bound run, under the missing-yield warning.
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_MISSING_YIELD);
		expect(result.output).toBe(`${SUBAGENT_WARNING_MISSING_YIELD}\n\nFirst.Second.`);
	});

	it.each([
		["prose follows a locally runnable tool call in the stop turn", true],
		["the run ends without a final message", false],
	])("fails an unstructured run when %s", async (_name, withToolCall) => {
		let prompts = 0;
		const session = createScriptedSession(async ctx => {
			prompts++;
			const msg = assistant("");
			if (withToolCall) {
				msg.content.push(
					{ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } },
					{ type: "text", text: "The auth lookup is complete." },
				);
			}
			await stop(ctx, msg);
			await ctx.emit({ type: "agent_end", messages: [msg] });
		});
		const { result } = await run(session, { outputSchema: undefined });
		expect(prompts).toBe(1);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	it.each([
		["sends a reminder when the subagent stops without yield", undefined, yieldOk({ done: true }), '"done": true'],
		[
			"retries when the yield tool errors before succeeding",
			yieldEnd({ status: "error", error: "Output does not match schema" }, true),
			yieldOk(),
			'"ok": true',
		],
		[
			"keeps the null-data warning when yield succeeds without data",
			undefined,
			yieldEnd({ status: "success" }),
			"SYSTEM WARNING: Subagent called yield with null data.",
		],
	])("%s", async (_name, firstYield, secondYield, expected) => {
		const attributions: Array<PromptOptions["attribution"]> = [];
		const session = createScriptedSession(async ctx => {
			attributions.push(ctx.options?.attribution);
			if (ctx.promptIndex > 1) return ctx.emit(secondYield);
			await stop(ctx, "did some work");
			if (firstYield) await ctx.emit(firstYield);
		});
		const { result } = await run(session, { outputSchema: {} });
		expect(attributions).toEqual(["agent", "agent"]);
		expect(result.output).toContain(expected);
		expect(result.output.includes("SYSTEM WARNING")).toBe(expected.startsWith("SYSTEM WARNING"));
	});

	it.each([
		["fails instead of waiting forever when yield submit errors repeat", undefined, false],
		["ignores malformed yield siblings after a valid yield", yieldOk(), true],
		[
			"fails when malformed yields repeat after an incremental yield section",
			yieldEnd({ status: "success", data: { note: "partial" }, type: ["section"] }),
			false,
		],
	])("%s", async (_name, leading, validYield) => {
		const released = Promise.withResolvers<void>();
		let aborts = 0;
		const abort = async () => {
			aborts++;
			released.resolve();
		};
		const session = createScriptedSession(
			async ctx => {
				if (leading) await ctx.emit(leading);
				for (let attempt = 1; attempt <= 6; attempt++) {
					await stop(ctx, `malformed yield attempt ${attempt}`);
					await ctx.emit(yieldMalformed());
				}
				await released.promise;
			},
			{},
			abort,
		);
		const { result } = await run(session);

		expect(result.aborted).toBe(false);
		expect(aborts).toBe(1);
		if (validYield) {
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"ok": true');
			expect(result.stderr).toBe("");
			expect(result.error).toBeUndefined();
		} else {
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("Subagent submitted invalid yield results 6 times");
			expect(result.stderr).toContain("stopping to avoid an infinite submit loop");
			expect(result.stderr).toContain(YIELD_ERROR);
			expect(result.error).toBe(result.stderr);
		}
	});

	it("waits for yield-triggered abort cleanup before resolving the subagent", async () => {
		const promptCleanup = Promise.withResolvers<void>();
		const abortCleanup = Promise.withResolvers<void>();
		const validYieldEmitted = Promise.withResolvers<void>();
		let aborts = 0;
		const abort = async () => {
			aborts++;
			promptCleanup.resolve();
			await abortCleanup.promise;
		};
		const session = createScriptedSession(
			async ctx => {
				if (ctx.promptIndex === 1) {
					await stop(ctx, "malformed yield attempt");
					return ctx.emit(yieldMalformed());
				}
				await ctx.emit(yieldOk());
				validYieldEmitted.resolve();
				await promptCleanup.promise;
			},
			{},
			abort,
		);
		sessionHarness.defer(() => {
			promptCleanup.resolve();
			abortCleanup.resolve();
		});
		let settled = false;
		const resultPromise = run(session, { outputSchema: {} }).finally(() => {
			settled = true;
		});

		await validYieldEmitted.promise;
		// Real-clock integration: fake timers cannot drain the executor's filesystem finalization behind this cleanup gate.
		await Bun.sleep(20);
		expect(aborts).toBe(1);
		expect(settled).toBe(false);

		abortCleanup.resolve();
		const { result } = await resultPromise;
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"ok": true');
	});

	it.each([
		// A real run failure is not masked by a successful yield.
		[{ rawOutput: "partial output", stderr: "Provider returned error finish_reason", doneAborted: false }, 1],
		// A valid yield clears internal termination without stderr.
		[{ rawOutput: "", stderr: "", doneAborted: true }, 0],
	])("finalizes yield over run status %o", (input, exitCode) => {
		const result = finalizeSubprocessOutput({
			...input,
			exitCode: 1,
			signalAborted: false,
			yieldItems: [{ status: "success", data: { ok: true } }],
			outputSchema: {},
		});
		expect(result.exitCode).toBe(exitCode);
		expect(result.stderr).toBe(input.stderr);
		expect(result.rawOutput).toContain('"ok": true');
	});

	it("uses provided thinking level when model override has no explicit suffix", async () => {
		const registry = sessionHarness.registry;
		vi.spyOn(registry, "getAvailable").mockReturnValue([bundledModel("openai", "gpt-4o")]);
		const { opts } = await run(yieldingSession(), {
			modelOverride: "openai/gpt-4o",
			thinkingLevel: Effort.High,
			modelRegistry: registry,
		});
		expect(opts?.thinkingLevel).toBe(Effort.High);
	});

	it("fails after 3 reminders when yield is never called for a structured task", async () => {
		let prompts = 0;
		const texts: string[] = [];
		const session = createScriptedSession(async ctx => {
			prompts++;
			texts.push(ctx.text);
			await stop(ctx, "still no yield");
		});
		const { result } = await run(session, {
			outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		});
		expect(prompts).toBe(4);
		expect(result).toMatchObject({ exitCode: 1, aborted: false, stderr: SUBAGENT_WARNING_MISSING_YIELD });
		expect(result.abortReason).toBeUndefined();
		for (const reminder of [texts[1], texts[2]]) {
			expect(reminder).toContain("**Resume work**");
			expect(reminder).not.toMatch(/last reminder/i);
		}
		expect(texts[3]).toMatch(/last reminder/i);
		expect(texts[3]).not.toContain("**Resume work**");
	});

	it("asks a workpool worker for keyed items, never the unkeyed whole-result yield", async () => {
		const texts: string[] = [];
		const session = createScriptedSession(ctx => {
			texts.push(ctx.text);
			return stop(ctx, "still no yield");
		});
		vi.spyOn(session, "getWorkPoolYieldItems").mockReturnValue([{ id: "batch#1", index: 1 }]);
		await run(session, { outputSchema: { type: "object" } });
		for (const reminder of texts.slice(1)) {
			expect(reminder).toContain("numbered `key`");
			expect(reminder).not.toContain("**Yield the result**");
			expect(reminder).not.toContain("**Yield success**");
			expect(reminder).not.toContain("incremental section");
		}
		expect(texts[1]).toContain("**Yield an item**");
		expect(texts[3]).toMatch(/last reminder/i);
		expect(texts[3]).toMatch(/only one more `yield`/i);
		expect(texts[3]).not.toContain("every remaining");
		expect(texts[3]).not.toContain("per item not yet submitted");
	});

	it("surfaces abort reason when yield reports aborted status", async () => {
		const session = createScriptedSession(async ctx => {
			if (ctx.promptIndex === 1) await stop(ctx, "cannot proceed");
			await ctx.emit(yieldEnd({ status: "aborted", error: "blocked by permissions" }));
		});
		const { result } = await run(session);
		expect(result).toMatchObject({ aborted: true, abortReason: "blocked by permissions" });
	});

	it("marks pre-aborted subprocess with a concrete reason", async () => {
		const { result } = await run(undefined, { signal: AbortSignal.abort("caller cancelled task") });
		const reason = "Cancelled before start";
		expect(result).toMatchObject({ aborted: true, abortReason: reason, stderr: reason });
	});

	it.each([
		// A failed turn is attributed with its resolved provider and model.
		[
			"error",
			"Connect error invalid_argument: Error",
			{ aborted: false, error: "[openai/mock] Connect error invalid_argument: Error" },
		],
		// An internal turn abort (no caller signal or runtime limit) reports the assistant's errorMessage, not
		// "Cancelled by caller": the eval agent() bridge re-raises it, so a generic reason surfaces opaquely.
		["aborted", "Request was aborted", { aborted: true, abortReason: "Request was aborted", stderr: "" }],
	] as const)("surfaces a %s assistant turn's errorMessage", async (stopReason, errorMessage, expected) => {
		const session = createScriptedSession(ctx => stop(ctx, assistant("", { stopReason, errorMessage })));
		const { result } = await run(session);
		expect(result).toMatchObject({ exitCode: 1, ...expected });
		expect(result.stderr).toBe("error" in expected ? expected.error : "");
		if (expected.aborted) expect(result.error).toBeUndefined();
	});

	it("reuses the parent registry and its authStorage without refreshing; forwards no absent telemetry", async () => {
		const registry = sessionHarness.registry;
		const authStorage = registry.authStorage;
		const refreshSpy = vi.spyOn(registry, "refresh");
		const { opts, calls } = await run(yieldingSession(), { modelRegistry: registry });
		expect(refreshSpy).not.toHaveBeenCalled();
		expect(calls).toBe(1);
		expect(opts?.authStorage).toBe(authStorage);
		expect(opts?.telemetry).toBeUndefined();
	});

	it("rejects when options.authStorage and options.modelRegistry.authStorage are different instances", async () => {
		// Mismatch fails via runSubprocess's standard catch path (exitCode=1 + stderr), not a thrown promise.
		const authStorage = createInMemoryAuthStorage();
		sessionHarness.defer(() => authStorage.close());
		const { result, calls } = await run(undefined, {
			authStorage,
			modelRegistry: sessionHarness.registry,
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/options\.authStorage.*modelRegistry\.authStorage/);
		expect(calls).toBe(0);
	});

	it("logs reminder-loop aborts at debug, not error (issue #1623)", async () => {
		// ^C or compaction aborts while the reminder loop awaits session.prompt; the resulting
		// ToolAbortError used to surface as logger.error.
		const abortController = new AbortController();
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const session = createScriptedSession(async ctx => {
			if (ctx.promptIndex === 1) await stop(ctx, "no yield yet");
			else abortController.abort();
		});

		const { result } = await run(session, { signal: abortController.signal, outputSchema: {} });

		expect(result.aborted).toBe(true);
		expect(errorSpy).not.toHaveBeenCalledWith("Subagent prompt failed", expect.anything());
		expect(debugSpy).toHaveBeenCalledWith("Subagent prompt aborted");
	});

	it("derives subagent telemetry from parent: keeps tracer/hooks, swaps agent identity, clears conversationId", async () => {
		const parentTelemetry: AgentTelemetryConfig = {
			tracer: { startSpan: () => undefined } as unknown as Tracer,
			captureMessageContent: true,
			attributes: { "deployment.id": "prod" },
			agent: { id: "0-Main", name: "main", description: "primary agent" },
			conversationId: "parent-conversation",
			onSpanStart: () => {},
			onSpanEnd: () => {},
			costEstimator: () => undefined,
		};

		const { opts } = await run(yieldingSession(), { id: "subagent-telemetry-derive", parentTelemetry });

		// Child loop falls back to its own session id for gen_ai.conversation.id.
		expect(opts?.telemetry).toEqual({
			...parentTelemetry,
			agent: { id: "subagent-telemetry-derive", name: baseAgent.name, description: baseAgent.description },
			conversationId: undefined,
		});
		expect(opts?.telemetry?.tracer).toBe(parentTelemetry.tracer);
	});
});
