import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => {
	setCurrentTheme(restoreTheme);
	resetSettingsForTest();
});
const contexts: InteractiveModeContext[] = [];
const controllers: EventController[] = [];
afterEach(() => {
	for (const controller of controllers.splice(0)) controller.dispose();
	for (const ctx of contexts.splice(0)) ctx.shell.transcript.clear();
});

beforeAll(async () => {
	await Settings.init({ inMemory: true });
});

const rule: Rule = {
	name: "ts-no-tiny-functions",
	path: "/rules/ts-no-tiny-functions.md",
	content: "Inline tiny wrappers.",
	_source: {
		provider: "test",
		providerName: "Test",
		path: "/rules/ts-no-tiny-functions.md",
		level: "project",
	},
};

describe("tool activity visibility", () => {
	it("hides TTSR notices and todo reminders with tool activity, including ones added while hidden", async () => {
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		contexts.push(ctx);
		controllers.push(controller);
		await controller.handleEvent({ type: "ttsr_triggered", rules: [rule] } as AgentSessionEvent);
		const visible = renderTranscript(ctx).join("\n");
		expect(visible).toContain("ts-no-tiny-functions");

		ctx.toolActivity = "hidden";
		expect(renderTranscript(ctx).join("\n")).not.toContain("ts-no-tiny-functions");
		await controller.handleEvent({
			type: "todo_reminder",
			todos: [{ content: "finish the task", status: "in_progress" }],
			attempt: 1,
			maxAttempts: 3,
		} as AgentSessionEvent);
		expect(renderTranscript(ctx).join("\n")).not.toContain("finish the task");

		ctx.toolActivity = "detailed";
		const restored = renderTranscript(ctx).join("\n");
		expect(restored).toContain("ts-no-tiny-functions");
		expect(restored).toContain("finish the task");
	});

	it("folds Inject, skills, TTSR, todo reminders and late LSP notices through the real transcript flags", async () => {
		const ctx = createInteractiveModeContext({ foldToolRows: true });
		const controller = new EventController(ctx);
		contexts.push(ctx);
		controllers.push(controller);
		ctx.flushDeferredInjectNotice();
		ctx.presentInjectNotice([{ kind: "context-file", label: "AGENTS.md", preview: "POLICY_PREVIEW_BODY" }]);
		ctx.presentMessage({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "SKILL_MODEL_PROMPT_BODY",
			display: true,
			attribution: "user",
			details: {
				name: "review",
				path: "/skills/review/SKILL.md",
				args: "inspect auth",
				prompt: "/skill:review inspect auth",
				lineCount: 1,
			},
			timestamp: 2,
		});
		await controller.handleEvent({ type: "ttsr_triggered", rules: [rule] } as AgentSessionEvent);
		await controller.handleEvent({
			type: "todo_reminder",
			todos: [
				{ content: "finish the task", status: "in_progress" },
				{ content: "NEXT_TODO_BODY", status: "pending" },
			],
			attempt: 1,
			maxAttempts: 3,
		} as AgentSessionEvent);
		ctx.presentMessage({
			role: "custom",
			customType: LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
			content: "diagnostics",
			display: true,
			timestamp: 3,
			details: {
				files: [
					{
						path: "src/a.ts",
						summary: "1 error",
						errored: true,
						messages: ["src/a.ts:1:1 error TYPE_ERROR_BODY"],
					},
					{ path: "src/b.ts", summary: "1 warning", messages: ["src/b.ts:2:1 warning WARNING_BODY"] },
				],
			},
		});

		for (const width of [120, 48]) {
			const rows = renderTranscript(ctx, width);
			for (const label of ["Inject: AGENTS.md", "Inject: review", "TTSR:", "Reminder:", "Late diagnostics:"])
				expect(rows.filter(row => row.includes(label))).toHaveLength(1);
			for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
			for (const hidden of ["POLICY_PREVIEW_BODY", "SKILL_MODEL_PROMPT_BODY", "NEXT_TODO_BODY", "TYPE_ERROR_BODY"])
				expect(rows.join("\n")).not.toContain(hidden);
		}
		expect(ctx.viewSession.messages).toEqual([]);
		ctx.toolOutputExpanded = true;
		const expanded = renderTranscript(ctx).join("\n");
		for (const body of [
			"POLICY_PREVIEW_BODY",
			"SKILL_MODEL_PROMPT_BODY",
			"NEXT_TODO_BODY",
			"TYPE_ERROR_BODY",
			"WARNING_BODY",
		])
			expect(expanded).toContain(body);
		ctx.toolActivity = "hidden";
		const hidden = renderTranscript(ctx).join("\n");
		for (const body of ["AGENTS.md", "ts-no-tiny-functions", "NEXT_TODO_BODY", "TYPE_ERROR_BODY"])
			expect(hidden).not.toContain(body);
		ctx.toolOutputExpanded = false;
		ctx.toolActivity = "detailed";
		expect(renderTranscript(ctx).filter(row => row.includes("Late diagnostics:"))).toHaveLength(1);
	});
});
