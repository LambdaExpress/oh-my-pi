import { afterEach, type Mock, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { createSessionDefaults } from "./session-defaults";

export const taskAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

/** A scriptable in-memory session the executor drives through `createAgentSession`. */
export interface FakeSession {
	session: AgentSession;
	prompts: Array<{ text: string; options?: PromptOptions }>;
	sentUserMessages: Array<{ content: unknown; options?: unknown }>;
	aborts: number;
	disposes: number;
	emit(event: unknown): void;
	/** Make `message` the last assistant message and emit its `message_end`. */
	say(message: unknown): void;
}

export interface FakeSessionHooks {
	tools?: string[];
	/** Runs inside `prompt()`; `index` counts prompts from 1. */
	onPrompt?(fake: FakeSession, index: number): unknown;
	/** Runs inside `waitForIdle()`; `index` counts calls from 1. */
	onWaitForIdle?(fake: FakeSession, index: number): unknown;
	onAbort?(fake: FakeSession): unknown;
	/** Extra session members, spread last. */
	extra?: Record<string, unknown>;
}

export function fakeSession(hooks: FakeSessionHooks = {}): FakeSession {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	let tools = hooks.tools ?? ["read", "yield"];
	let last: unknown;
	let idles = 0;
	const fake: FakeSession = {
		session: undefined as unknown as AgentSession,
		prompts: [],
		sentUserMessages: [],
		aborts: 0,
		disposes: 0,
		emit: event => {
			// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may unsubscribe during dispatch
			for (const listener of [...listeners]) listener(event as AgentSessionEvent);
		},
		say: message => {
			last = message;
			fake.emit({ type: "message_end", message });
		},
	};
	fake.session = {
		...createSessionDefaults(),
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => tools,
		getEnabledToolNames: () => tools,
		getAllToolNames: () => tools,
		setActiveToolsByName: async (names: string[]) => {
			tools = names;
		},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		prompt: async (text: string, options?: PromptOptions) => {
			fake.prompts.push({ text, options });
			await hooks.onPrompt?.(fake, fake.prompts.length);
			return true;
		},
		waitForIdle: async () => {
			await hooks.onWaitForIdle?.(fake, ++idles);
		},
		getLastAssistantMessage: () => last,
		sendUserMessage: async (content: unknown, options?: unknown) => {
			fake.sentUserMessages.push({ content, options });
		},
		abort: async () => {
			fake.aborts += 1;
			await hooks.onAbort?.(fake);
		},
		dispose: async () => {
			fake.disposes += 1;
		},
		...hooks.extra,
	} as unknown as AgentSession;
	return fake;
}

export interface YieldEndOptions {
	id?: string;
	status?: string;
	isError?: boolean;
	type?: string[];
	text?: string;
}

/** `tool_execution_end` of a `yield` call carrying `data`. */
export function yieldEnd(data: unknown = { ok: true }, opts: YieldEndOptions = {}): AgentSessionEvent {
	return {
		type: "tool_execution_end",
		toolCallId: opts.id ?? "tool-yield",
		toolName: "yield",
		result: {
			content: [{ type: "text", text: opts.text ?? "Result submitted." }],
			details: { status: opts.status ?? "success", data, ...(opts.type ? { type: opts.type } : {}) },
		},
		isError: opts.isError ?? false,
	} as AgentSessionEvent;
}

export function assistantText(text: string, stopReason: "stop" | "aborted" = "stop") {
	return { role: "assistant" as const, content: [{ type: "text" as const, text }], stopReason };
}

export function yieldCall(id: string, args: Record<string, unknown>) {
	return {
		role: "assistant" as const,
		content: [{ type: "toolCall" as const, id, name: "yield", arguments: args }],
		stopReason: "toolUse" as const,
	};
}

/** A session whose every prompt submits a successful `yield`. */
export function yieldingSession(tools?: string[]): FakeSession {
	return fakeSession({ tools, onPrompt: fake => fake.emit(yieldEnd()) });
}

export function sessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: { extensions: [], errors: [], runtime: {} } as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

/** Route `createAgentSession` to `session`, or to whatever `build` returns for the call's options. */
export function mockCreateAgentSession(
	session: AgentSession | ((options: CreateAgentSessionOptions) => AgentSession | Promise<AgentSession>),
) {
	const spy = vi.spyOn(sdkModule, "createAgentSession");
	if (typeof session === "function")
		return spy.mockImplementation(async (options = {}) => sessionResult(await session(options)));
	return spy.mockResolvedValue(sessionResult(session));
}

export function fakeModelRegistry(
	models: Model | Model[],
	getApiKey: (model: Model) => Promise<string | undefined> = async () => "test-key",
): ModelRegistry {
	const available = Array.isArray(models) ? models : [models];
	return {
		authStorage: {},
		refresh: async () => {},
		awaitBackgroundRefresh: async () => {},
		getAvailable: () => available,
		getApiKey,
		hasConfiguredAuth: () => true,
	} as unknown as ModelRegistry;
}

export function bundledModel(provider: string, id: string): Model {
	const model = getBundledModel(provider as "anthropic", id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

export const selectorOf = (model: { provider: string; id: string }): string => `${model.provider}/${model.id}`;

let spawnSeq = 0;

interface ExecutorFixture {
	options(overrides?: Partial<ExecutorOptions>): ExecutorOptions;
	mockSession(
		session: AgentSession | ((options: CreateAgentSessionOptions) => AgentSession | Promise<AgentSession>),
	): Mock<typeof sdkModule.createAgentSession>;
	dispose(): Promise<void>;
}

/** Per-call resources are owned by this fixture, never by the fake child or a process singleton. */
function createExecutorFixture(): ExecutorFixture {
	const dir = TempDir.createSync("pi-executor-fixture-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"), { settings: Settings.isolated() });
	const managers = new Set<SessionManager>();
	return {
		options(overrides: Partial<ExecutorOptions> = {}): ExecutorOptions {
			return {
				cwd: dir.path(),
				agent: taskAgent,
				task: "do work",
				index: 0,
				id: `subagent-${++spawnSeq}`,
				settings: Settings.isolated(),
				modelRegistry,
				enableLsp: false,
				enableIrc: false,
				...overrides,
			};
		},
		mockSession(session: Parameters<typeof mockCreateAgentSession>[0]) {
			return mockCreateAgentSession(async options => {
				if (options.sessionManager) managers.add(options.sessionManager);
				return typeof session === "function" ? await session(options) : session;
			});
		},
		async dispose(): Promise<void> {
			try {
				for (const manager of managers) await manager.close();
			} finally {
				authStorage.close();
				await dir.remove();
			}
		},
	};
}

/** Call once in each suite; resources are lazy, local to each test, and closed before temporary directories. */
export function useExecutorFixture() {
	let fixture: ExecutorFixture | undefined;
	const get = () => (fixture ??= createExecutorFixture());
	afterEach(async () => {
		const completed = fixture;
		fixture = undefined;
		await completed?.dispose();
	});
	return {
		options: (overrides?: Partial<ExecutorOptions>) => get().options(overrides),
		mockSession: (session: Parameters<typeof mockCreateAgentSession>[0]) => get().mockSession(session),
	};
}

/** Run a subagent against `fake` and return the run plus the options handed to `createAgentSession`. */
export async function spawnWith(overrides: Partial<ExecutorOptions> = {}, fake: FakeSession = yieldingSession()) {
	const fixture = createExecutorFixture();
	try {
		const spy = fixture.mockSession(fake.session);
		const result = await runSubprocess(fixture.options(overrides));
		return { result, forwarded: spy.mock.calls.at(-1)?.[0], spy, fake };
	} finally {
		await fixture.dispose();
	}
}
