import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AgentMessage, type AgentTool, AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { untilAborted } from "@oh-my-pi/pi-utils";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalTool } from "@oh-my-pi/pi-coding-agent/goals/tools/goal-tool";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";

function createToolSession(cwd: string, settings: Settings, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
		...overrides,
	};
}

interface GuidedGoalHarness extends ModeHarness {
	settings: Settings;
	goalTool: GoalTool;
}

async function createHarness(options?: { goalEnabled?: boolean }): Promise<GuidedGoalHarness> {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"memory.backend": "off",
		"goal.enabled": options?.goalEnabled ?? true,
		"plan.enabled": true,
	});
	const toolRegistry = new Map<string, AgentTool<any>>();
	const base = await createModeHarness({
		startTerminal: true,
		setup: async ({ dir, authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
			for (const tool of await createTools(createToolSession(dir, settings), ["read"]))
				toolRegistry.set(tool.name, tool);
		},
		session: () => ({
			settings,
			toolRegistry,
			builtInToolNames: ["read", "goal"],
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		}),
	});
	base.session.agent.setTools([...toolRegistry.values()]);
	// As in SDK assembly, the registered goal command is hidden until the interview enables it.
	const goalTool = new GoalTool(
		createToolSession(base.dir, settings, {
			getGoalModeState: () => base.session.getGoalModeState(),
			getGoalRuntime: () => base.session.goalRuntime,
		}),
	);
	toolRegistry.set("goal", goalTool);
	return { ...base, settings, goalTool };
}

function assistantTurn(content: AssistantMessage["content"]): AgentMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Start the mode so it subscribes to session events, then kick off an interview. */
async function startInterview(harness: GuidedGoalHarness): Promise<void> {
	vi.spyOn(vcs, "repo").mockReturnValue(null);
	vi.spyOn(vcs, "git").mockReturnValue(null);
	await harness.mode.init({ suppressWelcomeIntro: true });
	vi.spyOn(harness.session, "prompt").mockResolvedValue(true);
	await harness.mode.handleGuidedGoalCommand("ship it");
}

/** Emit `agent_end` and resolve once the session has delivered it to subscribers (the mode included). */
async function endTurn(harness: GuidedGoalHarness, messages: AgentMessage[]): Promise<void> {
	const delivered = Promise.withResolvers<void>();
	const unsubscribe = harness.session.subscribe(event => {
		if (event.type === "agent_end") delivered.resolve();
	});
	try {
		harness.session.agent.emitExternalEvent({ type: "agent_end", messages });
		await delivered.promise;
	} finally {
		unsubscribe();
	}
}

