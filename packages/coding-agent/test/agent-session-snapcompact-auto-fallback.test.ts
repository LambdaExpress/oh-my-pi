import { afterEach, describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { Context, Message, OneshotRetryInfo, OneshotRetryOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestRegistry, createTestSession, disposeTestSessions, harnessDir } from "./helpers/t-agent-session-7";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { assistantMsg, userMsg } from "./utilities";

const UNRENDERABLE = "\u{378}".repeat(100);
const QWEN = "alibaba/qwen3-coder-480b-a35b-instruct";
const AIML_CLAUDE = "claude-sonnet-4-5-20250929";

interface HarnessOptions {
	provider: GeneratedProvider;
	id: string;
	seed?: Message[];
	/** Null leaves compaction.methodOrder at its schema default. */
	methodOrder?: readonly CompactionMethod[] | null;
	settings?: Record<string, unknown>;
}

function createHarness({ provider, id, seed, methodOrder = ["snapcompact", "soft"], settings }: HarnessOptions) {
	const model = getBundledModel(provider, id)!;
	let summarize: StreamFn | undefined;
	const registry = createTestRegistry("aimlapi");
	for (const key of ["anthropic", "openai", "fireworks"]) registry.authStorage.keys.setRuntime(key, "test-key");
	const live = Settings.isolated({
		"compaction.enabled": true,
		"retry.enabled": true,
		"compaction.asyncEnabled": false,
		...(methodOrder && { "compaction.methodOrder": [...methodOrder] }),
		"compaction.keepRecentTokens": 1,
		modelRoles: { vision: `aimlapi/${AIML_CLAUDE}` },
		...settings,
	});
	registry.modelRegistry = new ModelRegistry(registry.authStorage, harnessDir().join("models.yml"), {
		settings: live,
	});
	const sessionManager = SessionManager.inMemory();
	for (const message of seed ?? [{ role: "user", content: "hello", timestamp: Date.now() }]) {
		sessionManager.appendMessage(message);
	}
	const { session } = createTestSession({
		model,
		registry,
		sessionManager,
		messages: [],
		// Compaction requests go through the session's side transport; the soft-summary tests stub `completeSimple`.
		config: {
			sideStreamFn: (target, context, options) => {
				if (!summarize) throw new Error("Unexpected compaction summary request");
				return summarize(target, context, options);
			},
		},
		settings: live,
	});
	const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "compacted",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
	const end = Promise.withResolvers<{ action: string; errorMessage?: string }>();
	const notices: string[] = [];
	const failures: string[] = [];
	const failedMethods: Array<{ action: string; errorMessage: string }> = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
		if (event.type !== "auto_compaction_end") return;
		if (event.errorMessage) {
			failures.push(event.errorMessage);
			failedMethods.push({ action: event.action, errorMessage: event.errorMessage });
		}
		if (!event.aborted && (event.result !== undefined || event.skipped === true)) {
			end.resolve({ action: event.action, errorMessage: event.errorMessage });
		}
	});

	/** Prompt tokens between the threshold and the window: a threshold compaction, not overflow recovery. */
	const triggerThreshold = () => {
		const contextWindow = model.contextWindow ?? 0;
		const threshold = compactionModule.resolveThresholdTokens(contextWindow, cfgCompaction.get(live));
		const tokens = contextWindow > 0 ? Math.floor((threshold + contextWindow) / 2) : 246_000;
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const message = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "Done." }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop" as const,
			usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: zero },
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	};

	/** Routes soft summaries through the session's actual retry option while keeping snapcompact local. */
	const stubSoftSummarizer = (
		failureFor: (request: number) => string | undefined,
		onRetry?: (info: OneshotRetryInfo) => void,
	) => {
		const requests: string[] = [];
		const policies: unknown[] = [];
		const retries: OneshotRetryInfo[] = [];
		const mock = createMockModel();
		summarize = (model, context, options) => {
			requests.push(`${model.provider}/${model.id}`);
			const errorMessage = failureFor(requests.length);
			mock.push(errorMessage === undefined ? { content: ["soft summary"] } : { stopReason: "error", errorMessage });
			return mock.stream(model, context, options);
		};
		compact.mockImplementation(async (preparation, model, _apiKey, _instructions, _signal, options) => {
			const complete = options?.completeImpl;
			if (!complete) {
				return {
					summary: "compacted",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 123,
					details: {},
				};
			}
			const retry = options.oneshotRetry;
			policies.push(retry);
			const retryWithJournal: OneshotRetryOptions | undefined =
				retry && typeof retry === "object"
					? {
							...retry,
							onRetry: (info: OneshotRetryInfo) => {
								retries.push(info);
								retry.onRetry?.(info);
								onRetry?.(info);
							},
						}
					: undefined;
			const context: Context = { messages: [] };
			const run = () => complete(model, context, {});
			const message = retry === false ? await run() : await ai.retryTransientCompletion(run, retryWithJournal);
			if (message.stopReason === "error") throw new Error(message.errorMessage);
			return {
				summary: "soft summary",
				shortSummary: "soft summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 42,
				details: {},
			};
		});
		return { policies, requests, retries };
	};

	return {
		session,
		sessionManager,
		registry,
		compact,
		notices,
		failures,
		failedMethods,
		triggerThreshold,
		stubSoftSummarizer,
		ended: () => end.promise,
	};
}

