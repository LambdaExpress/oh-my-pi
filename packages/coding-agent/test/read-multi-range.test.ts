import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

function createSession(cwd: string, bridge?: ClientBridge): ToolSession {
	return fileToolSession(cwd, {
		settings: Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false }),
		getClientBridge: bridge ? () => bridge : undefined,
	});
}

function makeNumberedContent(lines: number): string {
	return Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n");
}

describe("read tool multi-range selector", () => {
	it("在两种 raw 顺序下按实际文件行解析混合尾范围并保留 CRLF", async () => {
		const filePath = path.join(tmpDir, "raw.txt");
		await fs.writeFile(filePath, "one\r\ntwo\r\nthree\r\nfour\r\n");
		const tool = new ReadTool(createSession(tmpDir));
		const expected = "two\r\nthree\r\nfour\r\n";

		for (const selector of ["raw:2-2,-2", "2-2,-2:raw"]) {
			expect(textOutput(await tool.execute(`call-${selector}`, { path: `${filePath}:${selector}` }))).toBe(expected);
		}
		expect(textOutput(await tool.execute("call-raw-tail", { path: `${filePath}:raw:-2` }))).toBe("three\r\nfour\r\n");
		expect(textOutput(await tool.execute("call-raw-disjoint-tail", { path: `${filePath}:raw:2-2,-1` }))).toBe(
			"two\r\nfour\r\n",
		);
		const tail = await tool.execute("call-tail", { path: `${filePath}:-2` });
		expect(tail.details?.displayContent?.lineNumbers?.slice(-2)).toEqual([3, 4]);
	});

	it.each([false, true])("对超过快照大小的文件按实际文件行解析尾范围（末尾换行：%s）", async trailingNewline => {
		const filePath = path.join(tmpDir, "large.txt");
		const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1} ${"x".repeat(1000)}`);
		const content = `\uFEFF${trailingNewline ? `${lines.join("\r\n")}\r\n` : lines.join("\n")}`;
		await fs.writeFile(filePath, content);
		const rawLines = content.split("\n");
		if (trailingNewline) rawLines.pop();
		const tail = rawLines.slice(-2).join("\n") + (trailingNewline ? "\n" : "");
		const session: ToolSession = {
			...createSession(tmpDir),
			skills: [{ name: "large-physical-eof", description: "", filePath, baseDir: tmpDir, source: "test" }],
		};
		const tool = new ReadTool(session);

		const result = await tool.execute("call-streamed-tail", {
			path: `${filePath}:raw:1-2,-2`,
		});

		expect(textOutput(result)).toBe(`${rawLines.slice(0, 2).join("\n")}\n${tail}`);
		const pureTail = await tool.execute("call-streamed-pure-tail", { path: `${filePath}:raw:-2` });
		expect(textOutput(pureTail)).toBe(tail);
		expect(pureTail.details?.totalLines).toBe(lines.length);
		expect(pureTail.details?.displayContent?.lineNumbers).toEqual([4999, 5000]);
		expect(textOutput(await tool.execute("call-streamed-bounded-eof", { path: `${filePath}:raw:4999-5025` }))).toBe(
			tail,
		);
		const rawBeyond = await tool.execute("call-streamed-beyond", { path: `${filePath}:raw:5001` });
		const numberedBeyond = await tool.execute("call-streamed-numbered-beyond", { path: `${filePath}:5001` });
		expect(rawBeyond.details?.displayContent).toBeUndefined();
		expect(textOutput(rawBeyond)).toBe(textOutput(numberedBeyond));
		const unboundedPrefix = await tool.execute("call-unbuffered-instruction-prefix", {
			path: "skill://large-physical-eof:raw:1-1",
		});
		expect(textOutput(unboundedPrefix)).toBe(`${rawLines[0]}\n`);
		expect(unboundedPrefix.details?.totalLines).toBe(lines.length);
	});

	it("保留普通逗号路径列表和带标点的字面文件名", async () => {
		await fs.writeFile(path.join(tmpDir, "first.txt"), "第一个文件");
		await fs.writeFile(path.join(tmpDir, "second.txt"), "第二个文件");
		await fs.writeFile(path.join(tmpDir, "first,second;-38.txt"), "字面文件首行\n字面文件中间行\n字面文件尾行");
		const tool = new ReadTool(createSession(tmpDir));

		const list = textOutput(await tool.execute("call-path-list", { path: "first.txt,second.txt" }));
		expect(list).toContain("第一个文件");
		expect(list).toContain("第二个文件");
		await fs.writeFile(path.join(tmpDir, "first.txt"), "第一个文件首行\n第一个文件中间行\n第一个文件尾行");
		const rangedList = textOutput(
			await tool.execute("call-ranged-path-list", { path: "first.txt:raw:1-1,-1,second.txt:1-1" }),
		);
		expect(rangedList).toContain("第一个文件首行");
		expect(rangedList).toContain("第一个文件尾行");
		expect(rangedList).toContain("第二个文件");
		expect(rangedList).not.toContain("第一个文件中间行");
		const literal = await tool.execute("call-literal-punctuation", { path: "first,second;-38.txt:raw:1-1,-1" });
		expect(textOutput(literal)).toBe("字面文件首行\n字面文件尾行");
		expect(literal.details?.displayContent).toEqual({
			text: textOutput(literal),
			startLine: 1,
			lineNumbers: [1, 3],
		});
	});

	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-multi-range-test-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	async function readFile(name: string, source: string, range: string) {
		await Bun.write(path.join(tmpDir, name), source);
		return textOutput(await new ReadTool(createSession(tmpDir)).execute("read", { path: `${name}:${range}` }));
	}

	it.each(["-", ".."])("elides the gap with the %s range syntax", async separator => {
		const text = await readFile("src/numbered.txt", makeNumberedContent(22), `3${separator}5,20${separator}22`);
		expect(text.split("\n")[0]).toMatch(/^\[src\/numbered\.txt#[0-9A-F]{4}\]$/);
		for (const n of [3, 4, 5, 20, 21, 22]) expect(text).toContain(`${n}:line ${n}`);
		expect(text).not.toContain("10:line 10");
		expect(text).toContain("…");
	});

	it.each(["1-1", "7-7"])("includes the matching bracket outside %s", async range => {
		const source = [
			"function outer() {",
			"  const one = 1;",
			"  const two = 2;",
			"  const three = 3;",
			"  const four = 4;",
			"  return one + two + three + four;",
			"}",
			"after();",
		].join("\n");
		const text = await readFile("brackets.ts", source, range);
		expect(text).toMatch(/function outer\(\) \{[^]*\n7:\}/);
		expect(text).toContain("…");
		expect(text).not.toContain("const four");
		if (range === "1-1") expect(text).not.toContain("return one + two");
		else expect(text).not.toContain("const one");
	});

	it("finds a Python block end without closing punctuation", async () => {
		const statements = Array.from({ length: 7 }, (_, i) => `    print(${i})`);
		const source = ["def greet(name):", ...statements, "    return name", "trailing = 1"].join("\n");
		const text = await readFile("module.py", source, "1-1");
		expect(text).toContain("def greet(name):");
		expect(text).toContain("…");
		expect(text).toContain("9:    return name");
		expect(text).not.toContain("trailing = 1");
	});

	it("merges overlapping ranges even when specified in reverse order", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(20), "6-9,3-7");
		expect(text).toContain([3, 4, 5, 6, 7, 8, 9].map(n => `${n}:line ${n}`).join("\n"));
		expect(text).not.toContain("…");
	});

	it("sorts separate ranges in ascending order", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(32), "30-32,5-7");
		expect(text).toMatch(/5:line 5[^]*30:line 30/);
	});

	it("reports an out-of-bounds range while returning a valid one", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(10), "3-5,999-1000");
		expect(text).toContain("3:line 3");
		expect(text).toContain("5:line 5");
		expect(text).toContain("Range 999-1000 is beyond end of file (10 lines total); skipped");
	});

	it("supports +count in each range", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(23), "2+2,20+2");
		const selected = text.split("\n").filter(line => /^\d+:/.test(line));
		expect(selected).toEqual([2, 3, 20, 21].map(n => `${n}:line ${n}`));
	});

	it("accepts .. as an alias in a single-range selector", async () => {
		const source = makeNumberedContent(8);
		const text = await readFile("numbered.txt", source, "3..5");
		expect(text).toContain("3:line 3");
		expect(text).toContain("5:line 5");
		expect(text).toBe(await readFile("numbered.txt", source, "3-5"));
	});

	it("rejects multi-range selectors on directories", async () => {
		const tool = new ReadTool(createSession(tmpDir));
		await expect(tool.execute("call-dir", { path: `${tmpDir}:1-2,5-6` })).rejects.toThrow(
			/Multi-range line selectors are not supported for directory listings/,
		);
	});

	it("routes multi-range reads through the ACP bridge when available", async () => {
		const filePath = path.join(tmpDir, "disk.txt");
		await fs.writeFile(filePath, "disk one\ndisk two\ndisk three\ndisk four\ndisk five\n");
		const bridgeText = "bridge one\nbridge two\nbridge three\nbridge four\nbridge five\n";
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeText,
		};

		const tool = new ReadTool(createSession(tmpDir, bridge));
		const result = await tool.execute("call-bridge", { path: `${filePath}:1-2,4-5` });
		const text = textOutput(result);

		expect(text).toContain("bridge one");
		expect(text).toContain("bridge two");
		expect(text).toContain("bridge four");
		expect(text).toContain("bridge five");
		expect(text).not.toContain("bridge three");
		expect(text).not.toContain("disk one");
	});

	it("按 ACP 编辑器文本的总行数解析混合尾范围", async () => {
		const filePath = path.join(tmpDir, "bridge-tail.txt");
		await fs.writeFile(filePath, makeNumberedContent(5));
		const bridgeLines = Array.from({ length: 30 }, (_, i) => `bridge ${i + 1}`);
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeLines.join("\n"),
		};

		const result = await new ReadTool(createSession(tmpDir, bridge)).execute("call-bridge-tail", {
			path: `${filePath}:raw:2-3,-2`,
		});

		expect(result.details?.totalLines).toBe(30);
		expect(result.details?.displayContent?.lineNumbers).toEqual([2, 3, 29, 30]);
		expect(textOutput(result)).toBe(`${bridgeLines.slice(1, 3).join("\n")}\n${bridgeLines.slice(-2).join("\n")}`);
	});

	it("preserves ACP raw physical lines and CRLF rather than using disk lines", async () => {
		const filePath = path.join(tmpDir, "bridge-raw.txt");
		await fs.writeFile(filePath, "disk one\ndisk two\n");
		const bridgeText = "\uFEFFone\r\ntwo\r\nthree\r\nfour\r\n";
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeText,
		};
		const tool = new ReadTool(createSession(tmpDir, bridge));

		for (const selector of ["raw:2-2,-1", "2-2,-1:raw"]) {
			const result = await tool.execute(`call-bridge-${selector}`, { path: `${filePath}:${selector}` });
			expect(textOutput(result)).toBe("two\r\nfour\r\n");
			expect(result.details?.totalLines).toBe(4);
		}
		const tail = await tool.execute("call-bridge-raw-tail", { path: `${filePath}:raw:-2` });
		expect(textOutput(tail)).toBe("three\r\nfour\r\n");
		expect(tail.details?.totalLines).toBe(4);
		expect(tail.details?.displayContent?.lineNumbers).toEqual([3, 4]);
		const whole = await tool.execute("call-bridge-raw-bounded-eof", { path: `${filePath}:raw:1-25` });
		expect(textOutput(whole)).toBe(bridgeText);
		expect(whole.details?.totalLines).toBe(4);
		expect(whole.details?.displayContent?.lineNumbers).toEqual([1, 2, 3, 4]);
		const beyond = await tool.execute("call-bridge-raw-beyond", { path: `${filePath}:raw:5` });
		expect(beyond.details?.totalLines).toBe(4);
		expect(beyond.details?.displayContent).toBeUndefined();
		expect(textOutput(beyond)).toBe(
			textOutput(await tool.execute("call-bridge-numbered-beyond", { path: `${filePath}:5` })),
		);
	});

	it("keeps ACP multi-range blanks editable without exposing the EOF sentinel", async () => {
		const filePath = path.join(tmpDir, "bridge.txt");
		const bridgeText = "first\n\nlast\n";
		await fs.writeFile(filePath, bridgeText);
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeText,
		};
		const session = createSession(tmpDir, bridge);
		const text = textOutput(await new ReadTool(session).execute("call-bridge-eof", { path: `${filePath}:1-2,3-3` }));
		const header = text.split("\n")[0] ?? "";
		expect(header).toMatch(/^\[bridge\.txt#[0-9A-F]{4}\]$/);
		expect(text).toContain("1:first\n2:");
		expect(text).not.toContain("\n4:");

		await new EditTool(session, "hashline").execute("call-bridge-edit", {
			input: `${header}\nCUT 2`,
		});

		expect(await fs.readFile(filePath, "utf8")).toBe("first\nlast\n");
	});
});

it.each([
	[
		"-3,2+2,20-,21",
		[
			[2, 3],
			[20, 30],
		],
	],
	["-8,25-27,-3", [[23, 30]]],
	["15-,-3", [[15, 30]]],
	[
		"-3,2",
		[
			[2, 2],
			[28, 30],
		],
	],
] as const)("sorts and merges raw mixed tails %s using the physical file length", async (selector, spans) => {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "read-mixed-raw-"));
	try {
		const lines = makeNumberedContent(30).split("\n");
		const file = path.join(tmp, "numbered.txt");
		await Bun.write(file, lines.join("\n"));
		const result = await new ReadTool(createSession(tmp)).execute("mixed", { path: `${file}:raw:${selector}` });
		expect(textOutput(result)).toBe(
			spans
				.map(([start, end]) => lines.slice(start - 1, end).join("\n") + (end < lines.length ? "\n" : ""))
				.join(""),
		);
		expect(result.details?.totalLines).toBe(30);
	} finally {
		await removeWithRetries(tmp);
	}
});