describe("guided goal setup", () => {
	afterEach(() => vi.restoreAllMocks());

	it("kicks off the interview as a hidden developer prompt and exposes the goal tool", async () => {
		const harness = await createHarness();
		try {
			const promptSpy = vi.spyOn(harness.session, "prompt").mockResolvedValue(true);
			const images: ImageContent[] = [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }];

			await harness.mode.handleGuidedGoalCommand("automate flaky test triage", {
				images,
				imageLinks: ["file:///shot.png"],
			});

			expect(promptSpy).toHaveBeenCalledTimes(1);
			const [text, promptOptions] = promptSpy.mock.calls[0]!;
			expect(promptOptions).toEqual({ synthetic: true, images });
			// The rough objective rides inside the kickoff, and the kickoff tells the
			// agent how to finish: `goal` tool, op create.
			expect(text).toContain("automate flaky test triage");
			expect(text).toContain('op: "create"');
			// The goal tool is activated up front so the agent can create the goal
			// once the interview concludes.
			expect(harness.session.getActiveToolNames()).toContain("goal");
		} finally {
			await harness.dispose();
		}
	});

	it("asks the agent to elicit the objective when no rough goal is given", async () => {
		const harness = await createHarness();
		try {
			const promptSpy = vi.spyOn(harness.session, "prompt").mockResolvedValue(true);

			await harness.mode.handleGuidedGoalCommand();

			expect(promptSpy).toHaveBeenCalledTimes(1);
			const [text] = promptSpy.mock.calls[0]!;
			expect(text).not.toContain("<rough-goal>");
		} finally {
			await harness.dispose();
		}
	});

	it("queues the kickoff as a synthetic follow-up while the agent is streaming", async () => {
		const harness = await createHarness();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let running: Promise<boolean> | undefined;
		try {
			const mock = createMockModel({
				handler: async (_context, options) => {
					started.resolve();
					await untilAborted(options?.signal, release.promise);
					return { content: ["working"] };
				},
			});
			harness.session.agent.streamFn = mock.stream;
			running = harness.session.prompt("Keep working");
			await started.promise;
			const promptSpy = vi.spyOn(harness.session, "prompt").mockResolvedValue(true);
			const followUp = vi.spyOn(harness.session, "followUp").mockResolvedValue();

			await harness.mode.handleGuidedGoalCommand("ship it");

			expect(promptSpy).not.toHaveBeenCalled();
			expect(followUp).toHaveBeenCalledTimes(1);
			expect(followUp.mock.calls[0]?.[2]).toEqual({ synthetic: true });
		} finally {
			release.resolve();
			await harness.session.abort();
			await running;
			await harness.dispose();
		}
	});

	it("falls back to a synthetic follow-up when the prompt races an in-flight run", async () => {
		const harness = await createHarness();
		try {
			vi.spyOn(harness.session, "prompt").mockRejectedValue(new AgentBusyError());
			const followUp = vi.spyOn(harness.session, "followUp").mockResolvedValue();

			await harness.mode.handleGuidedGoalCommand("ship it");

			expect(followUp).toHaveBeenCalledTimes(1);
			expect(followUp.mock.calls[0]?.[2]).toEqual({ synthetic: true });
		} finally {
			await harness.dispose();
		}
	});

	it("refuses to start while goal mode is disabled, active, or paused", async () => {
		const disabled = await createHarness({ goalEnabled: false });
		try {
			const promptSpy = vi.spyOn(disabled.session, "prompt").mockResolvedValue(true);
			const warning = vi.spyOn(disabled.mode, "showWarning");

			await disabled.mode.handleGuidedGoalCommand("ship it");

			expect(promptSpy).not.toHaveBeenCalled();
			expect(warning).toHaveBeenCalledWith("Goal mode is disabled. Enable it in settings (goal.enabled).");
			expect(disabled.session.getActiveToolNames()).not.toContain("goal");
		} finally {
			await disabled.dispose();
		}

		const harness = await createHarness();
		try {
			const promptSpy = vi.spyOn(harness.session, "prompt").mockResolvedValue(true);
			const status = vi.spyOn(harness.mode, "showStatus");
			const warning = vi.spyOn(harness.mode, "showWarning");

			harness.mode.goalModeEnabled = true;
			await harness.mode.handleGuidedGoalCommand("ship it");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(status).toHaveBeenCalledWith(
				"Goal mode is already active. Use /goal to manage it, or /goal drop to start over.",
			);

			harness.mode.goalModeEnabled = false;
			const now = Date.now();
			harness.session.setGoalModeState({
				enabled: false,
				mode: "active",
				goal: {
					id: "g1",
					objective: "Ship it",
					status: "paused",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: now,
					updatedAt: now,
				},
			});
			await harness.mode.handleGuidedGoalCommand("ship it");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(warning).toHaveBeenCalledWith(
				"Resume the current goal first, or drop it before setting a new objective.",
			);
		} finally {
			await harness.dispose();
		}
	});

	it("goal tool create enables goal mode and emits goal_updated for the UI", async () => {
		const harness = await createHarness();
		try {
			const events: AgentSessionEvent[] = [];
			const unsubscribe = harness.session.subscribe(event => {
				if (event.type === "goal_updated") events.push(event);
			});

			const result = await harness.goalTool.execute("call-1", {
				op: "create",
				objective: "## Objective\nShip the release.",
			});

			expect(result.isError).not.toBe(true);
			expect(harness.session.getGoalModeState()?.enabled).toBe(true);
			expect(harness.session.getGoalModeState()?.goal.objective).toBe("## Objective\nShip the release.");
			const lastEvent = events.at(-1);
			if (lastEvent?.type !== "goal_updated") {
				throw new Error("expected goal_updated event after tool-driven create");
			}
			expect(lastEvent.state?.enabled).toBe(true);
			unsubscribe();
		} finally {
			await harness.dispose();
		}
	});

	it("allows explicit goal tool activation without an active goal, but keeps it out of the default set", async () => {
		const harness = await createHarness();
		try {
			const explicit = await createTools(createToolSession(harness.tempDir.path(), harness.settings), [
				"read",
				"goal",
			]);
			expect(explicit.map(tool => tool.name)).toContain("goal");

			const defaults = await createTools(createToolSession(harness.tempDir.path(), harness.settings));
			expect(defaults.map(tool => tool.name)).not.toContain("goal");
		} finally {
			await harness.dispose();
		}

		const disabled = await createHarness({ goalEnabled: false });
		try {
			const explicit = await createTools(createToolSession(disabled.tempDir.path(), disabled.settings), [
				"read",
				"goal",
			]);
			expect(explicit.map(tool => tool.name)).not.toContain("goal");
		} finally {
			await disabled.dispose();
		}
	});

	it("keeps the interview active across question turns and ends it once a turn makes tool calls", async () => {
		const harness = await createHarness();
		try {
			await startInterview(harness);
			expect(harness.mode.isGuidedGoalInterviewActive()).toBe(true);

			await endTurn(harness, [assistantTurn([{ type: "text", text: "Which option: a, b, or c?" }])]);
			expect(harness.mode.isGuidedGoalInterviewActive()).toBe(true);

			// Abandoned for real work: the interview is tool-free, so tool use ends it.
			await endTurn(harness, [
				assistantTurn([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "x" } }]),
			]);
			expect(harness.mode.isGuidedGoalInterviewActive()).toBe(false);
		} finally {
			await harness.dispose();
		}
	});

	it("ends the interview when the agent creates the goal", async () => {
		const harness = await createHarness();
		try {
			await startInterview(harness);
			await harness.goalTool.execute("call-1", { op: "create", objective: "## Objective\nShip it." });
			await harness.term.waitFor(() => !harness.mode.isGuidedGoalInterviewActive());
			expect(harness.mode.isGuidedGoalInterviewActive()).toBe(false);
		} finally {
			await harness.dispose();
		}
	});

	it("does not leave the interview active when the kickoff fails", async () => {
		const harness = await createHarness();
		try {
			vi.spyOn(harness.session, "prompt").mockRejectedValue(new Error("provider down"));
			vi.spyOn(harness.mode, "showError").mockImplementation(() => {});

			await harness.mode.handleGuidedGoalCommand("ship it");

			expect(harness.mode.isGuidedGoalInterviewActive()).toBe(false);
		} finally {
			await harness.dispose();
		}
	});
});
