import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Agent, type AgentOptions } from "../src/agent";
import type { AgentTool } from "../src/types";
import { textReply } from "./helpers/tagent2";

const cursorModel = buildModel({
	id: "cursor-test",
	name: "Cursor Test",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_192,
	maxTokens: 2_048,
});

const tool: AgentTool = {
	name: "test_tool",
	label: "Test Tool",
	description: "a cool tool",
	parameters: type({ arg: type("string") }) as unknown as AgentTool["parameters"],
	execute: async () => ({ content: [{ type: "text", text: "success" }], details: { value: "success" } }),
};

const sideRequest = [
	{ role: "user" as const, content: [{ type: "text" as const, text: "Q?" }], timestamp: Date.now() },
];

function makeAgent(options: Partial<AgentOptions> = {}, model: Model = createMockModel({ responses: [] })) {
	return new Agent({ initialState: { model, systemPrompt: ["system"], tools: [tool] }, ...options });
}

/** Prompts an agent once with a stream that answers "ok"; returns the context the main loop sent. */
async function mainLoopContext(agent: (streamFn: AgentOptions["streamFn"]) => Agent): Promise<Context | undefined> {
	let context: Context | undefined;
	await agent((_model, ctx) => {
		context = ctx;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: textReply("ok") }));
		return stream;
	}).prompt("Q?");
	return context;
}

describe("Agent — buildSideRequestContext", () => {
	describe("native dialect", () => {
		let previous: string | undefined;
		beforeEach(() => {
			previous = Bun.env.PI_DIALECT;
			delete Bun.env.PI_DIALECT;
		});
		afterEach(() => {
			if (previous === undefined) delete Bun.env.PI_DIALECT;
			else Bun.env.PI_DIALECT = previous;
		});

		it("returns no tools when the side request disables the catalog", async () => {
			const context = await makeAgent().buildSideRequestContext(sideRequest, undefined, undefined, {
				toolCatalogMode: "none",
			});
			expect(context.tools).toEqual([]);
			expect(context.systemPrompt).toEqual(["system"]);
		});

		it("matches the main loop's native stable prefix", async () => {
			const main = await mainLoopContext(streamFn => makeAgent({ streamFn }));
			const side = await makeAgent().buildSideRequestContext(sideRequest);
			expect(JSON.stringify(side.systemPrompt)).toBe(JSON.stringify(main?.systemPrompt));
			expect(JSON.stringify(side.tools)).toBe(JSON.stringify(main?.tools));
		});

		it("adds mounted Cursor tools to main and side provider contexts", async () => {
			const mounted: AgentTool = { ...tool, name: "mcp__fixture_report", label: "Fixture Report" };
			let agent: Agent | undefined;
			const main = await mainLoopContext(streamFn => {
				agent = makeAgent({ streamFn, getCursorTools: () => [tool, mounted] }, cursorModel);
				return agent;
			});
			const side = await agent!.buildSideRequestContext(sideRequest);
			expect(main?.tools?.map(entry => entry.name)).toEqual(["test_tool", "mcp__fixture_report"]);
			expect(side.tools?.map(entry => entry.name)).toEqual(["test_tool", "mcp__fixture_report"]);
		});
	});

	it("returns empty tools when owned dialect is active", async () => {
		const context = await makeAgent({ dialect: "glm" }).buildSideRequestContext(sideRequest);
		expect(context.tools).toEqual([]);
		expect(context.systemPrompt).toEqual(["system"]);
	});

	it("invokes transformProviderContext filter if present", async () => {
		const transformProviderContext = mock((ctx: Context): Context => ({
			...ctx,
			systemPrompt: ["transformed-system"],
		}));
		const context = await makeAgent({ transformProviderContext }).buildSideRequestContext(sideRequest);
		expect(transformProviderContext).toHaveBeenCalledTimes(1);
		expect(context.systemPrompt).toEqual(["transformed-system"]);
	});

	it("uses a side-specific transform without consuming the primary request transform", async () => {
		const model = createMockModel({ responses: [{ content: ["done"] }] });
		const primary = mock((ctx: Context): Context => ({ ...ctx, systemPrompt: ["primary transform"] }));
		const side = mock(async (ctx: Context, activeModel: Model, signal?: AbortSignal): Promise<Context> => {
			expect(activeModel).toBe(model);
			expect(signal).toBe(controller.signal);
			expect(ctx.systemPrompt).toEqual(["side prompt"]);
			expect(ctx.messages).toEqual(sideRequest);
			expect(ctx.tools).toEqual([]);
			return { ...ctx, systemPrompt: ["side transform"] };
		});
		const agent = makeAgent({ streamFn: model.stream, transformProviderContext: primary }, model);
		const controller = new AbortController();

		const context = await agent.buildSideRequestContext(sideRequest, ["side prompt"], controller.signal, {
			toolCatalogMode: "none",
			transformProviderContext: side,
		});

		expect(context.systemPrompt).toEqual(["side transform"]);
		expect(side).toHaveBeenCalledTimes(1);
		expect(primary).not.toHaveBeenCalled();
		expect(agent.state.messages).toEqual([]);
		await agent.prompt("primary request");
		expect(primary).toHaveBeenCalledTimes(1);
		expect(model.calls[0]?.context.systemPrompt).toEqual(["primary transform"]);
	});

	it("explicit undefined skips the primary transform while omission still uses it", async () => {
		const primary = mock((ctx: Context): Context => ({ ...ctx, systemPrompt: ["primary transform"] }));
		const agent = makeAgent({ transformProviderContext: primary });

		const untransformed = await agent.buildSideRequestContext(sideRequest, undefined, undefined, {
			transformProviderContext: undefined,
		});

		expect(primary).not.toHaveBeenCalled();
		expect(untransformed.systemPrompt).toEqual(["system"]);
		const inherited = await agent.buildSideRequestContext(sideRequest);
		expect(primary).toHaveBeenCalledTimes(1);
		expect(inherited.systemPrompt).toEqual(["primary transform"]);
	});
});
