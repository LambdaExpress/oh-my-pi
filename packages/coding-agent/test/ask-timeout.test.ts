import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ask";
import { Settings } from "../src/config/settings";
import type { ExtensionUIDialogOptions, ExtensionUISelectItem } from "../src/extensibility/extensions";
import type { ToolSession } from "../src/tools";
import { AskTool } from "../src/tools/ask";
import { HookSelector } from "../src/ui/overlays/pickers/hook-selector";
import { mountLayer, type LayerTerminal } from "./helpers/layer-terminal";
import { signal } from "@oh-my-pi/pi-tui";
import type { ExtensionFormDialogResult } from "../src/extensibility/extensions";
import type { GoalModeState } from "../src/goals/state";
import { parseHtmlForm } from "../src/tools/html-form/parse";
import { HtmlFormDialog, HtmlFormModel } from "../src/ui/forms/html-form";

type AskExecutionResult = AgentToolResult<AskToolDetails>;
type AskSelect = (
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;

const DB_FORM = `<form>
  <p>Which database?</p>
  <label><input type="radio" name="db" value="sqlite"> SQLite</label>
  <label><input type="radio" name="db" value="postgres" checked> Postgres</label>
</form>`;

async function drainMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function createAskTool(overrides: Partial<ToolSession> = {}): AskTool {
	return new AskTool({
		hasUI: true,
		settings: Settings.isolated({
			"ask.timeout": 0.01,
			"ask.notify": "off",
			"speech.enabled": false,
		}),
		getPlanModeState: () => ({ enabled: false }),
		...overrides,
	} as unknown as ToolSession);
}

function selectContext(select: AskSelect, extra: Record<string, unknown> = {}) {
	const abort = vi.fn();
	const context = {
		hasUI: true,
		ui: { select, input: vi.fn(), editor: vi.fn(), ...extra },
		abort,
	} as unknown as AgentToolContext;
	return { context, abort };
}

function runAsk(html: string, context: AgentToolContext) {
	const outcome: { result?: AskExecutionResult; rejection?: unknown } = {};
	void createAskTool()
		.execute("ask-timeout", { html }, undefined, undefined, context)
		.then(
			value => {
				outcome.result = value;
			},
			error => {
				outcome.rejection = error;
			},
		);
	return outcome;
}

describe("AskTool timeout", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	beforeEach(() => vi.useFakeTimers());

	it.each(["automatic", "reset", "queued"] as const)("submits the fallback from a %s countdown", async mode => {
		let controls: ExtensionUIDialogOptions | undefined;
		const { context, abort } = selectContext(
			(_title, _options, options) => {
				controls = options;
				if (mode === "reset") options?.onTimeoutStart?.();
				return Promise.withResolvers<string | undefined>().promise;
			},
			{ timeoutStartsOnPresentation: mode === "queued" },
		);
		const outcome = runAsk(DB_FORM, context);
		await drainMicrotasks();
		if (mode === "reset") {
			vi.advanceTimersByTime(9);
			controls?.onTimeoutReset?.();
			vi.advanceTimersByTime(9);
		} else if (mode === "queued") {
			vi.advanceTimersByTime(10);
		}
		await drainMicrotasks();
		expect(outcome.result).toBeUndefined();
		if (mode === "queued") controls?.onTimeoutStart?.();
		vi.advanceTimersByTime(mode === "reset" ? 1 : 10);
		await drainMicrotasks();
		expect(outcome.rejection).toBeUndefined();
		expect(outcome.result?.details).toMatchObject({
			answers: [{ name: "db", question: "Which database?", answer: "Postgres" }],
			timedOut: true,
		});
		expect(abort).not.toHaveBeenCalled();
	});

	it("keeps answered fields and defaults the rest when a later field times out", async () => {
		const select = vi.fn<AskSelect>(async (title, _options, dialogOptions) => {
			if (title === "Which database?") return "SQLite";
			dialogOptions?.onTimeoutStart?.();
			return Promise.withResolvers<string | undefined>().promise;
		});
		const { context, abort } = selectContext(select);
		const tail = `<p>Which auth?</p>
  <label><input type="radio" name="auth" value="jwt" checked> JWT</label>
  <label>Notes <textarea name="notes">none</textarea></label>`;
		const outcome = runAsk(DB_FORM.replace("</form>", `${tail}</form>`), context);

		await drainMicrotasks();
		await drainMicrotasks();
		vi.advanceTimersByTime(10);
		await drainMicrotasks();
		await drainMicrotasks();

		expect(outcome.rejection).toBeUndefined();
		expect(select).toHaveBeenCalledTimes(2);
		expect(outcome.result?.content[0]).toEqual({
			type: "text",
			text: `No answer before the timeout; submitted the form's current values:\n${JSON.stringify(
				{ db: "sqlite", auth: "jwt", notes: "none" },
				null,
				2,
			)}`,
		});
		expect(outcome.result?.details?.timedOut).toBe(true);
		expect(abort).not.toHaveBeenCalled();
	});

	it("notifies callers when the selector countdown starts and resets", () => {
		const onTimeoutStart = vi.fn();
		const onTimeoutReset = vi.fn();
		const selector = mountLayer(() =>
			HookSelector({
				title: "Pick one",
				options: ["SQLite", "Postgres"],
				onSelect: vi.fn(),
				onCancel: vi.fn(),
				timeout: 10,
				onTimeoutStart,
				onTimeoutReset,
			}),
		);

		selector.handleInput("j");

		expect(onTimeoutStart).toHaveBeenCalledTimes(1);
		expect(onTimeoutReset).toHaveBeenCalledTimes(1);
		selector.dispose();
	});
});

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
const openForms: LayerTerminal[] = [];

