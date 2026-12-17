import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { planSteeredRequest } from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import {
	type OpenAICodexResponsesOptions,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type {
	FetchImpl,
	LiveSteerClaim,
	LiveSteering,
	Message,
	Model,
	ProviderSessionState,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { createCodexModel, withEnv } from "./helpers";
import {
	CHATGPT_BACKEND,
	captureFetch,
	createCodexTestToken,
	DEFAULT_USAGE,
	installCodexTestHooks,
	installScriptedWebSocket,
	type MockWebSocket,
	sseResponse,
	toSse,
} from "./helpers/tai5";

const activeStates = new Set<Map<string, ProviderSessionState>>();
afterEach(() => {
	for (const state of activeStates) for (const provider of state.values()) provider.close();
	activeStates.clear();
});
installCodexTestHooks();
/** Fresh per test: a refused lane is remembered process-wide, keyed by account. */
let accountId: string;
beforeEach(() => {
	accountId = crypto.randomUUID();
});

type Frame = Record<string, unknown>;
type State = Map<string, ProviderSessionState>;

const SYSTEM = ["You are a helpful assistant."];
const MODEL = createCodexModel("gpt-6-sol", {
	baseUrl: CHATGPT_BACKEND,
	preferWebsockets: true,
	compat: { supportsSteering: true },
});
const CALL = { type: "function_call", id: "fc_1", call_id: "call_1", name: "status", arguments: "{}" };
const ACCEPTED = { type: "response.steer.accepted", steer: { id: "steer_1", previous_response_id: "resp_1" } };
const CALL_ADDED = { type: "response.output_item.added", output_index: 0, item: { ...CALL, arguments: "" } };
const CALL_DONE = { type: "response.output_item.done", output_index: 0, item: { ...CALL, status: "completed" } };
const STEER_PENDING = {
	type: "response.steer.pending",
	steer: ACCEPTED.steer,
	reason: "waiting_for_required_input",
	required_input: [{ type: "function_call_output", call_id: "call_1", name: "status" }],
};
const DESIGN_DONE = [
	expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: "design done" }),
];
const noSse: FetchImpl = async () => {
	throw new Error("SSE fallback should not run");
};

let sent: Frame[] = [];
let sockets: MockWebSocket[] = [];
const creates = () => sent.filter(frame => frame.type === "response.create");
const steers = () => sent.filter(frame => frame.type === "response.steer");

/** Scripted Responses WebSocket: `onFrame` answers each client frame. */
function installSocket(onFrame: (frame: Frame, socket: MockWebSocket) => void): void {
	({ requests: sent, sockets } = installScriptedWebSocket((socket, frame) => onFrame(frame, socket)));
}

/** Deliver server frames asynchronously, in order. */
function emit(socket: MockWebSocket, ...frames: Frame[]): void {
	queueMicrotask(() => {
		for (const frame of frames) socket.sendJson(frame);
	});
}

const user = (content: string): UserMessage => ({ role: "user", content, timestamp: Date.now() });
const steerInput = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const created = (id: string): Frame => ({ type: "response.created", response: { id } });
const completed = (id: string): Frame => ({
	type: "response.completed",
	response: { id, status: "completed", usage: DEFAULT_USAGE },
});

function messageFrames(itemId: string, text: string): Frame[] {
	const item = { type: "message", id: itemId, role: "assistant", content: [{ type: "output_text", text }] };
	return [
		{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: itemId, delta: text },
		{ type: "response.output_item.done", item: { ...item, status: "completed" } },
	];
}

const answer = (id: string, text: string) => [created(id), ...messageFrames(`msg_${id}`, text), completed(id)];
/** Answers the current create with `resp_<n>`; `open` leaves the response without its terminal event. */
function answerNext(socket: MockWebSocket, text: string, open = false): void {
	const id = `resp_${creates().length}`;
	emit(socket, ...(open ? [created(id), ...messageFrames(`msg_${id}`, text)] : answer(id, text)));
}

/** A source holding one steering message; records how the provider settled it. */
function oneShotSteering(text: string): { source: LiveSteering; settled: () => "accepted" | "rejected" | undefined } {
	let claimed = false;
	let outcome: "accepted" | "rejected" | undefined;
	const settle = (value: "accepted" | "rejected") => () => {
		outcome = value;
	};
	const idle = (signal: AbortSignal) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
		return promise;
	};
	const source: LiveSteering = {
		wait: async signal => (claimed ? idle(signal) : undefined),
		claim: async (): Promise<LiveSteerClaim | undefined> => {
			if (claimed) return undefined;
			claimed = true;
			return { messages: [user(text)], accept: settle("accepted"), reject: settle("rejected") };
		},
	};
	return { source, settled: () => outcome };
}

/** Request defaults shared by scripted and real native protocol fixtures. */
function options(state: State, liveSteering?: LiveSteering): OpenAICodexResponsesOptions {
	activeStates.add(state);
	return {
		apiKey: createCodexTestToken(accountId),
		sessionId: "ws-steer-session",
		providerSessionState: state,
		fetch: noSse,
		...(liveSteering ? { liveSteering } : {}),
	};
}

