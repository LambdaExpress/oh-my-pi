import { expect, it } from "bun:test";
import { calculateCost, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Usage } from "@oh-my-pi/pi-catalog/types";

it.each([
	["openai", "gpt-5.6-sol", 0],
	["openai", "gpt-5.6-sol", 1],
	["openai-codex", "gpt-5.6-luna", 0],
	["openai-codex", "gpt-5.6-luna", 1],
] as const)("bills the entire %s/%s request at the correct tier %d tokens over the boundary", (provider, id, extra) => {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	const tier = model.cost.longContext;
	if (!tier) throw new Error(`${provider}/${id} lost long-context pricing`);
	const cacheRead = 200_000;
	const cacheWrite = 1_000;
	const output = 10_000;
	const input = tier.inputThreshold - cacheRead - cacheWrite + extra;
	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const expected = extra > 0 ? tier : model.cost;
	const bill = calculateCost(model, usage);
	const inputCost = (expected.input * input) / 1e6;
	const outputCost = (expected.output * output) / 1e6;
	const cacheCost = (expected.cacheRead * cacheRead) / 1e6;
	const cacheWriteCost = (expected.cacheWrite * cacheWrite) / 1e6;
	expect(bill.input).toBeCloseTo(inputCost, 10);
	expect(bill.output).toBeCloseTo(outputCost, 10);
	expect(bill.cacheRead).toBeCloseTo(cacheCost, 10);
	expect(bill.cacheWrite).toBeCloseTo(cacheWriteCost, 10);
	expect(bill.total).toBeCloseTo(inputCost + outputCost + cacheCost + cacheWriteCost, 10);
});

it("keeps Codex Astra exempt from the API long-context multiplier and cache-write charge", () => {
	const model = getBundledModel("openai-codex", "gpt-6-astra");
	const apiModel = getBundledModel("openai", "gpt-6-astra");
	if (!model || !apiModel?.cost.longContext) throw new Error("Expected bundled Astra pricing for both providers");
	expect(model.cost.longContext).toBeUndefined();
	const input = apiModel.cost.longContext.inputThreshold + 1;
	const usage: Usage = {
		input,
		output: 10_000,
		cacheRead: 200_000,
		cacheWrite: 1_000,
		totalTokens: input + 211_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const bill = calculateCost(model, usage);
	expect(bill.input).toBeCloseTo((model.cost.input * usage.input) / 1e6, 10);
	expect(bill.output).toBeCloseTo((model.cost.output * usage.output) / 1e6, 10);
	expect(bill.cacheRead).toBeCloseTo((model.cost.cacheRead * usage.cacheRead) / 1e6, 10);
	expect(bill.cacheWrite).toBe(0);
	expect(bill.total).toBeCloseTo(bill.input + bill.output + bill.cacheRead, 10);
});