/** A real mounted HTML form whose application clock advances only when the test does. */
function richAskContext() {
	const clock = signal(0);
	const ready = Promise.withResolvers<void>();
	let layer: LayerTerminal | undefined;
	let model: HtmlFormModel | undefined;
	let options: ExtensionUIDialogOptions | undefined;
	const abort = vi.fn();
	const context = {
		hasUI: true,
		ui: {
			formDialog: (html: string, dialogOptions?: ExtensionUIDialogOptions) => {
				options = dialogOptions;
				const pending = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
				model = new HtmlFormModel(parseHtmlForm(html), {
					onSubmit: pending.resolve,
					onCancel: () => pending.resolve(undefined),
					onTimeout: result => pending.resolve({ ...result, timedOut: true }),
				});
				const mounted = model;
				layer = mountLayer(() =>
					HtmlFormDialog({
						model: mounted,
						now: clock,
						timeout: dialogOptions?.timeout,
						timeoutResetOnInput: dialogOptions?.timeoutResetOnInput,
					}),
				);
				openForms.push(layer);
				ready.resolve();
				return pending.promise;
			},
		},
		abort,
	} as unknown as AgentToolContext;
	return {
		context,
		abort,
		ready: ready.promise,
		options: () => options,
		model: () => {
			if (!model) throw new Error("Form is not open");
			return model;
		},
		press: (...keys: string[]) => {
			if (!layer) throw new Error("Form is not open");
			layer.press(...keys);
		},
		advance: (ms: number) => {
			clock.set(clock.peek() + ms);
			layer?.render();
		},
	};
}

