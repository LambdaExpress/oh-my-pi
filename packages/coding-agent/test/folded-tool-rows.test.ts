import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_BROWSER_ACTIVITY_OP } from "../src/eval/preludes";
import "../src/ui/tools";
import "../src/ui/styles/tools";
import "../src/ui/styles/transcript/read-group";
import { printRows } from "../src/ui/print-rows";
import { FoldedActivity } from "../src/ui/transcript/messages/notices";
import { ReadGroup, ReadGroupBlock } from "../src/ui/transcript/read-group";
import { ToolBlock, ToolCall, type ToolCallResult } from "../src/ui/transcript/tool-block";
import type { SingleResult, TaskToolDetails } from "../src/task/task-details";
import { setLocale } from "../src/i18n";
import { createRoot, jsx } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";

const originalTheme = currentTheme();
const created: ToolCall[] = [];
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	setCurrentTheme(loadThemeSync("dark"));
});
afterEach(() => {
	for (const call of created.splice(0)) call.dispose();
	setCurrentTheme(originalTheme);
	resetSettingsForTest();
});

/** A call driven through the same model and ToolBlock as the real transcript. */
function toolCard(name: string, args: unknown, label?: string): ToolCall {
	const call = new ToolCall({ id: `call-${created.length}`, name, args, label, shellVisualization: false });
	created.push(call);
	return call;
}

function rows(call: ToolCall, width = 200): string[] {
	return printRows(() => ToolBlock({ call }), width)
		.map(Bun.stripANSI)
		.filter(row => row.trim() !== "");
}

function settle(call: ToolCall, details?: unknown): ToolCall {
	call.setArgsComplete();
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "ok" }], details }, false);
	return call;
}