function stream(state: State, messages: Message[], extra?: OpenAICodexResponsesOptions, model = MODEL) {
	return streamOpenAICodexResponses(
		model,
		{ systemPrompt: SYSTEM, messages },
		{
			...options(state),
			...extra,
		},
	);
}

const turn = (state: State, messages: Message[], extra?: OpenAICodexResponsesOptions) =>
	stream(state, messages, extra).result();

function expectCreate(index: number, previous: string | undefined, input: unknown[]): void {
	expect(creates()[index]?.previous_response_id).toBe(previous);
	expect(creates()[index]?.input).toEqual(input);
}

/** The native turn lane refuses a stateful frame: it drops the response and closes the socket. */
function refuseOnNativeLane(socket: MockWebSocket): void {
	emit(socket, {
		type: "error",
		error: {
			type: "invalid_request_error",
			code: "unsupported_native_inflight_message",
			message: "The experimental native turn lane cannot accept stateful WebSocket messages.",
		},
	});
	queueMicrotask(() => {
		socket.readyState = 3;
		socket.onclose?.(new CloseEvent("close", { code: 1000 }));
	});
}

/** Streams one turn; scripted responses stay open until their text reaches the consumer, so a pending steer goes out first. */
async function heldTurn(state: State, messages: Message[], extra?: OpenAICodexResponsesOptions, model = MODEL) {
	const events = stream(state, messages, extra, model);
	for await (const event of events) {
		if (event.type === "text_delta") emit(sockets.at(-1)!, completed(`resp_${creates().length}`));
	}
	return events.result();
}

/** The server-side turn lane a session runs on. */
type Lane = { model: Model<"openai-codex-responses">; apiKey: string; responsesLite?: boolean };

const lane = (): Lane => ({ model: MODEL, apiKey: createCodexTestToken(accountId) });

/** Runs one turn in a new provider session on `lane` with a steer pending; reports how the steer settled. */
async function steerNewSession({ model, apiKey, responsesLite }: Lane) {
	const steering = oneShotSteering("follow-up");
	const extra = { liveSteering: steering.source, apiKey, responsesLite, sessionId: crypto.randomUUID() };
	const message = await heldTurn(new Map(), [user("Hello")], extra, model);
	return { message, steer: steering.settled() };
}

/** A lane whose native turn lane refuses every steer; responses stream "Hi" and stay open. */
function installRefusingLane(): void {
	installSocket((frame, socket) => {
		if (frame.type === "response.steer") refuseOnNativeLane(socket);
		else if (frame.type === "response.create") answerNext(socket, "Hi", true);
	});
}

/** The first create streams `first`; steers go to `onSteer`; later creates go to `rest`. */
function installScript(
	first: Frame[],
	onSteer: (socket: MockWebSocket, frame: Frame) => void,
	rest: (socket: MockWebSocket) => void = () => {},
): void {
	installSocket((frame, socket) => {
		if (frame.type === "response.steer") onSteer(socket, frame);
		else if (creates().length === 1) emit(socket, ...first);
		else rest(socket);
	});
}

/** Runs a first turn on a fresh session with `steerText` pending. */
async function steeredTurn(prompt: string, steerText: string) {
	const state: State = new Map();
	const steering = oneShotSteering(steerText);
	const hello = user(prompt);
	const first = await turn(state, [hello], { liveSteering: steering.source });
	return { state, hello, first, settled: steering.settled() };
}

/** Exercise the production WebSocket against a real loopback protocol peer. */
async function withProtocolSocket(
	onFrame: (frame: Frame, send: (...frames: Frame[]) => void, close: () => void) => void,
	run: (baseUrl: string, sent: Frame[], connections: () => number) => Promise<void>,
): Promise<void> {
	await withEnv({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }, async () => {
		__resetProxyCache();
		const sent: Frame[] = [];
		let connections = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				if (server.upgrade(request)) return;
				return new Response("Expected WebSocket upgrade", { status: 400 });
			},
			websocket: {
				open() {
					connections++;
				},
				message(socket, data) {
					const frame = JSON.parse(String(data)) as Frame;
					sent.push(frame);
					onFrame(
						frame,
						(...frames) => {
							for (const event of frames) socket.send(JSON.stringify(event));
						},
						() => socket.close(1000),
					);
				},
			},
		});
		try {
			await run(`${server.url.origin}/backend-api`, sent, () => connections);
		} finally {
			await server.stop(true);
			__resetProxyCache();
		}
	});
}

