import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { ImageContent, Message, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	AsyncJobManager,
	type AsyncJobRegisterOptions,
	type AsyncJobRun,
	type AsyncJobRunResult,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, PromptTemplate } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { IMAGE_ATTACHMENT_TYPE } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { TAN_FORK_BOUNDARY_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionObserverRegistry,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { isWaitingOnOwnWork } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, compactionResult } from "../../helpers/agent-session-8";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { LEAN_STARTUP } from "../../helpers/sdk-lean-session";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5 model");

const realCreateAgentSession = sdkModule.createAgentSession;
const realForkFrom = SessionManager.forkFrom;
const cleanups: Array<() => Promise<void>> = [];

interface ContextOptions {
	agentId?: string;
	parentPromptCacheKey?: string;
	toolNames?: string[];
	mountedToolNames?: string[];
	messages?: Message[];
	todoPhases?: TodoPhase[];
	settings?: Record<string, unknown>;
	generateTitle?: (context: string) => Promise<string | null>;
	setup?: (dir: TempDir) => Promise<Partial<CreateAgentSessionOptions>>;
}

/** Real session storage and SDK sessions; only the tan job is held at its launch boundary. */
async function createContext(overrides: ContextOptions = {}) {
	const tempDir = TempDir.createSync("omp-tan-controller-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"memory.backend": "off",
		"advisor.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.reminders": false,
		"task.enableLsp": false,
		"tools.commands": true,
		modelRoles: { tiny: "anthropic/claude-sonnet-4-5" },
		...overrides.settings,
	});
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings });
	const manager = new AsyncJobManager({});
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"), undefined, {
		sessionId: "parent-local-session",
	});
	const sessions: AgentSession[] = [];
	const stores = [sessionManager];
	const eventBus = new EventBus();
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(eventBus, eventBus);
	const lifecycleFrames: unknown[] = [];
	eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => lifecycleFrames.push(frame));
	cleanups.push(async () => {
		await manager.dispose({ timeoutMs: 1_000 });
		for (const session of sessions.reverse()) {
			if (!session.isDisposed) await session.dispose();
		}
		for (const store of stores) await store.close();
		observers.dispose();
		eventBus.clear();
		authStorage.close();
		tempDir[Symbol.dispose]();
	});
	for (const message of overrides.messages ?? []) sessionManager.appendMessage(message);
	if (overrides.todoPhases) {
		sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: overrides.todoPhases });
	}
	const toolNames = overrides.toolNames ?? ["read", "bash"];
	const mountedToolNames = overrides.mountedToolNames ?? [];
	const { session } = await realCreateAgentSession({
		...LEAN_STARTUP,
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		authStorage,
		modelRegistry,
		model: MODEL,
		settings,
		sessionManager,
		asyncJobManager: manager,
		agentId: overrides.agentId ?? MAIN_AGENT_ID,
		agentRegistry: AgentRegistry.global(),
		providerSessionId: "parent-session",
		providerPromptCacheKey: overrides.parentPromptCacheKey,
		systemPrompt: ["system prompt"],
		toolNames,
		mountedToolNames,
		cacheWarming: "off",
		bindProcessState: false,
		enableIrc: false,
		suppressAutoPrewalk: true,
		disableModelFallback: true,
		...(await overrides.setup?.(tempDir)),
	});
	sessions.push(session);
	session.agent.streamFn = createMockModel({ handler: { content: ["parent answer"] } }).stream;
	await session.setActiveToolPresentation(toolNames, mountedToolNames);
	const parentFile = sessionManager.getSessionFile();
	const parentArtifactsDir = sessionManager.getArtifactsDir();
	if (!parentFile || !parentArtifactsDir) throw new Error("Expected a persisted parent session path");
	const parentLocalSessionId = sessionManager.getSessionId();
	const scopeId = session.getAgentScopeId();
	const titleInputs: string[] = [];
	// Keep generateTitle's real lifecycle, model selection and usage journal; replace only paid inference.
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
		const content = context.messages[0]?.content;
		const text =
			typeof content === "string"
				? content
				: (content ?? []).flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		titleInputs.push(text);
		const title = (await overrides.generateTitle?.(text)) ?? null;
		return assistantMessage(title === null ? "<title/>" : `<title>${title}</title>`);
	});
	let capturedRun: AsyncJobRun | undefined;
	let capturedOptions: AsyncJobRegisterOptions | undefined;
	let cloneManager: SessionManager | undefined;
	const sequence: string[] = [];
	const registerJob = manager.register.bind(manager);
	const register = vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
		if (!label.startsWith("/tan ")) return registerJob(type, label, run, options);
		sequence.push("register");
		capturedRun = run;
		capturedOptions = options;
		return "job-123";
	});
	sessionManager.onEntryAppended = entry => {
		if (entry.type === "custom_message" && entry.customType === BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE) {
			sequence.push("dispatch");
		}
	};
	const fork = vi.spyOn(SessionManager, "forkFrom").mockImplementation(async (...args) => {
		cloneManager = await realForkFrom(...args);
		stores.push(cloneManager);
		return cloneManager;
	});
	const ctx = createInteractiveModeContext({
		dispatchTangent: vi.fn(() => ({ start: vi.fn(), [Symbol.dispose]: vi.fn() })),
		session,
		sessionManager,
		settings,
		eventBus,
		subagentEventBus: eventBus,
	});
	return {
		ctx,
		session,
		sessions,
		manager,
		sessionManager,
		settings,
		tempDir,
		parentFile,
		parentArtifactsDir,
		parentLocalSessionId,
		scopeId,
		fork,
		register,
		sequence,
		titleInputs,
		observers,
		lifecycleFrames,
		get capturedRun() {
			return capturedRun;
		},
		get agentId() {
			const id = capturedOptions?.agentId;
			if (!id) throw new Error("The tan job did not capture its agent id");
			return id;
		},
		get cloneManager() {
			if (!cloneManager) throw new Error("The controller did not fork its session");
			return cloneManager;
		},
		get cloneFile() {
			const file = cloneManager?.getSessionFile();
			if (!file) throw new Error("The controller did not capture a clone session file");
			return file;
		},
	};
}

