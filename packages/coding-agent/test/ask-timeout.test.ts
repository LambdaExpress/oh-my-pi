import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { TUI } from "@oh-my-pi/pi-tui";
import { Settings } from "../src/config/settings";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
} from "../src/extensibility/extensions";
import type { GoalModeState } from "../src/goals/state";
import { AskDialogComponent } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { HookSelectorComponent } from "@oh-my-pi/pi-tui/overlays/hook-selector";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import type { ToolSession } from "../src/tools";
import { AskTool, type AskToolInput } from "../src/tools/ask";
import { type AskToolDetails } from "@oh-my-pi/pi-tui/tools/ask";

type AskExecutionResult = AgentToolResult<AskToolDetails>;
type AskSelect = (
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;

async function drainMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function createAskTool(overrides: Partial<ToolSession> = {}): AskTool {
	return new AskTool({
		hasUI: true,
		settings: Settings.isolated({ "ask.timeout": 0.01, "ask.notify": "off", "speech.enabled": false }),
		getPlanModeState: () => ({ enabled: false }),
		...overrides,
	} as unknown as ToolSession);
}

const activeGoal: GoalModeState = {
	enabled: true,
	mode: "active",
	goal: {
		id: "ask-goal",
		objective: "Choose the database",
		status: "active",
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
	},
};
const goalQuestions: AskToolInput["questions"] = [
	{
		id: "db",
		question: "Which database?",
		options: [{ label: "SQLite" }, { label: "Postgres" }],
		recommended: 1,
	},
];
const openDialogs: AskDialogComponent[] = [];

function createRichAskContext(): { context: AgentToolContext; dialog(): AskDialogComponent } {
	let dialog: AskDialogComponent | undefined;
	return {
		context: {
			hasUI: true,
			ui: {
				askDialog: (questions: ExtensionAskDialogQuestion[], options?: ExtensionUIDialogOptions) => {
					const pending = Promise.withResolvers<ExtensionAskDialogResult | undefined>();
					dialog = new AskDialogComponent(
						questions,
						{
							onSubmit: pending.resolve,
							onCancel: () => pending.resolve(undefined),
							onPrompt: async () => undefined,
						},
						options,
					);
					openDialogs.push(dialog);
					return pending.promise;
				},
			},
			abort: vi.fn(),
		} as unknown as AgentToolContext,
		dialog: () => {
			if (!dialog) throw new Error("Ask dialog has not opened");
			return dialog;
		},
	};
}

describe("AskTool timeout", () => {
	beforeAll(async () => {
		const loaded = await getThemeByName("dark");
		if (!loaded) throw new Error("theme unavailable");
		setThemeInstance(loaded);
	});

	afterEach(() => {
		for (const dialog of openDialogs.splice(0)) dialog.dispose();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("answers an active goal's unanswered questions after one minute, overriding the global timeout", async () => {
		vi.useFakeTimers();
		const tool = createAskTool({ getGoalModeState: () => activeGoal });
		const rich = createRichAskContext();
		let result: AskExecutionResult | undefined;
		const pending = tool
			.execute(
				"goal-ask-timeout",
				{
					questions: [
						...goalQuestions,
						{
							id: "features",
							question: "Which features?",
							options: [{ label: "Search" }, { label: "Export" }],
							multi: true,
						},
					],
				},
				undefined,
				undefined,
				rich.context,
			)
			.then(value => {
				result = value;
			});

		vi.advanceTimersByTime(59_999);
		await drainMicrotasks();
		expect(result).toBeUndefined();

		vi.advanceTimersByTime(1);
		await pending;
		expect(result?.details?.results).toMatchObject([
			{ id: "db", selectedOptions: ["Postgres"], timedOut: true },
			{ id: "features", selectedOptions: ["Search"], timedOut: true },
		]);
		expect(rich.context.abort).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "ordinary mode", goal: undefined, autoSelect: true, planEnabled: false },
		{
			name: "paused goal",
			goal: { ...activeGoal, enabled: false, goal: { ...activeGoal.goal, status: "paused" as const } },
			autoSelect: true,
			planEnabled: false,
		},
		{ name: "disabled goal auto-selection", goal: activeGoal, autoSelect: false, planEnabled: false },
		{ name: "plan mode", goal: activeGoal, autoSelect: true, planEnabled: true },
	])("keeps $name waiting for the user's choice", async ({ goal, autoSelect, planEnabled }) => {
		vi.useFakeTimers();
		const tool = createAskTool({
			settings: Settings.isolated({
				"ask.timeout": 0,
				"ask.notify": "off",
				"speech.enabled": false,
				"goal.askAutoSelect": autoSelect,
			}),
			getGoalModeState: () => goal,
			getPlanModeState: () => ({ enabled: planEnabled, planFilePath: "local://PLAN.md" }),
		});
		const rich = createRichAskContext();
		let result: AskExecutionResult | undefined;
		const pending = tool
			.execute("goal-ask-manual", { questions: goalQuestions }, undefined, undefined, rich.context)
			.then(value => {
				result = value;
			});

		vi.advanceTimersByTime(60_000);
		await drainMicrotasks();
		expect(result).toBeUndefined();

		rich.dialog().handleInput("\x1b[A");
		rich.dialog().handleInput("\n");
		await pending;
		expect(result?.details?.selectedOptions).toEqual(["SQLite"]);
		expect(result?.details?.timedOut).toBeUndefined();
	});

	it("honors a manual answer before the goal countdown expires", async () => {
		vi.useFakeTimers();
		const rich = createRichAskContext();
		const pending = createAskTool({ getGoalModeState: () => activeGoal }).execute(
			"goal-ask-answered",
			{ questions: goalQuestions },
			undefined,
			undefined,
			rich.context,
		);

		vi.advanceTimersByTime(30_000);
		rich.dialog().handleInput("\x1b[A");
		rich.dialog().handleInput("\n");
		const result = await pending;
		expect(result.details?.selectedOptions).toEqual(["SQLite"]);
		expect(result.details?.timedOut).toBeUndefined();
	});

	it("auto-selects the recommended option when the selector does not settle", async () => {
		vi.useFakeTimers();
		const select = vi.fn<AskSelect>(() => Promise.withResolvers<string | undefined>().promise);
		const abort = vi.fn();
		const context = {
			hasUI: true,
			ui: {
				select,
				editor: vi.fn(),
			},
			abort,
		} as unknown as AgentToolContext;
		let result: AskExecutionResult | undefined;
		let rejection: unknown;

		void createAskTool()
			.execute(
				"ask-timeout",
				{
					questions: [
						{
							id: "db",
							question: "Which database?",
							options: [{ label: "SQLite" }, { label: "Postgres" }],
							recommended: 1,
						},
					],
				},
				undefined,
				undefined,
				context,
			)
			.then(
				value => {
					result = value;
				},
				error => {
					rejection = error;
				},
			);

		await drainMicrotasks();
		vi.advanceTimersByTime(10);
		await drainMicrotasks();

		expect(rejection).toBeUndefined();
		expect(result?.details?.selectedOptions).toEqual(["Postgres"]);
		expect(result?.details?.timedOut).toBe(true);
		expect(abort).not.toHaveBeenCalled();
	});

	it("honors selector timeout resets before using the fallback timeout", async () => {
		vi.useFakeTimers();
		let resetTimeout: (() => void) | undefined;
		const select = vi.fn<AskSelect>((_title, _options, dialogOptions) => {
			dialogOptions?.onTimeoutStart?.();
			resetTimeout = dialogOptions?.onTimeoutReset;
			return Promise.withResolvers<string | undefined>().promise;
		});
		const abort = vi.fn();
		const context = {
			hasUI: true,
			ui: {
				select,
				editor: vi.fn(),
			},
			abort,
		} as unknown as AgentToolContext;
		let result: AskExecutionResult | undefined;
		let rejection: unknown;

		void createAskTool()
			.execute(
				"ask-timeout",
				{
					questions: [
						{
							id: "db",
							question: "Which database?",
							options: [{ label: "SQLite" }, { label: "Postgres" }],
							recommended: 1,
						},
					],
				},
				undefined,
				undefined,
				context,
			)
			.then(
				value => {
					result = value;
				},
				error => {
					rejection = error;
				},
			);

		await drainMicrotasks();
		expect(resetTimeout).toBeDefined();

		vi.advanceTimersByTime(9);
		resetTimeout?.();
		vi.advanceTimersByTime(9);
		await drainMicrotasks();

		expect(result).toBeUndefined();

		vi.advanceTimersByTime(1);
		await drainMicrotasks();

		expect(rejection).toBeUndefined();
		expect(result?.details?.selectedOptions).toEqual(["Postgres"]);
		expect(result?.details?.timedOut).toBe(true);
		expect(abort).not.toHaveBeenCalled();
	});

	it("does not run the fallback timeout while the selector is queued", async () => {
		vi.useFakeTimers();
		let startTimeout: (() => void) | undefined;
		const select = vi.fn<AskSelect>((_title, _options, dialogOptions) => {
			startTimeout = dialogOptions?.onTimeoutStart;
			return Promise.withResolvers<string | undefined>().promise;
		});
		const abort = vi.fn();
		const context = {
			hasUI: true,
			ui: {
				timeoutStartsOnPresentation: true,
				select,
				editor: vi.fn(),
			},
			abort,
		} as unknown as AgentToolContext;
		let result: AskExecutionResult | undefined;
		let rejection: unknown;

		void createAskTool()
			.execute(
				"ask-timeout",
				{
					questions: [
						{
							id: "db",
							question: "Which database?",
							options: [{ label: "SQLite" }, { label: "Postgres" }],
							recommended: 1,
						},
					],
				},
				undefined,
				undefined,
				context,
			)
			.then(
				value => {
					result = value;
				},
				error => {
					rejection = error;
				},
			);

		await drainMicrotasks();
		expect(startTimeout).toBeDefined();

		vi.advanceTimersByTime(10);
		await drainMicrotasks();

		expect(result).toBeUndefined();

		startTimeout?.();
		vi.advanceTimersByTime(10);
		await drainMicrotasks();

		expect(rejection).toBeUndefined();
		expect(result?.details?.selectedOptions).toEqual(["Postgres"]);
		expect(result?.details?.timedOut).toBe(true);
		expect(abort).not.toHaveBeenCalled();
	});

	it("auto-selects timed-out single-choice questions before advancing multi-question asks", async () => {
		vi.useFakeTimers();
		let callCount = 0;
		const select = vi.fn<AskSelect>((_title, _options, dialogOptions) => {
			callCount += 1;
			if (callCount === 1) {
				dialogOptions?.onTimeoutStart?.();
				return Promise.withResolvers<string | undefined>().promise;
			}
			return Promise.resolve("OAuth");
		});
		const abort = vi.fn();
		const context = {
			hasUI: true,
			ui: {
				select,
				editor: vi.fn(),
			},
			abort,
		} as unknown as AgentToolContext;
		let result: AskExecutionResult | undefined;
		let rejection: unknown;

		void createAskTool()
			.execute(
				"ask-timeout",
				{
					questions: [
						{
							id: "db",
							question: "Which database?",
							options: [{ label: "SQLite" }, { label: "Postgres" }],
							recommended: 1,
						},
						{
							id: "auth",
							question: "Which auth?",
							options: [{ label: "JWT" }, { label: "OAuth" }],
							recommended: 0,
						},
					],
				},
				undefined,
				undefined,
				context,
			)
			.then(
				value => {
					result = value;
				},
				error => {
					rejection = error;
				},
			);

		await drainMicrotasks();
		vi.advanceTimersByTime(10);
		await drainMicrotasks();
		await drainMicrotasks();

		expect(rejection).toBeUndefined();
		expect(select).toHaveBeenCalledTimes(2);
		expect(result?.details?.results?.[0]?.selectedOptions).toEqual(["Postgres"]);
		expect(result?.details?.results?.[0]?.timedOut).toBe(true);
		expect(result?.details?.results?.[1]?.selectedOptions).toEqual(["OAuth"]);
		expect(result?.details?.results?.[1]?.timedOut).toBeUndefined();
		expect(abort).not.toHaveBeenCalled();
	});

	it("notifies callers when the selector countdown starts and resets", () => {
		vi.useFakeTimers();
		const onTimeoutStart = vi.fn();
		const onTimeoutReset = vi.fn();
		const selector = new HookSelectorComponent("Pick one", ["SQLite", "Postgres"], vi.fn(), vi.fn(), {
			timeout: 10,
			tui: { requestRender: vi.fn() } as unknown as TUI,
			onTimeoutStart,
			onTimeoutReset,
		});

		selector.handleInput("j");

		expect(onTimeoutStart).toHaveBeenCalledTimes(1);
		expect(onTimeoutReset).toHaveBeenCalledTimes(1);
		selector.dispose();
	});
});
