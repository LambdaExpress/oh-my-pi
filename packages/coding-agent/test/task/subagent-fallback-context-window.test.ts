/**
 * The subagent usage gauge divides context tokens by the window of the model
 * the run is attributed to. A retry fallback moves attribution to a model with
 * a different window, and the executor's progress record has to move with it —
 * the Agent Hub renders `progress.contextWindow` (`agent-hub-projection.ts`
 * `progressMetrics`), so a stale value shows the wrong percentage for the rest
 * of the run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import {
	type CustomStreamSimpleFn,
	getCustomApi,
	type RegisteredCustomApi,
	registerCustomApi,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai/api-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createMockModel, MOCK_API, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { formatModelSelectorValue } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { TempDir } from "@oh-my-pi/pi-utils";

const MOCK_API_SOURCE = "test/subagent-fallback-context-window";

function modelRegistration(
	provider: string,
	id: string,
	contextWindow: number,
	reasoning = false,
): { provider: string; id: string; config: ProviderConfigInput } {
	return {
		provider,
		id,
		config: {
			api: MOCK_API,
			baseUrl: `https://${provider}.example.test`,
			apiKey: "test-key",
			models: [
				{
					id,
					name: id,
					reasoning,
					thinking: reasoning
						? { mode: "effort", efforts: [ThinkingLevel.Low, ThinkingLevel.High, ThinkingLevel.Max] }
						: undefined,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow,
					maxTokens: 8192,
				},
			],
		},
	};
}

/** Consume one shared script while each response reports the model that actually served it. */
function servingStream(options: MockModelOptions = {}): CustomStreamSimpleFn {
	const responses = (async function* () {
		if (options.responses) yield* options.responses;
	})();
	const streams = new Map<string, CustomStreamSimpleFn>();
	return (model, context, streamOptions) => {
		const identity = `${model.provider}/${model.id}`;
		let stream = streams.get(identity);
		if (!stream) {
			stream = createMockModel({ ...options, id: model.id, provider: model.provider, responses }).stream;
			streams.set(identity, stream);
		}
		return stream(model, context, streamOptions);
	};
}

