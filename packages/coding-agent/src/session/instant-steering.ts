import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createInitialAssistantMessage, finishStream } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import { pauseResponsesForUserSteering } from "@oh-my-pi/pi-ai/providers/openai-shared";

/** End only this inference. The agent loop owns the queued correction and the next request. */
export function streamWithLocalSteering(
	base: StreamFn,
	model: Model,
	context: Context,
	options: SimpleStreamOptions,
	steer: AbortSignal,
): AssistantMessageEventStream {
	const out = new AssistantMessageEventStream();
	const request = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, request.signal]) : request.signal;
	const started = performance.now();
	let inner: AssistantMessageEventStream | undefined;
	let partial: AssistantMessage | undefined;
	const completed = new Set<number>();
	const interrupt = () => {
		// A provider-owned local tool may already be executing. Leave its result
		// and the next queue boundary to the ordinary tool interruption policy.
		if (options.signal?.aborted || out.done || inner?.done || inner?.hasPendingLocalWork) return;
		const message = createInitialAssistantMessage(model.api, model.provider, model.id);
		if (partial) {
			message.content = partial.content;
			message.usage = partial.usage;
			message.timestamp = partial.timestamp;
		}
		pauseResponsesForUserSteering(message, index => completed.has(index));
		finishStream(out, message, "stop", started, undefined);
		request.abort();
	};
	if (steer.aborted) interrupt();
	if (out.done) return out;
	steer.addEventListener("abort", interrupt, { once: true });
	void (async () => {
		try {
			inner = await base(model, context, { ...options, signal, userSteeringSignal: undefined });
			if (out.done) return;
			out.forwardLocalWorkFrom(inner);
			for await (const event of inner) {
				if (out.done) return;
				if ("partial" in event) {
					partial = event.partial;
					if (event.type === "start") completed.clear();
					else if (event.type.endsWith("_end")) completed.add(event.contentIndex);
				}
				out.push(event);
			}
			if (!out.done) out.end(await inner.result());
		} catch (error) {
			out.fail(error);
		} finally {
			steer.removeEventListener("abort", interrupt);
			out.forwardLocalWorkFrom(undefined);
		}
	})();
	return out;
}
