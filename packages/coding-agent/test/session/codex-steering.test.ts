import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { CODEX_BASE_URL } from "@oh-my-pi/pi-catalog/wire/codex";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgProvidersInstantSteering } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const endpoints = [
	{ provider: "openai-siwc", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
	{ provider: "openai-codex", api: "openai-codex-responses", baseUrl: CODEX_BASE_URL },
	{ provider: "local-bridge", api: "openai-responses", baseUrl: "https://bridge.test/v1" },
] as const;

describe("user steering during inference", () => {
	it("migrates the original OpenAI switch and respects explicit provider selections", () => {
		const enabled = (legacy: boolean, overrides = {}) =>
			cfgProvidersInstantSteering.get(
				Settings.isolated({ "providers.openaiInstantSteering": legacy, ...overrides }),
			);
		expect(enabled(false)).toEqual([]);
		expect(enabled(true)).toEqual(["openai-codex", "openai-siwc"]);
		expect(enabled(true, { "providers.instantSteering": [] })).toEqual([]);
		expect(enabled(false, { "providers.instantSteering": ["local-bridge"] })).toEqual(["local-bridge"]);
	});

	it.each(
		endpoints.flatMap(endpoint => [
			{ endpoint, bufferedWrite: true, instant: true },
			{ endpoint, bufferedWrite: false, instant: true },
			{ endpoint, bufferedWrite: false, instant: false },
		]),
	)(
		"steers $endpoint.provider (instant: $instant, buffered write: $bufferedWrite)",
		async ({ endpoint, bufferedWrite, instant }) => {
			const model = buildModel({
				...endpoint,
				id: "gpt-6.3-astra",
				name: "GPT",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			});
			const requests: string[] = [];
			let firstSignal: AbortSignal | undefined;
			let finishOriginal: (() => void) | undefined;
			const inProgress = Promise.withResolvers<void>();
			const fetch: FetchImpl = async (_url, init) => {
				const first = requests.length === 1;
				const id = "resp_" + requests.length;
				const call = { type: "function_call", name: "write", call_id: "write_1", id: "fc_1", arguments: "{}" };
				const message = { type: "message", role: "assistant", id: "msg_" + id };
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						const send = (event: unknown) =>
							controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"));
						send({ type: "response.created", response: { id } });
						if (first) firstSignal = init?.signal ?? undefined;
						if (first && bufferedWrite) {
							send({ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } });
							send({ type: "response.output_item.done", output_index: 0, item: call });
						}
						const text = first ? "unfinished" : "corrected";
						const output_index = first && bufferedWrite ? 1 : 0;
						send({ type: "response.output_item.added", output_index, item: { ...message, content: [] } });
						send({ type: "response.output_text.delta", output_index, item_id: message.id, delta: text });
						const finish = () => {
							send({
								type: "response.output_item.done",
								output_index,
								item: { ...message, content: [{ type: "output_text", text }] },
							});
							send({ type: "response.completed", response: { id, status: "completed" } });
							controller.close();
						};
						if (first) finishOriginal = finish;
						else finish();
					},
				});
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			};
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				interruptMode: "wait",
				...(endpoint.provider === "local-bridge"
					? instant && { "providers.instantSteering": [endpoint.provider] }
					: !instant && {
							"providers.instantSteering": [
								endpoint.provider === "openai-codex" ? "openai-siwc" : "openai-codex",
							],
						}),
			});
			let writes = 0;
			const { session, agent } = createTestSession({
				model,
				settings,
				tools: [
					{
						name: "write",
						label: "write",
						description: "write",
						parameters: type({}),
						async execute() {
							writes++;
							return { content: [{ type: "text", text: "written" }], details: {} };
						},
					},
				],
				agent: {
					interruptMode: "wait",
					convertToLlm,
					streamFn: createSettingsAwareStreamFn(settings, (target, context, options) =>
						streamSimple(target, context, {
							...options,
							fetch,
							preferWebsockets: false,
							apiKey: "local-test-key",
							onPayload: payload => {
								requests.push(JSON.stringify(payload));
							},
						}),
					),
				},
			});
			let ends = 0;
			agent.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
					inProgress.resolve();
				if (event.type === "agent_end") ends++;
			});
			const running = session.prompt("Start task");
			try {
				await Promise.race([inProgress.promise, running]);
				await session.prompt("Only inspect", { streamingBehavior: "steer" });
				expect(firstSignal?.aborted).toBe(instant);
				if (!instant) finishOriginal?.();
				await running;
				expect(writes).toBe(0);
				expect(requests).toHaveLength(2);
				expect(requests[1]?.includes("function_call_output")).toBe(bufferedWrite);
				expect(requests[1]?.includes("unfinished")).toBe(!instant);
				expect(requests[1]?.split("Only inspect")).toHaveLength(2);
				expect(agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "stop",
					content: [expect.objectContaining({ text: "corrected" })],
				});
				expect(ends).toBe(1);
				expect(session.getQueuedMessages().steering).toEqual([]);
			} finally {
				if (session.isStreaming) await session.abort();
				await running;
			}
		},
	);
});
