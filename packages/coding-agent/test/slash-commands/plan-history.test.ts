import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { attachTerminal, createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { useControllerEnv } from "../helpers/ucodingagen14";

useControllerEnv();

for (const command of ["plan", "goal"] as const) {
	describe(`/${command} draft lifecycle`, () => {
		it("clears the draft while awaiting a mode decision without persisting a prompt", async () => {
			const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
			const imageLinks = ["file:///fixture.png"];
			const decision = Promise.withResolvers<boolean>();
			const ctx = createInteractiveModeContext({
				handlePlanModeCommand: () => decision.promise,
				handleGoalModeCommand: () => decision.promise,
			});
			const composer = ctx.composer;
			const persist = vi.fn((_text: string) => {});
			composer.setHistory(["earlier prompt"], persist);
			composer.setRichText([`/${command} hello world `, { type: "image", n: 1 }], [image], imageLinks);
			const term = attachTerminal(ctx);
			const pending = executeBuiltinSlashCommand(`/${command} hello world`, {
				ctx,
				input: { images: [image], imageLinks },
			});
			try {
				expect(composer.text()).toBe("");
				expect(composer.pendingImages).toEqual([]);
				expect(composer.pendingImageLinks).toEqual([]);
				term.render();
				expect(term.screen().join("\n")).not.toContain("hello world");
				expect(persist).not.toHaveBeenCalled();

				decision.resolve(false);
				await pending;
				expect(composer.text()).not.toContain("hello world");
				expect(composer.pendingImages).toEqual([image]);
				expect(composer.pendingImageLinks).toEqual(imageLinks);
				// Clearing a draft may keep local recall, but an unsent mode decision is never prompt history.
				expect(persist).not.toHaveBeenCalled();
			} finally {
				decision.resolve(false);
				await pending;
				term.dispose();
				ctx.shell.transcript.clear();
				ctx.shell.overlays.closeAll();
				ctx.shell.surface.dispose();
			}
		});
	});
}
