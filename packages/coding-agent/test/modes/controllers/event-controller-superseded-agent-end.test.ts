import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, agentPause, assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
const contexts: InteractiveModeContext[] = [];
const controllers: EventController[] = [];
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});
afterEach(async () => {
	for (const controller of controllers.splice(0)) controller.dispose();
	for (const ctx of contexts.splice(0)) {
		ctx.unsubscribe?.();
		ctx.shell.transcript.clear();
		ctx.shell.overlays.closeAll();
		ctx.shell.surface.dispose();
		await ctx.sessionManager.close();
	}
});

/** Main session's run state and the viewed session's streaming state are flags the tests drive. */
function createContext(options: { viewSessionIsMain?: boolean } = {}) {
	const state = { mainRunActive: false, viewIsStreaming: false };
	const ctx = createInteractiveModeContext({
		session: {
			get isRunActive() {
				return state.mainRunActive;
			},
			get isStreaming() {
				return state.viewIsStreaming;
			},
		},
		// No override: the helper's `viewSession` getter returns the main session.
		viewSession: options.viewSessionIsMain
			? undefined
			: {
					isCompacting: false,
					messages: [],
					get isStreaming() {
						return state.viewIsStreaming;
					},
				},
	});
	const controller = new EventController(ctx);
	contexts.push(ctx);
	controllers.push(controller);
	return { ctx, state, controller };
}

const DONE_END = agentEnd([assistantMessage([{ type: "text", text: "result" }])]);

describe("EventController agent_end teardown", () => {
	it("takes the working row down on the live turn's own final agent_end", async () => {
		const { ctx, controller } = createContext();
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");
		await controller.handleEvent(agentEnd());
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
	});

	it("releases the worker's working row when a focused worker ends while the main session's run goes on", async () => {
		const { ctx, state, controller } = createContext();
		state.viewIsStreaming = true;
		await controller.handleEvent(AGENT_START);

		state.mainRunActive = true;
		state.viewIsStreaming = false;
		await controller.handleEvent(agentEnd());

		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
		expect(terminalSession.notifyTerminal).not.toHaveBeenCalled();
	});

	it("does not tear down the newer live main run when an older agent_end arrives", async () => {
		const { ctx, state, controller } = createContext({ viewSessionIsMain: true });
		state.mainRunActive = true;
		state.viewIsStreaming = true;
		await controller.handleEvent(AGENT_START);
		const view = ctx.presentAssistant();
		ctx.streaming = view;
		ctx.streamingMessage = assistantMessage([{ type: "text", text: "new live reply" }]);

		// Run 1 closed and run 2 opened before the serialized chain delivers run 1's end.
		await controller.handleEvent(DONE_END);
		expect(ctx.flushPendingModelSwitch).not.toHaveBeenCalled();
		expect(ctx.clearWorking).not.toHaveBeenCalledWith("turn");
		expect(ctx.working).toBe("turn");
		expect(ctx.streaming).toBe(view);
		expect(view.finalized.peek()).toBe(false);
		expect(terminalSession.notifyTerminal).not.toHaveBeenCalled();

		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");
	});

	it("flushes queued command panels at a pause", async () => {
		const { ctx, controller } = createContext();
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentPause(true));
		expect(ctx.flushPendingModelSwitch).toHaveBeenCalled();
		expect(ctx.flushPendingCommandOutput).toHaveBeenCalled();
	});
});