describe("AskTool active-goal inactivity", () => {
	afterEach(() => {
		for (const form of openForms.splice(0)) form.dispose();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("uses one minute instead of the ordinary timeout and submits HTML recommendations", async () => {
		const rich = richAskContext();
		let result: AskExecutionResult | undefined;
		const html = DB_FORM.replace(
			"</form>",
			`<fieldset><legend>Which features?</legend>
<label><input type="checkbox" name="features" value="search" checked> Search</label>
<label><input type="checkbox" name="features" value="export"> Export</label></fieldset></form>`,
		);
		const pending = createAskTool({ getGoalModeState: () => activeGoal })
			.execute("goal-ask", { html }, undefined, undefined, rich.context)
			.then(value => {
				result = value;
			});
		await rich.ready;
		expect(rich.options()).toMatchObject({ timeout: 60_000, timeoutResetOnInput: true });
		rich.advance(59_999);
		await drainMicrotasks();
		expect(result).toBeUndefined();
		rich.advance(1);
		await pending;
		expect(result?.details).toMatchObject({
			answers: [
				{ name: "db", answer: "Postgres" },
				{ name: "features", answer: "Search" },
			],
			timedOut: true,
		});
		expect(rich.abort).not.toHaveBeenCalled();
	});

	it("restarts the goal countdown on input instead of timing out while the user is active", async () => {
		const rich = richAskContext();
		let result: AskExecutionResult | undefined;
		const pending = createAskTool({ getGoalModeState: () => activeGoal })
			.execute("goal-active", { html: DB_FORM }, undefined, undefined, rich.context)
			.then(value => {
				result = value;
			});
		await rich.ready;
		rich.advance(55_000);
		rich.press("tab");
		rich.advance(59_999);
		await drainMicrotasks();
		expect(result).toBeUndefined();
		rich.advance(1);
		await pending;
		expect(result?.details).toMatchObject({ answers: [{ name: "db", answer: "Postgres" }], timedOut: true });
	});

	it.each([
		{ name: "ordinary mode", goal: undefined, autoSelect: true, plan: false },
		{
			name: "paused goal",
			goal: { ...activeGoal, goal: { ...activeGoal.goal, status: "paused" as const } },
			autoSelect: true,
			plan: false,
		},
		{ name: "disabled goal", goal: { ...activeGoal, enabled: false }, autoSelect: true, plan: false },
		{ name: "disabled auto-selection", goal: activeGoal, autoSelect: false, plan: false },
		{ name: "plan mode", goal: activeGoal, autoSelect: true, plan: true },
	])("keeps $name waiting when ordinary timeout is disabled", async ({ goal, autoSelect, plan }) => {
		const rich = richAskContext();
		let result: AskExecutionResult | undefined;
		const pending = createAskTool({
			settings: Settings.isolated({
				"ask.timeout": 0,
				"ask.notify": "off",
				"speech.enabled": false,
				"goal.askAutoSelect": autoSelect,
			}),
			getGoalModeState: () => goal,
			getPlanModeState: () => ({ enabled: plan, planFilePath: "local://PLAN.md" }),
		})
			.execute("goal-manual", { html: DB_FORM }, undefined, undefined, rich.context)
			.then(value => {
				result = value;
			});
		await rich.ready;
		expect(rich.options()?.timeout).toBeUndefined();
		expect(rich.options()?.timeoutResetOnInput).toBeUndefined();
		rich.advance(60_000);
		await drainMicrotasks();
		expect(result).toBeUndefined();
		rich.model().submit();
		await pending;
		expect(result?.details?.answers[0]?.answer).toBe("Postgres");
		expect(result?.details?.timedOut).toBeUndefined();
	});

	it("honors a manual choice before the goal deadline without a late second submission", async () => {
		const rich = richAskContext();
		const pending = createAskTool({ getGoalModeState: () => activeGoal }).execute(
			"goal-answer",
			{ html: DB_FORM },
			undefined,
			undefined,
			rich.context,
		);
		await rich.ready;
		rich.advance(59_000);
		rich.press("up", "enter");
		rich.model().submit();
		const result = await pending;
		expect(result.details?.answers[0]?.answer).toBe("SQLite");
		expect(result.details?.timedOut).toBeUndefined();
		rich.advance(60_000);
		expect(rich.abort).not.toHaveBeenCalled();
	});

	it("gives fallback selectors the same goal-only inactivity reset contract", async () => {
		vi.useFakeTimers();
		let controls: ExtensionUIDialogOptions | undefined;
		const { context } = selectContext((_title, _options, options) => {
			controls = options;
			return Promise.withResolvers<string | undefined>().promise;
		});
		let result: AskExecutionResult | undefined;
		const pending = createAskTool({ getGoalModeState: () => activeGoal })
			.execute("goal-fallback", { html: DB_FORM }, undefined, undefined, context)
			.then(value => {
				result = value;
			});
		await drainMicrotasks();
		expect(controls?.timeoutResetOnInput).toBe(true);
		vi.advanceTimersByTime(59_000);
		controls?.onTimeoutReset?.();
		vi.advanceTimersByTime(59_999);
		await drainMicrotasks();
		expect(result).toBeUndefined();
		vi.advanceTimersByTime(1);
		await pending;
		expect(result?.details).toMatchObject({ answers: [{ name: "db", answer: "Postgres" }], timedOut: true });
	});
});
