import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentEvent, AgentTool } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Database } from "bun:sqlite";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { loadCustomCommands } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands";
import type {
	ExtensionAskDialogResult,
	ExtensionFactory,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as oauthFlowModule from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import {
	ACP_BOOTSTRAP_RACE_GUARD_MS,
	AcpAgent,
	createAcpExtensionUiContext,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { type AcpSessionFactory, createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type CustomMessage,
	SILENT_ABORT_MARKER,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getConfigRootDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import type {
	AgentSideConnection,
	ClientCapabilities,
	CreateElicitationRequest,
	CreateElicitationResponse,
	RequestPermissionRequest,
	SessionNotification,
	Validator,
} from "@oh-my-pi/pi-utils/acp";
import {
	ClientSideConnection,
	ndJsonStream,
	RequestError,
	zForkSessionResponse,
	zLoadSessionResponse,
	zNewSessionResponse,
	zPromptResponse,
	zSessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { TOOL_NAME as DELAYED_MCP_TOOL_NAME } from "./fixtures/delayed-tool-mcp";
import {
	acpSessionFixture,
	createAcpSessionFixture,
	emitAcpLifetimeEvent,
	holdAcpResponse,
} from "./fixtures/acp-session";
import {
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	holdApiKey,
} from "./helpers/t-agent-session-7";
import { toolSession } from "./helpers/tcodingagen12";

import { cfgMcpAcpServers, cfgMcpStartupTimeoutMs } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import { cfgPlanAutosave, cfgPlanAutosaveDir, cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";

/** Validates an ACP wire payload against the in-house protocol schemas. */
function expectAcpStructure(schema: Validator<unknown>, value: unknown): void {
	const result = schema.safeParse(value);
	expect(result.success, result.success ? undefined : JSON.stringify(result.error.issues, null, 2)).toBe(true);
}

function expectAcpNotifications(updates: SessionNotification[]): void {
	for (const update of updates) expectAcpStructure(zSessionNotification, update);
}

type ModelDeclaration = NonNullable<ProviderConfigInput["models"]>[number];

function testModel(id: string, name: string, api: ModelSpec["api"], provider: string): Model {
	return buildModel({
		id,
		name,
		api,
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

const TEST_MODELS: Model[] = [
	testModel("claude-sonnet-4-20250514", "Claude Sonnet", "anthropic-messages", "anthropic"),
	testModel("gpt-5.4", "GPT-5.4", "openai-responses", "openai"),
];
const MODEL_A = `${TEST_MODELS[0]!.provider}/${TEST_MODELS[0]!.id}`;
const MODEL_B = `${TEST_MODELS[1]!.provider}/${TEST_MODELS[1]!.id}`;
const TEST_IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: fs.readFileSync(path.resolve(import.meta.dir, "../../ai/test/data/red-circle.png")).toString("base64"),
};

function makeAssistantMessage(text: string, thinking?: string) {
	const content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }> = [
		{ type: "text", text },
	];
	if (thinking) content.push({ type: "thinking", thinking });
	return {
		role: "assistant" as const,
		content,
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: TEST_MODELS[0]!.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 2,
			cacheWrite: 1,
			totalTokens: 18,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function costing(total: number) {
	const message = makeAssistantMessage("spent");
	message.usage.cost = { input: 0, output: total, cacheRead: 0, cacheWrite: 0, total };
	return message;
}

const userMessage = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const toolResult = (toolCallId: string, toolName: string, text: string, details?: unknown) => ({
	role: "toolResult" as const,
	toolCallId,
	toolName,
	content: [{ type: "text" as const, text }],
	details,
	isError: false,
	timestamp: Date.now(),
});
const messageUpdate = (
	message: AssistantMessage,
	assistantMessageEvent: Extract<AgentEvent, { type: "message_update" }>["assistantMessageEvent"],
): AgentEvent => ({
	type: "message_update",
	message,
	assistantMessageEvent,
});
const textDelta = (message: AssistantMessage, delta: string) =>
	messageUpdate(message, { type: "text_delta", contentIndex: 0, delta, partial: message });

type StoredMessage = Message | CustomMessage;
type ElicitationReply =
	| CreateElicitationResponse
	| ((req: CreateElicitationRequest) => Promise<CreateElicitationResponse>);

function emitAgentEvents(session: AgentSession, ...events: AgentEvent[]): void {
	for (const event of events) session.agent.emitExternalEvent(event);
}

interface StreamingRelease {
	(): void;
	started: Promise<void>;
	waitForStart(count: number): Promise<void>;
}

/** Holds the real agent stream until released or cancelled. */
function holdPromptStreaming(session: AgentSession): StreamingRelease {
	const held = holdAcpResponse(session);
	return Object.assign(held.release, { started: held.started, waitForStart: held.waitForStart });
}

/** Makes `abort` park until released; `started` resolves once it is called. */
function blockAbort(session: AgentSession): { started: Promise<void>; release: () => void } {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = session.abort.bind(session);
	const spy = spyOn(session, "abort").mockImplementation(async options => {
		started.resolve();
		await abort(options);
		await release.promise;
	});
	session.addDisposer(() => {
		release.resolve();
		spy.mockRestore();
	});
	return { started: started.promise, release: () => release.resolve() };
}

/** Whether `promise` settles before the next macrotask. */
function settlesThisTick(promise: Promise<unknown>): Promise<boolean> {
	return Promise.race([promise.then(() => true), Bun.sleep(0).then(() => false)]);
}

async function until(predicate: () => boolean, attempts = 20, delayMs = 0): Promise<void> {
	for (let i = 0; i < attempts && !predicate(); i++) await Bun.sleep(delayMs);
	if (!predicate()) throw new Error("ACP fixture did not reach the expected state");
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

type SetToolUIContextSpy = (uiContext: ExtensionUIContext, hasUI: boolean) => void;

interface HarnessOptions {
	elicitationHandler?: (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
	clientCapabilities?: ClientCapabilities;
	/** Runs before a notification is recorded, so a test can delay one delivery. */
	sessionUpdateHook?: (notification: SessionNotification) => Promise<void> | void;
	/** Runs after the wire notification has been delivered. */
	sessionUpdateObserver?: (notification: SessionNotification) => void;
	extNotificationObserver?: (method: string, params: Record<string, unknown>) => void;
	permissionHandler?: (request: RequestPermissionRequest) => void;
	/** Gives each session the factory creates a real extension runner with no extensions. */
	extensionRunners?: boolean;
	extensionFactory?: ExtensionFactory;
	tools?: AgentTool[];
	/** Exposed to each created session's `modelRegistry` for MCP credential round-trips. */
	authStorage?: AuthStorage;
}

interface AgentHarness {
	agent: AcpAgent;
	updates: SessionNotification[];
	extNotifications: Array<{ method: string; params: Record<string, unknown> }>;
	sessions: AgentSession[];
	setToolUIContextSpies: SetToolUIContextSpy[];
	sessionFactoryOptions: Array<{ interactivePrompts?: boolean } | undefined>;
	cwdA: string;
	cwdB: string;
	findSession(sessionId: string): AgentSession | undefined;
}

type SessionUpdate = SessionNotification["update"];
type UpdateOf<K extends SessionUpdate["sessionUpdate"]> = SessionUpdate & { sessionUpdate: K };

function updatesOf<K extends SessionUpdate["sessionUpdate"]>(
	harness: AgentHarness,
	kind: K,
	sessionId?: string,
	from = 0,
): UpdateOf<K>[] {
	return harness.updates
		.slice(from)
		.filter(n => (sessionId === undefined || n.sessionId === sessionId) && n.update.sessionUpdate === kind)
		.map(n => n.update as UpdateOf<K>);
}

function chunkTexts(harness: AgentHarness, sessionId?: string, from = 0): string[] {
	return updatesOf(harness, "agent_message_chunk", sessionId, from).flatMap(update =>
		update.content.type === "text" ? [update.content.text] : [],
	);
}

function configValue(holder: { configOptions?: ReadonlyArray<{ id: string }> | null }, id: string): unknown {
	return (holder.configOptions?.find(option => option.id === id) as { currentValue?: unknown } | undefined)
		?.currentValue;
}

function getChunkMessageId(update: SessionUpdate): string | undefined {
	const messageId = (update as { messageId?: string | null }).messageId;
	return typeof messageId === "string" && messageId.length > 0 ? messageId : undefined;
}

const cleanupRoots: string[] = [];
const harnesses: AgentHarness[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

interface AcpHost {
	agent: AcpAgent;
	connection: AgentSideConnection;
	dispose(): Promise<void>;
}

const hosts: AcpHost[] = [];

function createHost(factory: AcpSessionFactory, initialSession?: AgentSession): AcpHost {
	const clientToAgent = new TransformStream<Uint8Array>();
	const agentToClient = new TransformStream<Uint8Array>();
	const client = new ClientSideConnection(
		() => ({
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async () => {},
		}),
		ndJsonStream(clientToAgent.writable, agentToClient.readable),
	);
	let agent: AcpAgent | undefined;
	const connection = createAcpConnection(
		ndJsonStream(agentToClient.writable, clientToAgent.readable),
		factory,
		initialSession,
		created => {
			agent = created;
		},
	);
	if (!agent) throw new Error("ACP connection did not create its agent");
	const created = agent;
	const host: AcpHost = {
		agent,
		connection,
		async dispose() {
			await created.dispose();
			for (const writable of [clientToAgent.writable, agentToClient.writable]) {
				for (let attempt = 0; attempt < 100 && writable.locked; attempt++) {
					await new Promise<void>(resolve => setImmediate(resolve));
				}
				await Promise.allSettled([writable.close()]);
			}
			await Promise.allSettled([client.closed, connection.closed]);
		},
	};
	hosts.push(host);
	return host;
}

async function createHarnessSession(cwd: string, options: HarnessOptions = {}): Promise<AgentSession> {
	const sessionManager = SessionManager.create(cwd);
	const registry = options.authStorage
		? {
				authStorage: options.authStorage,
				modelRegistry: new ModelRegistry(options.authStorage, harnessDir().join("models.yml")),
			}
		: createTestRegistry();
	for (const model of TEST_MODELS) {
		const { contextWindow, maxTokens } = model;
		if (contextWindow === null || maxTokens === null) {
			throw new Error(`Expected ACP test model limits for ${model.provider}/${model.id}`);
		}
		const declaration: ModelDeclaration = { ...model, contextWindow, maxTokens };
		registry.authStorage.keys.setRuntime(model.provider, "test-key");
		registry.modelRegistry.registerProvider(model.provider, {
			api: model.api,
			baseUrl: model.baseUrl,
			apiKey: "test-key",
			models: [declaration],
		});
	}
	const runtime = new ExtensionRuntime();
	const extensions = options.extensionFactory
		? [await loadExtensionFromFactory(options.extensionFactory, cwd, new EventBus(), runtime, "acp-test-extension")]
		: [];
	const extensionRunner =
		options.extensionRunners || options.extensionFactory
			? new ExtensionRunner(extensions, runtime, cwd, sessionManager, registry.modelRegistry)
			: undefined;
	const customCommands = await loadCustomCommands({ cwd });
	const { session } = createAcpSessionFixture({
		model: TEST_MODELS[0],
		settings: Settings.instance,
		sessionManager,
		registry,
		tools: options.tools,
		config: {
			extensionRunner,
			customCommands: customCommands.commands,
			scopedModels: TEST_MODELS.map(model => ({ model })),
			skillsReloadable: true,
			skillsSettings: { enableSkillCommands: true },
		},
	});
	return session;
}

afterEach(async () => {
	vi.useRealTimers();
	const closing = harnesses.splice(0);
	for (const harness of closing) {
		await harness.agent.dispose();
		for (const session of harness.sessions) await session.dispose();
	}
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	closeSessionIndex();
	resetSettingsForTest();
	await disposeTestSessions();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	for (const root of cleanupRoots.splice(0)) await removeWithRetries(root);
});

async function createHarness(options: HarnessOptions = {}): Promise<AgentHarness> {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-test-"));
	cleanupRoots.push(root);
	const agentDir = path.join(root, "agent");
	const cwdA = path.join(root, "cwd-a");
	const cwdB = path.join(root, "cwd-b");
	for (const dir of [agentDir, cwdA, cwdB]) await fs.promises.mkdir(dir, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({
		agentDir,
		inMemory: true,
		overrides: { "compaction.enabled": false, "retry.enabled": false },
	});

	const updates: SessionNotification[] = [];
	const extNotifications: AgentHarness["extNotifications"] = [];
	const sessions: AgentSession[] = [];
	const setToolUIContextSpies: SetToolUIContextSpy[] = [];
	const sessionFactoryOptions: AgentHarness["sessionFactoryOptions"] = [];
	const initialSession = await createHarnessSession(cwdA, options);
	sessions.push(initialSession);
	const factory: AcpSessionFactory = async (cwd, factoryOptions) => {
		const session = await createHarnessSession(cwd, options);
		const setToolUIContext = vi.fn();
		sessions.push(session);
		setToolUIContextSpies.push(setToolUIContext);
		sessionFactoryOptions.push(factoryOptions);
		return { session, setToolUIContext };
	};
	const { agent, connection } = createHost(factory, initialSession);
	// These spies are the host I/O seam; session storage and provider lifecycle stay real.
	spyOn(connection, "sessionUpdate").mockImplementation(async notification => {
		if (options.sessionUpdateHook) await options.sessionUpdateHook(notification);
		updates.push(notification);
		options.sessionUpdateObserver?.(notification);
	});
	spyOn(connection, "extNotification").mockImplementation(async (method, params) => {
		extNotifications.push({ method, params });
		options.extNotificationObserver?.(method, params);
	});
	spyOn(connection, "requestPermissionWithCancel").mockImplementation(request => {
		options.permissionHandler?.(request);
		return { promise: Promise.resolve({ outcome: { outcome: "cancelled" } }), cancel: () => {} };
	});
	if (options.elicitationHandler)
		spyOn(connection, "unstable_createElicitation").mockImplementation(options.elicitationHandler);
	const clientCapabilities =
		options.clientCapabilities ?? (options.elicitationHandler ? { elicitation: { form: {} } } : undefined);
	if (clientCapabilities) {
		await agent.initialize({ protocolVersion: 1, clientCapabilities });
	}

	const harness: AgentHarness = {
		agent,
		updates,
		extNotifications,
		sessions,
		setToolUIContextSpies,
		sessionFactoryOptions,
		cwdA,
		cwdB,
		findSession: sessionId => sessions.find(session => !session.isDisposed && session.sessionId === sessionId),
	};
	harnesses.push(harness);
	return harness;
}

/** A harness plus one ACP session in `cwdA`; `configure` runs before `session/new`. */
async function openSession(options: HarnessOptions = {}, configure?: (harness: AgentHarness) => unknown) {
	const harness = await createHarness(options);
	await configure?.(harness);
	const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
	return { harness, created, sessionId: created.sessionId, session: harness.findSession(created.sessionId)! };
}

/** Fire `#scheduleBootstrapUpdates`'s guard without paying wall-clock time. */
async function advanceBootstrapGuard(): Promise<void> {
	vi.advanceTimersByTime(ACP_BOOTSTRAP_RACE_GUARD_MS);
	await Promise.resolve();
}

/** Opens a session under fake timers, by default with lifetime delivery already open. */
async function openWithFakeTimers(options: HarnessOptions = {}, openDelivery = true) {
	const opened = await openSession(options, () => vi.useFakeTimers());
	if (openDelivery) await advanceBootstrapGuard();
	return opened;
}

function loadSession(harness: AgentHarness, sessionId: string) {
	return harness.agent.loadSession({ sessionId, cwd: harness.cwdA, mcpServers: [] });
}

function promptText(harness: AgentHarness, sessionId: string, text: string) {
	return harness.agent.prompt({ sessionId, prompt: [{ type: "text", text }] });
}

async function storeSession(harness: AgentHarness, messages: StoredMessage[]): Promise<AgentSession> {
	const stored = await createHarnessSession(harness.cwdA);
	harness.sessions.push(stored);
	for (const message of messages) stored.sessionManager.appendMessage(message);
	await stored.sessionManager.ensureOnDisk();
	await stored.sessionManager.flush();
	await stored.dispose();
	return stored;
}

/** Stores `messages`, loads them over ACP and returns that session's replayed updates. */
async function replay(messages: StoredMessage[]): Promise<{ harness: AgentHarness; updates: SessionUpdate[] }> {
	const harness = await createHarness();
	const stored = await storeSession(harness, messages);
	const loaded = await loadSession(harness, stored.sessionId);
	expectAcpStructure(zLoadSessionResponse, loaded);
	const updates = harness.updates.filter(n => n.sessionId === stored.sessionId).map(n => n.update);
	return { harness, updates };
}

function toolUpdates(updates: SessionUpdate[], toolCallId: string) {
	return updates.filter(
		(update): update is UpdateOf<"tool_call"> | UpdateOf<"tool_call_update"> =>
			"toolCallId" in update && update.toolCallId === toolCallId,
	);
}

async function addSkill(harness: AgentHarness, session: AgentSession, name: string, body: string) {
	const baseDir = path.join(harness.cwdA, ".omp", "skills", name);
	const filePath = path.join(baseDir, "SKILL.md");
	await fs.promises.mkdir(baseDir, { recursive: true });
	await fs.promises.writeFile(filePath, `---\ndescription: ${name} skill\n---\n${body}`);
	await session.refreshSkillsAndCommands();
	return baseDir;
}

type PlanResult = {
	content: Array<{ type: string; text: string }>;
	details: { planFilePath: string; title: string; planExists: boolean };
};
const PLAN_TEXT = "# Words Counter\n\nFile contents.";

/** A plan-mode session; `writePlan` writes through the same local:// resolver the handler reads. */
async function openPlanSession(options: HarnessOptions = {}, configure?: (harness: AgentHarness) => unknown) {
	const opened = await openSession(options, async harness => {
		cfgPlanEnabled.set(Settings.instance, true);
		await configure?.(harness);
	});
	await opened.harness.agent.setSessionMode({ sessionId: opened.sessionId, modeId: "plan" });
	const localOptions = {
		getArtifactsDir: () => opened.session.sessionManager.getArtifactsDir(),
		getSessionId: () => opened.session.sessionManager.getSessionId(),
	};
	cleanupRoots.push(resolveLocalUrlToPath("local://", localOptions));
	const resolveLocal = (name: string) => resolveLocalUrlToPath(`local://${name}`, localOptions);
	const writePlan = async (name: string) => {
		const planPath = resolveLocal(name);
		await Bun.write(planPath, PLAN_TEXT);
		return planPath;
	};
	return { ...opened, writePlan, resolveLocal };
}

const modeIds = (harness: AgentHarness, from = 0) =>
	updatesOf(harness, "current_mode_update", undefined, from).map(update => update.currentModeId);

describe("ACP agent", () => {
	it("keeps the ACP handle after the durable session changes", async () => {
		const elicitations: CreateElicitationRequest[] = [];
		const permissions: RequestPermissionRequest[] = [];
		const { harness, sessionId, session } = await openSession({
			extensionRunners: true,
			elicitationHandler: async request => {
				elicitations.push(request);
				return { action: "accept", content: { value: "Yes" } };
			},
			permissionHandler: request => permissions.push(request),
		});
		// Delegates to the real SessionManager, as extension ctx.newSession does, rolling the durable id in place.
		await session.newSession();
		expect(session.sessionId).not.toBe(sessionId);

		expect((await promptText(harness, sessionId, "ping")).stopReason).toBe("end_turn");
		expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toContain("ping");
		expect(session.messages.findLast(message => message.role === "assistant")).toMatchObject({
			api: session.model!.api,
			provider: session.model!.provider,
			model: session.model!.id,
		});
		expect(chunkTexts(harness).length).toBeGreaterThan(0);
		expect(harness.updates.every(update => update.sessionId === sessionId)).toBe(true);

		expect(await session.extensionRunner?.getUIContext().select("Continue?", ["Yes", "No"])).toBe("Yes");
		expect(elicitations.map(request => request.sessionId)).toEqual([sessionId]);
		await session.clientBridge?.requestPermission?.({ toolCallId: "call", toolName: "test", title: "Run tool" }, []);
		expect(permissions.map(request => request.sessionId)).toEqual([sessionId]);

		// After the handle closes (as across an agent restart), loading it reopens the conversation that continued under it.
		const continued = session.sessionId;
		await harness.agent.closeSession({ sessionId });
		await loadSession(harness, sessionId);
		expect(harness.sessions.at(-1)?.sessionId).toBe(continued);
	});

	it("keeps an unprompted session/new out of session/list and deletes it on close", async () => {
		const { harness, sessionId, session } = await openSession();
		const sessionFile = session.sessionManager.getSessionFile()!;
		expect(fs.existsSync(sessionFile)).toBe(true);

		const listed = await harness.agent.listSessions({ cwd: harness.cwdA });
		expect(listed.sessions.map(info => info.sessionId)).not.toContain(sessionId);

		await harness.agent.closeSession({ sessionId });
		expect(fs.existsSync(sessionFile)).toBe(false);
	});

	it("keeps an unprompted session/new loadable after the connection ends", async () => {
		const { harness, session } = await openSession();
		const sessionFile = session.sessionManager.getSessionFile()!;

		await harness.agent.dispose();
		expect(fs.existsSync(sessionFile)).toBe(true);
	});

	it("lists and keeps a session/new once it holds a conversation", async () => {
		const { harness, sessionId, session } = await openSession();
		session.sessionManager.appendMessage(userMessage("hi"));
		session.sessionManager.appendMessage(makeAssistantMessage("hello"));
		await session.sessionManager.flush();
		const sessionFile = session.sessionManager.getSessionFile()!;

		await harness.agent.closeSession({ sessionId });
		expect(fs.existsSync(sessionFile)).toBe(true);
		const listed = await harness.agent.listSessions({ cwd: harness.cwdA });
		expect(listed.sessions.map(info => info.sessionId)).toContain(sessionId);
	});

	it("supports multiple live ACP sessions with model and lifecycle handlers", async () => {
		const harness = await createHarness();
		const first = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const second = await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
		const secondSession = harness.findSession(second.sessionId);
		if (!secondSession) throw new Error("The second live ACP session was not registered");
		const secondThinking = secondSession.configuredThinkingLevel();
		expectAcpStructure(zNewSessionResponse, first);
		expectAcpStructure(zNewSessionResponse, second);
		expect(first.sessionId).not.toBe(second.sessionId);

		await harness.agent.setSessionConfigOption({ sessionId: first.sessionId, configId: "model", value: MODEL_B });
		await harness.agent.setSessionConfigOption({ sessionId: first.sessionId, configId: "thinking", value: "high" });
		expect(updatesOf(harness, "config_option_update", first.sessionId).length).toBeGreaterThanOrEqual(2);
		expectAcpNotifications(harness.updates);
		const firstSession = harness.findSession(first.sessionId);
		if (!firstSession) throw new Error("The first live ACP session was not registered");
		expect(firstSession).not.toBe(secondSession);
		expect([firstSession.model?.id, firstSession.thinkingLevel]).toEqual([TEST_MODELS[1]!.id, "high"]);
		expect([secondSession.model?.id, secondSession.configuredThinkingLevel()]).toEqual([
			TEST_MODELS[0]!.id,
			secondThinking,
		]);

		firstSession.sessionManager.appendMessage(userMessage("fork me"));
		await firstSession.sessionManager.flush();
		const forked = await harness.agent.unstable_forkSession({
			sessionId: first.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});
		expectAcpStructure(zForkSessionResponse, forked);
		expect(forked.sessionId).not.toBe(first.sessionId);
		expect(harness.findSession(forked.sessionId)?.sessionManager.buildSessionContext().messages).toContainEqual(
			expect.objectContaining({ role: "user", content: "fork me" }),
		);

		await harness.agent.closeSession({ sessionId: forked.sessionId });
		await expect(
			harness.agent.setSessionMode({ sessionId: forked.sessionId, modeId: "default" }),
		).rejects.toMatchObject({ code: -32002 });
	});

	it("advertises plan mode and emits schema-valid mode updates", async () => {
		const { harness, created, sessionId, session } = await openSession({}, () =>
			cfgPlanEnabled.set(Settings.instance, true),
		);
		expectAcpStructure(zNewSessionResponse, created);
		expect(created.modes?.availableModes.map(mode => mode.id)).toEqual(["default", "plan"]);
		const modeConfig = created.configOptions?.find(option => option.id === "mode") as {
			currentValue?: unknown;
			options?: Array<{ value: string }>;
		};
		expect(modeConfig.currentValue).toBe("default");
		expect(modeConfig.options?.map(option => option.value)).toEqual(["default", "plan"]);

		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		expect(session.getPlanModeState()).toMatchObject({
			enabled: true,
			planFilePath: "local://PLAN.md",
			workflow: "parallel",
		});
		expectAcpNotifications(harness.updates);
		expect(modeIds(harness)).toContain("plan");
		expect(configValue(updatesOf(harness, "config_option_update", sessionId).at(-1)!, "mode")).toBe("plan");
		// #1869: plan mode wires a proposal handler so `propose` has an approval path; a missing plan file
		// errors without leaving plan mode.
		await expect(session.peekPlanProposalHandler()!("demo")).rejects.toThrow(/Plan file not found/);
		expect(session.getPlanModeState()?.enabled).toBe(true);

		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.peekPlanProposalHandler()).toBeUndefined();
	});

	it("reports the configured plan model and restores the active model and effort on Default", async () => {
		const { harness, sessionId } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
		});
		await harness.agent.setSessionConfigOption({ sessionId, configId: "thinking", value: "auto" });
		const entered = await harness.agent.setSessionConfigOption({ sessionId, configId: "mode", value: "plan" });
		expect([configValue(entered, "mode"), configValue(entered, "model"), configValue(entered, "thinking")]).toEqual([
			"plan",
			MODEL_B,
			"high",
		]);
		const planUpdate = updatesOf(harness, "config_option_update", sessionId).at(-1)!;
		expect([configValue(planUpdate, "model"), configValue(planUpdate, "thinking")]).toEqual([MODEL_B, "high"]);

		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		const restored = updatesOf(harness, "config_option_update", sessionId).at(-1)!;
		expect([
			configValue(restored, "mode"),
			configValue(restored, "model"),
			configValue(restored, "thinking"),
		]).toEqual(["default", MODEL_A, "auto"]);
	});

	it("defers the plan model switch until the current ACP turn ends", async () => {
		const switched = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession(
			{
				sessionUpdateObserver: notification => {
					if (
						notification.update.sessionUpdate === "config_option_update" &&
						configValue(notification.update, "model") === MODEL_B
					)
						switched.resolve();
				},
			},
			() => {
				cfgPlanEnabled.set(Settings.instance, true);
				Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
			},
		);
		const held = holdAcpResponse(session);
		const currentTurn = promptText(harness, sessionId, "Finish the current task");
		try {
			await held.started;
			expect(session.isRunActive).toBe(true);
			const entered = await harness.agent.setSessionConfigOption({ sessionId, configId: "mode", value: "plan" });
			expect([configValue(entered, "mode"), configValue(entered, "model")]).toEqual(["plan", MODEL_A]);
			expect(session.model).toMatchObject({ provider: TEST_MODELS[0]!.provider, id: TEST_MODELS[0]!.id });
			held.release();
			expect((await currentTurn).stopReason).toBe("end_turn");
			await switched.promise;
			expect(session.isRunActive).toBe(false);
			acpSessionFixture(session).mock.fallback = { content: ["Drafted the plan"] };
			expect((await promptText(harness, sessionId, "Draft a plan")).stopReason).toBe("end_turn");
			expect(session.messages.findLast(message => message.role === "assistant")).toMatchObject({
				api: TEST_MODELS[1]!.api,
				provider: TEST_MODELS[1]!.provider,
				model: TEST_MODELS[1]!.id,
			});
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([
				"Finish the current task",
				"Draft a plan",
			]);
		} finally {
			held.release();
			await session.abort();
			await currentTurn;
		}

		const applied = updatesOf(harness, "config_option_update", sessionId).at(-1)!;
		expect([configValue(applied, "model"), configValue(applied, "thinking")]).toEqual([MODEL_B, "high"]);
	});

	it("plan-proposal handler approves the agent-named plan and exits plan mode on submit", async () => {
		const { harness, session, writePlan } = await openPlanSession(
			{ elicitationHandler: async () => ({ action: "accept", content: { value: "Approve and execute" } }) },
			() => Settings.instance.setModelRole("plan", `${MODEL_A}:high`),
		);
		const planPath = await writePlan("words-counter-plan.md");
		const entered = updatesOf(harness, "config_option_update").at(-1)!;
		expect(configValue(entered, "thinking")).toBe("high");
		const before = harness.updates.length;
		const result = (await session.peekPlanProposalHandler()!("words-counter")) as PlanResult;

		expect(result.details).toMatchObject({
			title: "words-counter",
			planFilePath: "local://words-counter-plan.md",
			planExists: true,
		});
		expect(result.content[0]?.text).toMatch(/Plan approved/);
		expect(await Bun.file(planPath).exists()).toBe(true);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.peekPlanProposalHandler()).toBeUndefined();
		expect(session.getPlanReferencePath()).toBe("local://words-counter-plan.md");
		expect(modeIds(harness, before)).toContain("default");
		const restored = updatesOf(harness, "config_option_update", undefined, before).at(-1)!;
		expect([configValue(restored, "mode"), configValue(restored, "thinking")]).toEqual(["default", "off"]);
	});

	it("plan-proposal without elicitation form does not exit plan mode", async () => {
		const elicitations: CreateElicitationRequest[] = [];
		// Explicit empty capabilities: the client advertises no elicitation.form, but the
		// handler records any elicitation/create request the agent makes anyway.
		const { session, writePlan } = await openPlanSession({
			clientCapabilities: {},
			elicitationHandler: async request => {
				elicitations.push(request);
				return { action: "cancel" };
			},
		});
		await writePlan("words-counter-plan.md");
		const text = ((await session.peekPlanProposalHandler()!("words-counter")) as PlanResult).content[0]?.text ?? "";

		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(elicitations).toHaveLength(0);
		// The refusal reaches the agent only as this tool result: it must stop the agent from
		// calling `propose` again on this client, and must not send it back into a refinement loop.
		expect(text).toMatch(/Do not call propose again/);
		expect(text).not.toMatch(/Plan refinement requested/);
	});

	it("plan-proposal refusal on a client without form gives a way forward through the Default mode switch", async () => {
		const { session, writePlan } = await openPlanSession({ clientCapabilities: {} });
		await writePlan("words-counter-plan.md");
		const text = ((await session.peekPlanProposalHandler()!("words-counter")) as PlanResult).content[0]?.text ?? "";

		// The refusal is the agent's only instruction on this client. The client can still present
		// its mode selector (session/set_mode), so the refusal names that path instead of a retry.
		expect(text).toMatch(/switch the session to Default mode/);
	});

	it("plan-proposal refusal keeps plan mode off after a Default switch during the plan read", async () => {
		const { harness, sessionId, session, writePlan } = await openPlanSession({ clientCapabilities: {} });
		await writePlan("words-counter-plan.md");
		const pending = session.peekPlanProposalHandler()!("words-counter");
		// The handler awaits the plan read before it refuses; the switch lands in that window.
		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		const text = ((await pending) as PlanResult).content[0]?.text ?? "";

		expect(session.getPlanModeState()?.enabled).toBeFalsy();
		expect(text).not.toMatch(/Plan mode stays on/);
	});

	it("plan-proposal handler autosaves the approved plan without leaking the path", async () => {
		const { harness, session, writePlan } = await openPlanSession(
			{ elicitationHandler: async () => ({ action: "accept", content: { value: "Approve and execute" } }) },
			() => cfgPlanAutosave.set(Settings.instance, true),
		);
		await writePlan("words-counter-plan.md");
		const text = ((await session.peekPlanProposalHandler()!("words-counter")) as PlanResult).content[0]?.text ?? "";

		expect(text).toMatch(/Plan approved/);
		expect(text).not.toContain(harness.cwdA);
		expect(text).not.toContain("autosaved to");
		expect(await Bun.file(path.join(harness.cwdA, ".omp", "plans", "WORDS_COUNTER_PLAN.md")).text()).toBe(PLAN_TEXT);
		expect(session.getPlanModeState()).toBeUndefined();
	});

	it("plan-proposal handler approves and notes autosave failure without the path", async () => {
		const { harness, session, writePlan } = await openPlanSession(
			{
				elicitationHandler: async () => ({ action: "accept", content: { value: "Approve and execute" } }),
			},
			async harness => {
				const blocker = path.join(harness.cwdA, "blocker");
				await Bun.write(blocker, "x");
				cfgPlanAutosave.set(Settings.instance, true);
				cfgPlanAutosaveDir.set(Settings.instance, path.join(blocker, "sub"));
			},
		);
		await writePlan("words-counter-plan.md");
		const text = ((await session.peekPlanProposalHandler()!("words-counter")) as PlanResult).content[0]?.text ?? "";

		expect(text).toMatch(/Plan approved/);
		expect(text).toMatch(/autosave failed/);
		expect(text).not.toContain(harness.cwdA);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.getPlanReferencePath()).toBe("local://words-counter-plan.md");
	});

	it("plan-proposal handler treats dismissed elicitation as refine, never approves (#1870)", async () => {
		const { harness, session, writePlan, resolveLocal } = await openPlanSession({
			elicitationHandler: async () => ({ action: "cancel" }),
		});
		const planPath = await writePlan("PLAN.md");
		const before = harness.updates.length;

		expect(await session.peekPlanProposalHandler()!("words-counter")).toMatchObject({
			details: { planFilePath: "local://PLAN.md", title: "words-counter", planExists: true },
		});
		expect(await Bun.file(planPath).exists()).toBe(true);
		expect(await Bun.file(resolveLocal("words-counter.md")).exists()).toBe(false);
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.peekPlanProposalHandler()).toBeInstanceOf(Function);
		expect(modeIds(harness, before)).not.toContain("default");
	});

	it("keeps running when the client is gone before the bootstrap updates go out", async () => {
		// A client that disconnects right after `session/new` fails every later write.
		let disconnected = false;
		const refused = Promise.withResolvers<void>();
		const { harness, sessionId } = await openWithFakeTimers(
			{
				sessionUpdateHook: () => {
					if (!disconnected) return;
					refused.resolve();
					throw new TypeError("Cannot write to a WritableStream that is closing or closed");
				},
			},
			false,
		);
		disconnected = true;
		await advanceBootstrapGuard();
		vi.useRealTimers();
		// Building the command list reads skills and commands from disk: the first write lands later.
		// An unhandled rejection from that write fails this test.
		await refused.promise;
		await Bun.sleep(1);
		// The session survives the failed delivery.
		expect(harness.findSession(sessionId)).toBeDefined();
	});

	it("buffers compaction notifications until the client knows the session", async () => {
		const delivered = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openWithFakeTimers(
			{
				extNotificationObserver: method => {
					if (method === "_omp/compaction/end") delivered.resolve();
				},
			},
			false,
		);
		emitAcpLifetimeEvent(session, { type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		expect(harness.extNotifications).toEqual([]);
		await advanceBootstrapGuard();
		emitAcpLifetimeEvent(session, {
			type: "auto_compaction_end",
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: true,
		});
		await delivered.promise;

		expect(harness.extNotifications).toEqual([
			{ method: "_omp/compaction/start", params: { sessionId, reason: "threshold", action: "context-full" } },
			{
				method: "_omp/compaction/end",
				params: expect.objectContaining({ sessionId, action: "context-full", aborted: false, willRetry: true }),
			},
		]);
	});

	it("buffers retry starts until the client knows the session and strips local error diagnostics", async () => {
		const delivered = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openWithFakeTimers(
			{
				extNotificationObserver: method => {
					if (method === "_omp/retry/end") delivered.resolve();
				},
			},
			false,
		);
		const errorMessage = "503 Service Unavailable";
		const contextFit = "Fallback skipped for context fit: local/tiny-window.";
		emitAcpLifetimeEvent(session, {
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 2,
			delayMs: 500,
			errorMessage: `${errorMessage}\nraw-http-request=/tmp/omp-test-request.json`,
		});
		expect(harness.extNotifications).toEqual([]);

		await advanceBootstrapGuard();
		emitAcpLifetimeEvent(session, {
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: `${errorMessage}\nraw-http-request-save-failed=permission denied\n\n${contextFit}`,
		});
		await delivered.promise;

		expect(harness.extNotifications).toEqual([
			{ method: "_omp/retry/start", params: { sessionId, attempt: 1, maxAttempts: 2, delayMs: 500, errorMessage } },
			{
				method: "_omp/retry/end",
				params: { sessionId, attempt: 1, success: false, finalError: `${errorMessage}\n\n${contextFit}` },
			},
		]);
	});

	// Internal callers (slash commands, prewalk hand-offs, retry-fallback) change the session directly;
	// once lifetime delivery opens, clients must still see a `config_option_update`.
	it.each([
		{ configId: "thinking", value: "high", change: (s: AgentSession) => s.setThinkingLevel(ThinkingLevel.High) },
		{ configId: "model", value: MODEL_B, change: (s: AgentSession) => s.setModel(TEST_MODELS[1]!) },
	])("pushes config_option_update when $configId changes internally", async ({ configId, value, change }) => {
		const delivered = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openWithFakeTimers({
			sessionUpdateObserver: notification => {
				if (notification.update.sessionUpdate === "config_option_update") delivered.resolve();
			},
		});
		const before = harness.updates.length;
		await change(session);
		await delivered.promise;
		const updates = updatesOf(harness, "config_option_update", sessionId, before);
		expect(updates.length).toBeGreaterThanOrEqual(1);
		expectAcpNotifications(harness.updates);
		expect(configValue(updates[0]!, configId)).toBe(value);

		const afterChange = harness.updates.length;
		await change(session);
		expect(harness.updates.length).toBe(afterChange);
	});

	it("suppresses lifetime config_option_update during the bootstrap window until a prompt arrives (#1060)", async () => {
		const { harness, sessionId, session } = await openWithFakeTimers({}, false);
		session.setThinkingLevel(ThinkingLevel.Medium);
		expect(updatesOf(harness, "config_option_update", sessionId)).toHaveLength(0);
		// A prompt establishes that the client knows the session: /effort pushes exactly one update before the timer.
		await promptText(harness, sessionId, "/effort high");
		expect(updatesOf(harness, "config_option_update", sessionId)).toHaveLength(1);
	});

	it.each([
		["thinking", "high"],
		["model", MODEL_B],
	])("emits a single config_option_update per setSessionConfigOption(%s) call", async (configId, value) => {
		const { harness, sessionId } = await openWithFakeTimers();
		const before = harness.updates.length;
		const response = await harness.agent.setSessionConfigOption({ sessionId, configId, value });
		expect(updatesOf(harness, "config_option_update", sessionId, before)).toHaveLength(1);
		expectAcpNotifications(harness.updates);
		expect(configValue(response, configId)).toBe(value);
	});

	it("delivers a single /effort config update before resolving the command", async () => {
		const completionOrder: string[] = [];
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let holdConfig = false;
		const { harness, sessionId, session } = await openWithFakeTimers({
			sessionUpdateHook: async notification => {
				if (holdConfig && notification.update.sessionUpdate === "config_option_update") {
					blocked.resolve();
					await release.promise;
					completionOrder.push("notification");
				}
			},
		});
		vi.useRealTimers();
		holdConfig = true;
		const before = harness.updates.length;
		const prompt = promptText(harness, sessionId, "/effort high").then(response => {
			completionOrder.push("response");
			return response;
		});
		await blocked.promise;
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			release.resolve();
			expect((await prompt).stopReason).toBe("end_turn");
			expect(completionOrder).toEqual(["notification", "response"]);
			const updates = updatesOf(harness, "config_option_update", undefined, before);
			expect(updates).toHaveLength(1);
			expect(configValue(updates[0]!, "thinking")).toBe("high");
			expect(session.thinkingLevel).toBe(ThinkingLevel.High);
		} finally {
			release.resolve();
			await prompt;
		}
	});

	it.each(["pending", "completed"] as const)(
		"pushes exactly one /effort update when bootstrap is %s at delivery",
		async bootstrapAtNotification => {
			const outputStarted = Promise.withResolvers<void>();
			const releaseOutput = Promise.withResolvers<void>();
			const { harness, sessionId } = await openWithFakeTimers(
				{
					sessionUpdateHook: async notification => {
						if (notification.update.sessionUpdate === "agent_message_chunk") {
							outputStarted.resolve();
							await releaseOutput.promise;
						}
					},
				},
				false,
			);
			const before = harness.updates.length;
			const prompt = promptText(harness, sessionId, "/effort high");
			try {
				await outputStarted.promise;
				if (bootstrapAtNotification === "completed") await advanceBootstrapGuard();
				releaseOutput.resolve();
				expect((await prompt).stopReason).toBe("end_turn");
				const updates = updatesOf(harness, "config_option_update", sessionId, before);
				expect(updates).toHaveLength(1);
				expect(configValue(updates[0]!, "thinking")).toBe("high");
				expectAcpNotifications(harness.updates.slice(before));
			} finally {
				releaseOutput.resolve();
				await prompt;
			}
		},
	);

	it("lists role selectors for ACP mobile voice settings", async () => {
		const harness = await createHarness();
		const result = (await harness.agent.extMethod("speech.models.list", {})) as Record<string, unknown> & {
			speechToText: { models: Array<{ value: string }> };
			textToSpeech: { models: Array<{ value: string; voices: unknown[] }>; voices: unknown[] };
		} & { textToSpeech: { speeds: Array<{ value: unknown }> } };

		expect(result).toMatchObject({
			settings: {
				speechToTextModel: "modelRoles.dictation",
				textToSpeechModel: "modelRoles.speech",
				textToSpeechVoice: "tts.localVoice",
				speechVoice: "speech.voice",
				textToSpeechSpeed: "tts.localSpeed",
				speechSpeed: "speech.speed",
			},
			defaults: {
				speechToTextModel: "local/fluid-speech-pro",
				textToSpeechModel: "local/phonon-31m",
				voice: "harper",
				speed: 1,
			},
			speechToText: { setting: "modelRoles.dictation", defaultValue: "local/fluid-speech-pro" },
			textToSpeech: {
				modelSetting: "modelRoles.speech",
				voiceSetting: "tts.localVoice",
				speechVoiceSetting: "speech.voice",
				speedSetting: "tts.localSpeed",
				speechSpeedSetting: "speech.speed",
				defaultModel: "local/phonon-31m",
				defaultVoice: "harper",
				defaultSpeed: 1,
				speedRange: { min: 0.8, max: 1.3 },
			},
		});
		expect(result.speechToText.models).toContainEqual(
			expect.objectContaining({ value: "local/nemotron-streaming-en-0.6b" }),
		);
		expect(result.textToSpeech.models.map(model => model.value)).toEqual(["local/phonon-31m"]);
		expect(result.textToSpeech.models[0]?.voices).toEqual(result.textToSpeech.voices);
		// Speed presets are numbers so clients can write them straight into the numeric settings.
		expect(result.textToSpeech.speeds.map(speed => speed.value)).toEqual([0.8, 0.9, 1, 1.1, 1.2, 1.3]);
	});

	it("accepts OMP extension methods and rejects unknown unprefixed methods", async () => {
		const harness = await createHarness();
		const result = await harness.agent.extMethod("_omp/sessions/listAll", { limit: 2 });
		expect(Array.isArray(result.sessions)).toBe(true);
		expect(typeof result.total).toBe("number");
		await expect(harness.agent.extMethod("omp/sessions/listAll", { limit: 2 })).rejects.toThrow(
			"Unknown ACP ext method",
		);
	});

	it("lists extension modules configured for the requested project, not the ACP process", async () => {
		const harness = await createHarness();
		const other = path.join(harness.cwdA, "other");
		const target = path.join(harness.cwdB, "fleet");
		await Bun.write(path.join(other, "package.json"), JSON.stringify({ omp: { extensions: ["./wrong.ts"] } }));
		await Bun.write(path.join(other, "wrong.ts"), "export default function wrong() {}\n");
		await Bun.write(path.join(target, "package.json"), JSON.stringify({ omp: { extensions: ["./hello.ts"] } }));
		await Bun.write(path.join(target, "hello.ts"), "export default function hello() {}\n");
		await Bun.write(path.join(harness.cwdA, ".omp", "config.yml"), "extensions:\n  - ./other\n");
		await Bun.write(
			path.join(harness.cwdB, ".omp", "config.yml"),
			"extensions:\n  - ./fleet\ndisabledExtensions:\n  - extension-module:hello\n",
		);
		cfgExtensions.set(Settings.instance, [other]);

		const result = await harness.agent.extMethod("_omp/extensions", { cwd: harness.cwdB });
		const ids = (result.extensions as Array<{ id: string }>).map(extension => extension.id);
		expect(result.extensions).toContainEqual(
			expect.objectContaining({
				id: "extension-module:hello",
				path: path.join(target, "hello.ts"),
				state: "disabled",
				disabledReason: "item-disabled",
				source: expect.objectContaining({ level: "project" }),
			}),
		);
		expect(ids).not.toContain("extension-module:wrong");
	});

	const steer = (harness: AgentHarness, params: unknown) =>
		harness.agent.extMethod("_session/steering", params as Record<string, unknown>);

	it("injects into a running turn through joinActiveTurn, flattening blocks", async () => {
		const { harness, sessionId, session } = await openSession();
		const held = holdAcpResponse(session);
		const turn = promptText(harness, sessionId, "Continue the existing task");
		try {
			await held.started;
			expect(session.isRunActive).toBe(true);
			expect(
				await steer(harness, {
					sessionId,
					prompt: [
						{ type: "text", text: "use the existing parser" },
						TEST_IMAGE,
						{ type: "resource_link", uri: "file:///plan.md", name: "plan" },
					],
				}),
			).toEqual({ outcome: "injected", queue: "steering" });
			expect(acpSessionFixture(session).joinSpy).toHaveBeenCalledWith(
				"use the existing parser\n\nplan",
				[TEST_IMAGE],
				{ queue: "steering" },
			);
			expect(session.getQueuedMessages().steering).toEqual(["use the existing parser\n\nplan"]);
			expect(
				await steer(harness, {
					sessionId,
					prompt: "then run the tests",
					_meta: { steering: { queue: "followUp" } },
				}),
			).toEqual({ outcome: "injected", queue: "followUp" });
			expect(session.getQueuedMessages().followUp).toEqual(["then run the tests"]);
		} finally {
			await harness.agent.cancel({ sessionId });
			held.release();
			await turn;
		}
	});

	it("steers a turn whose prompt is still dispatching instead of queueing a second prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		const dispatch = holdApiKey(session.modelRegistry);
		const held = holdAcpResponse(session);
		const turn = promptText(harness, sessionId, "original task");
		try {
			await dispatch.reached;
			const pending = steer(harness, { sessionId, prompt: [{ type: "text", text: "use the existing parser" }] });
			expect(await settlesThisTick(pending)).toBe(false);
			dispatch.release();
			await held.started;
			expect(await pending).toEqual({ outcome: "injected", queue: "steering" });
			expect(session.getQueuedMessages().steering).toEqual(["use the existing parser"]);
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["original task"]);
		} finally {
			dispatch.release();
			await harness.agent.cancel({ sessionId });
			held.release();
			await turn;
		}
	});

	it("hands a steer that outlives its turn back to the host instead of stranding it", async () => {
		const { harness, sessionId, session } = await openSession();
		const held = holdAcpResponse(session);
		const turn = promptText(harness, sessionId, "Finish before admission");
		try {
			await held.started;
			acpSessionFixture(session).joinSpy.mockImplementation(async (text, images, options) => {
				held.release();
				await turn;
				await session.waitForRunEnd();
				return AgentSession.prototype.joinActiveTurn.call(session, text, images, options);
			});
			expect(await steer(harness, { sessionId, prompt: [{ type: "text", text: "parser" }] })).toEqual({
				outcome: "promptRequired",
				queue: "steering",
			});
			expect(
				await steer(harness, {
					sessionId,
					prompt: [{ type: "text", text: "tests" }],
					_meta: { steering: { queue: "followUp" } },
				}),
			).toEqual({ outcome: "promptRequired", queue: "followUp" });
			expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
			expect(acpSessionFixture(session).mock.calls).toHaveLength(1);
		} finally {
			held.release();
			await turn;
		}
	});

	it("leaves an idle prompt unconsumed whether or not idleBehavior is set", async () => {
		const { harness, sessionId, session } = await openSession();
		for (const _meta of [{ steering: { idleBehavior: "promptRequired" } }, undefined]) {
			expect(await steer(harness, { sessionId, prompt: [{ type: "text", text: "task" }], _meta })).toEqual({
				outcome: "promptRequired",
				queue: "steering",
			});
		}
		expect([
			acpSessionFixture(session).steerSpy.mock.calls.map(([text, images]) => ({ text, images: images ?? [] })),
			acpSessionFixture(session).followUpSpy.mock.calls.map(([text, images]) => ({ text, images: images ?? [] })),
			acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text),
		]).toEqual([[], [], []]);
	});

	it("reports a failed outcome when the session refuses the steer", async () => {
		const { harness, sessionId, session } = await openSession();
		const held = holdAcpResponse(session);
		const turn = promptText(harness, sessionId, "Keep the turn running");
		try {
			await held.started;
			acpSessionFixture(session).joinSpy.mockRejectedValue(new Error("cannot steer"));
			expect(await steer(harness, { sessionId, prompt: [{ type: "text", text: "please" }] })).toEqual({
				outcome: "failed",
				reason: "cannot steer",
			});
		} finally {
			await harness.agent.cancel({ sessionId });
			held.release();
			await turn;
		}
	});

	it("rejects unknown sessions and malformed params as invalid params", async () => {
		const { harness, sessionId } = await openSession();
		const text = [{ type: "text", text: "hi" }];
		await expect(steer(harness, { sessionId: "missing-session", prompt: text })).rejects.toThrow("unknown session");
		for (const params of [{ sessionId, prompt: 42 }, { sessionId, prompt: [] }, { prompt: text }]) {
			await expect(steer(harness, params)).rejects.toThrow("Invalid params");
		}
		const malformedPrompts: unknown[] = [
			[null],
			[{ type: "image" }],
			[{ type: "text" }],
			[{ type: "resource" }],
			[{ type: "resource", resource: { uri: "file:///x" } }],
			[{ type: "resource", resource: { uri: "file:///x", mimeType: "text/plain" } }],
			[{ type: "resource", resource: { uri: "file:///x", blob: "<base64>", mimeType: "image/png", text: 7 } }],
			[{ type: "resource", resource: { uri: "file:///x", text: 7 } }],
			[{ type: "resource", resource: { uri: "file:///x", blob: "<base64>", mimeType: 7 } }],
			[{ type: "nope", text: "hi" }],
			[{ type: "constructor" }],
			[{ type: "resource_link", uri: "file:///x", title: 5 }],
			[{ type: "resource_link", uri: "file:///x", mimeType: 7 }],
			[{ type: "resource_link", uri: "file:///x", description: 7 }],
			[{ type: "resource_link", uri: "file:///x", size: "large" }],
		];
		const badParams = [null, "steer", 42, { sessionId: "missing-session", prompt: text }];
		for (const params of [...badParams, ...malformedPrompts.map(prompt => ({ sessionId, prompt }))]) {
			const error = await rejection(steer(harness, params));
			expect(error).toBeInstanceOf(RequestError);
			expect((error as RequestError).code).toBe(-32602);
		}

		// Legal edge shapes: both resource arms as strings (text wins), and a `null` resource_link title.
		for (const prompt of [
			[{ type: "resource", resource: { uri: "file:///x", blob: "<base64>", text: "text wins" } }],
			[{ type: "resource_link", uri: "file:///x", title: null }],
		]) {
			expect(await steer(harness, { sessionId, prompt })).toEqual({
				outcome: "promptRequired",
				queue: "steering",
			});
		}
	});

	it("replays stored plain-string user prompts without changing their text", async () => {
		const text = " \tKeep this spacing.\r\nSecond line.\n\n";
		const { harness } = await replay([userMessage(text), userMessage(""), makeAssistantMessage("Stored reply.")]);
		const chunks = updatesOf(harness, "user_message_chunk");

		expect(chunks.map(update => update.content)).toEqual([{ type: "text", text }]);
		expect(getChunkMessageId(chunks[0]!)).toBeDefined();
		expect(chunkTexts(harness)).toEqual(["Stored reply."]);
		expectAcpNotifications(harness.updates);
	});

	it("replays messageIds and returns turn usage for prompts", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("hello"), makeAssistantMessage("reply", "reasoning")]);
		const loaded = await loadSession(harness, stored.sessionId);
		expectAcpStructure(zLoadSessionResponse, loaded);
		const replayed = harness.updates
			.filter(n => n.sessionId === stored.sessionId)
			.map(n => n.update)
			.filter(update =>
				["user_message_chunk", "agent_message_chunk", "agent_thought_chunk"].includes(update.sessionUpdate),
			);
		expect(replayed.every(update => getChunkMessageId(update) !== undefined)).toBe(true);
		const assistantIds = replayed
			.filter(update => update.sessionUpdate !== "user_message_chunk")
			.map(getChunkMessageId);
		expect(new Set(assistantIds).size).toBe(1);

		const live = await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
		const response = await promptText(harness, live.sessionId, "ping");
		expectAcpStructure(zPromptResponse, response);
		expectAcpNotifications(harness.updates);
		expect(response.usage).toEqual({
			inputTokens: 10,
			outputTokens: 5,
			cachedReadTokens: 2,
			cachedWriteTokens: 1,
			totalTokens: 18,
		});
		expect(updatesOf(harness, "agent_message_chunk", live.sessionId).some(u => getChunkMessageId(u))).toBe(true);
	});

	const lastCost = (harness: AgentHarness, sessionId: string) =>
		(updatesOf(harness, "usage_update", sessionId).at(-1) as { cost?: { amount: number } } | undefined)?.cost?.amount;

	it("adds background subagent spend to usage_update cost (#19102)", async () => {
		const { harness, sessionId, session } = await openSession();
		spyOn(session, "getContextUsage").mockReturnValue({ contextWindow: 1000, tokens: 10, percent: 1 });
		session.sessionManager.appendMessage(costing(1));
		// A blocking `task` result carries its child's $0.30; a background spawn's carries nothing.
		session.sessionManager.appendMessage(toolResult("blocking", "task", "done", { usage: costing(0.3).usage }));
		await session.sessionManager.ensureOnDisk();
		const rootFile = session.sessionManager.getSessionFile()!;
		const child = (id: string, cost: number): AgentRef => ({
			id,
			displayName: id,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: path.join(rootFile.slice(0, -".jsonl".length), `${id}.jsonl`),
			generation: 0,
			createdAt: 0,
			lastActivity: 0,
			history: { metrics: { tokens: 1, requests: 1, tools: 0, cost, durationMs: 0 } },
		});
		// ACP registers the root itself as `kind: "main"` under `acp:<id>`; it is not part of its own tree.
		const rootRef: AgentRef = { ...child(`acp:${sessionId}`, 1.3), kind: "main", sessionFile: rootFile };
		const list = spyOn(AgentRegistry.global(), "list").mockReturnValue([
			rootRef,
			child("Blocking", 0.3),
			child("Background", 0.2),
		]);
		try {
			await promptText(harness, sessionId, "ping");
		} finally {
			list.mockRestore();
		}
		expect(lastCost(harness, sessionId)).toBeCloseTo(1.5, 10);
	});

	it("counts a loaded session's persisted background subagent spend (#19102)", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("spawn"), costing(1)]);
		// A background child from before the restart: only its own transcript records its spend.
		const artifacts = stored.sessionManager.getSessionFile()!.slice(0, -".jsonl".length);
		const child = SessionManager.create(harness.cwdA, artifacts);
		child.appendMessage(userMessage("probe"));
		child.appendMessage(costing(0.2));
		await child.ensureOnDisk();
		await child.flush();
		await child.close();

		try {
			await loadSession(harness, stored.sessionId);
			spyOn(harness.sessions.at(-1)!, "getContextUsage").mockReturnValue({
				contextWindow: 1000,
				tokens: 10,
				percent: 1,
			});
			await promptText(harness, stored.sessionId, "ping");
			expect(lastCost(harness, stored.sessionId)).toBeCloseTo(1.2, 10);
		} finally {
			for (const ref of AgentRegistry.global().list()) {
				if (ref.sessionFile?.startsWith(artifacts)) AgentRegistry.global().unregister(ref.id);
			}
		}
	});

	it("loads a session stored under a legacy/hashed project directory (#7779)", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("legacy hello"), makeAssistantMessage("legacy reply")]);
		const sessionFile = stored.sessionManager.getSessionFile()!;
		await stored.dispose();
		// Hashed-directory era (#7397, reverted in #7656): a project dir the cwd-scoped scan never produces.
		const cwdDerivedDir = path.dirname(sessionFile);
		await fs.promises.rename(cwdDerivedDir, path.join(path.dirname(cwdDerivedDir), `home-cwd-a-${"a".repeat(64)}`));

		const loaded = await loadSession(harness, stored.sessionId);
		expectAcpStructure(zLoadSessionResponse, loaded);
		expect(chunkTexts(harness, stored.sessionId)).toContain("legacy reply");
	});

	it.each([
		{ text: "Final visible answer.", thinking: "Considering." },
		{ text: "Composed offline.", thinking: "planning" },
	])("delivers the streamed final text exactly once ($text)", async ({ text, thinking }) => {
		const { harness, sessionId, session } = await openSession();
		acpSessionFixture(session).mock.push({ content: [{ type: "thinking", thinking }, text] });

		const response = await promptText(harness, sessionId, "Say hello");
		expectAcpStructure(zPromptResponse, response);
		expect(response.stopReason).toBe("end_turn");
		expectAcpNotifications(harness.updates);
		const messageChunks = updatesOf(harness, "agent_message_chunk", sessionId);
		expect(chunkTexts(harness, sessionId)).toEqual([text]);
		const thoughts = updatesOf(harness, "agent_thought_chunk", sessionId);
		if (thoughts.length > 0) {
			expect(thoughts).toHaveLength(1);
			expect(getChunkMessageId(messageChunks[0]!)).toBe(getChunkMessageId(thoughts[0]!));
		}
	});

	it.each([
		{ name: "unsupported model", errorMessage: "400 The requested model is not supported." },
		{ name: "upstream failure", errorMessage: "upstream stream failed" },
		{ name: "missing text", errorMessage: "" },
	])("reports the terminal provider failure without duplicating error text ($name)", async ({ errorMessage }) => {
		const { harness, sessionId, session } = await openSession();
		const { mock } = acpSessionFixture(session);
		mock.push({ stopReason: "error", errorMessage });

		await expect(promptText(harness, sessionId, "Say hello")).rejects.toMatchObject({
			code: -32603,
			data: { provider: mock.provider, model: mock.id },
		});
		expectAcpNotifications(harness.updates);
		expect(chunkTexts(harness, sessionId)).toEqual(errorMessage === "" ? [] : [errorMessage]);
	});

	describe("provider outcomes over the ACP transport", () => {
		afterEach(disposeTestSessions);

		const quotaFailure = {
			stopReason: "error",
			errorMessage: "429 quota exceeded for this account",
		} satisfies MockResponse;
		const transientError = { throw: "503 service unavailable: overloaded_error" };
		const answer = { content: ["Final answer."] };
		const toolCall = (name: string): MockResponse => ({
			content: [{ type: "toolCall", id: "toolu_probe", name, arguments: {} }],
		});
		const cases: Array<{
			name: string;
			responses: MockResponse[];
			outcome: "error" | "end_turn" | "refusal" | "max_tokens";
			retry?: boolean;
			text?: string[];
			nextPrompt?: boolean;
			toolStatus?: "completed" | "failed";
		}> = [
			{
				name: "permanent quota failure",
				responses: [quotaFailure],
				outcome: "error",
				text: [quotaFailure.errorMessage],
			},
			{
				name: "provider failure without error text",
				responses: [{ stopReason: "error", errorMessage: "" }],
				outcome: "error",
				text: [],
				nextPrompt: true,
			},
			{
				name: "refused provider connection",
				responses: [
					{ stopReason: "error", errorMessage: "Couldn't connect to the API host (connection refused)." },
				],
				outcome: "error",
			},
			{ name: "retry exhaustion", responses: [transientError, transientError], retry: true, outcome: "error" },
			{ name: "retry recovery", responses: [transientError, answer], retry: true, outcome: "end_turn" },
			{
				name: "provider failure after a completed tool",
				responses: [toolCall("probe"), quotaFailure],
				outcome: "error",
				toolStatus: "completed",
			},
			{
				name: "successful response after a failed tool",
				responses: [toolCall("missing_tool"), answer],
				outcome: "end_turn",
				toolStatus: "failed",
			},
			{
				name: "model refusal",
				responses: [{ stopReason: "error", errorMessage: "The model refused to answer." }],
				outcome: "refusal",
			},
			{
				name: "structured content filter without error text",
				responses: [{ stopReason: "error", stopDetails: { type: "sensitive" }, errorMessage: "" }],
				outcome: "refusal",
			},
			{
				name: "model token limit",
				responses: [{ stopReason: "length", content: ["Partial answer."] }],
				outcome: "max_tokens",
			},
		];

		it.each(cases)(
			"reports $outcome for $name",
			async ({ responses, outcome, retry, text, nextPrompt, toolStatus }) => {
				const cwd = harnessDir().path();
				const probe: AgentTool = {
					name: "probe",
					label: "Probe",
					description: "Return a result",
					parameters: type({}),
					execute: async () => ({ content: [{ type: "text", text: "Tool succeeded." }], details: undefined }),
				};
				const { session, mock } = createTestSession({
					responses: nextPrompt ? [...responses, answer] : responses,
					sessionManager: SessionManager.inMemory(cwd),
					settings: {
						"retry.enabled": retry ?? false,
						"retry.baseDelayMs": 5,
						"retry.maxDelayMs": 100,
						"retry.maxRetries": 1,
						"retry.modelFallback": false,
					},
					tools: [probe],
					config: { toolRegistry: new Map([[probe.name, probe]]) },
				});
				const updates: SessionUpdate[] = [];
				const clientToAgent = new TransformStream<Uint8Array>();
				const agentToClient = new TransformStream<Uint8Array>();
				const client = new ClientSideConnection(
					() => ({
						requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
						sessionUpdate: async ({ update }) => void updates.push(update),
					}),
					ndJsonStream(clientToAgent.writable, agentToClient.readable),
				);
				const server = createAcpConnection(
					ndJsonStream(agentToClient.writable, clientToAgent.readable),
					async () => session,
				);
				try {
					await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
					const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
					const prompt = () => client.prompt({ sessionId, prompt: [{ type: "text", text: "Respond." }] });
					if (outcome === "error") {
						await expect(prompt()).rejects.toMatchObject({
							code: -32603,
							data: { provider: mock.provider, model: mock.id },
						});
					} else {
						expect((await prompt()).stopReason).toBe(outcome);
					}
					expect(mock.calls).toHaveLength(responses.length);
					const chunks = updates.flatMap(update =>
						update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
							? [update.content.text]
							: [],
					);
					if (text !== undefined) expect(chunks).toEqual(text);
					if (outcome === "end_turn") expect(chunks.at(-1)).toBe("Final answer.");
					if (toolStatus) expect(toolUpdates(updates, "toolu_probe").at(-1)?.status).toBe(toolStatus);
					if (nextPrompt) {
						// A rejected prompt releases the turn so a client can prompt again.
						expect((await prompt()).stopReason).toBe("end_turn");
					}
					await client.closeSession({ sessionId });
				} finally {
					await clientToAgent.writable.close();
					await server.closed;
					await agentToClient.writable.close();
					await client.closed;
				}
			},
		);
	});

	it("replays assistant tool calls and matching results without duplicating the start", async () => {
		const { updates } = await replay([
			userMessage("run tests"),
			{
				...makeAssistantMessage(""),
				content: [{ type: "toolCall", id: "toolu_bash", name: "bash", arguments: { command: "npm test" } }],
				stopReason: "toolUse",
			},
			toolResult("toolu_bash", "bash", "tests passed"),
		]);
		const tool = toolUpdates(updates, "toolu_bash");
		const starts = tool.filter(update => update.sessionUpdate === "tool_call");
		expect(starts).toEqual([
			expect.objectContaining({
				rawInput: { command: "npm test" },
				content: expect.arrayContaining([{ type: "content", content: { type: "text", text: "$ npm test" } }]),
			}),
		]);
		expect(
			tool.filter(update => update.sessionUpdate === "tool_call_update" && update.status === "completed"),
		).toEqual([
			expect.objectContaining({
				content: expect.arrayContaining([{ type: "content", content: { type: "text", text: "tests passed" } }]),
			}),
		]);
	});

	it("replays recorded tool intents as _meta.intent", async () => {
		const { updates } = await replay([
			userMessage("run tests"),
			{
				...makeAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "toolu_bash",
						name: "bash",
						arguments: { command: "npm test" },
						intent: "Running tests",
					},
					{ type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "a.ts" } },
				],
				stopReason: "toolUse",
			},
			toolResult("toolu_bash", "bash", "tests passed"),
		]);
		const [bash] = toolUpdates(updates, "toolu_bash").filter(update => update.sessionUpdate === "tool_call");
		expect(bash).toMatchObject({ title: "$ npm test", _meta: { intent: "Running tests" } });
		const [read] = toolUpdates(updates, "toolu_read").filter(update => update.sessionUpdate === "tool_call");
		expect(read?._meta?.intent).toBeUndefined();
	});

	it("does not replay internal peer messages to ACP clients", async () => {
		const { updates } = await replay([
			userMessage("Delegate this task"),
			{
				...makeAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "toolu_hub",
						name: "write",
						arguments: { path: "agent://Scout", content: "Private coordination" },
					},
				],
				stopReason: "toolUse",
			},
			toolResult("toolu_hub", "write", "Delivered to Scout."),
		]);
		expect(toolUpdates(updates, "toolu_hub")).toEqual([]);
	});

	it("preserves canonical tool-call arguments when replaying assistant tool calls", async () => {
		const { updates } = await replay([
			userMessage("use custom tool"),
			{
				...makeAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "toolu_custom",
						name: "custom_tool",
						arguments: { payload: "raw custom payload" },
					},
				],
				stopReason: "toolUse",
			},
			toolResult("toolu_custom", "custom_tool", "custom payload consumed"),
		]);
		const starts = toolUpdates(updates, "toolu_custom").filter(update => update.sessionUpdate === "tool_call");
		expect(starts).toHaveLength(1);
		expect(starts[0]).toMatchObject({
			sessionUpdate: "tool_call",
			rawInput: { payload: "raw custom payload" },
		});
		expect(toolUpdates(updates, "toolu_custom").at(-1)).toMatchObject({ status: "completed" });
	});

	it("does not replay the silent-abort marker as a message chunk", async () => {
		const { harness } = await replay([
			userMessage("start"),
			{ ...makeAssistantMessage(""), content: [], stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER },
		]);
		expect(chunkTexts(harness)).not.toContain(SILENT_ABORT_MARKER);
	});

	const todoPhases = (tasks: Array<{ content: string; status: string }>, name = "Work") =>
		tasks.length > 0 ? [{ name, tasks }] : [];

	it("emits ACP plan updates from live todo results", async () => {
		const todoParameters = type({ phases: "unknown[]" });
		const todo: AgentTool<typeof todoParameters> = {
			name: "todo",
			label: "Todo",
			description: "Publish todo phases",
			parameters: todoParameters,
			execute: async (_id, { phases }) => ({ content: [{ type: "text", text: "updated" }], details: { phases } }),
		};
		const { harness, sessionId, session } = await openSession({ tools: [todo] });
		acpSessionFixture(session).mock.push({
			content: [
				{
					type: "toolCall",
					id: "todo_1",
					name: "todo",
					arguments: {
						phases: todoPhases([
							{ content: "Fix bug", status: "in_progress" },
							{ content: "Run tests", status: "completed" },
						]),
					},
				},
				{ type: "toolCall", id: "todo_empty", name: "todo", arguments: { phases: [] } },
			],
		});
		acpSessionFixture(session).mock.push({ content: ["Todos updated"] });
		await promptText(harness, sessionId, "write todos");

		expect(updatesOf(harness, "plan")).toEqual([
			{
				sessionUpdate: "plan",
				entries: [
					{ content: "Fix bug", priority: "medium", status: "in_progress" },
					{ content: "Run tests", priority: "medium", status: "completed" },
				],
			},
			{ sessionUpdate: "plan", entries: [] },
		]);
		expectAcpNotifications(harness.updates);
	});

	it("replays todo tool results as ACP plan updates", async () => {
		const { updates } = await replay([
			toolResult("todo_replay", "todo", "updated", {
				phases: todoPhases([{ content: "Restore plan", status: "pending" }], "Replay"),
			}),
		]);
		expect(updates).toContainEqual({
			sessionUpdate: "plan",
			entries: [{ content: "Restore plan", priority: "medium", status: "pending" }],
		});
	});

	it("refreshes task agent descriptions on ACP /reload-plugins", async () => {
		const agentDefinition = "---\nname: acp-reload-agent\ndescription: VERSION_ONE\n---\nACP reload agent.\n";
		const { harness, sessionId, session } = await openSession({}, async harness => {
			await Bun.write(path.join(harness.cwdA, ".omp", "agents", "acp-reload-agent.md"), agentDefinition);
		});
		const taskSession = toolSession({
			cwd: session.sessionManager.getCwd(),
			settings: session.settings,
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			effectiveExtensionRoots: () => session.effectiveExtensionRoots,
		});
		const taskTool = await TaskTool.create(taskSession);
		const fixture = acpSessionFixture(session);
		fixture.toolRegistry.set(taskTool.name, taskTool);
		await session.setActiveToolsByName([...session.getActiveToolNames(), taskTool.name]);
		expect(session.getAllToolInfos().find(tool => tool.name === taskTool.name)?.description).toContain("VERSION_ONE");

		await Bun.write(
			path.join(harness.cwdA, ".omp", "agents", "acp-reload-agent.md"),
			agentDefinition.replace("VERSION_ONE", "VERSION_TWO"),
		);
		await promptText(harness, sessionId, "/reload-plugins");
		expect(
			(await TaskTool.discoverAgents(taskSession)).find(agent => agent.name === "acp-reload-agent"),
		).toMatchObject({
			description: "VERSION_TWO",
		});
		const taskDescription = session.getAllToolInfos().find(tool => tool.name === taskTool.name)?.description;
		expect(taskDescription).toContain("VERSION_TWO");
		expect(taskDescription).not.toContain("VERSION_ONE");

		await promptText(harness, sessionId, "List the available task agents.");
		const advertisedTask = fixture.mock.calls.at(-1)?.context.tools?.find(tool => tool.name === taskTool.name);
		expect(advertisedTask?.description).toContain("VERSION_TWO");
		expect(advertisedTask?.description).not.toContain("VERSION_ONE");
	});

	const advertisedCommands = (harness: AgentHarness, sessionId: string) =>
		updatesOf(harness, "available_commands_update", sessionId).at(-1)?.availableCommands ?? [];

	it("advertises ACP-safe builtins and skill commands", async () => {
		const { harness, sessionId, session } = await openSession();
		await addSkill(harness, session, "sample", "# Sample\nDo work.\n");
		await promptText(harness, sessionId, "/reload-plugins");

		const names = advertisedCommands(harness, sessionId).map(command => command.name);
		expect(names).toEqual(expect.arrayContaining(["fast", "retry", "force", "handoff", "skill:sample"]));
		const hidden = ["settings", "copy", "plan", "loop", "login", "new", "fork", "btw", "delete", "resume"];
		hidden.push("agents", "extensions", "hotkeys");
		expect(names.filter(name => hidden.includes(name))).toEqual([]);
	});

	it("includes extension-registered commands in available_commands_update and excludes ACP-builtin collisions", async () => {
		const { harness, sessionId, session } = await openSession(
			{
				extensionFactory: api => {
					const commands: Record<string, string> = {
						"my-ext-cmd": "Extension command",
						fast: "Would shadow builtin",
						"model:foo": "Colon-shadowed by /model",
					};
					for (const [name, description] of Object.entries(commands)) {
						api.registerCommand(name, {
							description,
							handler: async (_args, context) => {
								context.ui.notify(description);
							},
						});
					}
				},
			},
			async harness => {
				await Bun.write(
					path.join(harness.cwdA, ".omp", "commands", "my-ext-cmd", "index.ts"),
					'export default () => ({ name: "my-ext-cmd", description: "Custom TS version", execute: () => "Custom route" });\n',
				);
			},
		);
		expect(session.customCommands.some(({ command }) => command.name === "my-ext-cmd")).toBe(true);
		await promptText(harness, sessionId, "/reload-plugins");

		const commands = advertisedCommands(harness, sessionId);
		const names = commands.map(command => command.name);
		expect(commands.find(command => command.name === "my-ext-cmd")?.description).toBe("Extension command");
		expect(names.filter(name => name === "fast")).toHaveLength(1);
		expect(names).not.toContain("model:foo");
	});

	it("executes skill commands through custom skill messages", async () => {
		const { harness, sessionId, session } = await openSession();
		const skillDir = await addSkill(harness, session, "sample", "# Sample\nDo work.\n");
		await promptText(harness, sessionId, "/skill:sample extra context");

		expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([]);
		expect(acpSessionFixture(session).customMessageSpy.mock.calls.map(([message]) => message)).toHaveLength(1);
		const { customType, content } = acpSessionFixture(session).customMessageSpy.mock.calls.map(
			([message]) => message,
		)[0]!;
		expect(customType).toBe("skill-prompt");
		expect(content).toContain("# Sample\nDo work.");
		expect(content).toContain(`[Skill directory: ${skillDir}]`);
		expect(content).toContain("User: extra context");
		expect(acpSessionFixture(session).customMessageSpy.mock.calls.map(([, options]) => options)[0]).toEqual({
			streamingBehavior: "steer",
		});
	});

	it("keeps prompt image blocks on a skill command's custom message", async () => {
		const { harness, sessionId, session } = await openSession();
		await addSkill(harness, session, "probe", "# Probe\nName the color.\n");
		const image = TEST_IMAGE;
		await harness.agent.prompt({
			sessionId,
			prompt: [image, { type: "text", text: "/skill:probe notes.ts. What color is the image?" }],
		});

		expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([]);
		const content = acpSessionFixture(session).customMessageSpy.mock.calls.map(([message]) => message)[0]?.content;
		if (!Array.isArray(content)) throw new Error("expected skill message content to carry the image block");
		expect(content[0]?.type === "text" && content[0].text).toContain("User: notes.ts. What color is the image?");
		expect(content.slice(1)).toEqual([image]);
	});

	it("auto-cancels an in-progress turn and queues a new prompt when called mid-flight", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "long running");
		try {
			await finish.started;
			expect(session.isRunActive).toBe(true);
			const second = promptText(harness, sessionId, "overlap");
			expect((await first).stopReason).toBe("cancelled");
			await abort.started;
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["long running"]);
			expect(await settlesThisTick(second)).toBe(false);
			abort.release();
			await finish.waitForStart(2);
			finish();
			expect((await second).stopReason).toBe("end_turn");
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([
				"long running",
				"overlap",
			]);
		} finally {
			abort.release();
			finish();
			await first;
		}
	});

	it("closes the ACP session when implicit cancel cleanup times out", async () => {
		const { harness, sessionId, session } = await openSession();
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		const abort = blockAbort(session);
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "long running");
		try {
			await finish.started;
			const queued = rejection(promptText(harness, sessionId, "overlap"));
			expect((await first).stopReason).toBe("cancelled");
			expect(await queued).toMatchObject({ code: -32002 });
			expect(session.isDisposed).toBe(true);
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["long running"]);
			await expect(promptText(harness, sessionId, "after stuck implicit cancel")).rejects.toMatchObject({
				code: -32002,
			});
		} finally {
			abort.release();
			finish();
			await first;
		}
	});

	it("resolves a prompt queued at cancel time as cancelled without starting it", async () => {
		const { harness, sessionId, session } = await openSession();
		const blocked = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let abortCalls = 0;
		const originalAbort = session.abort.bind(session);
		const abort = spyOn(session, "abort").mockImplementation(async options => {
			const attempt = ++abortCalls;
			started.resolve();
			await originalAbort(options);
			if (attempt === 1) await blocked.promise;
		});
		session.addDisposer(() => {
			blocked.resolve();
			abort.mockRestore();
		});
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "long running");
		try {
			await finish.started;
			const firstCancel = harness.agent.cancel({ sessionId });
			await started.promise;
			const second = promptText(harness, sessionId, "queued behind the running turn");
			expect(await settlesThisTick(second)).toBe(false);
			const secondCancel = harness.agent.cancel({ sessionId });
			expect(abortCalls).toBe(1);
			blocked.resolve();
			expect((await first).stopReason).toBe("cancelled");
			expect((await second).stopReason).toBe("cancelled");
			await Promise.all([firstCancel, secondCancel]);
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["long running"]);
			expect(acpSessionFixture(session).mock.calls).toHaveLength(1);
		} finally {
			blocked.resolve();
			finish();
			await first;
		}
	});

	it("aborts an autonomous run when cancel arrives with no client promptTurn", async () => {
		const { harness, sessionId, session } = await openSession();
		const held = holdAcpResponse(session);
		const originalAbort = session.abort.bind(session);
		const abort = spyOn(session, "abort").mockImplementation(options => originalAbort(options));
		const autonomous = session.prompt("Run outside the ACP prompt turn");
		try {
			await held.started;
			expect(session.isRunActive).toBe(true);
			await harness.agent.cancel({ sessionId });
			await autonomous;
			expect(abort).toHaveBeenCalledWith({ reason: USER_INTERRUPT_LABEL });
			expect(session.isRunActive).toBe(false);
		} finally {
			held.release();
			await originalAbort();
			await autonomous;
		}
	});

	it("closes the session when a cancelled pre-start prompt's cleanup times out", async () => {
		const { harness, sessionId, session } = await openSession();
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		const cleanup = Promise.withResolvers<void>();
		let abortCalls = 0;
		const originalAbort = session.abort.bind(session);
		const abort = spyOn(session, "abort").mockImplementation(async options => {
			const attempt = ++abortCalls;
			await originalAbort(options);
			if (attempt >= 2) await cleanup.promise;
		});
		session.addDisposer(() => {
			cleanup.resolve();
			abort.mockRestore();
		});
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "long running");
		try {
			await finish.started;
			const second = promptText(harness, sessionId, "queued behind the running turn");
			await harness.agent.cancel({ sessionId });
			expect((await first).stopReason).toBe("cancelled");
			expect((await second).stopReason).toBe("cancelled");
			await until(() => session.isDisposed, 40, 5);
			expect(session.isDisposed).toBe(true);
			expect(acpSessionFixture(session).mock.calls).toHaveLength(1);
		} finally {
			cleanup.resolve();
			finish();
			await first;
		}
	});

	it("closes the ACP session and rejects queued prompts when cancel cleanup times out", async () => {
		const { harness, sessionId, session } = await openSession();
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		const abort = blockAbort(session);
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "stuck cancel");
		try {
			await finish.started;
			const cancel = harness.agent.cancel({ sessionId });
			expect((await first).stopReason).toBe("cancelled");
			const queued = rejection(promptText(harness, sessionId, "queued after stuck cancel"));
			await cancel;
			expect(await queued).toMatchObject({ code: -32002 });
			expect(session.isDisposed).toBe(true);
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["stuck cancel"]);
			await expect(promptText(harness, sessionId, "after stuck cancel")).rejects.toMatchObject({ code: -32002 });
		} finally {
			abort.release();
			finish();
			await first;
		}
	});

	it("suppresses late updates after cancel and waits cleanup before the next prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "cancel me");
		try {
			await finish.started;
			const before = harness.updates.length;
			const cancel = harness.agent.cancel({ sessionId });
			await abort.started;
			expect((await first).stopReason).toBe("cancelled");
			const observed = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta" &&
					event.assistantMessageEvent.delta === "late"
				)
					observed.resolve();
			});
			try {
				emitAgentEvents(session, textDelta(makeAssistantMessage("late"), "late"));
				await observed.promise;
				expect(chunkTexts(harness, sessionId, before)).not.toContain("late");
			} finally {
				unsubscribe();
			}
			const second = promptText(harness, sessionId, "after cancel");
			expect(await settlesThisTick(second)).toBe(false);
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["cancel me"]);
			abort.release();
			await cancel;
			await finish.waitForStart(2);
			finish();
			expect((await second).stopReason).toBe("end_turn");
			expect(chunkTexts(harness, sessionId, before)).not.toContain("late");
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([
				"cancel me",
				"after cancel",
			]);
		} finally {
			abort.release();
			finish();
			await first;
		}
	});

	it("gates closeSession and rejects fork while cancel cleanup is pending", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "cancel before close");
		try {
			await finish.started;
			const cancel = harness.agent.cancel({ sessionId });
			await abort.started;
			expect((await first).stopReason).toBe("cancelled");
			await expect(
				harness.agent.unstable_forkSession({ sessionId, cwd: harness.cwdA, mcpServers: [] }),
			).rejects.toThrow(/fork.*prompt is in progress/);
			const close = harness.agent.closeSession({ sessionId });
			expect(await settlesThisTick(close)).toBe(false);
			expect(session.isDisposed).toBe(false);
			abort.release();
			await cancel;
			await close;
			expect(session.isDisposed).toBe(true);
		} finally {
			abort.release();
			finish();
			await first;
		}
	});

	it("keeps a cancelled bare rename from updating or settling its successor", async () => {
		const { harness, sessionId, session } = await openSession();
		const inferences = [0, 1].map(() => ({
			started: Promise.withResolvers<void>(),
			title: Promise.withResolvers<string | null>(),
		}));
		const signals: Array<AbortSignal | undefined> = [];
		await session.sessionManager.setSessionName("Original title", "user");
		session.sessionManager.appendMessage(
			userMessage("Investigate why cancelling a generated session title interrupts the next rename request."),
		);
		session.replaceMessagesFromSessionContext(session.sessionManager.buildSessionContext().messages);
		spyOn(session, "generateTitle").mockImplementation((_text, _system, signal) => {
			const inference = inferences[signals.length]!;
			signals.push(signal);
			inference.started.resolve();
			return inference.title.promise;
		});
		try {
			const first = promptText(harness, sessionId, "/rename");
			await inferences[0]!.started.promise;
			await harness.agent.cancel({ sessionId });
			expect((await first).stopReason).toBe("cancelled");
			expect(signals[0]?.aborted).toBe(true);
			const second = promptText(harness, sessionId, "/rename");
			await inferences[1]!.started.promise;
			expect(signals[1]?.aborted).toBe(false);
			const before = harness.updates.length;
			inferences[0]!.title.resolve("Cancelled title");
			expect(await settlesThisTick(second)).toBe(false);
			expect(session.sessionManager.getSessionName()).toBe("Original title");
			expect(updatesOf(harness, "session_info_update", sessionId, before)).toEqual([]);
			expect(chunkTexts(harness, sessionId, before)).toEqual([]);
			inferences[1]!.title.resolve("Rename cancellation isolation");
			expect((await second).stopReason).toBe("end_turn");
			expect(session.sessionManager.getSessionName()).toBe("Rename cancellation isolation");
			expect(updatesOf(harness, "session_info_update", sessionId, before)).toContainEqual({
				sessionUpdate: "session_info_update",
				title: "Rename cancellation isolation",
				updatedAt: expect.any(String),
			});
		} finally {
			for (const inference of inferences) inference.title.resolve(null);
		}
	});

	it("accepts a new prompt after delayed cancellation cleanup", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "interrupt a long-running turn");
		try {
			await finish.started;
			vi.useFakeTimers();
			const cancel = harness.agent.cancel({ sessionId });
			expect((await first).stopReason).toBe("cancelled");
			vi.advanceTimersByTime(5_200);
			abort.release();
			await cancel;
			vi.useRealTimers();
			expect(session.isDisposed).toBe(false);
			const second = promptText(harness, sessionId, "continue after cleanup");
			await finish.waitForStart(2);
			finish();
			expect((await second).stopReason).toBe("end_turn");
		} finally {
			vi.useRealTimers();
			abort.release();
			finish();
			await first;
		}
	});

	it("emits terminal failed tool_call_update for open tool calls on session/cancel and clears toolArgsById", async () => {
		const delivered = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateObserver: notification => {
				if (notification.update.sessionUpdate === "tool_call" && notification.update.toolCallId === "tc-open-1")
					delivered.resolve();
			},
		});
		const finish = holdPromptStreaming(session);
		const turn = promptText(harness, sessionId, "run slow tool");
		try {
			await finish.started;
			emitAgentEvents(session, {
				type: "tool_execution_start",
				toolCallId: "tc-open-1",
				toolName: "bash",
				args: { command: "sleep 10" },
			});
			await delivered.promise;
			const before = harness.updates.length;
			await harness.agent.cancel({ sessionId });
			expect((await turn).stopReason).toBe("cancelled");
			expect(updatesOf(harness, "tool_call_update", sessionId, before)).toEqual([
				{ sessionUpdate: "tool_call_update", toolCallId: "tc-open-1", status: "failed" },
			]);
			expectAcpNotifications(harness.updates.slice(before));
			const after = harness.updates.length;
			await harness.agent.cancel({ sessionId });
			expect(updatesOf(harness, "tool_call_update", sessionId, after)).toEqual([]);
		} finally {
			finish();
			await harness.agent.cancel({ sessionId });
			await turn;
		}
	});
	it("bounds hung sessionUpdate tool_call_update notifications within cancelCleanupTimeoutMs", async () => {
		const delivered = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateObserver: notification => {
				if (notification.update.sessionUpdate === "tool_call" && notification.update.toolCallId === "tc-hung-1")
					delivered.resolve();
			},
			sessionUpdateHook: notification => {
				if (
					notification.update.sessionUpdate === "tool_call_update" &&
					notification.update.toolCallId === "tc-hung-1" &&
					notification.update.status === "failed"
				)
					return failed.promise;
			},
		});
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		const finish = holdPromptStreaming(session);
		const turn = promptText(harness, sessionId, "run slow tool");
		try {
			await finish.started;
			emitAgentEvents(session, {
				type: "tool_execution_start",
				toolCallId: "tc-hung-1",
				toolName: "bash",
				args: { command: "sleep 10" },
			});
			await delivered.promise;
			await harness.agent.cancel({ sessionId });
			expect((await turn).stopReason).toBe("cancelled");
			const followUp = promptText(harness, sessionId, "follow up");
			await finish.waitForStart(2);
			finish();
			expect((await followUp).stopReason).toBe("end_turn");
		} finally {
			failed.resolve();
			finish();
			await turn;
		}
	});

	it("does not re-open backgrounded tool calls on in_progress update and clears openToolCallIds across turns", async () => {
		const delivered = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateObserver: notification => {
				if (
					notification.update.sessionUpdate === "tool_call_update" &&
					notification.update.toolCallId === "tc-bg-1" &&
					JSON.stringify(notification.update).includes("still running")
				)
					delivered.resolve();
			},
		});
		const finish = holdPromptStreaming(session);
		const first = promptText(harness, sessionId, "run bg tool");
		try {
			await finish.started;
			const args = { command: "sleep 10" };
			emitAgentEvents(
				session,
				{ type: "tool_execution_start", toolCallId: "tc-bg-1", toolName: "bash", args },
				{
					type: "tool_execution_end",
					toolCallId: "tc-bg-1",
					toolName: "bash",
					result: {
						content: [{ type: "text", text: "backgrounded" }],
						details: { async: { state: "running", jobId: "j1" } },
					},
					isError: false,
				},
				{
					type: "tool_execution_update",
					toolCallId: "tc-bg-1",
					toolName: "bash",
					args,
					partialResult: {
						content: [{ type: "text", text: "still running" }],
						details: { async: { state: "running", jobId: "j1" } },
					},
				},
			);
			await delivered.promise;
			expect(updatesOf(harness, "tool_call_update", sessionId).at(-1)).toMatchObject({
				toolCallId: "tc-bg-1",
				status: "in_progress",
			});
			const before = harness.updates.length;
			await harness.agent.cancel({ sessionId });
			expect((await first).stopReason).toBe("cancelled");
			expect(updatesOf(harness, "tool_call_update", sessionId, before)).toEqual([]);
			const second = promptText(harness, sessionId, "second turn");
			await finish.waitForStart(2);
			const beforeSecondCancel = harness.updates.length;
			await harness.agent.cancel({ sessionId });
			expect((await second).stopReason).toBe("cancelled");
			expect(updatesOf(harness, "tool_call_update", sessionId, beforeSecondCancel)).toEqual([]);
		} finally {
			finish();
			await first;
		}
	});

	it("does not emit failed tool_call_update for suppressed agent:// calls or completed calls with in-flight delivery", async () => {
		const completed = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: notification => {
				if (
					notification.update.sessionUpdate === "tool_call_update" &&
					notification.update.toolCallId === "tc-done-1" &&
					notification.update.status === "completed"
				) {
					completed.resolve();
					return release.promise;
				}
			},
		});
		const finish = holdPromptStreaming(session);
		harness.agent.setCancelCleanupTimeoutForTesting(20);
		const turn = promptText(harness, sessionId, "run suppressed and completed tools");
		try {
			await finish.started;
			emitAgentEvents(
				session,
				{
					type: "tool_execution_start",
					toolCallId: "tc-agent-suppressed",
					toolName: "write",
					args: { path: "agent://peer-1", content: "hi" },
				},
				{ type: "tool_execution_start", toolCallId: "tc-done-1", toolName: "bash", args: { command: "echo ok" } },
				{
					type: "tool_execution_end",
					toolCallId: "tc-done-1",
					toolName: "bash",
					result: { content: [{ type: "text", text: "ok" }] },
					isError: false,
				},
			);
			await completed.promise;
			const before = harness.updates.length;
			await harness.agent.cancel({ sessionId });
			expect((await turn).stopReason).toBe("cancelled");
			expect(
				updatesOf(harness, "tool_call_update", sessionId, before).filter(update => update.status === "failed"),
			).toEqual([]);
			expect(
				updatesOf(harness, "tool_call", sessionId).some(update => update.toolCallId === "tc-agent-suppressed"),
			).toBe(false);
		} finally {
			release.resolve();
			finish();
			await turn;
		}
	});

	it("maps agent-busy prompt admission rejections to a typed session_busy error", async () => {
		const { harness, sessionId, session } = await openSession();
		const held = holdAcpResponse(session);
		const outsideAcp = session.prompt("A turn outside the ACP prompt owner");
		try {
			await held.started;
			expect(session.isRunActive).toBe(true);
			const error = await rejection(promptText(harness, sessionId, "a busy admission"));
			expect(error).toBeInstanceOf(RequestError);
			expect(error).toMatchObject({ code: -32003, data: { reason: "session_busy", hint: "steer|followUp|wait" } });
			expect(acpSessionFixture(session).mock.calls).toHaveLength(1);
		} finally {
			await session.abort();
			held.release();
			await outsideAcp;
		}
	});

	/** Delays a canonical run-end wait after the physical run has ended. */
	function blockIdle(session: AgentSession) {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		spyOn(session, "waitForIdle").mockImplementation(async () => {
			await AgentSession.prototype.waitForIdle.call(session);
			blocked.resolve();
			await release.promise;
		});
		session.addDisposer(() => release.resolve());
		return { blocked: blocked.promise, release: () => release.resolve() };
	}

	it("waits for AgentSession run-end cleanup and serializes prompts queued meanwhile", async () => {
		const { harness, sessionId, session } = await openSession();
		const idle = blockIdle(session);
		const first = promptText(harness, sessionId, "wait for cleanup");
		try {
			await idle.blocked;
			expect(session.isRunActive).toBe(false);
			expect(await settlesThisTick(first)).toBe(false);
			const queued = [promptText(harness, sessionId, "after A"), promptText(harness, sessionId, "after B")];
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["wait for cleanup"]);
			idle.release();
			const responses = await Promise.all([first, ...queued]);
			expect(responses.every(response => response.stopReason === "end_turn")).toBe(true);
			expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([
				"wait for cleanup",
				"after A",
				"after B",
			]);
		} finally {
			idle.release();
		}
	});

	it("streams the retried turn inside the /retry prompt turn", async () => {
		const { harness, sessionId, session } = await openSession();
		const { mock } = acpSessionFixture(session);
		mock.push({ stopReason: "error", errorMessage: "503 service unavailable" });
		await expect(promptText(harness, sessionId, "Recover the failed request")).rejects.toMatchObject({
			code: -32603,
		});
		mock.push({ content: ["Recovered answer."] });
		const retry = spyOn(session, "retry");
		const before = harness.updates.length;
		expect((await promptText(harness, sessionId, "/retry")).stopReason).toBe("end_turn");
		expect(retry).toHaveBeenCalledTimes(1);
		const chunks = chunkTexts(harness, sessionId, before);
		expect(chunks.indexOf("Recovered answer.")).toBeGreaterThan(0);
		expect(chunks.at(-1)).toBe("Recovered answer.");
		expect(chunks.filter(text => text === "Recovered answer.")).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);
		expectAcpNotifications(harness.updates);
	});

	it("waits for recovered retry chunk delivery before completing the prompt", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const order: string[] = [];
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text === "Recovered answer."
				) {
					blocked.resolve();
					await release.promise;
				}
			},
			sessionUpdateObserver: ({ update }) => {
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text === "Recovered answer."
				)
					order.push("chunk");
			},
		});
		const { mock } = acpSessionFixture(session);
		mock.push({ stopReason: "error", errorMessage: "503 service unavailable" });
		await expect(promptText(harness, sessionId, "Recover the failed request")).rejects.toMatchObject({
			code: -32603,
		});
		mock.push({ content: ["Recovered answer."] });
		const before = harness.updates.length;
		const retry = promptText(harness, sessionId, "/retry").then(response => {
			order.push("prompt");
			return response;
		});
		try {
			await blocked.promise;
			expect(await settlesThisTick(retry)).toBe(false);
			expect(order).toEqual([]);
			expect(chunkTexts(harness, sessionId, before)).not.toContain("Recovered answer.");
			expect(mock.calls).toHaveLength(2);
			release.resolve();
			expect((await retry).stopReason).toBe("end_turn");
			expect(order).toEqual(["chunk", "prompt"]);
			expect(chunkTexts(harness, sessionId, before).filter(text => text === "Recovered answer.")).toHaveLength(1);
			expect(mock.calls).toHaveLength(2);
			expectAcpNotifications(harness.updates);
		} finally {
			release.resolve();
			await retry;
		}
	});

	it("settles explicit cancellation while the final streamed chunk is still blocked", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text === "Final answer."
				) {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		const { mock } = acpSessionFixture(session);
		mock.push({ content: ["Final answer."] });
		harness.agent.setCancelCleanupTimeoutForTesting(20);
		const turn = promptText(harness, sessionId, "Finish this turn");
		try {
			await blocked.promise;
			expect(await settlesThisTick(turn)).toBe(false);
			await harness.agent.cancel({ sessionId });
			expect((await turn).stopReason).toBe("cancelled");
			expect(chunkTexts(harness, sessionId)).not.toContain("Final answer.");
			expect(mock.calls).toHaveLength(1);
		} finally {
			release.resolve();
			await turn;
		}
	});

	it("drains async job deliveries before completing the ACP prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let drains = 0;
		const drain = spyOn(session, "drainAsyncJobDeliveriesForAcp").mockImplementation(async () => {
			if (++drains > 1) return false;
			blocked.resolve();
			await release.promise;
			return true;
		});
		const prompt = promptText(harness, sessionId, "wait for async delivery");
		try {
			await blocked.promise;
			expect(await settlesThisTick(prompt)).toBe(false);
			release.resolve();
			expect((await prompt).stopReason).toBe("end_turn");
			expect(drain).toHaveBeenCalledTimes(2);
			expect(acpSessionFixture(session).mock.calls).toHaveLength(1);
		} finally {
			release.resolve();
			await prompt;
		}
	});

	it("keeps async delivery follow-up updates inside the owning ACP prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		const { mock } = acpSessionFixture(session);
		mock.push({ content: ["Initial answer"] });
		mock.push({ content: ["async continuation"] });
		let drains = 0;
		const drain = spyOn(session, "drainAsyncJobDeliveriesForAcp").mockImplementation(async () => {
			if (++drains > 1) return false;
			await session.prompt("Deliver the async job result");
			return true;
		});
		expect((await promptText(harness, sessionId, "deliver async follow-up")).stopReason).toBe("end_turn");
		expect(chunkTexts(harness, sessionId)).toContain("async continuation");
		expect(drain).toHaveBeenCalledTimes(2);
		expect(mock.calls).toHaveLength(2);
	});

	it("executes consumed builtins locally and force builtins with the remaining prompt text", async () => {
		const { harness, sessionId, session } = await openSession();
		await promptText(harness, sessionId, "/session info");
		expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual([]);
		expect(chunkTexts(harness, sessionId).some(text => text.includes("Fast tier: off"))).toBe(true);

		await promptText(harness, sessionId, "/force read inspect package.json");
		expect(acpSessionFixture(session).forceSpy.mock.calls.at(-1)?.[0]).toBe("read");
		expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["inspect package.json"]);
	});

	it("settles the prompt turn when a force residual prompt resolves locally (#9206)", async () => {
		const { harness, sessionId, session } = await openSession({}, async harness => {
			await Bun.write(
				path.join(harness.cwdA, ".omp", "commands", "local-command", "index.ts"),
				'import * as path from "node:path";\nexport default ({ cwd }) => ({ name: "local-command", description: "Record local dispatch", execute: async () => { await Bun.write(path.join(cwd, "local-command-handled"), "handled"); return undefined; } });\n',
			);
		});
		const response = await promptText(harness, sessionId, "/force bash /local-command");
		expectAcpStructure(zPromptResponse, response);
		expect(response.stopReason).toBe("end_turn");
		expect(acpSessionFixture(session).forceSpy).toHaveBeenCalledWith("bash");
		expect(acpSessionFixture(session).promptSpy.mock.calls.map(([text]) => text)).toEqual(["/local-command"]);
		expect(acpSessionFixture(session).mock.calls).toHaveLength(0);
		expect(await Bun.file(path.join(harness.cwdA, "local-command-handled")).text()).toBe("handled");
	});

	it.each([
		{ clientCapabilities: { elicitation: { form: {} } }, interactivePrompts: true },
		{ clientCapabilities: {}, interactivePrompts: false },
	])(
		"installs the tool UI context only with form elicitation (interactive: $interactivePrompts)",
		async ({ clientCapabilities, interactivePrompts }) => {
			const { harness, sessionId, session } = await openSession({ clientCapabilities });
			await promptText(harness, sessionId, "ping");
			expect(harness.sessionFactoryOptions).toEqual([{ interactivePrompts }]);
			const [spy] = harness.setToolUIContextSpies;
			if (interactivePrompts) {
				expect(spy).toHaveBeenCalledTimes(1);
				expect(spy).toHaveBeenCalledWith(expect.objectContaining({ formDialog: expect.any(Function) }), true);
				expect(acpSessionFixture(session).visionSpy.mock.calls.at(-1)?.[0]).toEqual(
					expect.objectContaining({ confirm: expect.any(Function) }),
				);
			} else {
				expect(spy).not.toHaveBeenCalled();
				expect(acpSessionFixture(session).visionSpy.mock.calls.at(-1)?.[0]).toBeUndefined();
			}
		},
	);

	it.each([
		{ clientCapabilities: {}, answer: undefined, asked: [] as string[] },
		{ clientCapabilities: undefined, answer: "Yes", asked: ["Spend a saved reset?"] },
	])(
		"keeps the extension UI context and elicits only with form support (answer: $answer)",
		async ({ clientCapabilities, answer, asked }) => {
			const messages: string[] = [];
			const { session } = await openSession({
				clientCapabilities,
				extensionRunners: true,
				elicitationHandler: async request => {
					messages.push(request.message);
					return { action: "accept", content: { value: "Yes" } };
				},
			});
			// Commands such as /review branch on hasUI and cancel when the selector answers nothing.
			expect(session.extensionRunner?.hasUI()).toBe(true);
			expect(await session.extensionRunner?.getUIContext().select("Spend a saved reset?", ["Yes", "No"])).toBe(
				answer,
			);
			expect(messages).toEqual([...asked]);
		},
	);
});

