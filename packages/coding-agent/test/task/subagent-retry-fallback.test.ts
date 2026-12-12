import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { RetryFallbackRole } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { useExecutorFixture, fakeModelRegistry, fakeSession, taskAgent, yieldEnd } from "../helpers/ucodingagen9";

const executorFixture = useExecutorFixture();

function model(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: provider === "openrouter" ? "https://openrouter.ai/api/v1" : `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

const PRIMARY = "primary/bad-runtime-model";
const FALLBACK = "fallback/working-model";

/**
 * Fake session that runs a turn on its primary, applies a retry fallback, and yields.
 *
 * `servingModel` mirrors the real session contract: it names the model that produced
 * output and holds the previous one while a fallback is armed but unproven.
 * - `"served"` settles a real turn on the fallback, which moves attribution.
 * - `"unproven"` errors on its first request, producing none of the run's work.
 */
function fallbackSession(
	fallback: "served" | "unproven" | "none" = "served",
	beforeYield?: () => Promise<void>,
): AgentSession {
	const fake = fakeSession({
		tools: ["yield"],
		extra: { model: model("primary", "bad-runtime-model"), servingModel: { selector: PRIMARY, isFallback: false } },
		onPrompt: async handle => {
			await beforeYield?.();
			if (fallback !== "none") {
				Object.assign(handle.session, { model: model("fallback", "working-model") });
				handle.emit({
					type: "retry_fallback_applied",
					from: PRIMARY,
					to: FALLBACK,
					role: "subagent:ordered-chain",
				});
				if (fallback === "served") {
					Object.assign(handle.session, { servingModel: { selector: FALLBACK, isFallback: true } });
					handle.emit({ type: "retry_fallback_succeeded", model: FALLBACK, role: "subagent:ordered-chain" });
				}
			}
			handle.emit(yieldEnd());
		},
	});
	return fake.session;
}

/** Spawn `id` against `models` and capture what the child session was created with. */
async function spawnChild(
	id: string,
	models: Model[],
	overrides: Partial<ExecutorOptions>,
	session: (options: CreateAgentSessionOptions) => AgentSession = () => fallbackSession(),
) {
	let options: CreateAgentSessionOptions | undefined;
	executorFixture.mockSession(created => {
		options = created;
		return session(created);
	});
	const result = await runSubprocess(
		executorFixture.options({ id, task: "work", modelRegistry: fakeModelRegistry(models), ...overrides }),
	);
	const settings = options?.settings;
	return {
		result,
		options,
		chains: (settings ? cfgRetryFallbackChains.get(settings) : undefined) as Record<string, unknown[]> | undefined,
		role: settings?.getModelRoles()[`subagent:${id}`],
	};
}

const settingsWith = (overrides: Record<string, unknown>, defaultRole?: string) => {
	const settings = Settings.isolated(overrides);
	if (defaultRole) settings.setModelRole("default", defaultRole);
	return settings;
};

describe("subagent runtime model resolution", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("passes ordered subagent candidates as a child retry fallback chain", async () => {
		const { result, chains } = await spawnChild(
			"ordered-chain",
			[model("primary", "bad-runtime-model"), model("fallback", "working-model")],
			{
				modelOverride: [PRIMARY, FALLBACK],
				settings: settingsWith({ "retry.fallbackChains": { default: ["global/inherited-model"] } }, PRIMARY),
			},
		);

		expect(Object.keys(chains ?? {})[0]).toBe("subagent:ordered-chain");
		expect(chains?.["subagent:ordered-chain"]).toEqual([FALLBACK]);
		expect(chains?.default).toEqual(["global/inherited-model"]);
		expect(result.modelOverride).toEqual([PRIMARY, FALLBACK]);
		expect(result.resolvedModel).toBe(FALLBACK);
		expect(result.resolvedModelIsFallback).toBe(true);
	});

	it("persists the installed subagent fallback role for cold revival", async () => {
		let persisted: RetryFallbackRole | undefined;
		await spawnChild(
			"persisted-fallback-role",
			[model("primary", "bad-runtime-model"), model("fallback", "working-model")],
			{ modelOverride: [PRIMARY, FALLBACK] },
			() => {
				const session = fallbackSession("none");
				vi.spyOn(session.sessionManager, "appendSessionInit").mockImplementation(init => {
					persisted = init.retryFallback;
					return "session-init";
				});
				return session;
			},
		);
		expect(persisted).toEqual({ primary: PRIMARY, chain: [FALLBACK] });
	});

	const local = model("lm-studio", "local-reviewer");
	const sol = model("openai-codex", "gpt-5.6-sol");

	it("inherits an explicitly configured default fallback chain for a single subagent model", async () => {
		const { chains, role } = await spawnChild("single", [local, sol], {
			modelOverride: "lm-studio/local-reviewer",
			settings: Settings.isolated({
				modelRoles: { "existing-local-role": "lm-studio/local-reviewer" },
				"retry.fallbackChains": {
					default: ["openai-codex/gpt-5.6-sol"],
					"existing-local-role": ["other-provider/other-model"],
				},
			}),
		});

		expect(role).toBe("lm-studio/local-reviewer");
		expect(Object.keys(chains ?? {})[0]).toBe("subagent:single");
		expect(chains).toMatchObject({
			"subagent:single": ["openai-codex/gpt-5.6-sol"],
			default: ["openai-codex/gpt-5.6-sol"],
			"existing-local-role": ["other-provider/other-model"],
		});
	});

	it.each([
		{
			name: "the aliased role's chain, not the default chain",
			smolChain: ["fast/composer"],
			expected: ["fast/composer"],
		},
		{
			name: "the default chain when the aliased role configures none",
			smolChain: undefined,
			expected: ["slow/opus-backup"],
		},
	])("inherits $name for a role-alias subagent model", async ({ smolChain, expected }) => {
		// Direct executor callers may still pass an unexpanded agent role alias.
		const { chains, role } = await spawnChild("alias", [model("fast", "hy3"), model("slow", "opus")], {
			agent: { ...taskAgent, name: "scout", model: ["@smol"] },
			settings: Settings.isolated({
				modelRoles: { default: "slow/opus", smol: "fast/hy3" },
				"retry.fallbackChains": { default: ["slow/opus-backup"], ...(smolChain ? { smol: smolChain } : {}) },
			}),
		});

		expect(role).toBe("fast/hy3");
		expect(chains?.["subagent:alias"]).toEqual([...expected]);
		expect(chains?.default).toEqual(["slow/opus-backup"]);
	});

	it("inherits the aliased role's chain when the spawn path pre-expands the alias", async () => {
		// structured-subagent resolves `@task` to a concrete selector and carries the role in `modelRole`;
		// re-deriving the role from the expanded patterns yields nothing.
		const { chains } = await spawnChild(
			"pre-expanded",
			[model("task-provider", "sonnet"), model("default-provider", "opus")],
			{
				agent: { ...taskAgent, model: ["@task"] },
				modelOverride: ["task-provider/sonnet"],
				modelRole: "task",
				settings: Settings.isolated({
					modelRoles: { default: "default-provider/opus", task: "task-provider/sonnet" },
					"retry.fallbackChains": {
						default: ["task-provider/sonnet", "default-provider/sol"],
						task: ["task-provider/sonnet"],
					},
				}),
			},
		);

		expect(chains?.["subagent:pre-expanded"]).toEqual(["task-provider/sonnet"]);
	});

	it("does not inherit the default chain when multiple requested models collapse to one candidate", async () => {
		const { chains, role } = await spawnChild("collapsed", [local, sol], {
			modelOverride: ["missing/provider", "lm-studio/local-reviewer"],
			settings: settingsWith(
				{ "retry.fallbackChains": { default: ["openai-codex/gpt-5.6-sol"] } },
				"openai-codex/gpt-5.6-sol",
			),
		});

		expect(role).toBeUndefined();
		expect(chains).toEqual({ default: ["openai-codex/gpt-5.6-sol"] });
	});

	it("keeps a single local subagent model pinned without a configured fallback chain", async () => {
		const { role } = await spawnChild("pinned", [local, sol], {
			modelOverride: "lm-studio/local-reviewer",
			parentActiveModelPattern: "openai-codex/gpt-5.6-sol",
		});

		expect(role).toBeUndefined();
	});

	it("leaves malformed default fallback entries for child validation", async () => {
		const { chains, role } = await spawnChild("malformed", [local], {
			modelOverride: "lm-studio/local-reviewer",
			settings: Settings.isolated({ "retry.fallbackChains": { default: [123] } as never }),
		});

		expect(chains).toEqual({ default: [123] });
		expect(role).toBeUndefined();
	});

	it("preserves upstream routing selectors in the child retry fallback chain", async () => {
		const { chains } = await spawnChild("routed", [model("openrouter", "z-ai/glm-4.7")], {
			modelOverride: ["openrouter/z-ai/glm-4.7@cerebras", "openrouter/z-ai/glm-4.7@fireworks"],
		});

		expect(chains?.["subagent:routed"]).toEqual(["openrouter/z-ai/glm-4.7@fireworks"]);
	});

	it("defers unresolved explicit subagent model selectors instead of picking an available default", async () => {
		const { options } = await spawnChild("deferred", [model("zai", "glm-5.2")], {
			modelOverride: ["openai-codex/gpt-5.5:auto"],
			parentActiveModelPattern: "openai-codex/gpt-5.5",
			settings: Settings.isolated({ "retry.fallbackChains": { default: ["openai-codex/gpt-5.6-sol"] } }),
		});

		expect(options?.model).toBeUndefined();
		expect(options).toMatchObject({
			modelPattern: ["openai-codex/gpt-5.5:auto"],
			modelPatternParentFallback: "openai-codex/gpt-5.5",
			modelPatternFallbackRole: "subagent:deferred",
			modelPatternDefaultFallbackChain: ["openai-codex/gpt-5.6-sol"],
		});
	});
});
