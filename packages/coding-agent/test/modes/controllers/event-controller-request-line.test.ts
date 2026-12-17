/**
 * A request the main loop sent mounts its reply view before the provider
 * answers (most providers emit the reply's `message_start` only then), so the
 * connection line has a place in the transcript from the first second.
 */
import { describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AssistantView } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

async function fixture() {
	const requests = new RequestMonitor();
	const ctx = createInteractiveModeContext({ session: { requests } });
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.presentInjectNotice = helpers.presentInjectNotice.bind(helpers);
	ctx.flushDeferredInjectNotice = helpers.flushDeferredInjectNotice.bind(helpers);
	const controller = new EventController(ctx);
	controller.watchRequests(ctx.session);
	const views: AssistantView[] = [];
	const present = ctx.presentAssistant;
	ctx.presentAssistant = vi.fn((...args: Parameters<typeof present>) => {
		const view = present(...args);
		views.push(view);
		return view;
	});
	const remove = vi.spyOn(ctx.shell.transcript, "remove");
	/** Let the queued request-start handler run. */
	const settle = () => controller.runSerialized(async () => {});
	return { requests, ctx, controller, views, remove, settle };
}

describe("EventController pending replies", () => {
	it("mounts the reply of a sent request, and the reply's message_start adopts it", async () => {
		const { requests, ctx, controller, views, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		expect(views).toHaveLength(1);
		expect(views[0]!.request.peek()).toBe(trace);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		expect(views).toHaveLength(1);
		expect(ctx.streaming).toBe(views[0]);
	});

	it("removes the reply of a request whose loop ended without one", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		requests.begin(model);
		await settle();
		requests.release();
		await controller.handleEvent({ type: "agent_pause", messages: [], yielded: false, awaiting: false });

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
	});

	it("restores the reply of a request in flight when the view's transcript is rebuilt, and none once it ended", async () => {
		const { requests, ctx, controller, views, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		// A focus rebuild: the providers held message_start, so only the trace can bring the reply back.
		controller.resetTranscriptAnchors();
		controller.restorePendingReply(ctx.session);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);

		requests.release();
		controller.resetTranscriptAnchors();
		controller.restorePendingReply(ctx.session);
		expect(views).toHaveLength(2);
	});

	it("keeps a pending reply below a prompt whose event arrived after the request went out", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "go" }], attribution: "user", timestamp: Date.now() },
		});

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);
	});

	it.each([
		{ custom: false, folded: false },
		{ custom: false, folded: true },
		{ custom: true, folded: false },
		{ custom: true, folded: true },
	])("keeps startup injection before the reply for custom=$custom, folded=$folded", async ({ custom, folded }) => {
		const { requests, ctx, controller, settle } = await fixture();
		ctx.foldToolRows = folded;
		ctx.presentInjectNotice([{ kind: "context-file", label: "AGENTS.md", preview: "Project rules" }]);
		expect(renderTranscript(ctx).join("\n")).not.toContain("AGENTS.md");
		requests.begin(model);
		await settle();
		const timestamp = Date.now();
		await controller.dispatchSessionEvent({
			type: "message_start",
			message: custom
				? {
						role: "custom",
						customType: "skill-prompt",
						content: "ORDER_REQUEST",
						details: { name: "order-skill", args: "ORDER_REQUEST", prompt: "/skill:order-skill ORDER_REQUEST" },
						attribution: "user",
						display: true,
						timestamp,
					}
				: { role: "user", content: "ORDER_REQUEST", attribution: "user", timestamp },
		});
		const reply = assistantMessage([{ type: "text", text: "ORDER_RESPONSE" }]);
		await controller.dispatchSessionEvent({ type: "message_start", message: reply });
		await controller.dispatchSessionEvent({ type: "message_end", message: reply });
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("ORDER_REQUEST");
		expect(text).toContain("ORDER_RESPONSE");
		expect(text.indexOf("AGENTS.md")).toBeGreaterThan(text.indexOf("ORDER_REQUEST"));
		expect(text.indexOf("AGENTS.md")).toBeLessThan(text.indexOf("ORDER_RESPONSE"));
		expect(text.match(/AGENTS\.md/g)).toHaveLength(1);
	});

	it("keeps a changed injection before a pending reply without flushing it on startup", async () => {
		const { requests, ctx, controller, views, settle } = await fixture();
		requests.begin(model);
		await settle();
		await controller.dispatchSessionEvent({
			type: "context_injected",
			items: [{ kind: "context-file", label: "AGENTS.md" }],
		});
		expect(renderTranscript(ctx).join("\n")).not.toContain("AGENTS.md");
		expect(views).toHaveLength(1);
		await controller.dispatchSessionEvent({
			type: "message_start",
			message: { role: "user", content: "ORDER_REQUEST", attribution: "user", timestamp: Date.now() },
		});
		await controller.dispatchSessionEvent({
			type: "context_injected",
			items: [
				{ kind: "context-file", label: "AGENTS.md" },
				{ kind: "skill", label: "Skills", count: 3 },
			],
		});
		const reply = assistantMessage([{ type: "text", text: "ORDER_RESPONSE" }]);
		await controller.dispatchSessionEvent({ type: "message_start", message: reply });
		await controller.dispatchSessionEvent({ type: "message_end", message: reply });
		const text = renderTranscript(ctx).join("\n");
		for (const source of ["AGENTS.md", "Skills"]) {
			expect(text).toContain(source);
			expect(text.indexOf(source)).toBeLessThan(text.indexOf("ORDER_RESPONSE"));
		}
	});

	it("keeps a pending reply below a displayed custom message whose event arrived after the request went out", async () => {
		const { requests, ctx, controller, views, remove, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "custom",
				customType: "voice-prompt",
				content: "go",
				display: true,
				attribution: "user",
				timestamp: Date.now(),
			},
		});

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		expect(views).toHaveLength(2);
		expect(ctx.streaming).toBe(views[1]);
	});

	it("does not remount a pending reply for a hidden custom message", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "custom",
				customType: "hidden-note",
				content: "quiet",
				display: false,
				timestamp: Date.now(),
			},
		});

		expect(remove).not.toHaveBeenCalled();
		expect(views).toHaveLength(1);
	});

	it("keeps a pending reply below a fileMention whose event arrived after the request went out", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "fileMention",
				files: [{ path: "foo.ts", content: "export {};" }],
				timestamp: Date.now(),
			},
		});

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);
	});
});
