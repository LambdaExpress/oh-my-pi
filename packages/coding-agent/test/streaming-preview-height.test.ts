import { describe, expect, test } from "bun:test";
import { editDiffString } from "@oh-my-pi/pi-natives";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import "../src/ui/styles/tools";
import { printRows } from "../src/ui/print-rows";
import { PREVIEW_WINDOW_ROWS } from "../src/ui/styles/tools/frame";
import { editToolPresenter } from "../src/ui/tools/edit";
import { bashPresenter } from "../src/ui/tools/bash";
import { evalPresenter } from "../src/ui/tools/eval";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { interactiveFixture } from "./helpers/ucodingagen25";

const rows = (call: ToolCall, width = 100) =>
	printRows(() => ToolBlock({ call }), width).map(row => Bun.stripANSI(row).trimEnd());

describe("streamed edit preview's full fixed tail window", () => {
	test("keeps real diff rows at a stable height rather than padding an oscillating alignment", () => {
		const duplicate = Array.from({ length: 24 }, () => "\tstep();").join("\n");
		const old = `function gen() {\n${duplicate}\n\treturn out;\n}`;
		const replacement = [
			"function gen() {",
			...Array.from({ length: 24 }, (_, i) => `\tconst k${i} = ${i};`),
			"\treturn out;",
			"}",
		].join("\n");
		const path = "big.ts";
		const call = new ToolCall({
			id: "oscillating",
			name: "edit",
			presenter: editToolPresenter,
			args: { path, old_string: old, new_string: replacement.slice(0, 1) },
		});
		call.setRenderContext({ editMode: "replace" });
		const heights: number[] = [];
		let maxTrailingBlank = 0;
		try {
			const lines = replacement.split("\n");
			for (let generation = 0; generation < lines.length; generation++) {
				const newText = lines.slice(0, generation + 1).join("\n");
				call.updateArgs({ path, old_string: old, new_string: newText });
				const preview = editDiffString(old, newText, path);
				call.updateStreamPreview({
					generation,
					streaming: true,
					files: [{ path, diff: preview.diff, firstChangedLine: preview.firstChangedLine }],
				});
				const frame = rows(call);
				expect(frame.join("\n")).toContain("content above");
				const latest = newText.split("\n").at(-1)!.trim();
				expect(frame.join("\n")).toContain(latest);
				heights.push(frame.length);
				let blanks = 0;
				for (let i = frame.length - 1; i >= 0 && frame[i] === ""; i--) blanks++;
				maxTrailingBlank = Math.max(maxTrailingBlank, blanks);
			}
			const steady = heights.slice(1);
			expect(steady.length).toBeGreaterThan(5);
			expect(Math.min(...steady)).toBeGreaterThan(12);
			expect(Math.max(...steady) - Math.min(...steady)).toBe(0);
			expect(maxTrailingBlank).toBeLessThanOrEqual(1);
			call.setArgsComplete();
			const finalPreview = editDiffString(old, replacement, path);
			call.updateStreamPreview({
				generation: lines.length,
				streaming: false,
				files: [{ path, diff: finalPreview.diff, firstChangedLine: finalPreview.firstChangedLine }],
			});
			expect(rows(call).join("\n")).toContain("const k23 = 23;");
		} finally {
			call.dispose();
		}
	});
});

