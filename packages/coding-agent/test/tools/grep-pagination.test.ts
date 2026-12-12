import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { DEFAULT_FILE_LIMIT, GrepTool, MULTI_FILE_PER_FILE_MATCHES, SINGLE_FILE_MATCHES } from "../../src/tools/grep";
import { DEFAULT_MAX_BYTES } from "../../src/tools/streaming-output";
import { resultText as textOf, toolSession } from "../helpers/ucodingagen7";

describe("grep file pagination", () => {
	let cwd: string;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-grep-pagination-"));
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
	});

	it("pages every file and provides recovery for an overflowing file", async () => {
		const names = Array.from(
			{ length: DEFAULT_FILE_LIMIT + 5 },
			(_, index) => `f${String(index).padStart(2, "0")}.txt`,
		);
		for (const name of names) await Bun.write(path.join(cwd, name), "needle\n");
		await Bun.write(
			path.join(cwd, "hot.txt"),
			Array.from({ length: MULTI_FILE_PER_FILE_MATCHES + 1 }, (_, index) => `needle ${index}`).join("\n"),
		);
		const session: ToolSession = toolSession(cwd, { getSessionSpawns: () => "*" });
		const tool = new GrepTool(session);

		const files: string[] = [];
		let page = await tool.execute("page-first", { pattern: "needle", path: "." });
		expect(page.details?.fileLimitReached).toBeDefined();
		for (;;) {
			const shown = page.details?.files ?? [];
			expect(shown.length).toBeGreaterThan(0);
			files.push(...shown);
			expect(files.length).toBeLessThanOrEqual(names.length + 1);
			if (page.details?.fileLimitReached === undefined) break;
			expect(page.details?.truncated).toBe(true);
			expect(textOf(page)).toContain(`skip=${files.length}`);
			page = await tool.execute(`page-${files.length}`, { pattern: "needle", path: ".", skip: files.length });
		}
		expect(files).toEqual([...names, "hot.txt"]);
		const text = textOf(page);
		expect(text).toContain(`needle ${MULTI_FILE_PER_FILE_MATCHES - 1}`);
		expect(text).not.toContain(`needle ${MULTI_FILE_PER_FILE_MATCHES}`);
		expect(page.details?.perFileLimitReached).toBeDefined();
		expect(text).toMatch(/per-file match limit/i);
		expect(text).not.toContain("skip=");
		const continuation = text.match(/path="([^"]+)"/)?.[1];
		if (!continuation) throw new Error("expected a hot-file recovery selector");
		const recovered = await tool.execute("hot-rest", { pattern: "needle", path: continuation });
		expect(textOf(recovered)).toContain(`needle ${MULTI_FILE_PER_FILE_MATCHES}`);
		expect(recovered.details?.truncated).toBe(false);

		const alone = await tool.execute("hot-alone", { pattern: "needle", path: "hot.txt" });
		expect(textOf(alone)).toContain(`needle ${MULTI_FILE_PER_FILE_MATCHES}`);
		expect(alone.details?.perFileLimitReached).toBeUndefined();
	});

	function newTool(options?: ConstructorParameters<typeof GrepTool>[1]): GrepTool {
		const session: ToolSession = toolSession(cwd, { getSessionSpawns: () => "*" });
		return new GrepTool(session, options);
	}

	it("tells the model when the single-file cap trims a file", async () => {
		await Bun.write(
			path.join(cwd, "big.txt"),
			Array.from({ length: SINGLE_FILE_MATCHES + 5 }, (_, index) => `needle ${index}`).join("\n"),
		);
		const tool = newTool();

		const result = await tool.execute("single", { pattern: "needle", path: "big.txt" });
		const text = textOf(result);
		expect(text).toContain(`needle ${SINGLE_FILE_MATCHES - 1}`);
		expect(text).not.toContain(`needle ${SINGLE_FILE_MATCHES}`);
		expect(result.details?.perFileLimitReached).toBeDefined();
		expect(result.details?.truncated).toBe(true);
		expect(text).toMatch(/per-file match limit/i);

		const continuation = text.match(/path="([^"]+)"/)?.[1];
		if (!continuation) throw new Error("expected a single-file recovery selector");
		const ranged = await tool.execute("single-range", { pattern: "needle", path: continuation });
		expect(textOf(ranged)).toContain(`needle ${SINGLE_FILE_MATCHES + 4}`);
		expect(ranged.details?.truncated).toBe(false);
	});

	// Each match is preceded by two wide filler lines shown as context, so a capped page overflows the byte cap and a
	// file's section ends on its last match line.
	const wideMatches = (prefix: string, count: number, filler: string) =>
		Array.from({ length: count }, (_, index) => `${filler}\n${filler}\nneedle ${prefix}${index} ${filler}`).join(
			"\n",
		);

	it("keeps the cap notice when the byte cap cuts the matches", async () => {
		const filler = "x".repeat(500);
		await Bun.write(path.join(cwd, "wide.txt"), wideMatches("", SINGLE_FILE_MATCHES + 10, filler));
		const tool = newTool({ contextBefore: 2, contextAfter: 0 });

		const result = await tool.execute("wide", { pattern: "needle", path: "wide.txt" });
		const text = textOf(result);
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(text).not.toContain(`needle ${SINGLE_FILE_MATCHES - 1} `);
		expect(text).toMatch(/per-file match limit/i);
		expect(text).toMatch(/path="wide\.txt:\d+-"/);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
	});

	it("keeps the page line and names only capped files whose section survives the byte cap", async () => {
		const filler = "x".repeat(500);
		const names = Array.from({ length: DEFAULT_FILE_LIMIT + 5 }, (_, index) => `f${String(index).padStart(2, "0")}`);
		for (const name of names) {
			await Bun.write(
				path.join(cwd, `${name}.txt`),
				wideMatches(`${name} `, MULTI_FILE_PER_FILE_MATCHES + 1, filler),
			);
		}
		const result = await newTool({ contextBefore: 2, contextAfter: 0 }).execute("wide-many", {
			pattern: "needle",
			path: ".",
		});
		const text = textOf(result);
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(result.details?.fileLimitReached).toBeDefined();
		expect(text).toContain(`skip=${result.details?.files?.length}`);
		// A cap notice names only sections whose last capped match survived the byte limit.
		const whole = names.filter(name => text.includes(`needle ${name} ${MULTI_FILE_PER_FILE_MATCHES - 1} `));
		expect(whole.length).toBeGreaterThan(0);
		expect(whole.length).toBeLessThan(result.details?.files?.length ?? 0);
		const capNotice = text.split("\n").find(line => /per-file match limit/i.test(line));
		if (!capNotice) throw new Error("expected a per-file cap notice after byte truncation");
		for (const name of names) {
			if (whole.includes(name)) expect(capNotice).toContain(`${name}.txt`);
			else expect(capNotice).not.toContain(`${name}.txt`);
		}
	});

	it("names only capped files the result renders in full", async () => {
		for (const name of ["a.txt", "b.txt"]) {
			await Bun.write(
				path.join(cwd, name),
				Array.from({ length: MULTI_FILE_PER_FILE_MATCHES + 1 }, (_, index) => `needle ${index}`).join("\n"),
			);
		}
		// A caller's total limit (the Cursor `pi_grep` bridge) leaves the capped files short.
		const limited = await newTool({ totalMatchLimit: 1 }).execute("limited", { pattern: "needle", path: "." });
		expect(limited.details?.matchCount).toBe(1);
		expect(limited.details?.truncated).toBe(true);
		expect(textOf(limited)).not.toMatch(/per-file match limit/i);

		const both = textOf(await newTool().execute("both", { pattern: "needle", path: "." }));
		const capNotice = both.split("\n").find(line => /per-file match limit/i.test(line));
		if (!capNotice) throw new Error("expected a per-file cap notice");
		expect(capNotice).toContain("a.txt");
		expect(capNotice).toContain("b.txt");
	});

	it("accounts for every capped file when the notice abbreviates its names", async () => {
		const names = Array.from({ length: 6 }, (_, index) => `h${index}.txt`);
		for (const name of names) {
			await Bun.write(
				path.join(cwd, name),
				Array.from({ length: MULTI_FILE_PER_FILE_MATCHES + 1 }, () => "needle").join("\n"),
			);
		}
		const text = textOf(await newTool().execute("six", { pattern: "needle", path: "." }));
		const capNotice = text.split("\n").find(line => /per-file match limit/i.test(line));
		if (!capNotice) throw new Error("expected a per-file cap notice");
		const named = names.filter(name => capNotice.includes(name));
		expect(named.length).toBeGreaterThan(0);
		expect(named.length).toBeLessThan(names.length);
		const omitted = capNotice.match(/and (\d+) more files?/);
		if (!omitted) throw new Error("expected an omitted capped-file count");
		expect(Number(omitted[1])).toBe(names.length - named.length);
	});
});