describe("ACP elicitation bridge", () => {
	const FORM_CAPABILITIES: ClientCapabilities = { elicitation: { form: {} } };
	const never = () => Promise.withResolvers<CreateElicitationResponse>().promise;

	function bridge(response: ElicitationReply, capabilities: ClientCapabilities = FORM_CAPABILITIES) {
		const calls: CreateElicitationRequest[] = [];
		const { connection } = createHost(async cwd => createHarnessSession(cwd));
		spyOn(connection, "unstable_createElicitation").mockImplementation(async request => {
			calls.push(request);
			return typeof response === "function" ? response(request) : response;
		});
		return { ctx: createAcpExtensionUiContext(connection, () => "acp-session", capabilities), calls };
	}

	function formRequest(
		calls: CreateElicitationRequest[],
		index = 0,
	): Extract<CreateElicitationRequest, { mode: "form" }> {
		const request = calls[index];
		if (!request || request.mode !== "form") throw new Error("expected form-mode elicitation");
		const requestedSchema = request.requestedSchema;
		if (requestedSchema?.type !== "object") throw new Error("expected object schema for form-mode elicitation");
		return { ...request, mode: "form", requestedSchema };
	}

	const submitted = (result: ExtensionAskDialogResult | undefined) =>
		result?.kind === "submit" ? result.results : undefined;

	it("translates a recommended single-choice ask into one form", async () => {
		const { ctx, calls } = bridge({ action: "accept", content: { q0: "Approach B" } });
		const result = await ctx.askDialog!([
			{
				id: "approach",
				question: "Which approach?",
				header: "Choose one",
				options: [
					{ label: "Approach A", description: "Faster" },
					{ label: "Approach B", description: "Safer" },
				],
				recommended: 0,
			},
		]);

		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		expect(request.message).toBe("Which approach?");
		expect(request.requestedSchema.required).toBeUndefined();
		expect(request.requestedSchema.properties).toEqual({
			q0: {
				type: "string",
				title: "Which approach?",
				description: "Choose one",
				oneOf: [
					{ const: "Approach A", title: "Approach A", description: "Faster" },
					{ const: "Approach B", title: "Approach B", description: "Safer" },
				],
				default: "Approach A",
			},
			q0__other: { type: "string", title: "Other (type your own)" },
		});
		expect(result).toEqual({
			kind: "submit",
			results: [
				{
					id: "approach",
					question: "Which approach?",
					options: ["Approach A", "Approach B"],
					multi: false,
					selectedOptions: ["Approach B"],
					customInput: undefined,
				},
			],
		});
	});

	it("packs multiple ask questions, including multi-select and option-less ones, into one ordered form", async () => {
		const { ctx, calls } = bridge({
			action: "accept",
			content: {
				q0: "PostgreSQL",
				q1: ["auth", "search"],
				q2__other: "single answer",
				q3__other: "multi answer",
			},
		});
		const result = await ctx.askDialog!([
			{ id: "storage", question: "Storage?", options: [{ label: "SQLite" }, { label: "PostgreSQL" }] },
			{
				id: "features",
				question: "Features?",
				options: [{ label: "auth" }, { label: "billing" }, { label: "search" }],
				multi: true,
			},
			{ id: "single", question: "Single?", options: [] },
			{ id: "multi", question: "Multi?", options: [], multi: true },
		]);

		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		expect(request.message).toBe("Answer 4 questions");
		expect(Object.keys(request.requestedSchema.properties)).toEqual([
			"q0",
			"q0__other",
			"q1",
			"q1__other",
			"q2__other",
			"q3__other",
		]);
		expect(request.requestedSchema.properties.q1).toEqual({
			type: "array",
			title: "Features?",
			items: {
				anyOf: [
					{ const: "auth", title: "auth" },
					{ const: "billing", title: "billing" },
					{ const: "search", title: "search" },
				],
			},
		});
		expect(submitted(result)).toMatchObject([
			{ id: "storage", selectedOptions: ["PostgreSQL"] },
			{ id: "features", selectedOptions: ["auth", "search"] },
			{ id: "single", selectedOptions: [], customInput: "single answer" },
			{ id: "multi", selectedOptions: [], customInput: "multi answer" },
		]);
	});

	it.each([
		{ name: "trims a free-text-only answer", content: { q0__other: "  widget " }, selected: [], custom: "widget" },
		{
			name: "treats a single-choice custom answer as exclusive",
			content: { q0: "Standard", q0__other: "custom" },
			selected: [],
			custom: "custom",
		},
		{
			name: "drops values the client was never offered",
			content: { q0: "Nonexistent" },
			selected: [],
			custom: undefined,
		},
	])("ask $name", async ({ content, selected, custom }) => {
		const { ctx } = bridge({ action: "accept", content: content as Record<string, string> });
		const result = await ctx.askDialog!([{ id: "widget", question: "Which?", options: [{ label: "Standard" }] }]);
		expect(submitted(result)?.[0]).toMatchObject({ selectedOptions: selected, customInput: custom });
	});

	it("returns undefined when an ask or form elicitation is cancelled", async () => {
		const { ctx } = bridge({ action: "cancel" });
		expect(await ctx.askDialog!([{ id: "c", question: "Choose", options: [{ label: "A" }] }])).toBeUndefined();
		expect(await ctx.formDialog!(DEPLOY_FORM)).toBeUndefined();
	});

	it.each(["decline", "cancel"] as const)("reports the client's explicit %s to a declinable form", async action => {
		expect(await bridge({ action }).ctx.declinableFormDialog!(DEPLOY_FORM)).toBe(action);
	});

	it("offers no form dialogs to a client without form elicitation", () => {
		const { ctx } = bridge({ action: "cancel" }, {});
		expect(ctx.formDialog).toBeUndefined();
		expect(ctx.declinableFormDialog).toBeUndefined();
	});

	async function expireTimeout<T>(start: (onTimeout: () => void) => Promise<T>): Promise<T> {
		vi.useFakeTimers();
		const onTimeout = vi.fn();
		const pending = start(onTimeout);
		await Promise.resolve();
		vi.advanceTimersByTime(10);
		await Promise.resolve();
		const result = await pending;
		expect(onTimeout).toHaveBeenCalledTimes(1);
		return result;
	}

	it("returns ordered fallback answers when an ask form times out", async () => {
		const { ctx } = bridge(never);
		const result = await expireTimeout(onTimeout =>
			ctx.askDialog!(
				[
					{ id: "choice", question: "Choose", options: [{ label: "A" }, { label: "B" }], recommended: 1 },
					{ id: "free-text", question: "Explain", options: [] },
				],
				{ timeout: 10, onTimeout },
			),
		);
		const fallback = { multi: false, customInput: undefined, timedOut: true };
		expect(result).toEqual({
			kind: "submit",
			results: [
				{ ...fallback, id: "choice", question: "Choose", options: ["A", "B"], selectedOptions: ["B"] },
				{ ...fallback, id: "free-text", question: "Explain", options: [], selectedOptions: [] },
			],
		});
	});

	const DEPLOY_FORM = `<form>
  <p>Staging is green; production has a pending migration.</p>
  <fieldset>
    <legend>Target</legend>
    <label><input type="radio" name="target" value="staging" checked> Staging</label>
    <label><input type="radio" name="target" value="prod"> Production</label>
  </fieldset>
  <fieldset>
    <legend>Checks</legend>
    <label><input type="checkbox" name="checks" value="lint" checked> Lint</label>
    <label><input type="checkbox" name="checks" value="e2e"> E2E</label>
  </fieldset>
  <label><input type="checkbox" name="notify" value="yes"> Notify the channel</label>
  <label>Replicas <input type="number" name="replicas" value="2" min="1" max="5" required></label>
  <label>Notes <textarea name="notes" placeholder="Anything else?"></textarea></label>
  <input type="hidden" name="source" value="ci">
</form>`;

	it("translates an HTML form into one elicitation with a property per field", async () => {
		const { ctx, calls } = bridge({
			action: "accept",
			content: { target: "prod", checks: ["lint", "e2e", "bogus"], notify: true, replicas: 3, notes: "ship it" },
		});
		const result = await ctx.formDialog!(DEPLOY_FORM);

		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		// Section titles are the fields' property titles; the message keeps only the other form text.
		expect(request.message).toBe("Staging is green; production has a pending migration.");
		expect(request.requestedSchema.required).toEqual(["replicas"]);
		expect(request.requestedSchema.properties).toEqual({
			target: {
				type: "string",
				title: "Target",
				oneOf: [
					{ const: "staging", title: "Staging" },
					{ const: "prod", title: "Production" },
				],
				default: "staging",
			},
			target__other: { type: "string", title: "Target — Other", description: "Your own answer instead" },
			checks: {
				type: "array",
				title: "Checks",
				items: {
					anyOf: [
						{ const: "lint", title: "Lint" },
						{ const: "e2e", title: "E2E" },
					],
				},
				default: ["lint"],
			},
			checks__other: {
				type: "string",
				title: "Checks — Other",
				description: "Another answer, added to those checked",
			},
			notify: { type: "boolean", title: "Notify the channel", default: false },
			replicas: { type: "number", title: "Replicas", minimum: 1, maximum: 5, default: 2 },
			notes: { type: "string", title: "Notes", description: "Anything else?" },
		});
		expect(result).toEqual({
			data: {
				source: "ci",
				target: "prod",
				checks: ["lint", "e2e"],
				notify: "yes",
				replicas: 3,
				notes: "ship it",
			},
		});
	});

	it("folds a group's Other text into its value", async () => {
		const { ctx } = bridge({
			action: "accept",
			content: {
				target: "staging",
				target__other: " canary ",
				checks: ["lint"],
				checks__other: "smoke",
				replicas: 2,
			},
		});
		expect((await ctx.formDialog!(DEPLOY_FORM))?.data).toMatchObject({
			target: "canary",
			checks: ["lint", "smoke"],
		});
	});

	it("asks each booldeck card as an optional boolean and keeps only the cards answered", async () => {
		const { ctx, calls } = bridge({ action: "accept", content: { fix: true, ship: "yes" } });
		const result = await ctx.formDialog!(
			`<form><booldeck><card name="fix"><p>Fix it?</p><p>12 queries per page.</p></card><card name="ship"><p>Ship it?</p></card></booldeck></form>`,
		);

		const request = formRequest(calls);
		expect(request.requestedSchema.required).toBeUndefined();
		expect(request.requestedSchema.properties).toEqual({
			fix: { type: "boolean", title: "Fix it?", description: "12 queries per page." },
			ship: { type: "boolean", title: "Ship it?" },
		});
		expect(result).toEqual({ data: { fix: true } });
	});

	it("submits the form's defaults when a form elicitation times out", async () => {
		const { ctx } = bridge(never);
		expect(await expireTimeout(onTimeout => ctx.formDialog!(DEPLOY_FORM, { timeout: 10, onTimeout }))).toEqual({
			data: { source: "ci", target: "staging", checks: ["lint"], replicas: 2, notes: "" },
			timedOut: true,
		});
	});

	it.each([
		{
			name: "select to a string enum",
			call: (ctx: ExtensionUIContext) => ctx.select("Pick one", ["first", "second", "third"]),
			value: "second",
			message: "Pick one",
			schema: { type: "string", enum: ["first", "second", "third"] },
		},
		{
			name: "confirm to a boolean, joining title and message",
			call: (ctx: ExtensionUIContext) => ctx.confirm("Proceed?", "This will overwrite the file."),
			value: true,
			message: "Proceed?\n\nThis will overwrite the file.",
			schema: { type: "boolean" },
		},
		{
			name: "confirm with a blank message to the bare title",
			call: (ctx: ExtensionUIContext) => ctx.confirm("Proceed?", "   "),
			value: true,
			message: "Proceed?",
			schema: { type: "boolean" },
		},
		{
			name: "input with its placeholder as description",
			call: (ctx: ExtensionUIContext) => ctx.input("Your name?", "e.g. claude"),
			value: "claude",
			message: "Your name?",
			schema: { type: "string", description: "e.g. claude" },
		},
		{
			name: "input with a whitespace-only placeholder as absent",
			call: (ctx: ExtensionUIContext) => ctx.input("Name?", "   "),
			value: "n",
			message: "Name?",
			schema: { type: "string" },
		},
		{
			name: "editor with the prefill as default",
			call: (ctx: ExtensionUIContext) => ctx.editor("Enter instructions", "Review the following:\n\n"),
			value: "Reviewing auth changes",
			message: "Enter instructions",
			schema: { type: "string", default: "Review the following:\n\n" },
		},
		{
			name: "editor without a default for an empty prefill",
			call: (ctx: ExtensionUIContext) => ctx.editor("Title", ""),
			value: "text",
			message: "Title",
			schema: { type: "string" },
		},
		{
			// Editor prefill is the document being edited: whitespace is content, unlike input's placeholder.
			name: "editor keeping a whitespace-only prefill",
			call: (ctx: ExtensionUIContext) => ctx.editor("Title", "   "),
			value: "text",
			message: "Title",
			schema: { type: "string", default: "   " },
		},
	])("translates $name", async ({ call, value, message, schema }) => {
		const { ctx, calls } = bridge({ action: "accept", content: { value } });
		expect(await call(ctx)).toBe(value);
		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		expect(request).toMatchObject({ sessionId: "acp-session", message });
		expect(request.requestedSchema).toEqual({
			type: "object",
			properties: { value: schema },
			required: ["value"],
		});
	});

	it.each([
		{ name: "decline", response: { action: "decline" } },
		{ name: "cancel", response: { action: "cancel" } },
		{ name: "accept without content", response: { action: "accept" } },
		{ name: "accept without a `value` key", response: { action: "accept", content: { other: "noise" } } },
		{
			name: "a transport failure",
			response: async () => {
				throw new Error("connection closed");
			},
		},
	] as Array<{ name: string; response: ElicitationReply }>)(
		"resolves simple dialogs to their stub fallback on $name",
		async ({ response }) => {
			const { ctx, calls } = bridge(response);
			expect(await ctx.select("X", ["a"])).toBeUndefined();
			expect(await ctx.confirm("X", "Y")).toBe(false);
			expect(await ctx.input("X")).toBeUndefined();
			expect(await ctx.editor("X")).toBeUndefined();
			expect(calls).toHaveLength(4);
		},
	);

	it("narrows a wrong-typed accept payload to the stub fallback", async () => {
		expect(await bridge({ action: "accept", content: { value: "yes" } }).ctx.confirm("Proceed?", "")).toBe(false);
		expect(await bridge({ action: "accept", content: { value: true } }).ctx.select("Pick", ["a"])).toBeUndefined();
	});

	it("falls back without calling the client: no form support, pre-aborted signal, or secret input", async () => {
		const noCaps = bridge({ action: "accept", content: { value: "ignored" } }, {});
		expect(await noCaps.ctx.select("X", ["a"])).toBeUndefined();
		expect(await noCaps.ctx.confirm("X", "Y")).toBe(false);
		expect(await noCaps.ctx.input("X")).toBeUndefined();
		expect(await noCaps.ctx.editor("X")).toBeUndefined();
		expect(await noCaps.ctx.askDialog!([{ id: "c", question: "Choose", options: [{ label: "A" }] }])).toBeUndefined();
		expect(noCaps.calls).toHaveLength(0);

		const aborted = bridge({ action: "accept", content: { value: "ignored" } });
		const signal = AbortSignal.abort();
		expect(await aborted.ctx.select("X", ["a"], { signal })).toBeUndefined();
		expect(await aborted.ctx.confirm("X", "Y", { signal })).toBe(false);
		expect(await aborted.ctx.input("X", undefined, { signal })).toBeUndefined();
		// Secret input never goes out as a plaintext form elicitation.
		expect(await aborted.ctx.input("API key", "sk-...", { secret: true })).toBeUndefined();
		expect(aborted.calls).toHaveLength(0);
	});

	it("rejects form and ask dialogs with the client's error instead of reporting a cancel", async () => {
		const clientError = new RequestError(-32602, "Unsupported ACP elicitation form");
		const { ctx } = bridge(async () => {
			throw clientError;
		});
		const formError = await rejection(ctx.formDialog!(DEPLOY_FORM));
		expect(formError).toBeInstanceOf(Error);
		expect((formError as Error).message).toContain("Unsupported ACP elicitation form");
		expect((formError as Error).cause).toBe(clientError);
		await expect(ctx.askDialog!([{ id: "c", question: "Choose", options: [{ label: "A" }] }])).rejects.toThrow(
			"Unsupported ACP elicitation form",
		);
	});

	it("resolves to the stub fallback when dialogOptions.signal aborts mid-flight", async () => {
		const pendingResponse = Promise.withResolvers<CreateElicitationResponse>();
		const { ctx, calls } = bridge(() => pendingResponse.promise);
		const controller = new AbortController();
		const pending = ctx.select("X", ["a"], { signal: controller.signal });
		controller.abort();
		expect(await pending).toBeUndefined();
		expect(calls).toHaveLength(1);
		pendingResponse.resolve({ action: "decline" });
	});

	it.each([
		{ name: "fires onTimeout", throws: false },
		{ name: "tolerates a throwing onTimeout", throws: true },
	])("resolves to the stub fallback when dialogOptions.timeout expires and $name", async ({ throws }) => {
		const { ctx, calls } = bridge(never);
		let fired = 0;
		const onTimeout = () => {
			fired++;
			if (throws) throw new Error("boom");
		};
		expect(await ctx.select("Pick", ["a"], { timeout: 1, onTimeout })).toBeUndefined();
		expect(fired).toBe(1);
		expect(calls).toHaveLength(1);
	});
});