describe("native edit preview settlement", () => {
	const fixture = interactiveFixture("pi-edit-preview-settlement-", { columns: 80, rows: 8 }, ["edit"]);
	test("leaves one final diff and no streamed preview at or below it after expansion and resize", async () => {
		const { mode, term, session } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.composer.setText("EDIT_RETAINED_DRAFT");
		const editor = mode.composer.field;
		const previewPrefix = "PREVIEW_ONLY_STREAM_SENTINEL_";
		const finalSentinel = "FINAL_RESULT_SENTINEL_committed_edit";
		const path = "mod.ts";
		const old = "function foo() {\n  const x = 1;\n  return x;\n}";
		const call = mode.presentToolCall({
			id: "edit-preview",
			name: "edit",
			args: { path },
			tool: session.getToolByName("edit"),
			cwd: session.sessionManager.getCwd(),
		});
		const display = call.call;
		if (!display) throw new Error("Expected a native edit card");
		display.setRenderContext({ editMode: "replace" });
		let sawPreview = false;
		for (let i = 0; i < 12; i++) {
			const next = [
				"function foo() {",
				"  const x = 1;",
				...Array.from({ length: 10 + (i % 5) }, (_, j) => `  const p${j} = "${previewPrefix}${i}_${j}";`),
				`  return "${previewPrefix}${i}_tail";`,
				"}",
			].join("\n");
			call.updateArgs({ path, old_string: old, new_string: next }, "edit-preview");
			const preview = editDiffString(old, next, path);
			call.updateStreamPreview({
				generation: i,
				streaming: true,
				files: [{ path, diff: preview.diff, firstChangedLine: preview.firstChangedLine }],
			});
			display.setExpanded(i % 4 === 1);
			if (i % 5 === 2) term.resize(68, 7);
			if (i % 5 === 4) term.resize(72, 8);
			await term.settle();
			sawPreview ||= term.text().includes(previewPrefix);
		}
		expect(sawPreview).toBe(true);
		const diff = [
			"@@ -1,4 +1,5 @@",
			" function foo() {",
			"   const x = 1;",
			"-  return x;",
			`+  const finalValue = "${finalSentinel}";`,
			"+  return finalValue;",
			" }",
		].join("\n");
		call.setArgsComplete("edit-preview");
		call.updateResult(
			{ content: [{ type: "text", text: finalSentinel }], details: { path, diff, firstChangedLine: 3 } },
			false,
			"edit-preview",
		);
		display.setExpanded(true);
		term.resize(70, 9);
		await term.settle();
		const buffer = term.text().split("\n");
		expect(buffer.filter(row => row.includes(finalSentinel))).toHaveLength(1);
		const firstFinal = buffer.findIndex(row => row.includes(finalSentinel));
		expect(buffer.slice(firstFinal).some(row => row.includes(previewPrefix))).toBe(false);
		expect(term.screen().join("\n")).not.toContain(previewPrefix);
		expect(mode.composer.field).toBe(editor);
		expect(mode.composer.text()).toBe("EDIT_RETAINED_DRAFT");
		expect(term.text().match(/EDIT_RETAINED_DRAFT/g)).toHaveLength(1);
	}, 30_000);
});

describe("pending native code preview windows", () => {
	test.each(["bash", "eval"] as const)("keeps the newest %s code and advertises the hidden head", name => {
		const total = PREVIEW_WINDOW_ROWS + 5;
		const lines = Array.from({ length: total }, (_, i) => (name === "eval" ? `const line_${i} = 1;` : `line-${i}`));
		const args =
			name === "eval" ? { language: "js", title: "big", code: lines.join("\n") } : { command: lines.join("\n") };
		const call = new ToolCall({
			id: "code-window",
			name,
			args,
			presenter: name === "eval" ? evalPresenter : bashPresenter,
			shellVisualization: false,
		});
		try {
			const frame = rows(call, 80);
			const text = frame.join("\n");
			expect(frame.length).toBeLessThan(PREVIEW_WINDOW_ROWS + 10);
			expect(text).toContain(lines.at(-1)!);
			expect(text).not.toContain(lines[0]!);
			const hidden = total - (PREVIEW_WINDOW_ROWS - 1);
			expect(text).toContain(lines[hidden]!);
			expect(text).not.toContain(lines[hidden - 1]!);
			expect(text).toContain(`${hidden} earlier lines`);
			for (const row of frame) expect(visibleWidth(row)).toBeLessThanOrEqual(80);
			call.setExpanded(true);
			expect(rows(call, 80).join("\n")).toContain(lines[0]!);
		} finally {
			call.dispose();
		}
	});

	test("caps wrapped CJK/HTML-like Eval source by visual rows and preserves its live tail", () => {
		const hidden = "HEAD-不应显示";
		const tail = "TAIL-保持可见";
		const payload = "数据片段".repeat(24);
		const total = PREVIEW_WINDOW_ROWS + 8;
		const code = Array.from(
			{ length: total },
			(_, i) =>
				`const html${i} = "<section data-row='${i}'${i === 0 ? ` data-head='${hidden}'` : ""}><p>${payload}</p></section>";${i === total - 1 ? ` // ${tail}` : ""}`,
		).join("\n");
		const call = new ToolCall({
			id: "wrapped-code",
			name: "eval",
			presenter: evalPresenter,
			args: { language: "js", title: "wrapped", code },
		});
		try {
			const frame = rows(call, 80);
			expect(frame.length).toBeLessThanOrEqual(PREVIEW_WINDOW_ROWS + 4);
			expect(frame.join("\n")).toContain(tail);
			expect(frame.join("\n")).not.toContain(hidden);
			expect(frame.join("\n")).toContain("earlier lines");
			call.setExpanded(true);
			expect(rows(call, 80).join("\n")).toContain(hidden);
			expect(code).toContain(hidden);
		} finally {
			call.dispose();
		}
	});
});