describe("codex live steering", () => {
	it("steers the streaming response and reads the server's automatic continuation without sending a request", async () => {
		// Stream part of an answer, then wait for the steer.
		installScript([created("resp_1"), ...messageFrames("msg_1", "Plan")], socket =>
			emit(
				socket,
				ACCEPTED,
				{
					type: "response.incomplete",
					response: {
						id: "resp_1",
						status: "incomplete",
						incomplete_details: { reason: "steered" },
						usage: DEFAULT_USAGE,
					},
				},
				// The successor the server creates on its own from the queued input.
				...answer("resp_2", "Tabs it is"),
			),
		);
		const { state, hello, first, settled } = await steeredTurn("Draft a plan", "use tabs");
		expect(settled).toBe("accepted");
		expect(first.stopReason).toBe("stop");
		expect(steers()).toEqual([
			{ type: "response.steer", previous_response_id: "resp_1", input: [steerInput("use tabs")] },
		]);

		const second = await turn(state, [hello, first, user("use tabs")]);
		expect(second.responseId).toBe("resp_2");
		expect(second.content).toEqual([expect.objectContaining({ type: "text", text: "Tabs it is" })]);
		expect(creates()).toHaveLength(1);
		expect(sockets).toHaveLength(1);
	});

	it("returns pending tool output to the request that wins the socket; an overlapping one falls back to SSE", async () => {
		const winnerSent = Promise.withResolvers<void>();
		let finishWinner = () => {};
		// The first turn opens a tool call; the steer is accepted but waits for that tool's output.
		installScript(
			[created("resp_1"), CALL_ADDED],
			socket => emit(socket, ACCEPTED, CALL_DONE, completed("resp_1"), STEER_PENDING),
			socket => {
				// Hold the terminal event so the winner still owns the socket when the stalled request tries to send.
				emit(socket, created("resp_2"), ...messageFrames("msg_2", "Scoped down"));
				finishWinner = () => emit(socket, completed("resp_2"));
				winnerSent.resolve();
			},
		);
		const { state, hello, first, settled } = await steeredTurn("Plan the project", "keep it small");
		expect(settled).toBe("accepted");
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find(block => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("expected a tool call");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "design done" }],
			isError: false,
			timestamp: Date.now(),
		};
		const messages = [hello, first, result, user("keep it small")];

		// The first request stalls in an async `onPayload` after it has looked at the
		// steering; the second one claims the socket in the meantime.
		const payloadReached = Promise.withResolvers<void>();
		const releasePayload = Promise.withResolvers<void>();
		let held = false;
		const sse = captureFetch(() => sseResponse(toSse(answer("resp_sse", "Over SSE"))));
		const loser = turn(state, messages, {
			fetch: sse,
			onPayload: async () => {
				if (held) return undefined;
				held = true;
				payloadReached.resolve();
				await releasePayload.promise;
				return undefined;
			},
		});
		await payloadReached.promise;
		const winner = turn(state, messages);
		await winnerSent.promise;
		releasePayload.resolve();
		const loserResult = await loser;
		finishWinner();
		const winnerResult = await winner;

		// The socket owner sends only the tool output the server is waiting for, not the queued steer.
		expect(winnerResult.content).toEqual([expect.objectContaining({ type: "text", text: "Scoped down" })]);
		expect(creates()).toHaveLength(2);
		expectCreate(1, "resp_1", DESIGN_DONE);
		// The request that lost the socket went over SSE instead.
		expect(loserResult.content).toEqual([expect.objectContaining({ type: "text", text: "Over SSE" })]);
		expect(sse.requests).toHaveLength(1);
		expect(sockets).toHaveLength(1);
	});

	it("hands rejected steering back and sends it as ordinary input next time", async () => {
		installScript(
			[created("resp_1"), ...messageFrames("msg_1", "Hi")],
			(socket, frame) =>
				emit(
					socket,
					{
						type: "response.steer.failed",
						steer: { previous_response_id: "resp_1", input: frame.input },
						error: { type: "invalid_request_error", code: "response_already_completed", message: "done" },
					},
					completed("resp_1"),
				),
			socket => emit(socket, ...answer("resp_2", "Sure")),
		);
		const { state, hello, first, settled } = await steeredTurn("Hello", "one more thing");
		expect(settled).toBe("rejected");
		await turn(state, [hello, first, user("one more thing")]);
		expectCreate(1, "resp_1", [steerInput("one more thing")]);
	});

	it("replays without steering when the native turn lane rejects it", async () => {
		installScript([created("resp_1")], refuseOnNativeLane, socket => answerNext(socket, "Hi"));
		const { state, hello, first, settled } = await steeredTurn("Hello", "one more thing");
		expect(first.stopReason).toBe("stop");
		expect(first.content).toEqual([expect.objectContaining({ type: "text", text: "Hi" })]);
		expect(settled).toBe("rejected");

		// The session stops steering: a later response is not steered again.
		const next = oneShotSteering("and another");
		await turn(state, [hello, first, user("one more thing")], { liveSteering: next.source });
		expect(next.settled()).toBeUndefined();
		expect(steers()).toHaveLength(1);
		expect(creates()).toHaveLength(3);
	});

	it.each<[string, () => Lane, (refused: Lane) => Lane]>([
		["same lane: queues the steer", lane, l => l],
		["endpoint", lane, l => ({ ...l, model: { ...l.model, baseUrl: "https://other.example/backend-api" } })],
		["wire model", lane, l => ({ ...l, model: { ...l.model, requestModelId: "gpt-6.1-sol" } })],
		["account", lane, l => ({ ...l, apiKey: createCodexTestToken(crypto.randomUUID()) })],
		[
			"credential without an account id",
			() => ({ ...lane(), apiKey: crypto.randomUUID() }),
			l => ({ ...l, apiKey: crypto.randomUUID() }),
		],
		["Responses Lite", lane, l => ({ ...l, responsesLite: true })],
		[
			"expired refusal",
			lane,
			l => {
				vi.spyOn(performance, "now").mockReturnValue(performance.now() + 4 * 60 * 60 * 1000 + 1);
				return l;
			},
		],
	])("steers a new session after a lane refusal unless the refusal applies (%s)", async (label, first, next) => {
		installRefusingLane();
		const refused = first();
		expect((await steerNewSession(refused)).steer).toBe("rejected");
		const second = await steerNewSession(next(refused));
		const queued = label.startsWith("same lane");
		expect(second.steer).toBe(queued ? undefined : "rejected");
		if (queued) expect(second.message.stopReason).toBe("stop");
		expect(steers()).toHaveLength(queued ? 1 : 2);
	});

	it("keeps steering new sessions when the native lane refused a chained create, not a steer", async () => {
		installSocket((frame, socket) => {
			if (frame.type === "response.steer") {
				return emit(socket, {
					type: "response.steer.accepted",
					steer: { id: "steer_1", previous_response_id: `resp_${creates().length}` },
				});
			}
			if (frame.type !== "response.create") return;
			if (frame.previous_response_id) return refuseOnNativeLane(socket);
			answerNext(socket, "Hi", true);
		});
		const state: State = new Map();
		const hello = user("Hello");
		const first = await heldTurn(state, [hello]);
		await heldTurn(state, [hello, first, user("Continue")]);
		expect(creates().map(create => create.previous_response_id)).toEqual([undefined, "resp_1", undefined]);

		expect((await steerNewSession(lane())).steer).toBe("accepted");
	});

	it("leaves a native-lane rejection after streamed reasoning to the agent retry, which no longer steers", async () => {
		// Reasoning streams before the steer goes out.
		const reasoning = { item_id: "rs_1", summary_index: 0 };
		installScript(
			[
				created("resp_1"),
				{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_1", summary: [] } },
				{ type: "response.reasoning_summary_part.added", ...reasoning, part: { type: "summary_text", text: "" } },
				{ type: "response.reasoning_summary_text.delta", ...reasoning, delta: "Planning" },
			],
			refuseOnNativeLane,
			socket => answerNext(socket, "Done"),
		);
		const { state, hello, first, settled } = await steeredTurn("Hello", "one more thing");
		// Replaying here would re-emit the streamed reasoning, so the provider
		// surfaces a retryable rejection for the agent's same-model retry.
		expect(first.stopReason).toBe("error");
		expect(first.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "Planning" })]);
		expect(AIError.isCodexSteerRejection(first)).toBe(true);
		expect(AIError.retriable(AIError.classifyMessage(first))).toBe(true);
		expect(settled).toBe("rejected");
		expect(creates()).toHaveLength(1);

		// That retry drops the failed turn and carries the handed-back steer as
		// ordinary input on a fresh chain; the session no longer steers.
		const next = oneShotSteering("and another");
		const retry = await turn(state, [hello, user("one more thing")], { liveSteering: next.source });
		expect(retry.stopReason).toBe("stop");
		expect(next.settled()).toBeUndefined();
		expect(steers()).toHaveLength(1);
		expectCreate(1, undefined, [
			expect.objectContaining({
				role: "developer",
				internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
			}),
			steerInput("Hello"),
			steerInput("one more thing"),
		]);
	});
});