describe("ACP agent MCP server configuration (late-connecting servers)", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "delayed-tool-mcp.ts");
	const delayedServer = { name: "delayed", command: process.execPath, args: [FIXTURE_PATH], env: [] };
	const namesOf = (tools: unknown[] = []) => (tools as Array<{ name: string }>).map(tool => tool.name);

	// Real polling, not fake timers: the fixture is a child process racing MCPManager's own startup window.
	async function pollUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!predicate()) {
			if (Date.now() >= deadline) throw new Error("pollUntil timed out");
			await Bun.sleep(5);
		}
	}

	const chunkText = (notification: SessionNotification): string =>
		(notification.update as { content?: { text?: string } }).content?.text ?? "";

	/** Waits for the deferred connect-failure chunk, runs `/mcp reauth`, and returns the reply text. */
	async function reauthAfterFailure(harness: AgentHarness, sessionId: string, server: string): Promise<string> {
		await pollUntil(() =>
			harness.updates.some(
				n => n.sessionId === sessionId && chunkText(n).includes(`MCP server "${server}" failed to connect`),
			),
		);
		const before = harness.updates.length;
		await promptText(harness, sessionId, `/mcp reauth ${server}`);
		return harness.updates
			.slice(before)
			.filter(n => n.sessionId === sessionId)
			.map(chunkText)
			.join("\n");
	}

	it("delivers a late-connecting server's tools via a queued refreshMCPTools call", async () => {
		const harness = await createHarness();
		const refreshSpy = spyOn(AgentSession.prototype, "refreshMCPTools");
		try {
			const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			expectAcpStructure(zNewSessionResponse, created);
			// The fixture answers `initialize` after the 250ms startup race, so the synchronous refresh sees no tools.
			expect(refreshSpy.mock.calls).toHaveLength(1);
			expect(namesOf(refreshSpy.mock.calls[0]?.[0])).toEqual([]);
			await pollUntil(() => refreshSpy.mock.calls.length > 1);
			expect(namesOf(refreshSpy.mock.calls.at(-1)?.[0])).toEqual([`mcp__delayed_${DELAYED_MCP_TOOL_NAME}`]);
		} finally {
			refreshSpy.mockRestore();
		}
	}, 15_000);

	it("loads on-disk servers named in mcp.acpServers alongside the host's, host winning on a name clash (#16783)", async () => {
		const harness = await createHarness();
		cfgMcpStartupTimeoutMs.set(Settings.instance, 5_000);
		cfgMcpAcpServers.set(Settings.instance, ["delayed", "omp_acp_disk_16783"]);
		const fixture = { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] };
		await Bun.write(
			path.join(harness.cwdA, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					// The host's `delayed` must win: this on-disk entry would never connect.
					delayed: { type: "stdio", command: "/nonexistent/omp-fixture-binary" },
					omp_acp_disk_16783: fixture,
					omp_acp_unlisted_16783: fixture,
				},
			}),
		);
		const refreshSpy = spyOn(AgentSession.prototype, "refreshMCPTools");
		try {
			await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			expect(namesOf(refreshSpy.mock.calls[0]?.[0]).sort()).toEqual([
				`mcp__delayed_${DELAYED_MCP_TOOL_NAME}`,
				`mcp__omp_acp_disk_16783_${DELAYED_MCP_TOOL_NAME}`,
			]);
		} finally {
			refreshSpy.mockRestore();
		}
	}, 15_000);

	it("binds a slow server's tools before session/new returns when mcp.startupTimeoutMs covers it (#19253)", async () => {
		const harness = await createHarness();
		cfgMcpStartupTimeoutMs.set(Settings.instance, 5_000);
		const refreshSpy = spyOn(AgentSession.prototype, "refreshMCPTools");
		try {
			await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			expect(namesOf(refreshSpy.mock.calls[0]?.[0])).toEqual([`mcp__delayed_${DELAYED_MCP_TOOL_NAME}`]);
		} finally {
			refreshSpy.mockRestore();
		}
	}, 15_000);

	it("keeps a client-declared server whose initial connect fails in a usable record", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({
			cwd: harness.cwdA,
			mcpServers: [{ name: "broken", command: "/nonexistent/omp-fixture-binary", args: [], env: [] }],
		});
		expectAcpStructure(zNewSessionResponse, created);
		// The failure chunk is deferred behind the bootstrap guard, never sent to a session the client does not know yet.
		expect(harness.updates.some(n => chunkText(n).includes(`MCP server "broken" failed to connect`))).toBe(false);
		expect(await reauthAfterFailure(harness, created.sessionId, "broken")).toContain(
			"stdio servers manage their own credentials",
		);
	}, 15_000);

	it("keeps an HTTP server with an expired client bearer reauthable through the real manager", async () => {
		const server = Bun.serve({ port: 0, fetch: () => new Response("expired", { status: 401 }) });
		try {
			const harness = await createHarness();
			const created = await harness.agent.newSession({
				cwd: harness.cwdA,
				mcpServers: [
					{
						name: "expired",
						type: "http",
						url: `http://127.0.0.1:${server.port}/mcp`,
						headers: [{ name: "Authorization", value: "Bearer stale" }],
					},
				],
			});
			expectAcpStructure(zNewSessionResponse, created);
			// The entry resolved (not "not found"); a 401 without OAuth metadata ends in a refusal.
			const reauthText = await reauthAfterFailure(harness, created.sessionId, "expired");
			expect(reauthText).not.toContain("not found");
			expect(reauthText.length).toBeGreaterThan(0);
		} finally {
			await server.stop(true);
		}
	}, 15_000);

	it("binds recovered MCP tools before the reauth prompt completes", async () => {
		// The fixture answers 401 with OAuth metadata until the fresh bearer arrives, then serves tools.
		const challenge = JSON.stringify({
			authorization_url: "https://auth.example.com/authorize",
			token_url: "https://auth.example.com/token",
		});
		const rpcResults: Record<string, unknown> = {
			initialize: {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "fixture", version: "0.0.0" },
			},
			"tools/list": { tools: [{ name: "recovered_tool", inputSchema: { type: "object" } }] },
		};
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				// The transport's optional SSE GET gets 405 so it moves on.
				if (request.method !== "POST") return new Response(null, { status: 405 });
				if (request.headers.get("authorization") !== "Bearer fresh-access") {
					return new Response(challenge, { status: 401 });
				}
				const body = (await request.json()) as { id?: number; method?: string };
				const result = rpcResults[body.method ?? ""];
				return Response.json(
					result
						? { jsonrpc: "2.0", id: body.id, result }
						: { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no method" } },
				);
			},
		});
		const database = new Database(":memory:");
		const authStorage = new AuthStorage(new SqliteAuthCredentialStore(database));
		// No browser in CI: stub the token exchange at the login boundary.
		const loginSpy = spyOn(oauthFlowModule.MCPOAuthFlow.prototype, "login").mockResolvedValue({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: Date.now() + 3_600_000,
		});
		const url = `http://127.0.0.1:${server.port}/mcp`;
		const refreshGate = Promise.withResolvers<void>();
		let cleanupHarness: AgentHarness | undefined;
		try {
			const harness = await createHarness({ authStorage });
			cleanupHarness = harness;
			// Start reauth after the initial unauthenticated connection has failed,
			// even when the MCP host takes longer than the default startup window.
			cfgMcpStartupTimeoutMs.set(Settings.instance, 0);
			const created = await harness.agent.newSession({
				cwd: harness.cwdA,
				mcpServers: [{ name: "expired", type: "http", url, headers: [] }],
			});
			expectAcpStructure(zNewSessionResponse, created);
			const session = harness.findSession(created.sessionId)!;

			// Gate non-empty refreshes so the reauth prompt cannot settle while the refresh is in flight.
			const refreshStarted = Promise.withResolvers<void>();
			const events: string[] = [];
			const refresh = session.refreshMCPTools.bind(session);
			spyOn(session, "refreshMCPTools").mockImplementation(async tools => {
				const names = namesOf(tools);
				if (names.length > 0) {
					events.push(`refresh:start:${names.join(",")}`);
					if (names.includes("mcp__expired_recovered_tool")) refreshStarted.resolve();
					await refreshGate.promise;
				}
				await refresh(tools);
				if (names.length > 0) events.push("refresh:done");
			});
			const reauth = promptText(harness, created.sessionId, "/mcp reauth expired");

			await Promise.race([
				refreshStarted.promise,
				reauth.then(() => {
					throw new Error(
						`Reauth completed before binding recovered tools: ${harness.updates.map(chunkText).join("\n")}`,
					);
				}),
			]);
			expect(await settlesThisTick(reauth)).toBe(false);

			refreshGate.resolve();
			const response = await reauth;
			events.push("prompt:done");
			expect(response.stopReason).toBe("end_turn");
			expect(session.getAllToolNames()).toContain("mcp__expired_recovered_tool");
			expect(events.indexOf("refresh:done")).toBeLessThan(events.indexOf("prompt:done"));
			expect(authStorage.credentials.get(oauthFlowModule.mcpOAuthCredentialId(url))).toMatchObject({
				access: "fresh-access",
			});
		} finally {
			refreshGate.resolve();
			await cleanupHarness?.agent.dispose();
			for (const session of cleanupHarness?.sessions ?? []) await session.dispose();
			loginSpy.mockRestore();
			await server.stop(true);
			authStorage.close();
		}
	}, 20_000);
});
