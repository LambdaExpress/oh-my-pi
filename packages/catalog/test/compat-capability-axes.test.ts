import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { requiresNativeTools, requiresToolFreeHistoryForToolOptOut } from "@oh-my-pi/pi-catalog/compat/tools";
import { getBundledModel, getBundledModels, type GeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";

function fixture(provider: GeneratedProvider, predicate?: (candidate: Model) => boolean): Model {
	const models = getBundledModels(provider);
	const found = predicate ? models.find(predicate) : models[0];
	if (!found) throw new Error(`missing bundled fixture for ${provider}`);
	return found;
}

test("transports that cannot encode output limits are omitted", () => {
	expect(supportsOutputTokenLimit(fixture("openai-codex", m => m.api === "openai-codex-responses"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("cursor", m => m.api === "cursor-agent"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("gitlab-duo-agent"))).toBe(false);
	// Model-level omitMaxOutputTokens still vetoes through the same helper.
	expect(supportsOutputTokenLimit(fixture("ollama-cloud"))).toBe(false);
	// Providers riding encoding-capable apis are unaffected.
	expect(supportsOutputTokenLimit(fixture("gitlab-duo", m => m.api === "anthropic-messages"))).toBe(true);
	expect(supportsOutputTokenLimit(getBundledModel("anthropic", "claude-sonnet-4-6")!)).toBe(true);
});

test("requiresNativeTools marks only cursor-agent transports", () => {
	expect(requiresNativeTools(fixture("cursor", m => m.api === "cursor-agent"))).toBe(true);
	expect(requiresNativeTools(fixture("gitlab-duo", m => m.api === "anthropic-messages"))).toBe(false);
});

test("requiresToolFreeHistoryForToolOptOut marks only bedrock-converse-stream", () => {
	expect(requiresToolFreeHistoryForToolOptOut(fixture("amazon-bedrock", m => m.reasoning))).toBe(true);
	expect(requiresToolFreeHistoryForToolOptOut(getBundledModel("anthropic", "claude-sonnet-4-6")!)).toBe(false);
});

test("native Codex lanes veto model steering without changing the Responses API capability", () => {
	const reference = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
	expect(reference.compat.supportsSteering).toBe(false);
	const { compat: _compat, ...spec } = reference;
	const native = buildModel<"openai-codex-responses">({ ...spec, provider: "custom-codex" });
	const responses = getBundledModel<"openai-responses">("openai", "gpt-6.1-sol");
	expect(native.compat.supportsSteering).toBe(false);
	expect(responses.compat.supportsSteering).toBe(true);
});

test("reviewed premium context thresholds do not invent relay pricing", () => {
	const model = buildModel({
		id: "openai/gpt-5.6-sol",
		name: "GPT-5.6 Sol",
		api: "openai-completions",
		provider: "relay-provider",
		baseUrl: "https://relay.example/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_050_000,
		maxTokens: 128_000,
	});
	expect(model.longContextInputThreshold).toBe(272_000);
	expect(model.cost.longContext).toBeUndefined();
	const { compat: _compat, ...spec } = model;
	const unrelated = buildModel({ ...spec, id: "gpt-5.5", name: "GPT-5.5" });
	expect(unrelated.longContextInputThreshold).toBeUndefined();
});
