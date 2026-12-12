import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore, type PatchParams } from "@oh-my-pi/pi-coding-agent/edit";
import { formatHashlineHeader } from "@oh-my-pi/pi-coding-agent/tools/hashline-format";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

const MODEL = "openai/gpt-5.6";
const SOURCE = "export function value(): number {\n\treturn 1;\n}\n";

let tempDir: string;
let agentDir: string;
let logPath: string;
let settings: Settings;
let session: ToolSession;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-edit-blackbox-"));
	agentDir = path.join(tempDir, "agent");
	logPath = path.join(agentDir, "edit-blackbox.jsonl");
	await fs.mkdir(agentDir, { recursive: true });
	settings = await Settings.loadIsolated({
		cwd: tempDir,
		agentDir,
		inMemory: true,
		overrides: { "edit.enforceSeenLines": false, "edit.blackbox.enabled": true },
	});
	session = toolSession(tempDir, { settings, getActiveModelString: () => MODEL });
});

afterEach(async () => {
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

async function writeFixture(name: string): Promise<string> {
	const absolutePath = path.join(tempDir, name);
	await Bun.write(absolutePath, SOURCE);
	return absolutePath;
}

describe("edit parse-regression blackbox", () => {
	test("does not record parse regressions when disabled", async () => {
		const disabledSettings = await Settings.loadIsolated({
			cwd: tempDir,
			agentDir,
			inMemory: true,
			overrides: { "edit.enforceSeenLines": false, "edit.blackbox.enabled": false },
		});
		const disabledSession = toolSession(tempDir, { settings: disabledSettings, getActiveModelString: () => MODEL });
		const filePath = await writeFixture("disabled.ts");

		const result = await new EditTool(disabledSession, "replace").execute("disabled", {
			path: "disabled.ts",
			old_string: "return 1;",
			new_string: "return (;",
		});

		expect(await Bun.file(filePath).text()).toContain("return (;");
		expect(await Bun.file(logPath).exists()).toBe(false);
		// The parse-regression warning is independent of blackbox recording.
		const text = resultText(result);
		expect(text).toMatch(/no longer parses after this edit/);
	});
	test("does not warn when tree-sitter misreads valid Markdown", async () => {
		const table = "| case | before | after |\n|---|---|---|\n| a | 1 | 2 |\n";
		await Bun.write(path.join(tempDir, "notes.md"), table);

		const result = await new EditTool(session, "replace").execute("markdown", {
			path: "notes.md",
			old_string: "| a | 1 | 2 |",
			new_string: "| a | 1 | 2 |\n| b |||",
		});

		expect(await Bun.file(path.join(tempDir, "notes.md")).text()).toBe(`${table}| b |||\n`);
		const text = resultText(result);
		expect(text).not.toMatch(/no longer parses/);
		expect(await Bun.file(logPath).exists()).toBe(false);
	});

	test("appends valid-to-invalid transitions from every edit variant", async () => {
		await fs.appendFile(logPath, '{"seed":true}\n');
		const before = "return 1;";
		const after = "return (;";
		const tag = getEditStore(session).recordSnapshot(await writeFixture("hashline.ts"), SOURCE, undefined);
		const variants = {
			replace: { path: "replace.ts", old_string: before, new_string: after },
			patch: {
				path: "patch.ts",
				edits: [{ op: "update", diff: `@@\n-\t${before}\n+\t${after}` }],
			} satisfies PatchParams,
			apply_patch: {
				input: `*** Begin Patch\n*** Update File: apply_patch.ts\n@@\n-\t${before}\n+\t${after}\n*** End Patch\n`,
			},
			hashline: { input: `${formatHashlineHeader("hashline.ts", tag)}\nPUT 2-2:\n+\t${after}` },
			sloppy: { input: `*** Edit File: sloppy.ts\n*** Find\n\t${before}\n*** Replace\n\t${after}` },
		};
		const expected = [];
		for (const [variant, arg] of Object.entries(variants)) {
			const filePath =
				variant === "hashline" ? path.join(tempDir, "hashline.ts") : await writeFixture(`${variant}.ts`);
			await new EditTool(session, variant as EditMode).execute(variant, arg);
			expected.push({ prev: SOURCE, new: await Bun.file(filePath).text(), model: MODEL, variant, arg });
		}

		const lines = (await Bun.file(logPath).text()).trimEnd().split("\n");
		expect(JSON.parse(lines[0])).toEqual({ seed: true });
		expect(lines.slice(1).map(line => JSON.parse(line))).toEqual(expected);
	});

	test("does not record valid or already-invalid transitions", async () => {
		await writeFixture("valid.ts");
		const result = await new EditTool(session, "replace").execute("valid", {
			path: "valid.ts",
			old_string: "return 1;",
			new_string: "return 2;",
		});

		expect(resultText(result)).not.toMatch(/no longer parses/);

		await Bun.write(path.join(tempDir, "invalid.ts"), "export const value = (;\n");
		await new EditTool(session, "replace").execute("already-invalid", {
			path: "invalid.ts",
			old_string: "value",
			new_string: "next",
		});

		expect(await Bun.file(logPath).exists()).toBe(false);
	});

	test("treats an empty supported source as parseable", async () => {
		await writeFixture("empty.ts");
		await new EditTool(session, "replace").execute("empty", {
			path: "empty.ts",
			old_string: SOURCE,
			new_string: "",
		});

		expect(await Bun.file(path.join(tempDir, "empty.ts")).text()).toBe("");
		expect(await Bun.file(logPath).exists()).toBe(false);
	});
});

describe("apply_patch 回归", () => {
	test("缺少前导结构字符的子串和高相似度补丁都不能删除未匹配字符", async () => {
		const oldLine =
			'    else if (action === "apply") { clearTimeout(previewTimer); state.localError = ""; state.pendingCommit = emit("apply", requestData()); updateControls(); }';
		const newLine =
			'    else if (action === "apply") { state.localError = ""; state.pendingCommit = emit("apply", requestData()); updateControls(); }';
		const original = [
			"function handle(action) {",
			'    if (action === "preview") {',
			"        updateControls();",
			oldLine.replace("    else", "    } else"),
			"}",
			"const version = 1;",
			"",
		].join("\n");
		const source = path.join(tempDir, "structure.js");
		for (const [name, removed, extraHunk] of [
			["substring", oldLine, ["@@", "-const version = 1;", "+const version = 2;"]],
			["fuzzy-character", oldLine.replace("clearTimeout", "clearTimeuot"), []],
		] as const) {
			await Bun.write(source, original);
			const result = await new EditTool(session, "apply_patch").execute(name, {
				input: [
					"*** Begin Patch",
					"*** Update File: structure.js",
					"@@",
					`-${removed}`,
					`+${newLine}`,
					...extraHunk,
					"*** End Patch",
				].join("\n"),
			});
			expect(result.isError).toBe(true);
			expect(await Bun.file(source).text()).toBe(original);
			expect(await Bun.file(logPath).exists()).toBe(false);
		}
	});

	test("完整旧行继续支持精确和仅缩进有差异的匹配", async () => {
		const oldLine = '    } else if (action === "apply") { clearTimeout(previewTimer); updateControls(); }';
		const newLine = '    } else if (action === "apply") { updateControls(); }';
		const original = [
			"function handle(action) {",
			'    if (action === "preview") {',
			"        updateControls();",
			oldLine,
			"}",
			"const version = 1;",
			"",
		].join("\n");
		const source = path.join(tempDir, "complete.js");
		for (const removeIndent of [false, true]) {
			await Bun.write(source, original);
			const result = await new EditTool(session, "apply_patch").execute("complete-line", {
				input: [
					"*** Begin Patch",
					"*** Update File: complete.js",
					"@@",
					`-${removeIndent ? oldLine.trimStart() : oldLine}`,
					`+${removeIndent ? newLine.trimStart() : newLine}`,
					"@@",
					"-const version = 1;",
					"+const version = 2;",
					"*** End Patch",
				].join("\n"),
			});
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(source).text()).toBe(
				original.replace(oldLine, newLine).replace("const version = 1;", "const version = 2;"),
			);
			expect(await Bun.file(logPath).exists()).toBe(false);
		}
	});

	test("只移动的补丁通过工具完整保留原始字节", async () => {
		const source = path.join(tempDir, "validation.cs");
		const destination = path.join(tempDir, "staged", "validation.cs.pending");
		const original = new TextEncoder().encode("\ufeffusing System;\r\n// 保留字节 \t\nclass Validation {}");
		await Bun.write(source, original);
		const result = await new EditTool(session, "apply_patch").execute("move-only", {
			input: [
				"*** Begin Patch",
				"*** Update File: validation.cs",
				"*** Move to: staged/validation.cs.pending",
				"*** End Patch",
			].join("\n"),
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(source).exists()).toBe(false);
		expect(await Bun.file(destination).bytes()).toEqual(original);
		expect(await Bun.file(logPath).exists()).toBe(false);
	});

	test("多段补丁用完整两行选中唯一 GoGo 场景", async () => {
		const declaration =
			'                    var gogo = AssetDatabase.LoadAssetAtPath<VRCExpressionsMenu>("Assets/GoGoLocoMenu/Menu.asset");';
		const removed = "                    var goControl = WalkMenus(gogo).SelectMany(m => m.controls)";
		const replacement = "                    var goControl = WalkMenus(mergedGoMenu).SelectMany(m => m.controls)";
		const original = [
			"const int Version = 1;",
			declaration,
			removed,
			"// 保留相似场景 \t",
			declaration,
			"                    var control = WalkMenus(gogo).SelectMany(m => m.controls)",
			"",
		].join("\r\n");
		const source = path.join(tempDir, "scenarios.cs");
		await Bun.write(source, original);
		const result = await new EditTool(session, "apply_patch").execute("unique-hunk", {
			input: [
				"*** Begin Patch",
				"*** Update File: scenarios.cs",
				"@@",
				"-const int Version = 1;",
				"+const int Version = 2;",
				"@@",
				`-${declaration}`,
				`-${removed}`,
				`+${replacement}`,
				"*** End Patch",
			].join("\n"),
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(source).text()).toBe(
			original
				.replace("const int Version = 1;", "const int Version = 2;")
				.replace(`${declaration}\r\n${removed}`, replacement),
		);
	});

	test("真正重复的完整补丁阻止组合补丁的所有文件变更", async () => {
		const source = path.join(tempDir, "source.txt");
		const stable = path.join(tempDir, "stable.txt");
		const ambiguous = path.join(tempDir, "ambiguous.cs");
		const originalSource = "\ufeffkeep\r\nthese bytes\n";
		const duplicate = "var gogo = LoadMenu();\nvar goControl = WalkMenus(gogo);";
		const originalAmbiguous = `version = 1;\n${duplicate}\nseparator();\n${duplicate}\n`;
		await Bun.write(source, originalSource);
		await Bun.write(stable, "old\n");
		await Bun.write(ambiguous, originalAmbiguous);
		const result = await new EditTool(session, "apply_patch").execute("ambiguous-hunk", {
			input: [
				"*** Begin Patch",
				"*** Update File: source.txt",
				"*** Move to: destination.txt",
				"*** Update File: stable.txt",
				"@@",
				"-old",
				"+new",
				"*** Update File: ambiguous.cs",
				"@@",
				"-version = 1;",
				"+version = 2;",
				"@@",
				"-var gogo = LoadMenu();",
				"-var goControl = WalkMenus(gogo);",
				"+var goControl = WalkMenus(mergedGoMenu);",
				"*** End Patch",
			].join("\n"),
		});
		expect(result.isError).toBe(true);
		expect(await Bun.file(path.join(tempDir, "destination.txt")).exists()).toBe(false);
		expect(Buffer.from(await Bun.file(source).arrayBuffer())).toEqual(Buffer.from(originalSource));
		expect(await Bun.file(stable).text()).toBe("old\n");
		expect(await Bun.file(ambiguous).text()).toBe(originalAmbiguous);
		expect(await Bun.file(logPath).exists()).toBe(false);
	});
});