describe("folded tool rows", () => {
	it("folds an Eval call to its title and restores the unchanged code cell", () => {
		const call = toolCard(
			"eval",
			{ language: "js", title: "Inspect production flow", code: "console.log(1)" },
			"Eval",
		);
		expect(rows(call).join("\n")).toContain("console.log(1)");
		call.setRowsFolded(true);
		expect(rows(call)).toHaveLength(1);
		expect(rows(call)[0]).toContain("Eval: Inspect production flow");
		expect(rows(call).join("\n")).not.toContain("console.log(1)");
		call.setExpanded(true);
		expect(rows(call).join("\n")).toContain("console.log(1)");
		call.setExpanded(false);
		call.setRowsFolded(false);
		expect(rows(call).join("\n")).toContain("console.log(1)");
	});

	it("folds a flat Task and restores its full brief", () => {
		const call = toolCard(
			"task",
			{ agent: "reviewer", name: "AuthProbe", task: "# Target\nReview session-cookie validation." },
			"Task",
		);
		call.setRowsFolded(true);
		expect(rows(call)).toHaveLength(1);
		expect(rows(call)[0]).not.toContain("Review session-cookie validation.");
		expect(rows(call)[0]).not.toContain("# Target");
		settle(call);
		expect(rows(call)).toHaveLength(1);
		call.setExpanded(true);
		expect(rows(call).join("\n")).toContain("Review session-cookie validation.");
		expect(call.facts.args()).toMatchObject({
			name: "AuthProbe",
			task: "# Target\nReview session-cookie validation.",
		});
	});

	it("keeps streamed Task assignments through folded partial and final results", () => {
		const call = toolCard("task", { context: "# Goal" }, "Task");
		call.setRowsFolded(true);
		call.updateArgs({ tasks: [{ name: "First", task: "# Target\nShow note counts" }] });
		expect(rows(call)).toHaveLength(1);
		const assignments = [
			{ name: "First", task: "Show note counts" },
			{ name: "Second", task: "Keep SSH errors on one line" },
		];
		call.updateArgs({
			context: "# Goal\nFix Advisor and SSH transcript folding",
			tasks: assignments,
		});
		for (const width of [110, 32]) {
			const folded = rows(call, width);
			expect(folded).toHaveLength(1);
			expect(Bun.stringWidth(folded[0]!)).toBeLessThanOrEqual(width);
		}
		expect(rows(call)[0]).not.toContain("# Goal");
		call.updateResult({ content: [{ type: "text", text: "background tasks running" }] }, true);
		expect(rows(call)).toHaveLength(1);
		const results: SingleResult[] = assignments.map((assignment, index) => ({
			index,
			id: assignment.name,
			agent: "task",
			agentSource: "bundled",
			task: assignment.task,
			exitCode: 0,
			output: `Finished ${assignment.name}`,
			stderr: "",
			truncated: false,
			durationMs: 100,
			tokens: 0,
			requests: 1,
		}));
		settle(call, { projectAgentsDir: null, results, totalDurationMs: 100 } satisfies TaskToolDetails);
		expect(rows(call)).toHaveLength(1);
		call.setExpanded(true);
		const expanded = rows(call).join("\n");
		for (const brief of ["Fix Advisor and SSH transcript folding", "Show note counts", "Keep SSH errors on one line"])
			expect(expanded).toContain(brief);
		for (const result of results) expect(expanded).toContain(result.output);
	});

	it("keeps pending, running, success and failure distinct on native folded nodes", async () => {
		const call = toolCard("bash", { command: "sleep 5" }, "Bash");
		call.setRowsFolded(true);
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => ToolBlock({ call }));
		expect(ui.node("tool").p).toMatchObject({ status: "pending", frame: "inline", preview: "none" });
		call.setArgsComplete();
		call.setExecutionStarted();
		expect(ui.node("tool").p.status).toBe("running");
		settle(call);
		expect(ui.node("tool").p.status).toBe("done");
		call.updateResult({ content: [{ type: "text", text: "boom" }], isError: true }, false);
		expect(ui.node("tool").p.status).toBe("error");
	});

	it("keeps edit targets accented and addition/deletion counts in their semantic colors", () => {
		const target = path.join(os.homedir(), "project", "README.md");
		const call = toolCard("edit", { file_path: target }, "Edit");
		call.updateResult(
			{
				content: [{ type: "text", text: "Updated" }],
				details: { diff: "@@ -1,2 +1,4 @@\n-old\n+new\n+more\n+most" },
			},
			false,
		);
		call.setRowsFolded(true);
		const raw = printRows(() => ToolBlock({ call }), 200).join("\n");
		expect(Bun.stripANSI(raw)).toContain("~/project/README.md");
		expect(raw).toContain(currentTheme().fg("accent", "~/project/README.md"));
		expect(raw).toContain(currentTheme().style("ins", "+3"));
		expect(raw).toContain(currentTheme().style("del", "−1"));
	});

	it("shows Write line counts and keeps file targets distinct from search patterns", () => {
		const written = settle(toolCard("write", { file_path: "src/app.ts", content: "a\nb\nc" }, "Write"));
		written.setRowsFolded(true);
		const raw = printRows(() => ToolBlock({ call: written }), 200).join("\n");
		expect(Bun.stripANSI(raw)).toContain("src/app.ts");
		expect(Bun.stripANSI(raw)).toMatch(/\b3\b/);
		expect(raw).toContain(currentTheme().fg("accent", "src/app.ts"));
		const grep = settle(toolCard("grep", { pattern: "useState" }, "Grep"));
		grep.setRowsFolded(true);
		expect(printRows(() => ToolBlock({ call: grep }), 200).join("\n")).toContain(
			currentTheme().fg("muted", "useState"),
		);
		const glob = settle(toolCard("glob", { path: "src/**/*.ts" }, "Glob"));
		glob.setRowsFolded(true);
		expect(rows(glob)).toHaveLength(1);
		expect(rows(glob)[0]).toContain("src/**/*.ts");
	});

	it("bounds a long Grep summary and retains the full scope and pattern for disclosure", () => {
		const scope = "MeowFT/Assets/AnimatorController/VRCFury FX.controller";
		const pattern = "^--- !u!1101 &(1101517377532936435|1101578880696632637|1101102543447223915)$";
		const call = toolCard("grep", { path: scope }, "Grep");
		call.setRowsFolded(true);
		call.updateArgs({ pattern, path: scope });
		call.setArgsComplete();
		for (const final of [false, true]) {
			if (final) settle(call);
			const folded = rows(call, 100);
			expect(folded).toHaveLength(1);
			expect(Bun.stringWidth(folded[0]!)).toBeLessThanOrEqual(100);
			call.setExpanded(true);
			const disclosed = rows(call).join("\n");
			expect(disclosed).toContain(scope);
			expect(disclosed).toContain(pattern);
			call.setExpanded(false);
		}
	});

	it.each([
		["grep", { pattern: "UploadAvatar\u0007\u001b[2J\t\nBuildBundle", path: ["src/app.ts", "test/app.ts"] }],
		["glob", { path: ["UploadAvatar\u0007\u001b[2J\t\n*.cs", "test/**/*.cs"] }],
		["custom_run", { command: "printf 'x'\u0007\u001b[2J\r\nsecond" }],
	])("sanitizes model-authored %s arguments into one width-bounded row", (name, args) => {
		const call = settle(toolCard(name as string, args));
		call.setRowsFolded(true);
		const raw = printRows(() => ToolBlock({ call }), 48);
		expect(raw).toHaveLength(1);
		expect(raw[0]).not.toMatch(/[\u0007\r\n\t]|\u001b\[2J/);
		expect(Bun.stringWidth(Bun.stripANSI(raw[0]!))).toBeLessThanOrEqual(48);
	});

	it("folds custom and MCP calls through their real naming metadata", () => {
		const custom = settle(toolCard("custom_scan", { path: path.join(os.homedir(), "notes.txt") }));
		custom.setRowsFolded(true);
		expect(rows(custom)).toHaveLength(1);
		expect(rows(custom)[0]).toContain("custom_scan:");
		custom.setExpanded(true);
		expect(rows(custom).join("\n")).toContain("notes.txt");
		const mcp = settle(toolCard("mcp__atlassian_search", { query: "CEN21-7022" }, "atlassian/search"));
		mcp.setRowsFolded(true);
		expect(rows(mcp)).toHaveLength(1);
		expect(rows(mcp)[0]).toContain("atlassian/search");
		expect(rows(mcp)[0]).toContain("CEN21-7022");
	});

	it("folds outgoing IRC recipients and discloses the retained streamed message", () => {
		const args = { path: "agent://ReviewPeer", content: "Confirm the constraints" };
		const call = toolCard("write", args, "Write");
		call.setRowsFolded(true);
		expect(rows(call)[0]).toContain("ReviewPeer");
		call.setArgsComplete();
		call.setExpanded(true);
		expect(rows(call).join("\n")).toContain("Confirm the constraints");
		call.updateArgs({ ...args, content: "Confirm the constraints and check the renderer." });
		settle(call);
		expect(rows(call).join("\n")).toContain("Confirm the constraints and check the renderer.");
		call.setExpanded(false);
		call.updateArgs({ path: "agent://all", content: `Review the search\u0007\u001b[2J\t\nscope ${"界".repeat(80)}` });
		const raw = printRows(() => ToolBlock({ call }), 60);
		expect(raw).toHaveLength(1);
		expect(raw[0]).not.toMatch(/[\u0007\r\n\t]|\u001b\[2J/);
		expect(Bun.stringWidth(Bun.stripANSI(raw[0]!))).toBeLessThanOrEqual(60);
	});

	it("keeps an interrupted tool neutral while a genuine failure carries an error cue", () => {
		const interrupted = toolCard("bash", { command: "sleep 10" }, "Bash");
		interrupted.updateResult(
			{
				content: [{ type: "text", text: "aborted" }],
				isError: true,
				details: { source: "interrupt_skipped", __synthetic: true },
			},
			false,
		);
		interrupted.setRowsFolded(true);
		const failed = toolCard("bash", { command: "exit 1" }, "Bash");
		failed.updateResult({ content: [{ type: "text", text: "boom" }], isError: true }, false);
		failed.setRowsFolded(true);
		const error = currentTheme().symbols.symbol("status.error");
		expect(rows(interrupted)[0]).not.toContain(error);
		expect(rows(failed)[0]).toContain(error);
	});

	it.each(["error", "abort", "background"] as const)(
		"keeps the Browser label after %s and on history replay without exposing the marker",
		state => {
			const args = { language: "js", title: "Inspect the login page", code: "await browser.tabs.list()" };
			const call = toolCard("eval", args, "Eval");
			call.setRowsFolded(true);
			const details = {
				hasBrowserActivity: true,
				cells: [
					{
						index: 0,
						language: "js",
						code: args.code,
						title: args.title,
						output: "Browser output",
						status: "running",
						statusEvents: [{ op: EVAL_BROWSER_ACTIVITY_OP }],
					},
				],
			};
			call.updateResult({ content: [{ type: "text", text: "Browser output" }], details }, true);
			const final: ToolCallResult = {
				content: [{ type: "text", text: state === "error" ? "Page failed" : "Browser output" }],
				isError: state === "error",
				details: {
					...details,
					cells: [{ ...details.cells[0], status: state === "error" ? "error" : "complete" }],
					...(state === "background" ? { async: { state: "running", jobId: "browser-job", type: "eval" } } : {}),
				},
			};
			call.updateResult(final, state === "background");
			if (state === "abort") call.seal();
			expect(rows(call)[0]).toContain("Browser:");
			call.setExpanded(true);
			expect(rows(call).join("\n")).not.toContain(EVAL_BROWSER_ACTIVITY_OP);
			const replayed = toolCard("eval", args, "Eval");
			replayed.updateResult(structuredClone(final), state === "background");
			replayed.setRowsFolded(true);
			expect(rows(replayed)[0]).toContain("Browser:");
			replayed.setExpanded(true);
			expect(rows(replayed).join("\n")).not.toContain(EVAL_BROWSER_ACTIVITY_OP);
		},
	);

	it("retains Browser classification when an aborted replacement has no new details", () => {
		const call = toolCard("eval", { language: "js", title: "Read page", code: "await browser.tabs.list()" }, "Eval");
		call.setRowsFolded(true);
		call.updateResult({ content: [], details: { hasBrowserActivity: true } }, true);
		call.updateResult({ content: [{ type: "text", text: "aborted" }] }, false);
		call.seal();
		expect(rows(call)[0]).toContain("Browser:");
		const ordinary = settle(
			toolCard("eval", { language: "js", title: "Mention browser", code: 'console.log("browser")' }, "Eval"),
		);
		ordinary.setRowsFolded(true);
		expect(rows(ordinary)[0]).toContain("Eval:");
		expect(rows(ordinary)[0]).not.toContain("Browser:");
	});

	it.each([
		["read", { path: "src/translated-target.ts" }, "Read", true],
		["edit", { path: "src/translated-target.ts" }, "Edit", true],
		["write", { path: "src/translated-target.ts", content: "ok" }, "Write", true],
		["todo", { op: "done", task: "Ship" }, "Todo", true],
		["bash", { command: "bun test" }, "Bash", false],
		[
			"ssh_transfer",
			{ op: "upload", host: "build-host", local_path: "local.ts", remote_path: "/tmp/remote.ts" },
			"SSH Transfer",
			true,
		],
	] as const)("keeps %s labels English in a Chinese interface", (name, args, label, showsLabelExpanded) => {
		setLocale("zh-CN");
		try {
			const call = settle(toolCard(name, args, label));
			call.setRowsFolded(true);
			expect(rows(call)).toHaveLength(1);
			expect(rows(call)[0]).toContain(`${label}:`);
			call.setExpanded(true);
			if (showsLabelExpanded) expect(rows(call).join("\n")).toContain(label);
		} finally {
			setLocale(null);
		}
	});

	it("keeps FoldedActivity notice labels English in a Chinese interface", () => {
		setLocale("zh-CN");
		try {
			for (const label of ["Inject", "Reminder", "Late diagnostics"] as const) {
				const rendered = printRows(() => FoldedActivity({ label, detail: "sample" }), 80)
					.map(Bun.stripANSI)
					.join("\n");
				expect(rendered).toContain(`${label}:`);
			}
		} finally {
			setLocale(null);
		}
	});

	it.each(["call", "cell"] as const)(
		"classifies old %s browser events on failed history replay without a new marker",
		placement => {
			const args = { language: "js", title: "Replay browser history", code: "await browser.tabs.list()" };
			const event = { op: "browser", action: "navigate", url: "https://example.com/history" };
			const details =
				placement === "call"
					? { statusEvents: [event] }
					: {
							cells: [
								{
									index: 0,
									language: "js",
									code: args.code,
									output: "failed navigation",
									status: "error",
									statusEvents: [event],
								},
							],
						};
			const call = toolCard("eval", args, "Eval");
			call.updateResult(
				structuredClone({ content: [{ type: "text", text: "failed navigation" }], details, isError: true }),
				false,
			);
			call.setRowsFolded(true);
			expect(rows(call)).toHaveLength(1);
			expect(rows(call)[0]).toContain("Browser:");
			call.setExpanded(true);
			expect(rows(call).join("\n")).toContain("failed navigation");
			expect(rows(call).join("\n")).not.toContain(EVAL_BROWSER_ACTIVITY_OP);
			expect(call.facts.result()?.details).toEqual(details);
		},
	);

	it("keeps a grouped Read writing until every call finishes, then expands normally", () => {
		createRoot(dispose => {
			try {
				const group = new ReadGroup();
				group.updateArgs({ path: "src/alpha.ts" }, "first");
				group.updateArgs({ path: "src/beta.ts" }, "second");
				group.setRowsFolded(true);
				const paint = () =>
					printRows(() => ReadGroupBlock({ group })(), 120)
						.map(Bun.stripANSI)
						.filter(row => row.trim());
				expect(paint()).toHaveLength(1);
				expect(paint()[0]).toContain("src/alpha.ts");
				expect(paint()[0]).toContain("src/beta.ts");
				group.updateResult({ content: [{ type: "text", text: "alpha" }] }, true, "first");
				expect(group.status(group.entries())).toBe("running");
				group.updateResult({ content: [{ type: "text", text: "alpha" }] }, false, "first");
				expect(group.status(group.entries())).toBe("running");
				expect(group.sealed()).toBe(false);
				group.updateResult({ content: [{ type: "text", text: "beta" }] }, false, "second");
				expect(group.status(group.entries())).toBe("done");
				group.seal();
				expect(paint()).toHaveLength(1);
				group.setExpanded(true);
				expect(paint().length).toBeGreaterThan(1);
			} finally {
				dispose();
			}
		});
	});

	it("folds late-mounted calls and removes only the gap between adjacent folded tools", async () => {
		const ctx = createInteractiveModeContext({ foldToolRows: true });
		try {
			for (const [id, name, args] of [
				["early", "bash", { command: "bun test" }],
				["late", "read", { path: "src/app.ts" }],
			] as const) {
				const pending = ctx.presentToolCall({ id, name, args, tool: undefined, cwd: process.cwd() });
				pending.updateResult({ content: [{ type: "text", text: "ok" }] }, false, id);
			}
			ctx.present(() => jsx("text", { text: "assistant reply" }));
			const output = renderTranscript(ctx, 80);
			const first = output.findIndex(row => /Bash: bun test/i.test(row));
			expect(first).toBeGreaterThanOrEqual(0);
			expect(output[first + 1]).toContain("Read: src/app.ts");
			expect(output[first + 2]).toBe("");
			expect(output[first + 3]).toContain("assistant reply");
			ctx.foldToolRows = false;
			expect(renderTranscript(ctx, 80).join("\n")).toContain("bun test");
		} finally {
			ctx.shell.transcript.clear();
			ctx.shell.overlays.closeAll();
			ctx.shell.surface.dispose();
			await ctx.sessionManager.close();
		}
	});
});