describe("subagent context window after a model swap", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let previousMockApi: RegisteredCustomApi | undefined;
	const sessions: AgentSession[] = [];
	const managers = new Set<SessionManager>();
	const scopes = new Set<string>();
	const providerHooks = new Map<string, ProviderHooks | undefined>();

	beforeEach(async () => {
		previousMockApi = getCustomApi(MOCK_API);
		tempDir = TempDir.createSync("@pi-fallback-window-");
		authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const scope of scopes) await AgentLifecycleManager.global().releaseScope(scope);
		scopes.clear();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const manager of managers) await manager.close();
		managers.clear();
		unregisterCustomApis(MOCK_API_SOURCE);
		if (previousMockApi) {
			registerCustomApi(MOCK_API, previousMockApi.streamSimple, previousMockApi.sourceId, previousMockApi.stream);
		}
		for (const [provider, hooks] of providerHooks) setProviderHooks(provider, hooks);
		providerHooks.clear();
		authStorage.close();
		closeModelCache(tempDir.join("models.db"));
		tempDir[Symbol.dispose]();
	});

	interface WorkerOptions {
		id: string;
		registrations: Array<{ provider: string; id: string; config: ProviderConfigInput }>;
		settings: Settings;
		mock?: MockModelOptions;
		streamFn?: CustomStreamSimpleFn;
		modelOverride?: ExecutorOptions["modelOverride"];
		modelRole?: string;
		agent?: ExecutorOptions["agent"];
		prepare?: (session: AgentSession, registry: ModelRegistry) => Promise<void>;
	}

	async function worker({
		id,
		registrations,
		settings,
		mock,
		streamFn,
		modelOverride,
		modelRole,
		agent,
		prepare,
	}: WorkerOptions) {
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings });
		const stream = streamFn ?? servingStream(mock);
		const requestedModels: string[] = [];
		const snapshots: AgentProgress[] = [];
		for (const candidate of registrations) {
			providerHooks.set(candidate.provider, getProviderHooks(candidate.provider));
			setProviderHooks(candidate.provider, undefined);
			modelRegistry.registerProvider(
				candidate.provider,
				{
					...candidate.config,
					// MockModel is a custom API; provider hooks map only built-in API options.
					streamSimple: (model, context, options) => {
						requestedModels.push(`${model.provider}/${model.id}`);
						if (!providerHooks.has(model.provider)) {
							throw new Error(`Unexpected mock API request for ${model.provider}/${model.id}`);
						}
						return stream(model, context, options);
					},
				},
				MOCK_API_SOURCE,
			);
		}
		const createAgentSession = sdkModule.createAgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const result = await createAgentSession({
				...options,
				agentDir: tempDir.path(),
				disableExtensionDiscovery: true,
				preloadedExtensionPaths: [],
				preloadedCustomToolPaths: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				skipPythonPreflight: true,
			});
			sessions.push(result.session);
			managers.add(result.session.sessionManager);
			await prepare?.(result.session, modelRegistry);
			return result;
		});
		const scopeId = `fallback-scope-${crypto.randomUUID()}`;
		scopes.add(scopeId);
		const result = await runSubprocess({
			cwd: tempDir.path(),
			agent: agent ?? {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				tools: ["yield"],
			},
			task: "work",
			description: "work",
			index: 0,
			id,
			scopeId,
			settings,
			authStorage,
			modelRegistry,
			modelOverride,
			modelRole,
			outputSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
			restrictToolNames: true,
			enableLsp: false,
			enableIrc: false,
			enableMCP: false,
			onProgress: progress => snapshots.push({ ...progress }),
		});
		return { result, snapshots, requestedModels };
	}

	const retrySettings = (extra: Record<string, unknown> = {}) =>
		Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "off",
			"retry.enabled": true,
			"retry.modelFallback": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			"retry.fallbackRevertPolicy": "never",
			"retry.usageAwareFallback": false,
			"todo.enabled": false,
			"advisor.enabled": false,
			...extra,
		});

	it("follows the serving model's window", async () => {
		const primary = modelRegistration("context-primary", "primary", 256_000);
		const fallback = modelRegistration("context-fallback", "fallback", 500_000);
		const primarySelector = `${primary.provider}/${primary.id}`;
		const fallbackSelector = `${fallback.provider}/${fallback.id}`;
		const settings = retrySettings();
		settings.setModelRole("default", primarySelector);
		const { result, snapshots, requestedModels } = await worker({
			id: "context-window-swap",
			registrations: [primary, fallback],
			settings,
			modelOverride: [primarySelector, fallbackSelector],
			mock: {
				responses: [
					{ content: ["primary completed earlier work"] },
					{ throw: "overloaded_error: provider returned error 503" },
					{
						content: [
							{ type: "toolCall", name: "yield", arguments: { data: { answer: "answered after the swap" } } },
						],
					},
				],
			},
			prepare: async session => {
				await session.prompt("establish primary attribution");
				await session.waitForIdle();
			},
		});

		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.structuredOutput).toMatchObject({ status: "valid", data: { answer: "answered after the swap" } });
		expect(requestedModels).toEqual([primarySelector, primarySelector, fallbackSelector]);
		expect(result.resolvedModelIdentity).toBe(fallbackSelector);
		expect(result.contextWindow).toBe(500_000);
		expect(snapshots.find(snapshot => snapshot.resolvedModelIdentity === primarySelector)?.contextWindow).toBe(
			256_000,
		);
		expect(snapshots.findLast(snapshot => snapshot.resolvedModelIdentity === fallbackSelector)?.contextWindow).toBe(
			500_000,
		);
	});
	it.each([
		{ level: undefined, collide: false },
		{ level: ThinkingLevel.High, collide: false },
		{ level: undefined, collide: true },
	])(
		"keeps literal suffix identity separate from thinking on a real SDK task ($level, collide: $collide)",
		async ({ level, collide }) => {
			const literal = modelRegistration("custom", "coding-router:max", 128_000, true);
			const base = modelRegistration("custom", "coding-router", 128_000, true);
			literal.config.models = [...(literal.config.models ?? []), ...(base.config.models ?? [])];
			const selector = level ? `custom/coding-router:max:${level}` : "custom/coding-router:max";
			const { result, snapshots, requestedModels } = await worker({
				id: "literal-model",
				registrations: [literal],
				settings: retrySettings(),
				modelOverride: selector,
				mock: {
					responses: [
						{
							content: [
								{ type: "toolCall", name: "yield", arguments: { data: { answer: "literal model completed" } } },
							],
						},
					],
				},
				prepare: async (session, registry) => {
					const configured = parseModelPattern(selector, registry.getAvailable());
					expect(configured.warning).toBeUndefined();
					expect(configured.model?.id).toBe("coding-router:max");
					expect(configured.explicitThinkingLevel).toBe(level !== undefined);
					if (level !== undefined) expect(configured.thinkingLevel).toBe(level);
					const candidate = registry.find("custom", collide ? "coding-router" : "coding-router:max");
					if (!candidate) throw new Error("Expected the literal/collision model");
					await session.setModelTemporary(candidate, collide ? ThinkingLevel.Max : level);
				},
			});
			const identity = collide ? "custom/coding-router" : "custom/coding-router:max";
			const thinking = collide ? ThinkingLevel.Max : level;
			expect(result.exitCode, result.stderr).toBe(0);
			expect(requestedModels).toEqual([identity]);
			expect(result.structuredOutput).toMatchObject({
				status: "valid",
				data: { answer: "literal model completed" },
			});
			expect(result.resolvedModelIdentity).toBe(identity);
			expect(result.resolvedModel).toBe(formatModelSelectorValue(identity, result.resolvedThinkingLevel));
			if (thinking !== undefined) expect(result.resolvedThinkingLevel).toBe(thinking);
			expect(result.resolvedModelIsFallback).toBeFalsy();
			const latest = snapshots.findLast(progress => progress.resolvedModel !== undefined);
			expect(latest?.resolvedModelIdentity).toBe(identity);
			if (thinking !== undefined) expect(latest?.resolvedThinkingLevel).toBe(thinking);
		},
	);

	it("keeps attribution on served primary work when a real fallback never produces output", async () => {
		const primary = modelRegistration("served-primary", "primary", 256_000);
		const fallback = modelRegistration("unserved-fallback", "candidate", 500_000);
		const primarySelector = `${primary.provider}/${primary.id}`;
		const fallbackSelector = `${fallback.provider}/${fallback.id}`;
		const { result, snapshots, requestedModels } = await worker({
			id: "unproven-fallback",
			registrations: [primary, fallback],
			settings: retrySettings(),
			modelOverride: [primarySelector, fallbackSelector],
			mock: {
				responses: [{ content: ["primary performed the earlier work"] }],
				handler: { throw: "overloaded_error: provider returned error 503" },
			},
			prepare: async session => {
				await session.prompt("establish served work");
				await session.waitForIdle();
			},
		});
		expect(requestedModels).toEqual([primarySelector, primarySelector, fallbackSelector]);
		expect(result.exitCode).not.toBe(0);
		expect(result.resolvedModelIdentity).toBe(primarySelector);
		expect(result.resolvedModelIsFallback).toBeFalsy();
		expect(result.contextWindow).toBe(256_000);
		expect(snapshots.every(progress => progress.resolvedModelIdentity !== fallbackSelector)).toBe(true);
	});

	it.each([
		{ chain: [], usesFallback: false },
		{ chain: undefined, usesFallback: true },
	])(
		"honors the role's explicit empty chain versus inherited default on a real provider error ($usesFallback)",
		async ({ chain, usesFallback }) => {
			const primary = modelRegistration("primary", "bad-runtime-model", 128_000);
			const fallback = modelRegistration("fallback", "working-model", 128_000);
			const settings = retrySettings({
				modelRoles: { default: "primary/bad-runtime-model", "pinned-worker": "primary/bad-runtime-model" },
				"retry.fallbackChains": {
					default: ["fallback/working-model"],
					...(chain ? { "pinned-worker": chain } : {}),
				},
			});
			const primaryStream = servingStream({ handler: { throw: "overloaded_error: provider returned error 503" } });
			const fallbackStream = servingStream({
				handler: { content: [{ type: "toolCall", name: "yield", arguments: { data: { answer: "recovered" } } }] },
			});
			const { result, requestedModels } = await worker({
				id: "pinned-worker",
				registrations: [primary, fallback],
				settings,
				modelOverride: ["primary/bad-runtime-model"],
				modelRole: "pinned-worker",
				agent: {
					name: "pinned-worker",
					description: "test",
					systemPrompt: "test",
					source: "bundled",
					tools: ["yield"],
					model: ["@pinned-worker"],
				},
				streamFn: (candidate, context, options) => {
					if (candidate.provider === "primary") return primaryStream(candidate, context, options);
					if (candidate.provider === "fallback") return fallbackStream(candidate, context, options);
					throw new Error(`Unexpected provider ${candidate.provider}`);
				},
			});
			expect(requestedModels).toEqual(
				usesFallback
					? ["primary/bad-runtime-model", "fallback/working-model"]
					: ["primary/bad-runtime-model", "primary/bad-runtime-model"],
			);
			expect(result.exitCode === 0).toBe(usesFallback);
			expect(result.resolvedModelIsFallback ?? false).toBe(usesFallback);
			if (usesFallback) expect(result.resolvedModelIdentity).toBe("fallback/working-model");
			else expect(result.error).toContain("overloaded_error: provider returned error 503");
		},
	);
});