afterEach(async () => {
	vi.useRealTimers();
	await disposeTestSessions();
	vi.restoreAllMocks();
});

describe("AgentSession auto-snapcompact local-blocker fallback", () => {
	// Soft fallbacks: snapcompact unavailable, wire strips images (`compat.stripImageInput`), or unrenderable glyphs.
	it.each([
		["soft when snapcompact is unavailable", "aimlapi", QWEN, undefined, "context-full", 1, undefined],
		["soft when the wire strips images", "fireworks", "deepseek-v4-flash", undefined, "context-full", 1, undefined],
		["snapcompact for a non-OpenAI vision model", "aimlapi", AIML_CLAUDE, null, "snapcompact", 0, undefined],
		["OpenAI server compaction first by default", "openai", "gpt-5", null, "remote", 1, undefined],
		["snapcompact after a failed OpenAI server compaction", "openai", "gpt-5", null, "snapcompact", 1, "reject"],
		["soft when glyphs make snapcompact unsafe", "aimlapi", AIML_CLAUDE, undefined, "context-full", 1, "glyphs"],
	] as const)("uses %s", async (_name, provider, id, methodOrder, action, calls, variant) => {
		const seed: Message[] | undefined =
			variant === "glyphs" ? [{ role: "user", content: UNRENDERABLE, timestamp: Date.now() }] : undefined;
		const harness = createHarness({ provider, id, methodOrder, seed });
		if (variant === "reject") harness.compact.mockRejectedValue(new Error("server compaction unavailable"));
		const render = vi.spyOn(snapcompact, "compact");
		if (variant === "glyphs")
			vi.spyOn(snapcompact, "scanRenderability").mockResolvedValue({ isSafe: false, unrenderableRatio: 1 });
		harness.triggerThreshold();

		expect(await harness.ended()).toEqual({ action, errorMessage: undefined });
		expect(harness.compact).toHaveBeenCalledTimes(calls);
		const entry = harness.sessionManager.getBranch().find(e => e.type === "compaction");
		expect(entry).toMatchObject(action === "context-full" ? { summary: "compacted" } : { type: "compaction" });
		if (variant === "glyphs") {
			expect(render).not.toHaveBeenCalled();
			expect(harness.failedMethods.map(failure => failure.action)).toEqual(["snapcompact"]);
			expect(entry).toMatchObject({ method: "soft", summary: "compacted" });
		}
	});

	const RATE_LIMIT = "429 rate_limit_error retry-after-ms=";
	it.each([
		[
			"advances past a long retry-after to the next method",
			["remote", "soft"],
			{ "retry.maxDelayMs": 100 },
			`${RATE_LIMIT}60144000`,
			undefined,
		],
		["waits out a retry-after within retry.maxDelayMs", ["remote"], {}, `${RATE_LIMIT}45000`, 45_000],
		[
			"waits through a usage reset with retry.waitForUsageReset",
			["remote"],
			{ "retry.waitForUsageReset": true },
			"429 usage limit reached; quota exceeded retry-after-ms=7200000",
			7_200_000,
		],
	] as const)("Anthropic native compaction %s", async (_name, methodOrder, settings, error, waited) => {
		const harness = createHarness({ provider: "anthropic", id: "claude-sonnet-4-6", methodOrder, settings });
		const wait = mockSchedulerWaitWithClock();
		let native = 0;
		let local = 0;
		if (waited === undefined) {
			harness.compact.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
				if (!options?.forceLocal) {
					native++;
					throw new compactionModule.NativeCompactionError(new Error(error));
				}
				local++;
				return {
					summary: "fallback summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
				};
			});
		} else harness.compact.mockRejectedValueOnce(new compactionModule.NativeCompactionError(new Error(error)));
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(harness.compact).toHaveBeenCalledTimes(2);
		if (waited === undefined) {
			expect(result.action).toBe("context-full");
			expect(harness.failures).toEqual([]);
			expect(native).toBe(1);
			expect(local).toBe(1);
			expect(harness.sessionManager.getBranch().find(entry => entry.type === "compaction")).toMatchObject({
				method: "soft",
				summary: "fallback summary",
			});
			expect(wait).not.toHaveBeenCalled();
		} else {
			expect(result.errorMessage).toBeUndefined();
			expect(wait).toHaveBeenCalledWith(waited, expect.anything());
		}
	});

	const TRANSPORT_LOST =
		"Anthropic compaction failed: Connection error: connection lost after 12.5s, after the 5.7MB request body was written to the socket, before any response (ETIMEDOUT).";
	it.each([
		// The transport already retried; replaying multiplies its budget while `soft` waits.
		{ transportRetried: true },
		// A single-shot transport (V1 `/responses/compact`) did not, so the configured retry still runs.
		{ transportRetried: false },
	])("native transport failure with a later method ($transportRetried)", async ({ transportRetried }) => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["remote", "soft"],
			seed: [userMsg("first question"), assistantMsg("first answer"), userMsg("second question")],
			settings: { "contextPromotion.enabled": false },
		});
		const wait = mockSchedulerWaitWithClock();
		vi.spyOn(harness.session.agent, "continue").mockResolvedValue();
		harness.compact.mockRejectedValueOnce(
			new compactionModule.NativeCompactionError(new Error(TRANSPORT_LOST), transportRetried),
		);
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(harness.compact).toHaveBeenCalledTimes(2);
		expect(harness.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toMatchObject([
			{ method: transportRetried ? "soft" : "remote", summary: "compacted" },
		]);
		expect(wait).toHaveBeenCalledTimes(transportRetried ? 0 : 1);
	});

	it("surfaces the Anthropic error when every local fallback also fails", async () => {
		const harness = createHarness({ provider: "anthropic", id: "claude-sonnet-4-6", methodOrder: ["remote"] });
		const wait = mockSchedulerWaitWithClock();
		const nativeError = new Error(`${RATE_LIMIT}60144000`);
		let native = 0;
		const localModels: string[] = [];
		harness.compact.mockImplementation(async (_preparation, model, _key, _instructions, _signal, options) => {
			if (options?.forceLocal) {
				localModels.push(`${model.provider}/${model.id}`);
				throw new Error("Local summarization unavailable");
			}
			native++;
			throw new compactionModule.NativeCompactionError(nativeError);
		});
		const end = Promise.withResolvers<Extract<AgentSessionEvent, { type: "auto_compaction_end" }>>();
		harness.session.subscribe(event => {
			if (event.type === "auto_compaction_end") end.resolve(event);
		});
		harness.triggerThreshold();

		expect(await end.promise).toMatchObject({
			action: "remote",
			aborted: false,
			willRetry: false,
			result: undefined,
			errorMessage: expect.stringContaining(nativeError.message),
		});
		expect(native).toBe(1);
		expect(localModels[0]).toBe("anthropic/claude-sonnet-4-6");
		expect(wait).not.toHaveBeenCalled();
		expect(harness.sessionManager.getBranch().find(entry => entry.type === "compaction")).toBeUndefined();
	});

	it("downgrades to context-full when snapcompact rendering fails", async () => {
		const harness = createHarness({ provider: "aimlapi", id: AIML_CLAUDE });
		vi.spyOn(snapcompact, "compact").mockRejectedValue(new Error("rasterizer exploded"));
		harness.triggerThreshold();

		expect(await harness.ended()).toEqual({ action: "context-full", errorMessage: undefined });
		expect(snapcompact.compact).toHaveBeenCalled();
		expect(harness.compact).toHaveBeenCalled();
		expect(harness.failedMethods).toEqual([
			{ action: "snapcompact", errorMessage: expect.stringContaining("rasterizer exploded") },
		]);
		expect(harness.sessionManager.getBranch().find(entry => entry.type === "compaction")).toMatchObject({
			method: "soft",
			summary: "compacted",
		});
	});

	it("uses soft compaction for a default manual pass when no face covers the transcript", async () => {
		const seed: Message[] = [
			{ role: "user", content: UNRENDERABLE, timestamp: 1 },
			{ role: "user", content: "Keep this turn.", timestamp: 2 },
		];
		const harness = createHarness({ provider: "aimlapi", id: AIML_CLAUDE, seed });
		expect((await harness.session.compact()).summary).toBe("compacted");
		expect(harness.compact).toHaveBeenCalledTimes(1);
		expect(harness.notices.some(m => m.includes("no installed font covers the whole transcript"))).toBe(true);
	});
});

