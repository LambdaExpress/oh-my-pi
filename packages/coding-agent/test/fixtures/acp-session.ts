import { type Mock, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Agent, AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgTitleIcons } from "@oh-my-pi/pi-coding-agent/utils/title-settings";
import {
	createTestSession,
	onDispose,
	sonnet,
	type TestSession,
	type TestSessionOptions,
} from "../helpers/t-agent-session-7";

export interface AcpSessionFixture extends TestSession {
	toolRegistry: Map<string, AgentTool>;
	promptSpy: Mock<AgentSession["prompt"]>;
	customMessageSpy: Mock<AgentSession["promptCustomMessage"]>;
	steerSpy: Mock<AgentSession["steer"]>;
	followUpSpy: Mock<AgentSession["followUp"]>;
	joinSpy: Mock<AgentSession["joinActiveTurn"]>;
	waitSpy: Mock<AgentSession["waitForRunEnd"]>;
	visionSpy: Mock<AgentSession["setVisionFallbackUIContext"]>;
	forceSpy: Mock<AgentSession["setForcedToolChoice"]>;
	lifetimeListeners: Set<(event: AgentSessionEvent) => void>;
}

const fixtures = new WeakMap<AgentSession, AcpSessionFixture>();

/** Scripted transport that echoes the registry model requested for each call. */
function selectedModelStream(script: Agent["streamFn"]): Agent["streamFn"] {
	return (model, context, options) => {
		const stream = new AssistantMessageEventStream();
		const onResponse = options?.onResponse;
		void (async () => {
			try {
				const source = await script(
					model,
					context,
					onResponse
						? {
								...options,
								onResponse: response => onResponse(response, model),
							}
						: options,
				);
				stream.forwardLocalWorkFrom(source);
				for await (const event of source) {
					const message = "partial" in event ? event.partial : event.type === "done" ? event.message : event.error;
					message.api = model.api;
					message.provider = model.provider;
					message.model = model.id;
					stream.push(event);
				}
				stream.end(await source.result());
			} catch (error) {
				stream.fail(error);
			}
		})();
		return stream;
	};
}

/** Real session, storage and agent loop; only the provider transports are scripted. */
export function createAcpSessionFixture(options: TestSessionOptions = {}): AcpSessionFixture {
	const model = options.model ?? sonnet();
	const side = createMockModel({ id: model.id, provider: model.provider, handler: { content: ["Test session"] } });
	const tools: AgentTool[] =
		options.tools ??
		["read", "bash", "write"].map(name => ({
			name,
			label: name,
			description: `Return a ${name} fixture result`,
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: `${name} fixture result` }], details: undefined }),
		}));
	const toolRegistry = options.config?.toolRegistry ?? new Map(tools.map(tool => [tool.name, tool]));
	const test = createTestSession({
		...options,
		model,
		tools,
		mock: {
			handler: {
				content: ["pong"],
				usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 },
			},
			...options.mock,
			id: model.id,
			provider: model.provider,
		},
		config: {
			sideStreamFn: selectedModelStream(side.stream),
			...options.config,
			toolRegistry,
		},
	});
	const { session } = test;
	if (!options.agent?.streamFn && !options.config?.agent) {
		session.agent.streamFn = selectedModelStream(session.agent.streamFn);
	}
	cfgTitleIcons.override(test.settings, "boring");
	const lifetimeListeners = new Set<(event: AgentSessionEvent) => void>();
	const subscribe = session.subscribe.bind(session);
	const subscribeSpy = spyOn(session, "subscribe").mockImplementation(listener => {
		lifetimeListeners.add(listener);
		const unsubscribe = subscribe(listener);
		return () => {
			lifetimeListeners.delete(listener);
			unsubscribe();
		};
	});
	const fixture: AcpSessionFixture = {
		...test,
		agent: session.agent,
		toolRegistry,
		promptSpy: spyOn(session, "prompt"),
		customMessageSpy: spyOn(session, "promptCustomMessage"),
		steerSpy: spyOn(session, "steer"),
		followUpSpy: spyOn(session, "followUp"),
		joinSpy: spyOn(session, "joinActiveTurn"),
		waitSpy: spyOn(session, "waitForRunEnd"),
		visionSpy: spyOn(session, "setVisionFallbackUIContext"),
		forceSpy: spyOn(session, "setForcedToolChoice"),
		lifetimeListeners,
	};
	for (const spy of [
		subscribeSpy,
		fixture.promptSpy,
		fixture.customMessageSpy,
		fixture.steerSpy,
		fixture.followUpSpy,
		fixture.joinSpy,
		fixture.waitSpy,
		fixture.visionSpy,
		fixture.forceSpy,
	])
		onDispose(() => spy.mockRestore());
	fixtures.set(session, fixture);
	return fixture;
}

export function acpSessionFixture(session: AgentSession): AcpSessionFixture {
	const fixture = fixtures.get(session);
	if (!fixture) throw new Error("Session was not created by the ACP fixture");
	return fixture;
}

/** Injects a typed lifecycle notification at ACP's subscribed session boundary. */
export function emitAcpLifetimeEvent(session: AgentSession, event: AgentSessionEvent): void {
	for (const listener of acpSessionFixture(session).lifetimeListeners) listener(event);
}

export interface HeldAcpResponse {
	started: Promise<void>;
	waitForStart(count: number): Promise<void>;
	release: () => void;
}

/** Holds the real provider stream, releasing it on cancel or session disposal. */
export function holdAcpResponse(
	session: AgentSession,
	response: MockResponse = { content: ["pong"] },
): HeldAcpResponse {
	let startedCount = 0;
	const starts = new Map<number, { promise: Promise<void>; resolve: () => void }>();
	const waitForStart = (count: number): Promise<void> => {
		if (startedCount >= count) return Promise.resolve();
		let wait = starts.get(count);
		if (!wait) {
			wait = Promise.withResolvers<void>();
			starts.set(count, wait);
		}
		return wait.promise;
	};
	let release = () => {};
	acpSessionFixture(session).mock.fallback = async (_context, options) => {
		const gate = Promise.withResolvers<void>();
		release = gate.resolve;
		starts.get(++startedCount)?.resolve();
		starts.delete(startedCount);
		const signal = options?.signal;
		const aborted = () => gate.resolve();
		if (signal?.aborted) aborted();
		else signal?.addEventListener("abort", aborted, { once: true });
		try {
			await gate.promise;
			return signal?.aborted
				? { stopReason: "aborted", errorMessage: String(signal.reason ?? "aborted") }
				: response;
		} finally {
			signal?.removeEventListener("abort", aborted);
		}
	};
	session.addDisposer(() => release());
	return { started: waitForStart(1), waitForStart, release: () => release() };
}
