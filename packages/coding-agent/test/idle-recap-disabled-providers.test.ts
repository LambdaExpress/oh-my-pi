import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { IdleMaintenance } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

const RECAP_DELAY_S = 60;
const ANYROUTER_NEON = {
	id: "gemini-4-neon-cc-format",
	provider: "anyrouter",
	api: "anthropic-messages",
} as Model;
const OPENAI_MODEL = {
	id: "gpt-5.6-luna",
	provider: "openai-codex",
	api: "openai-responses",
} as Model;

function flushSettlingCheck(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("IdleMaintenance recap.disabledProviders", () => {
	const harness = useSessionHarness();
	afterEach(() => {
		vi.useRealTimers();
	});

	it("skips idle recaps for disabled providers and exact provider/model selectors while allowing others", async () => {
		const { session: blockedSession } = harness.create({
			settings: {
				"recap.enabled": true,
				"recap.idleSeconds": RECAP_DELAY_S,
				"recap.disabledProviders": ["AnyRouter"],
			},
		});
		const blockedReply = assistantMessage("done");
		blockedSession.agent.setModel(ANYROUTER_NEON);
		blockedSession.agent.replaceMessages([blockedReply]);
		const blockedTurn = vi.spyOn(blockedSession, "runEphemeralTurn").mockResolvedValue({
			replyText: "blocked recap",
			assistantMessage: blockedReply,
		});
		const mBlocked = new IdleMaintenance(blockedSession, {});

		const { session: allowedSession } = harness.create({
			settings: {
				"recap.enabled": true,
				"recap.idleSeconds": RECAP_DELAY_S,
				"recap.disabledProviders": ["anyrouter/gemini-4-neon-cc-format"],
			},
		});
		const allowedReply = assistantMessage("done");
		allowedSession.agent.setModel(OPENAI_MODEL);
		allowedSession.agent.replaceMessages([allowedReply]);
		const allowedTurn = vi.spyOn(allowedSession, "runEphemeralTurn").mockResolvedValue({
			replyText: "allowed recap",
			assistantMessage: allowedReply,
		});
		const announced: string[] = [];
		const mAllowed = new IdleMaintenance(allowedSession, { onRecap: text => announced.push(text) });

		try {
			vi.useFakeTimers();
			blockedSession.agent.emitExternalEvent({ type: "agent_end", messages: [blockedReply] });
			allowedSession.agent.emitExternalEvent({ type: "agent_end", messages: [allowedReply] });
			await flushSettlingCheck();

			vi.advanceTimersByTime(RECAP_DELAY_S * 1000);
			await flushSettlingCheck();

			expect(blockedTurn).not.toHaveBeenCalled();
			expect(allowedTurn).toHaveBeenCalledTimes(1);
			expect(announced).toEqual(["allowed recap"]);
		} finally {
			mBlocked.dispose();
			mAllowed.dispose();
		}
	});

	it("aborts an in-flight recap when model_changed switches to a disabled provider", async () => {
		const { session } = harness.create({
			settings: {
				"recap.enabled": true,
				"recap.idleSeconds": RECAP_DELAY_S,
				"recap.disabledProviders": ["anyrouter"],
			},
		});
		const reply = assistantMessage("done");
		harness.modelRegistry.authStorage.keys.setRuntime(ANYROUTER_NEON.provider, "test-key");
		session.agent.setModel(OPENAI_MODEL);
		session.agent.replaceMessages([reply]);

		let capturedSignal: AbortSignal | undefined;
		const deferred = Promise.withResolvers<EphemeralTurnResult>();
		const runTurn = vi.spyOn(session, "runEphemeralTurn").mockImplementation(args => {
			capturedSignal = args.signal;
			return deferred.promise;
		});
		const announced: string[] = [];
		const maintenance = new IdleMaintenance(session, { onRecap: text => announced.push(text) });

		try {
			vi.useFakeTimers();
			session.agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
			await flushSettlingCheck();

			vi.advanceTimersByTime(RECAP_DELAY_S * 1000);
			await flushSettlingCheck();
			expect(runTurn).toHaveBeenCalledTimes(1);
			expect(capturedSignal?.aborted).toBe(false);

			await session.setModel(ANYROUTER_NEON);
			expect(capturedSignal?.aborted).toBe(true);

			deferred.resolve({ replyText: "late recap", assistantMessage: reply });
			await flushSettlingCheck();
			expect(announced).toEqual([]);
		} finally {
			harness.modelRegistry.authStorage.keys.removeRuntime(ANYROUTER_NEON.provider);
			maintenance.dispose();
		}
	});
});