describe("automatic soft-compaction summary retry ownership", () => {
	const LONG_RATE_LIMIT = "429 rate_limit_error retry-after-ms=60144000";

	it("advances a long usage-limit failure to the next candidate without an inner retry", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft"],
			settings: { "models.offline": true, "retry.maxDelayMs": 100 },
		});
		const current = harness.session.model!;
		const fallback = getBundledModel("anthropic", "claude-opus-4-6")!;
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([current, fallback]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([current, fallback]);
		const wait = mockSchedulerWaitWithClock();
		const soft = harness.stubSoftSummarizer(request => (request === 1 ? LONG_RATE_LIMIT : undefined));
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(soft.requests).toEqual([`${current.provider}/${current.id}`, `${fallback.provider}/${fallback.id}`]);
		expect(soft.policies).toHaveLength(2);
		expect(soft.policies[0]).toBe(false);
		expect(wait).not.toHaveBeenCalled();
	});

	it("advances a long usage-limit failure to the next method without an inner retry", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft", "snapcompact"],
			settings: { "models.offline": true, "retry.maxDelayMs": 100 },
		});
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([harness.session.model!]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([
			harness.session.model!,
		]);
		const wait = mockSchedulerWaitWithClock();
		const soft = harness.stubSoftSummarizer(() => LONG_RATE_LIMIT);
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.action).toBe("snapcompact");
		expect(soft.requests).toHaveLength(1);
		expect(soft.policies).toEqual([false]);
		expect(wait).not.toHaveBeenCalled();
	});

	it("leaves an over-cap usage reset to the outer wait policy", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft"],
			settings: {
				"models.offline": true,
				"retry.maxRetries": 3,
				"retry.maxDelayMs": 100,
				"retry.waitForUsageReset": true,
			},
		});
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([harness.session.model!]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([
			harness.session.model!,
		]);
		const wait = mockSchedulerWaitWithClock();
		const soft = harness.stubSoftSummarizer(request =>
			request === 1 ? "429 usage limit reached; quota exceeded retry-after-ms=120000" : undefined,
		);
		harness.triggerThreshold();

		const result = await harness.ended();
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(soft.requests).toHaveLength(2);
		expect(harness.compact).toHaveBeenCalledTimes(2);
		expect(soft.retries).toHaveLength(0);
		expect(wait).toHaveBeenCalledWith(120_000, expect.anything());
	});

	it("recovers a final soft summary through a 12-second outage with the configured retry budget", async () => {
		const harness = createHarness({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			methodOrder: ["soft"],
			settings: {
				"models.offline": true,
				"retry.maxRetries": 3,
				"retry.baseDelayMs": 5_000,
				"retry.maxDelayMs": 300_000,
			},
		});
		vi.spyOn(harness.registry.modelRegistry, "getAvailable").mockReturnValue([harness.session.model!]);
		vi.spyOn(SessionMaintenance.prototype, "resolveCompactionModelCandidates").mockReturnValue([
			harness.session.model!,
		]);
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0);
		const startedAt = performance.now();
		let elapsedMs = 0;
		vi.spyOn(performance, "now").mockImplementation(() => startedAt + elapsedMs);
		const soft = harness.stubSoftSummarizer(
			() => (elapsedMs < 12_000 ? "overloaded_error: temporary transport failure" : undefined),
			info =>
				queueMicrotask(() => {
					elapsedMs += info.delayMs;
					vi.advanceTimersByTime(info.delayMs);
				}),
		);
		const ended = harness.ended();
		harness.triggerThreshold();

		const result = await ended;
		await harness.session.waitForIdle();
		expect(result.errorMessage).toBeUndefined();
		expect(soft.requests).toHaveLength(4);
		expect(harness.compact).toHaveBeenCalledTimes(1);
		expect(soft.policies[0]).toMatchObject({ maxAttempts: 4, baseDelayMs: 5_000, maxDelayMs: 300_000 });
		expect(soft.retries).toHaveLength(3);
		for (const retry of soft.retries) {
			expect(retry.delayMs).toBeGreaterThan(0);
			expect(retry.delayMs).toBeLessThanOrEqual(300_000);
		}
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(12_000);
	});
});
