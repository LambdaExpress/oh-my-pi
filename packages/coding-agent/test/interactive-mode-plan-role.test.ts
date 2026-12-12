/** Deferred plan-role changes must belong to the current plan state, never the next user run. */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

let streamFn: StreamFn | undefined;
const h = useModeHarness({
	startTerminal: true,
	setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
	agent: {
		streamFn: (...args) => {
			if (!streamFn) throw new Error("No test stream configured");
			return streamFn(...args);
		},
	},
	session: () => ({ settings: Settings.isolated({ "compaction.enabled": false, "memory.backend": "off" }) }),
});
beforeEach(() => {
	streamFn = undefined;
});

async function holdRun() {
	const started = Promise.withResolvers<void>();
	streamFn = (_model, _context, options) => {
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({ type: "start", partial: createAssistantMessage("") });
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") }),
				{ once: true },
			);
			started.resolve();
		});
		return stream;
	};
	const prompt = h.session.prompt("Keep working until interrupted");
	await started.promise;
	expect(h.session.isRunActive).toBe(true);
	return { prompt };
}

function planModel() {
	const model = h.modelRegistry.find("anthropic", "claude-haiku-4-5");
	if (!model) throw new Error("Expected the plan model");
	return model;
}

function replacementModel() {
	const haiku = planModel();
	const opus = h.modelRegistry.find("anthropic", "claude-opus-4-5");
	if (!opus || !h.session.model) throw new Error("Expected plan models");
	return h.session.model.provider === haiku.provider && h.session.model.id === haiku.id ? opus : haiku;
}

describe("InteractiveMode plan-role ownership", () => {
	it("discards an entry switch deferred by a real active run when plan mode exits", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const plan = planModel();
		h.session.settings.setModelRole("plan", `${plan.provider}/${plan.id}`);
		const { prompt } = await holdRun();
		vi.spyOn(h.session, "sendPlanModeContext").mockResolvedValue(undefined);
		const setModel = vi.spyOn(h.session, "setModelTemporary");
		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);
		vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);
		await h.mode.handlePlanModeCommand();
		await prompt;
		await h.mode.flushPendingModelSwitch();

		expect(h.mode.planModeEnabled).toBe(false);
		expect(h.session.getPlanModeState()).toBeUndefined();
		expect(h.session.model).toMatchObject({ provider: h.model.provider, id: h.model.id });
		expect(setModel).not.toHaveBeenCalledWith(plan, undefined);
	});

	it("discards a deferred role change when the role returns to the active plan model", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.mode.handlePlanModeCommand();
		const active = h.session.model;
		if (!active) throw new Error("Expected the active plan model");
		const replacement = replacementModel();
		const { prompt } = await holdRun();
		const setModel = vi.spyOn(h.session, "setModelTemporary");
		h.session.settings.setModelRole("plan", `${replacement.provider}/${replacement.id}`);
		h.session.settings.setModelRole("plan", `${active.provider}/${active.id}`);
		await h.session.abort();
		await prompt;
		await h.mode.flushPendingModelSwitch();

		expect(setModel).not.toHaveBeenCalled();
		expect(h.session.model).toMatchObject({ provider: active.provider, id: active.id });
	});

	it("commits an idle plan-role reassignment to the actual session model", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.mode.handlePlanModeCommand();
		const replacement = replacementModel();
		const committed = Promise.withResolvers<void>();
		const setModel = h.session.setModelTemporary.bind(h.session);
		const spy = vi.spyOn(h.session, "setModelTemporary").mockImplementation(async (...args) => {
			await setModel(...args);
			committed.resolve();
		});
		h.session.settings.setModelRole("plan", `${replacement.provider}/${replacement.id}`);
		await committed.promise;

		expect(spy).toHaveBeenCalledWith(replacement, undefined);
		expect(h.session.model).toMatchObject({ provider: replacement.provider, id: replacement.id });
	});

	it("keeps plan state retryable when restoring its previous model fails", async () => {
		const plan = planModel();
		h.session.settings.setModelRole("plan", `${plan.provider}/${plan.id}`);
		vi.spyOn(h.session, "sendPlanModeContext").mockResolvedValue(undefined);
		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);
		vi.spyOn(h.session, "setModelTemporary").mockRejectedValueOnce(new Error("model restore failed"));
		vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);

		await expect(h.mode.handlePlanModeCommand()).rejects.toThrow("model restore failed");
		expect(h.mode.planModeEnabled).toBe(true);
		expect(h.session.getPlanModeState()?.enabled).toBe(true);
	});

	it("does not enter plan mode when its feature is disabled", async () => {
		cfgPlanEnabled.set(h.session.settings, false);
		const warning = vi.spyOn(h.mode, "showWarning");
		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(false);
		expect(warning).toHaveBeenCalledWith("Plan mode is disabled. Enable it in settings (plan.enabled).");
	});
});
