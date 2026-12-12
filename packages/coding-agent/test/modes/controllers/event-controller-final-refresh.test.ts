import { describe, expect, it } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { isSettled } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistant, useEventControllerEnv } from "../../helpers/t-coding-agen-1";

useEventControllerEnv();
describe("assistant-end reactive final refresh", () => {
	it.each([false, true])("finalizes the owned view and presents the billed final frame (usage: %p)", billed => {
		const message = assistant("FINAL_ANSWER", {
			usage: {
				input: 0,
				output: billed ? 42 : 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: billed ? 42 : 0,
				cost: { input: 0, output: billed ? 1 : 0, cacheRead: 0, cacheWrite: 0, total: billed ? 1 : 0 },
			},
			duration: 1200,
			ttft: 150,
		});
		const ctx = createInteractiveModeContext();
		ctx.settings.set("display.showTokenUsage", true);
		ctx.streamingMessage = message;
		const view = ctx.presentAssistant();
		view.transient.set(true);
		ctx.streaming = view;
		const controller = new EventController(ctx);
		const term = createTestTerminal(() => ({ main: ctx.shell.transcript.nodes }), { columns: 120, rows: 50 });
		return (async () => {
			try {
				expect(view.finalized()).toBe(false);
				await controller.handleEvent({ type: "message_end", message });
				term.render();
				expect(view.finalized()).toBe(true);
				expect(isSettled(view.block.node)).toBe(true);
				expect(term.screen().join("\n")).toContain("FINAL_ANSWER");
				if (billed) expect(term.screen().join("\n")).toContain("42");
			} finally {
				term.dispose();
				controller.dispose();
				ctx.shell.transcript.clear();
				ctx.shell.overlays.closeAll();
				ctx.shell.surface.dispose();
				await ctx.sessionManager.close();
			}
		})();
	});
});
