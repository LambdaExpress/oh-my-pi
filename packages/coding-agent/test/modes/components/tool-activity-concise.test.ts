import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { ToolActivityMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { activityClock } from "../../../src/ui/overlays/pickers/agent-hub-model";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { nativeShell } from "../../helpers/native-shell";
import { useTruecolorTheme } from "../../helpers/tcodingagen30-composer";
import { assistantMessage } from "../../helpers/ucodingagen12";

const LIST_OUTPUT = "LIST-OUTPUT-MARKER";
const FILE_CONTENT = "FILE-CONTENT-MARKER";
const HEREDOC_BODY = "HEREDOC-BODY-MARKER";
const FAILURE = "exit code 2: TESTS-FAILED-MARKER";

const listCall: ToolCall = {
	type: "toolCall",
	id: "call-list",
	name: "bash",
	arguments: { command: `cat <<'EOF'\n${HEREDOC_BODY}\nEOF`, i: "Listing files: which changed?" },
};
const readCall: ToolCall = { type: "toolCall", id: "call-read", name: "read", arguments: { path: "src/a.ts" } };
const testCall: ToolCall = {
	type: "toolCall",
	id: "call-test",
	name: "bash",
	arguments: { command: "bun test", i: "Running tests" },
};

const assistant = (content: AssistantMessage["content"], timestamp = 1) =>
	assistantMessage(content, { model: "claude-sonnet", stopReason: "toolUse", timestamp });

function context(toolActivity: ToolActivityMode): InteractiveModeContext {
	const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
	contextDisplay(ctx).toolActivity.set(toolActivity);
	return ctx;
}

const text = (ctx: InteractiveModeContext) => renderTranscript(ctx).join("\n");
/** The transcript rows that mention `needle`. */
const rowsWith = (ctx: InteractiveModeContext, needle: string) =>
	renderTranscript(ctx).filter(row => row.includes(needle));
const glyph = (status: "running" | "success" | "error") => currentTheme().symbols.symbol(`status.${status}`);

function makeRule(name: string, content: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

function lateDiagnosticsMessage(
	files: Array<{ path: string; summary: string; errored?: boolean; messages: string[] }>,
	timestamp: number,
): AgentMessage {
	return {
		role: "custom",
		customType: LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
		content: "diagnostics",
		display: true,
		timestamp,
		details: { files },
	};
}

async function send(controller: EventController, event: unknown): Promise<void> {
	await controller.handleEvent(event as AgentSessionEvent);
}

async function start(controller: EventController, call: ToolCall): Promise<void> {
	await send(controller, {
		type: "tool_execution_start",
		toolCallId: call.id,
		toolName: call.name,
		args: call.arguments,
	});
}

/** A concise-mode context whose controller has streamed one assistant message calling `calls`. */
async function streamed(...calls: ToolCall[]) {
	const ctx = context("concise");
	const controller = new EventController(ctx);
	const message = assistant(calls);
	await send(controller, { type: "message_start", message: assistant([]) });
	await send(controller, {
		type: "message_update",
		message,
		assistantMessageEvent: {
			type: "toolcall_end",
			contentIndex: calls.length - 1,
			toolCall: calls.at(-1),
			partial: message,
		},
	});
	await send(controller, { type: "message_end", message });
	return { ctx, controller };
}

async function end(controller: EventController, call: ToolCall, output: string, isError = false): Promise<void> {
	await send(controller, {
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: { content: [{ type: "text", text: output }] },
		isError,
	});
}

// Glyphs follow the test terminal's emoji support, not the host terminal's.
useTruecolorTheme();

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
});

afterEach(() => {
	resetSettingsForTest();
});

