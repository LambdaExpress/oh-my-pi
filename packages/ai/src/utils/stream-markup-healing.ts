/**
 * Streaming-safe filters for leaked chat-template tool-call and thinking markup.
 *
 * Hosted models sometimes leak raw template markup into visible `content` instead
 * of returning structured events. Tool-call healing delegates to the same
 * dialect scanners used by owned in-band tool calling; this file keeps the
 * provider-facing compatibility wrapper and model/provider gating.
 */

import { buildStringArgsResolver } from "../dialect/coercion";
import { createInbandScanner } from "../dialect/factory";
import { QwenXmlInbandScanner } from "../dialect/qwen-xml";
import { ThinkingInbandScanner } from "../dialect/thinking";
import type { InbandScanEvent, InbandScanner } from "../dialect/types";
import type { Model, Tool } from "../types";

const KIMI_SECTION_END = "<|tool_calls_section_end|>";
const DSML_TOOL_CALLS_CLOSE_FULLWIDTH = "</｜DSML｜tool_calls>";
const DSML_TOOL_CALLS_CLOSE_ASCII = "</|DSML|tool_calls>";

export interface HealedToolCall {
	readonly id: string;
	readonly name: string;
	readonly arguments: string;
}

export type StreamMarkupHealingPattern = "kimi" | "dsml" | "qwen" | "thinking";

/**
 * Scanner for `pattern`'s leaked tool-call grammar (Kimi section tokens, DeepSeek
 * DSML envelope, Qwen XML); `undefined` for `thinking`, which heals reasoning
 * only. Shared by {@link StreamMarkupHealing} and `wrapLeakedThinkingStream`.
 */
export function createToolCallHealingScanner(
	pattern: StreamMarkupHealingPattern,
	tools?: readonly Tool[],
): InbandScanner | undefined {
	switch (pattern) {
		case "kimi":
			return createInbandScanner("kimi");
		case "dsml":
			return createInbandScanner("xml", { xmlTagset: "dsml" });
		case "qwen":
			return new QwenXmlInbandScanner(buildStringArgsResolver(tools));
		case "thinking":
			return undefined;
	}
}

export interface StreamMarkupHealingOptions {
	readonly pattern: StreamMarkupHealingPattern;
	/** The request's tools: their string-typed parameters heal verbatim. */
	readonly tools?: readonly Tool[];
}

export type StreamMarkupHealingEvent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "thinking"; readonly thinking: string }
	| { readonly type: "toolCallStart"; readonly call: { readonly id: string; readonly name: string } }
	| {
			readonly type: "toolCallArgDelta";
			readonly call: { readonly id: string; readonly name: string };
			readonly key: string;
			readonly delta: string;
			readonly isString: boolean;
	  }
	| { readonly type: "thinkingEnd" }
	| { readonly type: "toolCall"; readonly call: HealedToolCall };

/**
 * State machine that consumes streamed visible text and emits cleaned text,
 * thinking deltas, and reconstructed tool calls.
 *
 * A {@link ThinkingInbandScanner} always heals leaked reasoning idioms
 * (`<think>`, `<thinking>`, ` ```thinking `, Gemma/Harmony channels, …) out of
 * the visible channel. For Kimi / DeepSeek-DSML the provider tool-call grammar
 * runs first and its cleaned text is piped through that thinking healer, so a
 * model can leak tool-call markup and reasoning in the same stream.
 *
 * Feed only one stream channel (usually `delta.content` / `message.content`).
 * Mixing reasoning and visible text into the same instance can corrupt held-back
 * partial tag buffers.
 */
export class StreamMarkupHealing {
	readonly #pattern: StreamMarkupHealingPattern;
	/** Provider tool-call grammar (Kimi tokens / DSML envelope); absent for plain text streams. */
	readonly #toolScanner: InbandScanner | undefined;
	/** Always-on healer for leaked reasoning idioms in the visible text channel. */
	readonly #thinkingScanner = new ThinkingInbandScanner();
	#sectionTerminated = false;
	readonly #completed: HealedToolCall[] = [];