interface CloneOptions {
	mock?: MockModelOptions;
	sdk?: Partial<CreateAgentSessionOptions>;
	onCreate?: (session: AgentSession, manager: AsyncJobManager) => void | Promise<void>;
}

async function dispatch(
	work: string,
	options: { context?: ContextOptions; clone?: CloneOptions; images?: ImageContent[] } = {},
) {
	const harness = await createContext(options.context);
	const mock = createMockModel(options.clone?.mock ?? { handler: { content: ["done"] } });
	const events: AgentSessionEvent[] = [];
	let clone: AgentSession | undefined;
	let finalMessages: AgentMessage[] = [];
	const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async request => {
		const created = await realCreateAgentSession({
			...LEAN_STARTUP,
			...request,
			agentDir: harness.tempDir.path(),
			enableLsp: false,
			enableIrc: false,
			cacheWarming: "off",
			bindProcessState: false,
			suppressAutoPrewalk: true,
			disableModelFallback: true,
			...options.clone?.sdk,
		});
		clone = created.session;
		harness.sessions.push(clone);
		clone.agent.streamFn = mock.stream;
		clone.subscribe(event => events.push(event));
		// dispose releases the real session's history; retain its observable context before teardown.
		clone.addDisposer(() => {
			finalMessages = [...created.session.messages];
		});
		await options.clone?.onCreate?.(clone, harness.manager);
		return created;
	});
	const started = await new TanCommandController(harness.ctx).start(work, options.images);
	expect(harness.ctx.showError).not.toHaveBeenCalled();
	expect(started).toBe(true);
	return {
		harness,
		mock,
		events,
		get clone() {
			if (!clone) throw new Error("The tan job has not created its session");
			return clone;
		},
		created: () => create.mock.calls[0]?.[0],
		finalMessages: () => finalMessages,
		run: async (signal = new AbortController().signal): Promise<AsyncJobRunResult> => {
			const run = harness.capturedRun;
			if (!run) throw new Error("The controller did not register a tan job");
			const result = await run({
				jobId: "job-123",
				signal,
				reportProgress: async () => {},
				markRunning: () => {},
			});
			if (typeof result === "string") throw new Error("Expected the tan job's publication result");
			return result;
		},
	};
}

const userRequest = (text: string): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	attribution: "user",
	timestamp: Date.now(),
});

function textOf(message: AgentMessage): string {
	if (!("content" in message)) return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
}

function requests(messages: readonly AgentMessage[], text: string): AgentMessage[] {
	return messages.filter(message => message.role === "user" && textOf(message) === text);
}

const compactionSettings = {
	"compaction.enabled": true,
	"compaction.asyncEnabled": false,
	"compaction.methodOrder": ["soft"],
	"compaction.thresholdTokens": 100_000,
	"compaction.keepRecentTokens": 1,
	"compaction.midTurnEnabled": false,
	"compaction.autoContinue": false,
};

