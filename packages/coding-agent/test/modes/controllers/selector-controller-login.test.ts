import { afterEach, describe, expect, it, vi } from "bun:test";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { attachTerminal, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { mountLayer } from "../../helpers/layer-terminal";
import { LoginDialog, LoginDialogState } from "../../../src/ui/overlays/panels/login-dialog";
import { useEventControllerEnv } from "../../helpers/t-coding-agen-1";

useEventControllerEnv();
afterEach(() => vi.restoreAllMocks());
describe("controller login views", () => {
	it("awaits the authenticated provider refresh before presenting OAuth success", async () => {
		const authStorage = createInMemoryAuthStorage();
		const entered = Promise.withResolvers<void>();
		const refreshed = Promise.withResolvers<void>();
		vi.spyOn(authStorage.oauth, "login").mockImplementation(async () => {
			entered.resolve();
			return undefined;
		});
		const refresh = vi.fn((_provider: string) => refreshed.promise);
		const ctx = createInteractiveModeContext({
			session: { modelRegistry: { authStorage }, refreshAfterLogin: refresh },
		});
		const term = attachTerminal(ctx);
		try {
			const flow = new SelectorController(ctx).showOAuthSelector("login", "xai-oauth");
			await entered.promise;
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(refresh).toHaveBeenCalledWith("xai-oauth");
			expect(renderTranscript(ctx).join("\n")).not.toContain("Successfully logged in");
			refreshed.resolve();
			await flow;
			expect(renderTranscript(ctx).join("\n")).toContain("Successfully logged in");
			expect(ctx.showError).not.toHaveBeenCalled();
			expect(ctx.shell.focused()).toBe(ctx.composer.field);
		} finally {
			term.dispose();
			ctx.shell.transcript.clear();
			authStorage.close();
		}
	});

	it("cancels a pending login through the focused sheet without losing the draft", async () => {
		const authStorage = createInMemoryAuthStorage();
		const entered = Promise.withResolvers<void>();
		const login = Promise.withResolvers<undefined>();
		let signal: AbortSignal | undefined;
		vi.spyOn(authStorage.oauth, "login").mockImplementation((_provider, callbacks) => {
			signal = callbacks.signal;
			callbacks.signal?.addEventListener("abort", () => login.reject(new Error("aborted")), { once: true });
			entered.resolve();
			return login.promise;
		});
		const ctx = createInteractiveModeContext({ session: { modelRegistry: { authStorage } } });
		const term = attachTerminal(ctx);
		ctx.composer.setText("kept draft");
		try {
			const flow = new SelectorController(ctx).showOAuthSelector("login", "xai-oauth");
			await entered.promise;
			term.press("escape");
			await flow;
			expect(signal?.aborted).toBe(true);
			expect(ctx.showError).not.toHaveBeenCalled();
			expect(ctx.showStatus).toHaveBeenCalledWith("Login cancelled");
			expect(ctx.shell.focused()).toBe(ctx.composer.field);
			expect(ctx.composer.text()).toBe("kept draft");
			expect(renderTranscript(ctx).join("\n")).not.toContain("Successfully logged in");
		} finally {
			term.dispose();
			ctx.shell.transcript.clear();
			authStorage.close();
		}
	});

	it("submits exact secret prompt values without displaying or recalling retained answers", async () => {
		const state = new LoginDialogState(
			"openrouter",
			() => {},
			() => {},
		);
		const view = mountLayer(() => LoginDialog({ state }), { focusKind: "col" });
		try {
			const ordinary = state.showPrompt({ message: "Account label" });
			state.paste("visible label");
			state.submit();
			await expect(ordinary).resolves.toBe("visible label");
			const secret = state.showPrompt({ message: "Consumer key", secret: true });
			state.paste("SECRET_PROMPT_VALUE");
			expect(view.text()).not.toContain("SECRET_PROMPT_VALUE");
			state.submit();
			await expect(secret).resolves.toBe("SECRET_PROMPT_VALUE");
			const next = state.showPrompt({ message: "New label" });
			view.press("ctrl+z", "ctrl+y");
			expect(view.text()).not.toContain("SECRET_PROMPT_VALUE");
			state.paste("next label");
			state.submit();
			await expect(next).resolves.toBe("next label");
		} finally {
			state.cancel();
			view.dispose();
		}
	});
});
