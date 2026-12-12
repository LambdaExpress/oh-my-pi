import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { Mock } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { createModeHarness, type ModeHarness } from "../../helpers/tcodingagen19";
import { drive, driveTurn, elapse, flush, wait } from "../../helpers/fake-clock";

let h: ModeHarness;
let controller: EventController;
let ctx: InteractiveModeContext;
let announced: Mock<(text: string) => void>;
beforeEach(async () => {
	h = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: createMockModel({ responses: [{ content: ["done"] }] }).stream },
		sessionManager: dir => {
			const manager = SessionManager.inMemory(dir);
			manager.setRecapJournalPath(`${dir}/history.db`);
			return manager;
		},
		session: () => ({
			sideStreamFn: createMockModel({ handler: { content: ["local side reply"] } }).stream,
			settings: Settings.isolated({
				"completion.notify": "off",
				"recap.enabled": false,
				"compaction.enabled": false,
				"compaction.idleEnabled": true,
				"compaction.idleThresholdTokens": 100,
				"compaction.idleTimeoutSeconds": 60,
				"compaction.idleMethodOrder": ["remote"],
				"compaction.remoteEndpoint": "https://example.test/compact",
			}),
		}),
	});
	await h.session.sessionManager.setSessionName("Idle maintenance fixture", "user");
	ctx = createInteractiveModeContext({
		session: h.session,
		sessionManager: h.session.sessionManager,
		settings: h.session.settings,
	});
	controller = new EventController(ctx);
	announced = vi.fn((text: string) => controller.presentIdleRecap(text));
	h.session.enableIdleMaintenance({ isBlocked: () => false, onRecap: announced });
	vi.spyOn(h.session, "getContextUsage").mockReturnValue({ tokens: 210, contextWindow: 1000, percent: 21 });
	vi.useFakeTimers();
});
afterEach(async () => {
	controller.dispose();
	ctx.shell.transcript.clear();
	vi.useRealTimers();
	closeSessionIndex();
	await h.dispose();
});

async function finishRun(): Promise<void> {
	await driveTurn(h.session, h.session.prompt("finish this run", { expandPromptTemplates: false }));
	await wait(h.session.waitForRunEnd());
	await flush();
}

describe("session-owned idle maintenance", () => {
	it("cancels an armed idle compaction on session disposal", async () => {
		const compact = vi.spyOn(h.session, "runIdleCompaction").mockResolvedValue();
		await finishRun();
		await drive(h.session.dispose());
		await elapse(60_000);
		expect(compact).not.toHaveBeenCalled();
	});

	it("arms idle compaction when enabled after the run has become quiet", async () => {
		h.session.settings.override("compaction.idleEnabled", false);
		const compact = vi.spyOn(h.session, "runIdleCompaction").mockResolvedValue();
		await finishRun();
		await elapse(60_000);
		expect(compact).not.toHaveBeenCalled();
		h.session.settings.override("compaction.idleEnabled", true);
		h.session.refreshIdleMaintenance();
		await flush();
		await elapse(60_000);
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it("arms a recap enabled mid-idle and never repeats it within the same quiet stretch", async () => {
		h.session.settings.override("compaction.idleEnabled", false);
		h.session.settings.override("recap.idleSeconds", 60);
		const recap = vi
			.spyOn(h.session, "runEphemeralTurn")
			.mockResolvedValue({ replyText: "Recap body.", assistantMessage: createAssistantMessage("done") });
		await finishRun();
		h.session.settings.override("recap.enabled", true);
		h.session.refreshIdleMaintenance();
		await flush();
		await elapse(60_000);
		expect(recap).toHaveBeenCalledTimes(1);
		expect(announced).toHaveBeenCalledWith("Recap body.");
		h.session.settings.override("recap.idleSeconds", 90);
		h.session.refreshIdleMaintenance();
		await flush();
		await elapse(90_000);
		expect(recap).toHaveBeenCalledTimes(1);
	});

	it("presents the generated recap after its configured idle delay with live title and todo context", async () => {
		h.session.settings.override("compaction.idleEnabled", false);
		h.session.settings.override("recap.enabled", true);
		h.session.settings.override("recap.idleSeconds", 60);
		await h.session.sessionManager.setSessionName("Fix login flow", "user");
		vi.spyOn(h.session, "getTodoPhases").mockReturnValue([
			{ name: "Work", tasks: [{ content: "Wire focused tests", status: "pending" }] },
		]);
		const recap = vi.spyOn(h.session, "runEphemeralTurn").mockResolvedValue({
			replyText: "Reworking login; next wire the focused test.",
			assistantMessage: createAssistantMessage("done"),
		});
		await finishRun();
		await elapse(59_999);
		expect(recap).not.toHaveBeenCalled();
		await elapse(1);
		expect(recap).toHaveBeenCalledTimes(1);
		expect(recap.mock.calls[0]?.[0].promptText).toContain("Fix login flow");
		expect(recap.mock.calls[0]?.[0].promptText).toContain("Wire focused tests");
		expect(
			renderTranscript(ctx, 200).filter(row => row.includes("Reworking login; next wire the focused test.")),
		).toHaveLength(1);
	});

	it("aborts an in-flight recap on disposal and never announces or journals its late reply", async () => {
		h.session.settings.override("compaction.idleEnabled", false);
		h.session.settings.override("recap.enabled", true);
		const reply = Promise.withResolvers<{ replyText: string; assistantMessage: AssistantMessage }>();
		let signal: AbortSignal | undefined;
		vi.spyOn(h.session, "runEphemeralTurn").mockImplementation(options => {
			signal = options.signal;
			return reply.promise;
		});
		const journal = vi.spyOn(h.session.sessionManager, "recordRecap");
		await finishRun();
		await elapse(240_000);
		expect(signal?.aborted).toBe(false);
		await drive(h.session.dispose());
		expect(signal?.aborted).toBe(true);
		reply.resolve({ replyText: "stale recap", assistantMessage: createAssistantMessage("done") });
		await flush();
		expect(announced).not.toHaveBeenCalled();
		expect(journal).not.toHaveBeenCalled();
		expect(renderTranscript(ctx).join("\n")).not.toContain("stale recap");
	});
});