/** An actual automatic compaction, summarized by an SDK extension rather than a provider request. */
async function compactingTan(
	work: string,
	options: {
		beforeDispatch?: boolean;
		keepRequest?: boolean;
		images?: ImageContent[];
		promptTemplates?: PromptTemplate[];
		onCreate?: CloneOptions["onCreate"];
	} = {},
) {
	let session: AgentSession | undefined;
	const summarize: ExtensionFactory = pi => {
		pi.on("session_before_compact", event => {
			if (!session) throw new Error("Compaction ran before the clone was constructed");
			const kept = session.sessionManager.getBranch().findLast(entry => {
				if (entry.type !== "message") return false;
				return options.keepRequest ? entry.message.role === "user" : entry.message.role === "assistant";
			});
			if (!kept) throw new Error("Compaction has no real transcript boundary to keep");
			return {
				compaction: {
					...compactionResult(event.preparation, "The earlier conversation was summarized."),
					firstKeptEntryId: kept.id,
				},
			};
		});
	};
	return dispatch(work, {
		images: options.images,
		context: {
			settings: compactionSettings,
			messages: [
				userRequest(`The parent owns this earlier assignment. ${"Earlier context. ".repeat(100)}`),
				assistantMessage("The earlier assignment is complete.", {
					usage: {
						input: options.beforeDispatch ? 190_000 : 100,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: options.beforeDispatch ? 190_020 : 120,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			],
		},
		clone: {
			sdk: { extensions: [summarize], promptTemplates: options.promptTemplates ?? [] },
			mock: { handler: { content: ["done"], usage: { input: options.beforeDispatch ? 100 : 190_000 } } },
			onCreate: async (clone, manager) => {
				session = clone;
				await options.onCreate?.(clone, manager);
			},
		},
	});
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("TanCommandController", () => {
	it("rejects empty work before forking", async () => {
		const harness = await createContext();
		expect(await new TanCommandController(harness.ctx).start("   ")).toBe(false);
		expect(harness.fork).not.toHaveBeenCalled();
		expect(harness.register).not.toHaveBeenCalled();
	});

	it("forks with breadcrumb suppression, registers under Main, and records the allocated job id", async () => {
		const { harness } = await dispatch("write the release note", {
			context: { messages: [userRequest("finish the parent task"), assistantMessage("parent answer")] },
		});
		expect(harness.fork).toHaveBeenCalledWith(
			harness.parentFile,
			harness.tempDir.path(),
			harness.parentArtifactsDir,
			undefined,
			{
				trigger: "tan",
				copyArtifacts: false,
				suppressBreadcrumb: true,
				sessionFile: harness.cloneFile,
				resetInheritedCost: true,
				repairInterruptedTail: true,
			},
		);
		expect(harness.register).toHaveBeenCalledWith("task", "/tan write the release note", expect.any(Function), {
			startTime: expect.any(Number),
			ownerId: MAIN_AGENT_ID,
			scopeId: harness.scopeId,
			agentId: harness.agentId,
			request: "write the release note",
		});
		expect(harness.sequence).toEqual(["register", "dispatch"]);
		const dispatches = harness.session.messages.filter(
			message => message.role === "custom" && message.customType === BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
		);
		expect(dispatches).toEqual([
			expect.objectContaining({
				content: "write the release note",
				excludeFromContext: true,
				details: {
					jobId: "job-123",
					agentId: harness.agentId,
					work: "write the release note",
					sessionFile: harness.cloneFile,
				},
			}),
		]);
		await harness.cloneManager.flush();
		const entries = await loadEntriesFromFile(harness.cloneFile);
		expect(entries).toContainEqual(expect.objectContaining({ type: "session", forkTrigger: "tan" }));
		expect(entries).toContainEqual(
			expect.objectContaining({ type: "custom", customType: TAN_FORK_BOUNDARY_CUSTOM_TYPE }),
		);
		expect(harness.cloneManager.buildSessionContext().messages.map(textOf)).toContain("finish the parent task");
		expect(harness.cloneManager.buildSessionContext().messages).not.toContainEqual(dispatches[0]);
	});

	it("names the clone from the small model's title of its request and the parent's latest turns", async () => {
		const { harness } = await dispatch("do the same for the uploader", {
			context: {
				messages: [
					userRequest("add jittered backoff to RetryPolicy"),
					assistantMessage("RetryPolicy now backs off with full jitter."),
				],
				generateTitle: async () => "Uploader retry-backoff",
			},
		});
		expect(harness.titleInputs[0]).toMatch(
			/jittered backoff to RetryPolicy[\s\S]*backs off with full jitter[\s\S]*do the same for the uploader/,
		);
		expect(harness.agentId).toBe("UploaderRetryBackoff");
		expect(harness.cloneFile).toBe(path.join(harness.parentArtifactsDir, "UploaderRetryBackoff.jsonl"));
	});

	it("leaves out parent turns that do not fit the name budget beside the request", async () => {
		const { harness } = await dispatch(`audit the uploader ${"carefully ".repeat(195)}`.trim(), {
			context: { messages: [userRequest("add jittered backoff to RetryPolicy")] },
		});
		expect(harness.titleInputs[0]).toContain("audit the uploader");
		expect(harness.titleInputs[0]).not.toContain("RetryPolicy");
	});

	it("falls back to distinct real names when naming fails without overwriting the first clone", async () => {
		const harness = await createContext({
			generateTitle: async () => {
				throw new Error("smol model unavailable");
			},
		});
		expect(await new TanCommandController(harness.ctx).start("write the release note")).toBe(true);
		await harness.cloneManager.flush();
		const firstFile = harness.cloneFile;
		const firstId = harness.agentId;
		const firstTranscript = await Bun.file(firstFile).text();
		expect(await new TanCommandController(harness.ctx).start("review the release note")).toBe(true);
		expect(harness.agentId).not.toBe(firstId);
		expect(harness.cloneFile).not.toBe(firstFile);
		expect(await Bun.file(firstFile).text()).toBe(firstTranscript);
	});

	it("does not reuse an on-disk transcript when the title model supplies its existing name", async () => {
		const harness = await createContext({ generateTitle: async () => "Swift Falcon" });
		await Bun.write(path.join(harness.parentArtifactsDir, "SwiftFalcon.jsonl"), "");
		expect(await new TanCommandController(harness.ctx).start("write the release note")).toBe(true);
		expect(harness.agentId).toBe("SwiftFalcon-2");
	});

	it("never names the clone after the local:// root, so a failed start keeps the root's files", async () => {
		const harness = await createContext({ generateTitle: async () => "local" });
		const planPath = path.join(harness.parentArtifactsDir, "local", "PLAN.md");
		await Bun.write(planPath, "the plan");
		harness.fork.mockRejectedValue(new Error("fork failed"));
		expect(await new TanCommandController(harness.ctx).start("write the plan")).toBe(false);
		expect(await Bun.file(planPath).text()).toBe("the plan");
		const cloneFile = harness.fork.mock.calls[0]?.[4]?.sessionFile;
		if (!cloneFile) throw new Error("The fork did not receive its allocated transcript path");
		expect(path.basename(cloneFile).toLowerCase()).not.toBe("local.jsonl");
	});

	it("keeps the dispatching session's local:// root after the interactive session storage switches", async () => {
		const tan = await dispatch("read local://paste-1.md", {
			clone: {
				mock: {
					responses: [
						{
							content: [
								{ type: "toolCall", id: "read-paste", name: "read", arguments: { path: "local://paste-1.md" } },
							],
						},
						{ content: ["Read the original paste."] },
					],
				},
			},
		});
		const root = resolveLocalRoot({
			getArtifactsDir: () => tan.harness.parentArtifactsDir,
			getSessionId: () => tan.harness.parentLocalSessionId,
		});
		await Bun.write(path.join(root, "paste-1.md"), "original session paste");
		await tan.harness.sessionManager.newSession({ sessionId: "other-local-session" });
		expect(tan.harness.sessionManager.getArtifactsDir()).not.toBe(tan.harness.parentArtifactsDir);
		await tan.run();
		const opts = tan.created()?.localProtocolOptions;
		if (!opts) throw new Error("The clone did not receive localProtocolOptions");
		expect(resolveLocalRoot(opts)).toBe(root);
		expect(opts.getSessionId?.()).toBe(tan.harness.parentLocalSessionId);
		expect(tan.events).toContainEqual(
			expect.objectContaining({
				type: "tool_execution_end",
				toolCallId: "read-paste",
				isError: false,
				result: expect.objectContaining({
					content: expect.arrayContaining([
						expect.objectContaining({ text: expect.stringContaining("original session paste") }),
					]),
				}),
			}),
		);
	});

	describe("while its physical run awaits descendant work", () => {
		async function awaitingRun(work: string, signal?: AbortSignal) {
			const paused = Promise.withResolvers<void>();
			const descendant = Promise.withResolvers<string>();
			const tan = await dispatch(work, {
				clone: {
					mock: {
						responses: [
							{ content: ["preliminary answer"] },
							{ content: ["final answer incorporating descendant results"] },
						],
					},
					onCreate: (clone, manager) => {
						clone.subscribe(event => {
							if (event.type === "agent_pause" && event.awaiting) paused.resolve();
						});
						manager.register(
							"bash",
							"descendant work",
							async ({ signal: jobSignal }) => {
								const cancel = () => descendant.resolve("cancelled descendant");
								jobSignal.addEventListener("abort", cancel, { once: true });
								try {
									return await descendant.promise;
								} finally {
									jobSignal.removeEventListener("abort", cancel);
								}
							},
							{
								id: "descendant-job",
								ownerId: clone.getAgentId(),
								scopeId: clone.getAgentScopeId(),
								holdsRun: true,
							},
						);
					},
				},
			});
			return { tan, paused, descendant, result: tan.run(signal) };
		}

		it("keeps the tangent alive until its run ends with the final answer", async () => {
			const { tan, paused, descendant, result } = await awaitingRun("integrate descendant results");
			try {
				expect(await Promise.race([paused.promise.then(() => "paused"), result.then(() => "returned")])).toBe(
					"paused",
				);
				expect(tan.clone.isStreaming).toBe(false);
				expect(tan.clone.isRunActive).toBe(true);
				expect(tan.clone.isDisposed).toBe(false);
				expect(tan.events.some(event => event.type === "agent_end")).toBe(false);
				descendant.resolve("descendant result");
				expect((await result).text).toBe("final answer incorporating descendant results");
				expect(tan.mock.calls).toHaveLength(2);
				expect(tan.events.filter(event => event.type === "agent_end")).toHaveLength(1);
				expect(tan.clone.isDisposed).toBe(true);
			} finally {
				descendant.resolve("descendant result");
				await result;
			}
		}, 30_000);

		it("cancels a paused tangent without accepting or publishing its preliminary answer", async () => {
			const abort = new AbortController();
			const { tan, paused, descendant, result } = await awaitingRun("wait for a descendant", abort.signal);
			try {
				expect(await Promise.race([paused.promise.then(() => "paused"), result.then(() => "returned")])).toBe(
					"paused",
				);
				abort.abort(new Error("cancel tangent"));
				await expect(result).rejects.toThrow();
				expect(tan.clone.isDisposed).toBe(true);
				expect(tan.mock.calls).toHaveLength(1);
				expect(
					await Bun.file(path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`)).exists(),
				).toBe(false);
				expect(tan.harness.lifecycleFrames.at(-1)).toMatchObject({
					id: tan.harness.agentId,
					agent: "tan",
					agentSource: "user",
					scopeId: tan.harness.scopeId,
					status: "aborted",
					sessionFile: tan.harness.cloneFile,
					detached: true,
				});
			} finally {
				descendant.resolve("descendant result");
				await result.catch(() => {});
			}
		}, 30_000);
	});

	it.each([true, false])(
		"forwards real extension factories and root policy with prepared factories %s",
		async prepared => {
			let roots: EffectiveExtensionRoots | undefined;
			const tan = await dispatch("chase the tangent", {
				context: {
					setup: async dir => {
						const file = dir.join("provider-extension.ts");
						await Bun.write(file, "export default function (pi) { pi.on('session_start', () => {}); }\n");
						const extensionRoots: EffectiveExtensionRoots = {
							explicit: [file],
							mode: "explicit-only",
							configured: [],
							configuredLevel: "user",
						};
						roots = extensionRoots;
						return prepared
							? { additionalExtensionPaths: [file], extensionRoots: () => extensionRoots }
							: { preloadedPreparedExtensions: [], extensionRoots: () => extensionRoots };
					},
				},
			});
			await tan.run();
			const opts = tan.created();
			const parentPrepared = tan.harness.session.preparedExtensions;
			if (prepared) expect(parentPrepared?.length).toBeGreaterThan(0);
			else expect(parentPrepared).toEqual([]);
			expect(opts?.preloadedPreparedExtensions).toBe(prepared ? parentPrepared : undefined);
			expect(opts?.preloadedExtensionPaths).toEqual(
				prepared ? [...(tan.harness.session.extensionPaths ?? [])] : undefined,
			);
			expect(opts?.extensionRoots?.()).toBe(roots);
			expect(opts?.disableExtensionDiscovery).toBe(true);
		},
	);

	it("aborts the real cloned agent when the background job signal aborts", async () => {
		const started = Promise.withResolvers<void>();
		const tan = await dispatch("follow the tangent", {
			clone: {
				mock: {
					handler: async (_context, options) => {
						const signal = options?.signal;
						if (!signal) throw new Error("Expected the clone's provider abort signal");
						const aborted = Promise.withResolvers<void>();
						const cancel = () => aborted.resolve();
						signal.addEventListener("abort", cancel, { once: true });
						started.resolve();
						try {
							if (signal.aborted) aborted.resolve();
							await aborted.promise;
							return { content: [], stopReason: "aborted" };
						} finally {
							signal.removeEventListener("abort", cancel);
						}
					},
				},
			},
		});
		const abort = new AbortController();
		const result = tan.run(abort.signal);
		expect(await Promise.race([started.promise.then(() => "started"), result.then(() => "returned")])).toBe(
			"started",
		);
		abort.abort();
		expect((await result).agentOutputPublished).toBe(false);
		expect(tan.clone.isDisposed).toBe(true);
		expect(tan.mock.calls).toHaveLength(1);
		expect(tan.events).toContainEqual(
			expect.objectContaining({
				type: "message_end",
				message: expect.objectContaining({ role: "assistant", stopReason: "aborted" }),
			}),
		);
		expect(tan.harness.lifecycleFrames.at(-1)).toMatchObject({
			id: tan.harness.agentId,
			scopeId: tan.harness.scopeId,
			status: "aborted",
		});
	});

	it("parents the clone to the dispatching session identity and preserves its pinned cache key", async () => {
		const tan = await dispatch("follow the tangent", {
			context: { agentId: "FocusedParent", parentPromptCacheKey: "grandparent-cache-key" },
		});
		await tan.run();
		const opts = tan.created();
		expect(opts?.parentAgentId).toBe("FocusedParent");
		expect(opts?.parentSessionKey).toBe(tan.harness.session.instanceKey);
		expect(opts?.agentScopeId).toBe(tan.harness.scopeId);
		expect(opts?.rootSessionId).toBe(tan.harness.parentLocalSessionId);
		expect(opts?.parentTaskPrefix).toBe(tan.harness.agentId);
		expect(opts?.providerPromptCacheKey).toBe("grandparent-cache-key");
		expect(opts?.providerSessionId).toMatch(/^parent-session:tan:/);
		expect(AgentRegistry.global().get(tan.harness.agentId)).toMatchObject({
			parentId: "FocusedParent",
			parentSessionKey: tan.harness.session.instanceKey,
			scopeId: tan.harness.scopeId,
			history: { rootSessionId: tan.harness.parentLocalSessionId },
		});
	});

	it("parks the finished tan as a persisted registry record without retaining its disposed session", async () => {
		const tan = await dispatch("park me");
		expect((await tan.run()).text).toBe("done");
		expect(AgentRegistry.global().get(tan.harness.agentId)).toMatchObject({
			status: "parked",
			session: null,
			sessionFile: tan.harness.cloneFile,
			parentId: MAIN_AGENT_ID,
			parentSessionKey: tan.harness.session.instanceKey,
			scopeId: tan.harness.scopeId,
		});
		expect(tan.clone.isDisposed).toBe(true);
		expect(tan.created()?.providerPromptCacheKey).toBe("parent-session");
		expect((await SessionManager.peekSessionInit(tan.harness.cloneFile))?.init).toMatchObject({
			systemPrompt: ["system prompt"],
			task: "park me",
			tools: ["read", "bash"],
			mountedTools: [],
		});
	});

	it("reports its actual wait tool to subagent observers while blocking on its own work", async () => {
		const release = Promise.withResolvers<string>();
		const waiting = Promise.withResolvers<void>();
		const tan = await dispatch("rebuild and reshoot", {
			context: { toolNames: ["read", "bash", "wait"] },
			clone: {
				mock: {
					responses: [
						{ content: [{ type: "toolCall", id: "wait-build", name: "wait", arguments: { timeoutMs: 0 } }] },
						{ content: ["done"] },
					],
				},
				onCreate: (clone, manager) => {
					manager.register(
						"bash",
						"build",
						async ({ signal }) => {
							const cancel = () => release.resolve("build cancelled");
							signal.addEventListener("abort", cancel, { once: true });
							try {
								return await release.promise;
							} finally {
								signal.removeEventListener("abort", cancel);
							}
						},
						{ id: "build-job", ownerId: clone.getAgentId(), scopeId: clone.getAgentScopeId(), holdsRun: true },
					);
				},
			},
		});
		const unsubscribe = tan.harness.observers.onChange(() => {
			const session = tan.harness.observers.getSession(tan.harness.agentId);
			if (session?.status === "active" && isWaitingOnOwnWork(session.progress)) waiting.resolve();
		});
		const result = tan.run();
		try {
			expect(await Promise.race([waiting.promise.then(() => "waiting"), result.then(() => "returned")])).toBe(
				"waiting",
			);
			expect(tan.events).toContainEqual(
				expect.objectContaining({ type: "tool_execution_start", toolCallId: "wait-build", toolName: "wait" }),
			);
		} finally {
			unsubscribe();
			release.resolve("build complete");
		}
		expect((await result).text).toBe("done");
		expect(tan.harness.observers.getSession(tan.harness.agentId)?.status).toBe("completed");
	}, 30_000);

	it("publishes its final report as the output agent:// serves", async () => {
		const report = "Findings: the delivery queue drops results on retry.";
		const tan = await dispatch("review the delivery queue", { clone: { mock: { handler: { content: [report] } } } });
		expect(await tan.run()).toEqual({ text: report, agentOutputPublished: true });
		expect(await Bun.file(path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`)).text()).toBe(
			report,
		);
	});

	it("drops a stale structured sidecar when it publishes its report", async () => {
		const tan = await dispatch("review the delivery queue", {
			clone: { mock: { handler: { content: ["the report"] } } },
		});
		const sidecar = path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.json`);
		await Bun.write(sidecar, '{"verdict":"from another agent"}');
		expect((await tan.run()).agentOutputPublished).toBe(true);
		expect(await Bun.file(sidecar).exists()).toBe(false);
	});

	it("publishes nothing when its run ends on a provider error", async () => {
		const tan = await dispatch("review the delivery queue", {
			clone: {
				mock: { handler: { content: ["the report"], stopReason: "error", errorMessage: "provider failed" } },
			},
		});
		expect((await tan.run()).agentOutputPublished).toBe(false);
		expect(await Bun.file(path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`)).exists()).toBe(
			false,
		);
		expect(tan.harness.lifecycleFrames.at(-1)).toMatchObject({
			id: tan.harness.agentId,
			scopeId: tan.harness.scopeId,
			status: "failed",
		});
	});

	it("publishes nothing and reports cancellation provenance when cancelled during report writing", async () => {
		const tan = await dispatch("review the delivery queue", {
			clone: { mock: { handler: { content: ["the report"] } } },
		});
		const abort = new AbortController();
		const write = artifacts.writeArtifact;
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
			const bytes = await write(file, content);
			abort.abort();
			return bytes;
		});
		expect(await tan.run(abort.signal)).toEqual({ text: "the report", agentOutputPublished: false });
		expect(await Bun.file(path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`)).exists()).toBe(
			false,
		);
		expect(tan.harness.lifecycleFrames.at(-1)).toMatchObject({
			id: tan.harness.agentId,
			agent: "tan",
			agentSource: "user",
			scopeId: tan.harness.scopeId,
			status: "aborted",
			sessionFile: tan.harness.cloneFile,
			detached: true,
		});
	});

	it("copies and persists the full enabled tool set including mounted tool commands", async () => {
		const bridge: ExtensionFactory = pi => {
			pi.registerTool({
				name: "fixture_probe",
				label: "Fixture probe",
				description: "Read the fixture's probe value.",
				parameters: type({}),
				execute: async () => ({ content: [{ type: "text", text: "fixture probe" }] }),
			});
		};
		const enabled = ["read", "bash", "fixture_probe"];
		const tan = await dispatch("preserve bridge tools", {
			context: {
				toolNames: enabled,
				mountedToolNames: ["fixture_probe"],
				setup: async () => ({ extensions: [bridge] }),
			},
		});
		expect(tan.harness.session.getEnabledToolNames().toSorted()).toEqual(enabled.toSorted());
		expect(tan.harness.session.getActiveToolNames()).not.toContain("fixture_probe");
		await tan.run();
		expect(tan.created()?.toolNames).toEqual(tan.harness.session.getEnabledToolNames());
		expect(tan.created()?.mountedToolNames).toEqual(["fixture_probe"]);
		const init = (await SessionManager.peekSessionInit(tan.harness.cloneFile))?.init;
		expect(init?.tools).toEqual(tan.harness.session.getEnabledToolNames());
		expect(init?.mountedTools).toEqual(["fixture_probe"]);
	});

	describe("assignment todo", () => {
		const parentTodos: TodoPhase[] = [{ name: "Parent", tasks: [{ content: "parent work", status: "in_progress" }] }];

		it("replaces inherited parent todos with the assignment when the tan has the todo tool", async () => {
			const tan = await dispatch("follow the tangent", {
				context: { toolNames: ["read", "todo"], todoPhases: parentTodos },
			});
			await tan.run();
			const entries = await loadEntriesFromFile(tan.harness.cloneFile);
			const edits = entries.filter(
				entry => entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE,
			);
			expect(edits.at(-1)).toMatchObject({
				data: {
					phases: [{ name: "Assignment", tasks: [{ content: "follow the tangent", status: "in_progress" }] }],
				},
			});
		});

		it("drops inherited parent todos without seeding an uncloseable assignment when todo is unavailable", async () => {
			const tan = await dispatch("follow the tangent", { context: { todoPhases: parentTodos } });
			await tan.run();
			const entries = await loadEntriesFromFile(tan.harness.cloneFile);
			const edits = entries.filter(
				entry => entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE,
			);
			expect(edits.at(-1)).toMatchObject({ data: { phases: [] } });
			expect((await SessionManager.peekSessionInit(tan.harness.cloneFile))?.init?.tools).not.toContain("todo");
		});
	});

	describe("compaction", () => {
		it("restores the notice and admitted request after real compaction summarizes the dispatched turn", async () => {
			const tan = await compactingTan("follow the tangent");
			await tan.run();
			expect(
				tan.events.filter(event => event.type === "auto_compaction_end" && event.result && !event.aborted),
			).toHaveLength(1);
			const messages = tan.finalMessages();
			const request = messages.findLastIndex(
				message => message.role === "user" && textOf(message) === "follow the tangent",
			);
			expect(request).toBeGreaterThan(0);
			expect(request).toBeGreaterThan(messages.findLastIndex(message => message.role === "assistant"));
			expect(messages[request - 1]).toMatchObject({ role: "developer", attribution: "agent" });
			expect(textOf(messages[request - 1]!)).toContain(tan.harness.agentId);
			expect(requests(messages, "follow the tangent")).toHaveLength(1);
			expect(tan.mock.calls).toHaveLength(1);
		}, 30_000);

		it("preserves images and the admitted template-expanded request with its hidden source notice", async () => {
			const screenshot: ImageContent = {
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
				mimeType: "image/png",
			};
			const expanded = "Review the block in this screenshot for layout bugs.";
			const sourcePath = "/tmp/shot.png";
			const tan = await compactingTan("/review-shot", {
				images: [screenshot],
				promptTemplates: [
					{ name: "review-shot", description: "Review screenshot", content: expanded, source: "(test)" },
				],
				onCreate: async clone => {
					await clone.sendCustomMessage(
						{
							customType: IMAGE_ATTACHMENT_TYPE,
							content: `Source path: \`${sourcePath}\``,
							display: false,
							attribution: "user",
						},
						{ deliverAs: "nextTurn" },
					);
				},
			});
			await tan.run();
			expect(
				tan.events.filter(event => event.type === "auto_compaction_end" && event.result && !event.aborted),
			).toHaveLength(1);
			const admitted = tan.events.flatMap(event =>
				event.type === "message_end" && event.message.role === "user" ? [event.message] : [],
			)[0];
			if (!admitted) throw new Error("The real clone did not admit its image request");
			const admittedText = textOf(admitted);
			expect(admittedText).toContain(expanded);
			expect(admittedText).not.toContain("/review-shot");
			expect(Array.isArray(admitted.content) && admitted.content.some(part => part.type === "image")).toBe(true);
			const messages = tan.finalMessages();
			expect(requests(messages, admittedText)).toEqual([
				expect.objectContaining({ content: admitted.content, attribution: "user" }),
			]);
			expect(requests(messages, "/review-shot")).toHaveLength(0);
			const request = messages.findLastIndex(message => message.role === "user" && textOf(message) === admittedText);
			expect(request).toBeGreaterThan(messages.findLastIndex(message => message.role === "assistant"));
			const sourceNotices = messages.filter(
				message => message.role === "custom" && message.customType === IMAGE_ATTACHMENT_TYPE,
			);
			expect(sourceNotices).toEqual([expect.objectContaining({ display: false, attribution: "user" })]);
			expect(textOf(sourceNotices[0]!)).toContain(sourcePath);
			expect(
				messages
					.slice(0, request)
					.filter(
						message =>
							message.role === "developer" &&
							message.attribution === "agent" &&
							textOf(message).includes(tan.harness.agentId),
					),
			).toHaveLength(1);
			expect(tan.mock.calls).toHaveLength(1);
		}, 30_000);

		it("restores only the notice before initial dispatch without submitting the request twice", async () => {
			const tan = await compactingTan("follow the tangent", { beforeDispatch: true });
			await tan.run();
			expect(
				tan.events.filter(event => event.type === "auto_compaction_end" && event.result && !event.aborted),
			).toHaveLength(1);
			const compaction = tan.events.findIndex(event => event.type === "auto_compaction_end" && event.result);
			const start = tan.events.findIndex(event => event.type === "agent_start");
			expect(compaction).toBeLessThan(start);
			expect(requests(tan.finalMessages(), "follow the tangent")).toHaveLength(1);
			expect(
				tan
					.finalMessages()
					.filter(message => message.role === "developer" && textOf(message).includes(tan.harness.agentId)),
			).toHaveLength(1);
			expect(tan.mock.calls).toHaveLength(1);
		}, 30_000);

		it("does not re-append or replay a request that compaction keeps in context", async () => {
			const tan = await compactingTan("follow the tangent", { keepRequest: true });
			await tan.run();
			expect(
				tan.events.filter(event => event.type === "auto_compaction_end" && event.result && !event.aborted),
			).toHaveLength(1);
			expect(requests(tan.finalMessages(), "follow the tangent")).toHaveLength(1);
			expect(tan.mock.calls).toHaveLength(1);
		}, 30_000);
	});
});