	constructor(options: StreamMarkupHealingOptions) {
		this.#pattern = options.pattern;
		this.#toolScanner = createToolCallHealingScanner(options.pattern, options.tools);
	}

	get pattern(): StreamMarkupHealingPattern {
		return this.#pattern;
	}

	/**
	 * Feed a chunk and return visible text only. Reconstructed tool calls are
	 * stored for {@link drainCompleted}; thinking blocks are intentionally not
	 * returned by this compatibility helper. Use {@link feedEvents} when the caller
	 * needs ordered text/thinking/tool-call events.
	 */
	feed(text: string): string {
		let clean = "";
		for (const event of this.feedEvents(text)) {
			if (event.type === "text") {
				clean += event.text;
			} else if (event.type === "toolCall") {
				this.#completed.push(event.call);
			}
		}
		return clean;
	}

	/** Feed a chunk and return cleaned text/thinking/tool-call events in stream order. */
	feedEvents(text: string): StreamMarkupHealingEvent[] {
		if (text.length === 0) return [];
		this.#markSectionClosed(text);
		if (!this.#toolScanner) return this.#convertScannerEvents(this.#thinkingScanner.feed(text));
		return this.#convertScannerEvents(this.#healThinking(this.#toolScanner.feed(text)));
	}

	/**
	 * Feed a chunk and return cleaned events, excluding synthesized tool calls.
	 * Used when the upstream chunk also carries structured `tool_calls`, keeping
	 * that structured payload as the single source of truth while preserving
	 * adjacent text and thinking events.
	 */
	feedEventsWithoutCalls(text: string): StreamMarkupHealingEvent[] {
		const events = this.feedEvents(text);
		let out: StreamMarkupHealingEvent[] | undefined;
		for (let i = 0; i < events.length; i++) {
			const event = events[i]!;
			if (event.type === "toolCall" || event.type === "toolCallStart" || event.type === "toolCallArgDelta") {
				out ??= events.slice(0, i);
			} else if (out) {
				out.push(event);
			}
		}
		return out ?? events;
	}

	/** Drain accumulated tool calls from calls to {@link feed}. */
	drainCompleted(): HealedToolCall[] {
		if (this.#completed.length === 0) return [];
		return this.#completed.splice(0, this.#completed.length);
	}

	/**
	 * Flush held-back stream-end fragments as ordered events. Partial tool calls
	 * are dropped by the delegated scanners; a DSML wrapper without an invoke
	 * remains visible for agent-layer leak recovery. Unterminated thinking blocks
	 * are emitted as thinking.
	 */
	flushEvents(): StreamMarkupHealingEvent[] {
		const tail = this.#toolScanner ? this.#healThinking(this.#toolScanner.flush()) : [];
		tail.push(...this.#thinkingScanner.flush());
		return this.#convertScannerEvents(tail);
	}

	/** Flush held-back text only. Reconstructed calls are retained for {@link drainCompleted}. */
	flushPending(): string {
		let clean = "";
		for (const event of this.flushEvents()) {
			if (event.type === "text") {
				clean += event.text;
			} else if (event.type === "toolCall") {
				this.#completed.push(event.call);
			}
		}
		return clean;
	}

	#markSectionClosed(text: string): void {
		if (this.#sectionTerminated || !this.#toolScanner) return;
		if (this.#pattern === "kimi") {
			this.#sectionTerminated = text.includes(KIMI_SECTION_END);
			return;
		}
		if (this.#pattern === "qwen") {
			this.#sectionTerminated = text.includes("</tool_calls>");
			return;
		}
		this.#sectionTerminated =
			text.includes(DSML_TOOL_CALLS_CLOSE_FULLWIDTH) || text.includes(DSML_TOOL_CALLS_CLOSE_ASCII);
	}

	/**
	 * Re-scan the tool scanner's visible text through the always-on thinking
	 * healer: `text` events are healed for leaked reasoning idioms, while the tool
	 * scanner's own thinking / tool-call events pass through in stream order.
	 */
	#healThinking(toolEvents: readonly InbandScanEvent[]): InbandScanEvent[] {
		const out: InbandScanEvent[] = [];
		for (const event of toolEvents) {
			if (event.type === "text") out.push(...this.#thinkingScanner.feed(event.text));
			else out.push(event);
		}
		return out;
	}

	#convertScannerEvents(events: readonly InbandScanEvent[]): StreamMarkupHealingEvent[] {
		const out: StreamMarkupHealingEvent[] = [];
		for (const event of events) {
			switch (event.type) {
				case "text":
					out.push({ type: "text", text: event.text });
					break;
				case "thinkingDelta":
					if (event.delta.length > 0) out.push({ type: "thinking", thinking: event.delta });
					break;
				case "toolStart":
					// Qwen's self-closing element is parsed atomically only after the
					// entire section closes, so a start immediately followed by toolEnd
					// provides no streaming value. Keep that grammar on the one-shot path.
					if (this.#pattern !== "qwen") {
						out.push({ type: "toolCallStart", call: { id: event.id, name: event.name } });
					}
					break;
				case "toolArgDelta":
					if (this.#pattern !== "qwen") {
						out.push({
							type: "toolCallArgDelta",
							call: { id: event.id, name: event.name },
							key: event.key,
							delta: event.delta,
							isString: event.isString,
						});
					}
					break;
				case "toolEnd":
					out.push({
						type: "toolCall",
						call: {
							id: event.id,
							name: event.name,
							arguments: JSON.stringify(event.arguments),
						},
					});
					break;
				case "thinkingEnd":
					out.push({ type: "thinkingEnd" });
					break;
				case "thinkingStart":
				case "impliedThinkingEnd": // never emitted: the thinking scanner runs without `impliedOpen`
					break;
			}
		}
		return out;
	}
}

/**
 * Escape a plain-text fragment into JSON string-literal body (quotes,
 * backslashes, control chars). Healed DSML/chat-template parameter values are
 * plain text, not JSON-encoded text, so incremental prefix rebuilds re-encode
 * each fragment. A trailing escape straddling two chunks is tolerated the same
 * way decodePartialJsonStringFragment handles a dangling escape at the end of
 * a partial prefix.
 */
export function escapeHealedJsonString(fragment: string): string {
	let out = "";
	for (const ch of fragment) {
		switch (ch) {
			case '"':
				out += '\\"';
				break;
			case "\\":
				out += "\\\\";
				break;
			case "\b":
				out += "\\b";
				break;
			case "\f":
				out += "\\f";
				break;
			case "\n":
				out += "\\n";
				break;
			case "\r":
				out += "\\r";
				break;
			case "\t":
				out += "\\t";
				break;
			default: {
				const code = ch.charCodeAt(0);
				if (code < 0x20) {
					out += `\\u${code.toString(16).padStart(4, "0")}`;
				} else {
					out += ch;
				}
			}
		}
	}
	return out;
}

/** Id for a tool call healed out of leaked text; shaped like the OpenAI-compatible ids hosts assign. */
export function generateHealedToolCallId(): string {
	return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/**
 * Pick the leaked-markup healer for an OpenAI-compatible / Ollama visible-text
 * stream. Kimi chat-template tokens and DeepSeek DSML envelopes need their
 * dedicated tool-call grammars; every other model uses `"thinking"`. All three
 * patterns run the generic {@link ThinkingInbandScanner}, so leaked reasoning
 * idioms (e.g. a Gemini ` ```thinking ` fence on OpenRouter) are always healed.
 */
export function getStreamMarkupHealingPattern(model: Model<"ollama-chat">): StreamMarkupHealingPattern {
	if (model.identity.class === "kimi") return "kimi";
	if (model.identity.class === "deepseek") return "dsml";
	// Qwen models (Qwen3-Coder lineage, Qwen4) intermittently leak their
	// chat-template tool-call markup (`<tool_call><function=…>…`) into visible
	// text instead of returning structured tool_calls; the qwen scanner heals
	// it back into tool calls (and its thinking scanner still runs on the text).
	if (model.identity.class === "qwen") return "qwen";
	return "thinking";
}
