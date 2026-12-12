import { describe, expect, it, vi } from "bun:test";
import type { ResetCreditAccountStatus, ResetCreditRedeemOutcome, UsageReport } from "@oh-my-pi/pi-ai";
import {
	type BuiltinSlashCommandRuntime,
	executeBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { attachTerminal, createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { useControllerEnv } from "../helpers/ucodingagen14";

useControllerEnv({ "usage.refreshInterval": "off" });

const COMMAND = "/usage reset openai-codex/active";

function createUsageResetRuntime(redeemOutcome: ResetCreditRedeemOutcome) {
	const showStatus = vi.fn();
	const refresh = vi.fn();
	const invalidateUsage = vi.fn(async () => {});
	const fetchUsageReports = vi.fn(async (): Promise<UsageReport[]> => [
		{
			provider: "openai-codex",
			fetchedAt: Date.now(),
			metadata: { accountId: "acct-active", email: "active@example.com" },
			limits: [
				{
					id: "openai-codex:primary",
					label: "5 hours",
					scope: { provider: "openai-codex", accountId: "acct-active" },
					amount: { unit: "percent", usedFraction: 0 },
				},
			],
		},
	]);
	const listResetCredits = vi.fn(async (): Promise<ResetCreditAccountStatus[]> => [
		{
			provider: "openai-codex",
			credentialId: 7,
			accountId: "acct-active",
			email: "active@example.com",
			availableCount: 1,
			redeemableCount: 1,
			credits: [{ id: "credit-active", title: "Full reset", remainingCount: 1, usable: true }],
			active: true,
		},
	]);
	const redeemResetCredit = vi.fn(async () => redeemOutcome);
	const ctx = createInteractiveModeContext({
		session: {
			listResetCredits,
			redeemResetCredit,
			fetchUsageReports,
			modelRegistry: { authStorage: { usage: { invalidate: invalidateUsage } } },
		},
		showStatus,
		statusLine: { refresh },
	});
	ctx.composer.setText(COMMAND);
	const term = attachTerminal(ctx);
	const runtime = { ctx } satisfies BuiltinSlashCommandRuntime;

	return {
		ctx,
		fetchUsageReports,
		invalidateUsage,
		listResetCredits,
		redeemResetCredit,
		refresh,
		runtime,
		showStatus,
		term,
		dispose: () => {
			term.dispose();
			ctx.shell.transcript.clear();
			ctx.shell.overlays.closeAll();
			ctx.shell.surface.dispose();
		},
	};
}

describe("/usage reset slash command", () => {
	it("refreshes the status-line usage segment after successfully redeeming the active account reset", async () => {
		const harness = createUsageResetRuntime({ ok: true, code: "reset" });
		try {
			harness.term.render();
			expect(harness.term.screen().join("\n")).toContain(COMMAND);

			const handled = await executeBuiltinSlashCommand(COMMAND, harness.runtime);

			expect(handled).toBe(true);
			expect(harness.listResetCredits).toHaveBeenCalledTimes(1);
			expect(harness.redeemResetCredit).toHaveBeenCalledWith(
				{
					credentialId: 7,
					provider: "openai-codex",
					accountId: "acct-active",
					email: "active@example.com",
				},
				undefined,
			);
			expect(harness.invalidateUsage).toHaveBeenCalledTimes(1);
			expect(harness.fetchUsageReports).toHaveBeenCalledTimes(1);
			expect(harness.refresh).toHaveBeenCalledTimes(1);
			expect(harness.ctx.composer.text()).toBe("");
			harness.term.render();
			expect(harness.term.screen().join("\n")).not.toContain(COMMAND);
			expect(harness.showStatus).toHaveBeenCalledTimes(1);
		} finally {
			harness.dispose();
		}
	});

	it("does not refresh usage when redeeming the active account reports no applied reset", async () => {
		const harness = createUsageResetRuntime({ ok: false, code: "nothing_to_reset" });
		try {
			const handled = await executeBuiltinSlashCommand(COMMAND, harness.runtime);

			expect(handled).toBe(true);
			expect(harness.redeemResetCredit).toHaveBeenCalledTimes(1);
			expect(harness.invalidateUsage).not.toHaveBeenCalled();
			expect(harness.fetchUsageReports).not.toHaveBeenCalled();
			expect(harness.refresh).not.toHaveBeenCalled();
			expect(harness.ctx.composer.text()).toBe("");
			harness.term.render();
			expect(harness.term.screen().join("\n")).not.toContain(COMMAND);
			expect(harness.showStatus).toHaveBeenCalledTimes(1);
		} finally {
			harness.dispose();
		}
	});
});