describe("concise tool activity", () => {
	it("draws a live turn as one status row per call: running, done and failed, without arguments or output", async () => {
		const { ctx, controller } = await streamed(listCall, readCall, testCall);

		await start(controller, listCall);
		const running = rowsWith(ctx, "Listing files");
		expect(running).toHaveLength(1);
		expect(running[0]).toMatch(/^\d\d:\d\d:\d\d /);
		expect(running[0]).toContain(`${glyph("running")} bash Listing files`);
		expect(running[0]).toMatch(/ 0s$/);

		await end(controller, listCall, LIST_OUTPUT);
		await start(controller, readCall);
		await end(controller, readCall, FILE_CONTENT);
		await start(controller, testCall);
		await end(controller, testCall, `3 pass\n1 fail\n\n${FAILURE}\n`, true);

		expect(rowsWith(ctx, "Listing files")[0]).toContain(`${glyph("success")} bash Listing files`);
		expect(rowsWith(ctx, "src/a.ts")).toEqual([expect.stringContaining(`${glyph("success")} read src/a.ts`)]);
		// The failure stays readable on its row: the error glyph and the last line it reported.
		expect(rowsWith(ctx, "Running tests")).toEqual([
			expect.stringContaining(`${glyph("error")} bash Running tests — ${FAILURE}`),
		]);
		const settled = text(ctx);
		for (const hidden of [LIST_OUTPUT, FILE_CONTENT, HEREDOC_BODY, "bun test", "3 pass"])
			expect(settled).not.toContain(hidden);
	});

	it("opens every call's full card with Ctrl+O and folds back to rows", async () => {
		const { ctx, controller } = await streamed(listCall);
		await start(controller, listCall);
		await end(controller, listCall, LIST_OUTPUT);
		expect(text(ctx)).not.toContain(LIST_OUTPUT);

		ctx.toolOutputExpanded = true;
		expect(text(ctx)).toContain(LIST_OUTPUT);
		expect(text(ctx)).toContain(HEREDOC_BODY);

		ctx.toolOutputExpanded = false;
		expect(text(ctx)).not.toContain(LIST_OUTPUT);
		expect(rowsWith(ctx, "Listing files")).toHaveLength(1);
	});

	it("draws a rebuilt transcript by the current mode, clocked by the recorded call times", async () => {
		const at = Date.UTC(2026, 10, 3, 14, 2, 11);
		const result = (call: ToolCall, output: string, timestamp: number): AgentMessage => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp,
		});
		const messages: AgentMessage[] = [
			assistant([listCall], at),
			result(listCall, LIST_OUTPUT, at + 5),
			assistant([readCall], at + 60_000),
			result(readCall, FILE_CONTENT, at + 60_005),
		];
		const render = (mode: ToolActivityMode) => {
			const ctx = context(mode);
			new UiHelpers(ctx).renderSessionContext({
				messages,
				thinkingLevel: "off",
				serviceTier: undefined,
				models: {},
				injectedTtsrRules: [],
				mode: "none",
			});
			return ctx;
		};

		const concise = render("concise");
		expect(rowsWith(concise, "Listing files")).toEqual([
			`${activityClock(at)} ${glyph("success")} bash Listing files`,
		]);
		expect(rowsWith(concise, "src/a.ts")).toEqual([
			`${activityClock(at + 60_005)} ${glyph("success")} read src/a.ts`,
		]);
		expect(text(concise)).not.toContain(LIST_OUTPUT);

		// Detailed draws the full cards, as before the mode existed.
		const detailed = text(render("detailed"));
		expect(detailed).toContain(LIST_OUTPUT);
		expect(detailed).toContain(HEREDOC_BODY);
		expect(detailed).not.toContain(activityClock(at));

		// Switching modes redraws the same blocks.
		contextDisplay(concise).toolActivity.set("detailed");
		expect(text(concise)).toContain(LIST_OUTPUT);
		contextDisplay(concise).toolActivity.set("hidden");
		expect(text(concise)).not.toContain("Listing files");
	});

	it("sends Tern a folded inline row that unfolds into the full card", async () => {
		const { ctx, controller } = await streamed(testCall);
		await using ui = await nativeShell(ctx.shell);
		await start(controller, testCall);
		expect(ui.node("tool").p).toMatchObject({ status: "running", frame: "inline", collapsed: true });

		await end(controller, testCall, FAILURE, true);
		const row = ui.node("tool");
		// One row: the summary with the failure, no command and no body.
		expect(row.p).toMatchObject({
			status: "error",
			frame: "inline",
			collapsed: true,
			preview: "none",
			target: `Running tests — ${FAILURE}`,
		});
		expect(row.p.command).toBeUndefined();
		expect(row.c).toHaveLength(0);

		ui.send({ ev: "toggle", sf: ui.sf, id: row.id, collapsed: false });
		// The bash card itself: its command and output body, open.
		const card = ui.node("tool");
		expect(card.p).toMatchObject({ status: "error", command: "bun test", collapsed: false, preview: "children" });
		expect(JSON.stringify(ui.tree(card.id))).toContain("TESTS-FAILED-MARKER");

		ui.send({ ev: "toggle", sf: ui.sf, id: card.id, collapsed: true });
		expect(ui.node("tool").p).toMatchObject({ collapsed: true, preview: "none" });
	});

	it("draws TTSR notices and late LSP diagnostics as packed concise rows that expand on Ctrl+O", async () => {
		const diagAt = Date.UTC(2026, 10, 3, 13, 0, 15);
		const warnAt = Date.UTC(2026, 10, 3, 13, 0, 20);
		const { ctx, controller } = await streamed(listCall);
		await start(controller, listCall);
		await end(controller, listCall, LIST_OUTPUT);

		ctx.presentMessage(
			lateDiagnosticsMessage(
				[
					{
						path: "src/a.ts",
						summary: "2 error(s)",
						errored: true,
						messages: ["src/a.ts:1:1 error LATE-ERROR-LINE-1", "src/a.ts:2:1 error LATE-ERROR-LINE-2"],
					},
					{ path: "src/b.ts", summary: "1 warning(s)", messages: ["src/b.ts:3:1 warning LATE-WARN-LINE"] },
				],
				diagAt,
			),
		);
		ctx.presentMessage(
			lateDiagnosticsMessage(
				[{ path: "src/c.ts", summary: "1 warning(s)", messages: ["src/c.ts:4:1 warning WARN-ONLY-LINE"] }],
				warnAt,
			),
		);
		await send(controller, {
			type: "ttsr_triggered",
			rules: [makeRule("ts-no-inline-cast", "First line of rule\nSECOND-LINE-MARKER\nTHIRD-LINE-MARKER")],
		});

		const rows = renderTranscript(ctx, 140);
		const listIdx = rows.findIndex(row => row.includes("bash Listing files"));
		expect(listIdx).toBeGreaterThanOrEqual(0);
		expect(rows[listIdx + 1]).toBe(
			`${activityClock(diagAt)} ${glyph("error")} diagnostics 2 files · 2 error(s), 1 warning(s)`,
		);
		expect(rows[listIdx + 2]).toBe(`${activityClock(warnAt)} ! diagnostics 1 files · 1 warning(s)`);
		expect(rows[listIdx + 3]).toMatch(/^\d\d:\d\d:\d\d ! ttsr ts-no-inline-cast — First line of rule/);
		const conciseText = rows.join("\n");
		expect(conciseText).not.toContain("LATE-ERROR-LINE-1");
		expect(conciseText).not.toContain("WARN-ONLY-LINE");
		expect(conciseText).not.toContain("Injecting rule:");

		// Consecutive TTSR triggers merge in place on the concise row.
		await send(controller, {
			type: "ttsr_triggered",
			rules: [makeRule("ts-no-tiny-fn", "Inline tiny wrappers.")],
		});
		expect(rowsWith(ctx, "ttsr")).toEqual([
			expect.stringContaining("! ttsr 2 rules · ts-no-inline-cast, ts-no-tiny-fn"),
		]);

		// Ctrl+O opens full notices and diagnostic trees; toggling back returns to concise rows.
		ctx.toolOutputExpanded = true;
		const expanded = text(ctx);
		expect(expanded).toContain("LATE-ERROR-LINE-1");
		expect(expanded).toContain("WARN-ONLY-LINE");
		expect(expanded).toContain("Injecting 2 rules:");

		ctx.toolOutputExpanded = false;
		expect(text(ctx)).not.toContain("LATE-ERROR-LINE-1");
		expect(rowsWith(ctx, "diagnostics")).toHaveLength(2);
		expect(rowsWith(ctx, "ttsr")).toHaveLength(1);

		// foldToolRows keeps priority over concise when both are active.
		ctx.foldToolRows = true;
		expect(rowsWith(ctx, "Late diagnostics:")).toHaveLength(2);
		expect(rowsWith(ctx, "TTSR:")).toHaveLength(1);
		ctx.foldToolRows = false;

		// Mode switches redraw the same blocks reactively.
		contextDisplay(ctx).toolActivity.set("detailed");
		expect(text(ctx)).toContain("LATE-ERROR-LINE-1");
		expect(text(ctx)).toContain("Injecting 2 rules:");
		contextDisplay(ctx).toolActivity.set("hidden");
		expect(text(ctx)).not.toContain("diagnostics");
		expect(text(ctx)).not.toContain("ts-no-inline-cast");
	});

	it("sends Tern a collapsible concise row for late diagnostics that unfolds into the full card", async () => {
		const ctx = context("concise");
		await using ui = await nativeShell(ctx.shell);

		const diagAt = Date.UTC(2026, 10, 3, 14, 5, 0);
		ctx.presentMessage(
			lateDiagnosticsMessage(
				[
					{
						path: "src/a.ts",
						summary: "1 error",
						errored: true,
						messages: ["src/a.ts:1:1 error NATIVE-DIAG-MARKER"],
					},
				],
				diagAt,
			),
		);
		const diagRow = ui.node("tool");
		expect(diagRow.p).toMatchObject({
			name: "diagnostics",
			status: "error",
			frame: "inline",
			collapsed: true,
			preview: "none",
			target: "1 files · 1 error",
		});
		ui.send({ ev: "toggle", sf: ui.sf, id: diagRow.id, collapsed: false });
		const diagCard = ui.node("card");
		expect(diagCard.p).toMatchObject({ role: "omp.diagnostics.late", collapsed: false });
		expect(JSON.stringify(ui.tree(diagCard.id))).toContain("NATIVE-DIAG-MARKER");
		ui.send({ ev: "toggle", sf: ui.sf, id: diagCard.id, collapsed: true });
		expect(ui.node("tool").p).toMatchObject({ name: "diagnostics", collapsed: true, preview: "none" });
	});

	it("sends Tern a collapsible concise row for TTSR that unfolds into the full notice", async () => {
		const ctx = context("concise");
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);

		await send(controller, {
			type: "ttsr_triggered",
			rules: [makeRule("ts-no-inline-cast", "NATIVE-TTSR-BODY")],
		});
		const ttsrRow = ui.node("tool");
		expect(ttsrRow.p).toMatchObject({
			name: "ttsr",
			status: "done",
			tone: "warning",
			frame: "inline",
			collapsed: true,
			preview: "none",
			target: "ts-no-inline-cast — NATIVE-TTSR-BODY",
		});
		ui.send({ ev: "toggle", sf: ui.sf, id: ttsrRow.id, collapsed: false });
		const ttsrSection = ui.node("section");
		expect(ttsrSection.p).toMatchObject({ role: "omp.notice.ttsr", collapsed: false });
		expect(JSON.stringify(ui.tree(ttsrSection.id))).toContain("NATIVE-TTSR-BODY");
		ui.send({ ev: "toggle", sf: ui.sf, id: ttsrSection.id, collapsed: true });
		expect(ui.node("tool").p).toMatchObject({
			name: "ttsr",
			collapsed: true,
			preview: "none",
		});
	});
});
