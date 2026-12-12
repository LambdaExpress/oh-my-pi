import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistant } from "../../helpers/t-coding-agen-1";

describe("EventController thinking_level_changed refresh semantics", () => {
	beforeEach(async () => {
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
	});

	it.each([false, true])(
		"refreshes effective thinking visibility without replacing the live owner (hidden: %p)",
		async hidden => {
			const ctx = createInteractiveModeContext();
			ctx.settings.set("display.smoothStreaming", false);
			ctx.expandThinkingBlocks = true;
			const controller = new EventController(ctx);
			const message = assistant([
				{ type: "thinking", thinking: "THINKING_CONTENT" },
				{ type: "text", text: "ANSWER_CONTENT" },
			]);
			await controller.handleEvent({ type: "message_start", message });
			const view = ctx.streaming!;
			const term = createTestTerminal(() => ({ main: ctx.shell.transcript.nodes }), { columns: 100, rows: 50 });
			try {
				ctx.hideThinkingBlock = hidden;
				await controller.handleEvent({ type: "thinking_level_changed", thinkingLevel: ThinkingLevel.Medium });
				term.render();
				const shown = term.screen().join("\n");
				expect(shown).toContain("ANSWER_CONTENT");
				if (hidden) expect(shown).not.toContain("THINKING_CONTENT");
				else expect(shown).toContain("THINKING_CONTENT");
				expect(ctx.streaming).toBe(view);
				expect(view.finalized.peek()).toBe(false);
				expect(ctx.statusLine.refresh).toHaveBeenCalledTimes(1);
				expect(ctx.updateEditorBorderColor).toHaveBeenCalledTimes(1);
			} finally {
				term.dispose();
				controller.dispose();
				ctx.shell.transcript.clear();
				ctx.shell.overlays.closeAll();
				ctx.shell.surface.dispose();
				await ctx.sessionManager.close();
			}
		},
	);
});