describe("codex native steering protocol", () => {
	const nativeModel = createCodexModel("gpt-6-sol", { baseUrl: CHATGPT_BACKEND, preferWebsockets: true });

	it("skips a superseded request before dispatch without masking a run abort", async () => {
		installSocket((_frame, socket) => emit(socket, ...answer("unexpected", "stale")));
		const userSteeringSignal = AbortSignal.abort();
		const paused = await stream(new Map(), [user("start")], { userSteeringSignal }, nativeModel).result();
		expect(paused.stopDetails).toMatchObject({ type: "pause_turn", category: "user_steering" });
		const cancelled = await stream(
			new Map(),
			[user("start")],
			{ userSteeringSignal, signal: AbortSignal.abort() },
			nativeModel,
		).result();
		expect(cancelled.stopReason).toBe("aborted");
		expect(sent).toEqual([]);
	});

	it.each([false, true])("resumes independently when native interruption is unavailable (Lite: %s)", async lite => {
		const state: State = new Map();
		const steer = new AbortController();
		const initial = user("start");
		installSocket((frame, socket) => {
			if (frame.type === "response.interrupt") {
				emit(socket, { type: "response.interrupt.failed", response_id: "first" });
			} else if (creates().length === 1) {
				emit(socket, created("first"), CALL_ADDED);
			} else {
				emit(socket, ...answer("next", "Corrected"));
			}
		});
		const first = stream(state, [initial], { responsesLite: lite, userSteeringSignal: steer.signal }, nativeModel);
		for await (const event of first) {
			if (event.type === "toolcall_start") steer.abort();
		}
		const result = await first.result();
		expect(result.stopDetails).toMatchObject({ type: "pause_turn", category: "user_steering" });
		expect(result.content).toEqual([]);
		expect(sent.map(frame => frame.type)).toEqual(
			lite ? ["response.create", "response.interrupt"] : ["response.create"],
		);
		const next = await stream(
			state,
			[initial, result, user("change course")],
			{ responsesLite: lite },
			nativeModel,
		).result();
		expect(next.responseId).toBe("next");
		expect(creates()[1]).not.toHaveProperty("previous_response_id");
		expect(creates()[1]?.input).toEqual(expect.arrayContaining([steerInput("start"), steerInput("change course")]));
	});

	it("leaves a custom Codex endpoint in control of its own response", async () => {
		const steer = new AbortController();
		installSocket((_frame, socket) => emit(socket, created("first"), ...messageFrames("msg_1", "Original")));
		const first = stream(
			new Map(),
			[user("start")],
			{ responsesLite: true, userSteeringSignal: steer.signal },
			{ ...nativeModel, baseUrl: "https://example.test/backend-api" },
		);
		for await (const event of first) {
			if (event.type === "text_delta") {
				steer.abort();
				emit(sockets[0]!, completed("first"));
			}
		}
		expect((await first.result()).responseId).toBe("first");
		expect(sent.map(frame => frame.type)).toEqual(["response.create"]);
	});

	it("interrupts a Lite response, discards the unfinished tool, and chains the correction on the same socket", async () => {
		const state: State = new Map();
		const steer = new AbortController();
		const initial = user("start");
		installSocket((frame, socket) => {
			if (frame.type === "response.interrupt") {
				emit(
					socket,
					{ type: "response.interrupt.accepted", response_id: "first" },
					{ type: "response.output_item.interrupted", response_id: "first", item_id: CALL.id },
					{
						type: "response.incomplete",
						response: {
							id: "first",
							status: "incomplete",
							incomplete_details: { reason: "interrupted" },
							usage: DEFAULT_USAGE,
						},
					},
				);
			} else if (creates().length === 1) {
				emit(socket, created("first"), ...messageFrames("msg_1", "Progress"), CALL_ADDED);
			} else {
				emit(socket, ...answer("next", "Corrected"));
			}
		});
		const first = stream(state, [initial], { responsesLite: true, userSteeringSignal: steer.signal }, nativeModel);
		for await (const event of first) {
			if (event.type === "toolcall_start") {
				steer.abort();
				// Let a client without interruption finish too, so a regression fails without a timeout.
				if (sent.length === 1) emit(sockets[0]!, CALL_DONE, completed("first"));
			}
		}
		const result = await first.result();
		expect(sent[1]).toEqual({ type: "response.interrupt", response_id: "first", mode: "discard_partial_items" });
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "Progress" })]);
		expect(result.usage.totalTokens).toBe(DEFAULT_USAGE.total_tokens);
		const next = await stream(
			state,
			[initial, result, user("change course")],
			{ responsesLite: true },
			nativeModel,
		).result();
		expect(next.responseId).toBe("next");
		expect(sockets).toHaveLength(1);
		expect(creates()[1]).toMatchObject({ previous_response_id: "first", input: [steerInput("change course")] });
	});

	it("defers native-lane steering without interrupting the answer or duplicating queued input", async () => {
		const model = createCodexModel("gpt-6-sol", { baseUrl: CHATGPT_BACKEND, preferWebsockets: true });
		const state = new Map<string, ProviderSessionState>();
		const steering = oneShotSteering("correct course");
		const user: UserMessage = { role: "user", content: "Start work", timestamp: 1000 };
		let createCount = 0;
		installSocket((frame, socket) => {
			if (frame.type === "response.steer") {
				emit(socket, {
					type: "error",
					error: {
						code: "unsupported_native_inflight_message",
						message: "The experimental native turn lane cannot accept stateful WebSocket messages.",
					},
				});
				queueMicrotask(() => {
					socket.readyState = 3;
					socket.onclose?.(new CloseEvent("close", { code: 1000 }));
				});
				return;
			}
			createCount++;
			const responseId = `resp_${createCount}`;
			emit(
				socket,
				{ type: "response.created", response: { id: responseId } },
				...messageFrames(`msg_${createCount}`, createCount === 1 ? "Original answer" : "Correction applied"),
			);
			if (createCount > 1) {
				emit(socket, {
					type: "response.completed",
					response: { id: responseId, status: "completed", usage: DEFAULT_USAGE },
				});
			}
		});

		try {
			const firstStream = streamOpenAICodexResponses(
				model,
				{ systemPrompt: SYSTEM, messages: [user] },
				options(state, steering.source),
			);
			const deltas: string[] = [];
			for await (const event of firstStream) {
				if (event.type !== "text_delta") continue;
				deltas.push(event.delta);
				emit(sockets[0]!, {
					type: "response.completed",
					response: { id: "resp_1", status: "completed", usage: DEFAULT_USAGE },
				});
			}
			const first = await firstStream.result();
			expect(first.stopReason).toBe("stop");
			expect(first.responseId).toBe("resp_1");
			expect(deltas).toEqual(["Original answer"]);
			expect(steering.settled()).toBeUndefined();
			expect(steers()).toEqual([]);

			const correction: UserMessage = { role: "user", content: "correct course", timestamp: 1001 };
			const second = await streamOpenAICodexResponses(
				model,
				{ systemPrompt: SYSTEM, messages: [user, first, correction] },
				options(state),
			).result();
			expect(second.stopReason).toBe("stop");
			expect(second.content).toEqual([expect.objectContaining({ type: "text", text: "Correction applied" })]);
			expect(creates()).toHaveLength(2);
			expect(creates()[1]?.previous_response_id).toBe("resp_1");
			expect(creates()[1]?.input).toEqual([
				{ role: "user", content: [{ type: "input_text", text: "correct course" }] },
			]);
		} finally {
			for (const provider of state.values()) provider.close();
		}
	});

	it.each(["response scoped", "wrong target"] as const)(
		"does not replay an admitted response after an uncorrelated %s native error",
		async kind => {
			let createCount = 0;
			let followup = false;
			await withProtocolSocket(
				(frame, send) => {
					if (frame.type === "response.create") {
						createCount++;
						send({ type: "response.created", response: { id: `resp_${createCount}` } });
						if (createCount > 1 && !followup) {
							send(...messageFrames("msg_replay", "Unexpected replay"), {
								type: "response.completed",
								response: { id: `resp_${createCount}`, status: "completed" },
							});
						}
						return;
					}
					if (!followup) {
						const failure: Frame = {
							type: "error",
							error: { code: "unsupported_native_inflight_message", message: "Unrelated response failure" },
						};
						if (kind === "response scoped") failure.response = { id: "resp_1" };
						else failure.previous_response_id = "resp_other";
						send(failure);
					}
					send({
						type: "response.steer.failed",
						steer: { previous_response_id: frame.previous_response_id },
						error: { code: "response_already_completed", message: "response ended" },
					});
					if (followup) {
						send(...messageFrames("msg_followup", "Fresh answer"), {
							type: "response.completed",
							response: { id: `resp_${createCount}`, status: "completed" },
						});
					}
				},
				async (baseUrl, sent) => {
					const model = { ...MODEL, baseUrl };
					const state = new Map<string, ProviderSessionState>();
					const steering = oneShotSteering("correction");
					const user: UserMessage = { role: "user", content: "Start", timestamp: 1000 };
					const result = await streamOpenAICodexResponses(
						model,
						{ systemPrompt: SYSTEM, messages: [user] },
						options(state, steering.source),
					).result();
					expect(result.stopReason).toBe("error");
					expect(result.errorMessage).toContain("Unrelated response failure");
					expect(result.content).toEqual([]);
					expect(steering.settled()).toBe("rejected");
					expect(sent.filter(frame => frame.type === "response.create")).toHaveLength(1);

					// An unrelated response error must not disable steering for the session.
					followup = true;
					const next = oneShotSteering("next correction");
					const retry = await streamOpenAICodexResponses(
						model,
						{ systemPrompt: SYSTEM, messages: [user] },
						options(state, next.source),
					).result();
					expect(retry.stopReason).toBe("stop");
					expect(retry.content).toEqual([expect.objectContaining({ type: "text", text: "Fresh answer" })]);
					expect(next.settled()).toBe("rejected");
					expect(sent.filter(frame => frame.type === "response.steer")).toHaveLength(2);
					expect(sent.filter(frame => frame.type === "response.create")).toHaveLength(2);
				},
			);
		},
	);

	it("does not replay an admitted replacement response using a previous attempt's native steer refusal", async () => {
		let createCount = 0;
		let followup = false;
		await withProtocolSocket(
			(frame, send, close) => {
				if (frame.type === "response.steer") {
					send({
						type: "error",
						previous_response_id: frame.previous_response_id,
						error: { code: "unsupported_native_inflight_message", message: "Native steer refusal" },
					});
					close();
					return;
				}
				createCount++;
				const responseId = `resp_${createCount}`;
				send({ type: "response.created", response: { id: responseId } });
				if (createCount === 1) return;
				if (createCount === 2) {
					send({
						type: "error",
						error: { code: "unsupported_native_inflight_message", message: "Replacement response failure" },
					});
					return;
				}
				send(...messageFrames(`msg_${createCount}`, followup ? "Next answer" : "Unexpected replay"), {
					type: "response.completed",
					response: { id: responseId, status: "completed", usage: DEFAULT_USAGE },
				});
			},
			async (baseUrl, sent, connections) => {
				const model = { ...MODEL, baseUrl };
				const state = new Map<string, ProviderSessionState>();
				const steering = oneShotSteering("correction");
				const user: UserMessage = { role: "user", content: "Start", timestamp: 1000 };
				const result = await streamOpenAICodexResponses(
					model,
					{ systemPrompt: SYSTEM, messages: [user] },
					options(state, steering.source),
				).result();
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("Replacement response failure");
				expect(result.content).toEqual([]);
				expect(steering.settled()).toBe("rejected");
				expect(
					sent.filter(frame => frame.type === "response.create").map(frame => frame.previous_response_id),
				).toEqual([undefined, undefined]);
				expect(sent.filter(frame => frame.type === "response.steer")).toHaveLength(1);
				expect(connections()).toBe(2);

				// Capability disablement persists even though replay permission was consumed.
				followup = true;
				const next = oneShotSteering("next correction");
				const correction: UserMessage = { role: "user", content: "correction", timestamp: 1001 };
				const retry = await streamOpenAICodexResponses(
					model,
					{ systemPrompt: SYSTEM, messages: [user, correction] },
					options(state, next.source),
				).result();
				expect(retry.stopReason).toBe("stop");
				expect(retry.content).toEqual([expect.objectContaining({ type: "text", text: "Next answer" })]);
				expect(next.settled()).toBeUndefined();
				expect(sent.filter(frame => frame.type === "response.steer")).toHaveLength(1);
				expect(sent.filter(frame => frame.type === "response.create")).toHaveLength(3);
			},
		);
	});

	it("rejects only the native steer and delivers its input once at an independent boundary", async () => {
		let createCount = 0;
		await withProtocolSocket(
			(frame, send) => {
				if (frame.type === "response.steer") {
					send(
						{
							type: "error",
							error: { code: "unsupported_native_inflight_message", message: "native rejection" },
						},
						...messageFrames("msg_final", "Original answer"),
						{ type: "response.completed", response: { id: "resp_1", status: "completed", usage: DEFAULT_USAGE } },
					);
					return;
				}
				createCount++;
				if (createCount === 1) {
					send(
						{ type: "response.created", response: { id: "resp_1" } },
						...messageFrames("msg_partial", "Working"),
					);
					return;
				}
				const responseId = `resp_${createCount}`;
				send(
					{ type: "response.created", response: { id: responseId } },
					...messageFrames(`msg_${createCount}`, createCount === 2 ? "Correction applied" : "Next answer"),
					{ type: "response.completed", response: { id: responseId, status: "completed", usage: DEFAULT_USAGE } },
				);
			},
			async (baseUrl, sent, connections) => {
				const model = { ...MODEL, baseUrl };
				const state = new Map<string, ProviderSessionState>();
				const steering = oneShotSteering("correct course");
				const user: UserMessage = { role: "user", content: "Start work", timestamp: 1000 };
				const firstStream = streamOpenAICodexResponses(
					model,
					{ systemPrompt: SYSTEM, messages: [user] },
					options(state, steering.source),
				);
				const deltas: string[] = [];
				for await (const event of firstStream) {
					if (event.type === "text_delta") deltas.push(event.delta);
				}
				const first = await firstStream.result();
				expect(first.stopReason).toBe("stop");
				expect(first.responseId).toBe("resp_1");
				expect(deltas).toEqual(["Working", "Original answer"]);
				expect(steering.settled()).toBe("rejected");

				const correction: UserMessage = { role: "user", content: "correct course", timestamp: 1001 };
				const messages = [user, first, correction];
				const second = await streamOpenAICodexResponses(
					model,
					{ systemPrompt: SYSTEM, messages },
					options(state),
				).result();
				expect(second.stopReason).toBe("stop");
				expect(second.content).toEqual([expect.objectContaining({ type: "text", text: "Correction applied" })]);
				await streamOpenAICodexResponses(
					model,
					{
						systemPrompt: SYSTEM,
						messages: [...messages, second, { role: "user", content: "Continue", timestamp: 1002 }],
					},
					options(state),
				).result();

				const requests = sent.filter(frame => frame.type === "response.create");
				expect(requests.map(frame => frame.previous_response_id)).toEqual([undefined, undefined, "resp_2"]);
				const independentInput = requests[1]?.input as Frame[];
				expect(independentInput.filter(item => item.role === "user")).toEqual([
					{ role: "user", content: [{ type: "input_text", text: "Start work" }] },
					{ role: "user", content: [{ type: "input_text", text: "correct course" }] },
				]);
				expect(sent.filter(frame => frame.type === "response.steer")).toEqual([
					{
						type: "response.steer",
						previous_response_id: "resp_1",
						input: [{ role: "user", content: [{ type: "input_text", text: "correct course" }] }],
					},
				]);
				expect(connections()).toBe(1);
			},
		);
	});

	it("reads an accepted successor before applying the rejected input independently", async () => {
		let createCount = 0;
		let steerCount = 0;
		await withProtocolSocket(
			(frame, send) => {
				if (frame.type === "response.steer") {
					steerCount++;
					if (steerCount === 1) {
						send({ type: "response.steer.accepted", steer: { id: "steer_1", previous_response_id: "resp_1" } });
						return;
					}
					send(
						{ type: "error", code: "unsupported_native_inflight_message" },
						{ type: "response.completed", response: { id: "resp_1", status: "completed", usage: DEFAULT_USAGE } },
						{ type: "response.created", response: { id: "resp_2" } },
						...messageFrames("msg_2", "Accepted continuation"),
						{ type: "response.completed", response: { id: "resp_2", status: "completed", usage: DEFAULT_USAGE } },
					);
					return;
				}
				createCount++;
				const responseId = createCount === 1 ? "resp_1" : "resp_3";
				send(
					{ type: "response.created", response: { id: responseId } },
					...messageFrames(`msg_${responseId}`, createCount === 1 ? "Original answer" : "Rejected input applied"),
				);
				if (createCount > 1) {
					send({
						type: "response.completed",
						response: { id: responseId, status: "completed", usage: DEFAULT_USAGE },
					});
				}
			},
			async (baseUrl, sent, connections) => {
				const model = { ...MODEL, baseUrl };
				const state = new Map<string, ProviderSessionState>();
				const settled: string[] = [];
				const input = ["accepted correction", "rejected correction"];
				let next = 0;
				const source: LiveSteering = {
					wait: async signal => {
						if (next < input.length || signal.aborted) return;
						const { promise, resolve } = Promise.withResolvers<void>();
						signal.addEventListener("abort", () => resolve(), { once: true });
						await promise;
					},
					claim: async () => {
						const text = input[next++];
						if (!text) return undefined;
						return {
							messages: [{ role: "user", content: text, timestamp: 1000 + next }],
							accept: () => settled.push(`accepted:${text}`),
							reject: () => settled.push(`rejected:${text}`),
						};
					},
				};
				const user: UserMessage = { role: "user", content: "Start", timestamp: 1000 };
				const first = await streamOpenAICodexResponses(
					model,
					{ systemPrompt: SYSTEM, messages: [user] },
					options(state, source),
				).result();
				const accepted: UserMessage = { role: "user", content: input[0]!, timestamp: 1001 };
				const messages = [user, first, accepted];
				const second = await streamOpenAICodexResponses(
					model,
					{ systemPrompt: SYSTEM, messages },
					options(state),
				).result();
				const third = await streamOpenAICodexResponses(
					model,
					{
						systemPrompt: SYSTEM,
						messages: [...messages, second, { role: "user", content: input[1]!, timestamp: 1002 }],
					},
					options(state),
				).result();
				expect(settled).toEqual(["accepted:accepted correction", "rejected:rejected correction"]);
				expect(first.stopReason).toBe("stop");
				expect(second.content).toEqual([expect.objectContaining({ type: "text", text: "Accepted continuation" })]);
				expect(second.responseId).toBe("resp_2");
				expect(third.content).toEqual([expect.objectContaining({ type: "text", text: "Rejected input applied" })]);
				expect(sent.map(frame => frame.type)).toEqual([
					"response.create",
					"response.steer",
					"response.steer",
					"response.create",
				]);
				expect(sent.at(-1)?.previous_response_id).toBeUndefined();
				expect(connections()).toBe(1);
			},
		);
	});

	it.each(["no pending steer", "response scoped", "wrong target", "different code", "already accepted"] as const)(
		"surfaces a native or unrelated response error with %s",
		async kind => {
			const code = kind === "different code" ? "invalid_request_error" : "unsupported_native_inflight_message";
			await withProtocolSocket(
				(frame, send) => {
					const failure: Frame = { type: "error", error: { code, message: "Protocol failure" } };
					if (kind === "response scoped") failure.response = { id: "resp_1" };
					if (kind === "wrong target") failure.previous_response_id = "resp_other";
					if (frame.type === "response.create") {
						send({ type: "response.created", response: { id: "resp_1" } }, ...messageFrames("msg_1", "Partial"));
						if (kind === "no pending steer") send(failure);
						return;
					}
					if (kind === "already accepted") {
						send({ type: "response.steer.accepted", steer: { id: "steer_1", previous_response_id: "resp_1" } });
					}
					send(failure);
					if (kind !== "already accepted") {
						// Settle the actual command separately; this error is not its acknowledgement.
						send({
							type: "response.steer.failed",
							steer: { previous_response_id: "resp_1" },
							error: { code: "response_already_completed", message: "response ended" },
						});
					}
				},
				async (baseUrl, sent) => {
					const state = new Map<string, ProviderSessionState>();
					const steering = oneShotSteering("correction");
					const result = await streamOpenAICodexResponses(
						{ ...MODEL, baseUrl },
						{ systemPrompt: SYSTEM, messages: [{ role: "user", content: "Start", timestamp: 1000 }] },
						options(state, kind === "no pending steer" ? undefined : steering.source),
					).result();
					expect(result.stopReason).toBe("error");
					expect(result.errorMessage).toContain(code);
					expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "Partial" })]);
					expect(sent.filter(frame => frame.type === "response.create")).toHaveLength(1);
					if (kind !== "no pending steer") {
						expect(steering.settled()).toBe(kind === "already accepted" ? "accepted" : "rejected");
					}
				},
			);
		},
	);
});

describe("planSteeredRequest", () => {
	const steer = steerInput("use tabs");
	const output = { type: "function_call_output", call_id: "call_1", output: "ok" };

	it("attaches when the request is exactly the accepted steering", () => {
		// Responses Lite strips the image `detail` hint from request bodies only.
		const imageSteer = { role: "user", content: [{ type: "input_image", image_url: "u", detail: "auto" }] };
		expect(
			planSteeredRequest([{ role: "user", content: [{ type: "input_image", image_url: "u" }] }], [imageSteer]),
		).toEqual({ kind: "attach" });
	});

	it("discards when the request cannot line up with the server queue", () => {
		// Extra input would run alongside the automatic successor.
		expect(planSteeredRequest([steer, steerInput("also lint")], [steer])).toEqual({ kind: "discard" });
		// The accepted steering is missing from the transcript.
		expect(planSteeredRequest([output], [steer])).toEqual({ kind: "discard" });
		// The chain broke, so the server's continuation point is unusable.
		expect(planSteeredRequest(undefined, [steer])).toEqual({ kind: "discard" });
	});
});
