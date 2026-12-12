import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { resolveExplicitSearchPaths } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { GrepTool } from "../../src/tools/grep";

import { MULTI_FILE_PER_FILE_MATCHES, SINGLE_FILE_MATCHES } from "@oh-my-pi/pi-coding-agent/tools/grep";
const getText = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content.flatMap(block => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");

const isWindows = process.platform === "win32";
const filesystem = new InternalUrlFilesystem({ context: {}, tier: "read" });

async function resolve(paths: string[], cwd: string, fanOutFileItems?: boolean) {
	const resolved = await resolveExplicitSearchPaths(paths, cwd, filesystem, undefined, fanOutFileItems);
	if (!resolved) throw new Error("expected resolveExplicitSearchPaths to resolve");
	return { ...resolved, targetBases: resolved.targets?.map(target => target.basePath).sort() };
}

async function grep(cwd: string, args: { pattern: string; path?: string }) {
	const tool = new GrepTool({
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	});
	const result = await tool.execute("grep", args);
	return {
		text: result.content.flatMap(entry => (entry.type === "text" ? [entry.text] : [])).join("\n"),
		details: result.details as { fileCount?: number; matchCount?: number; files?: string[] } | undefined,
	};
}

let root: string;
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-paths-"));
});
afterEach(async () => {
	await removeWithRetries(root);
});

describe.skipIf(isWindows)("search path resolution", () => {
	it("returns per-path targets when the common base collapses to filesystem root", async () => {
		// `/tmp` and `/usr` only share `/`: a shared-base scan would walk the entire filesystem.
		const resolved = await resolve(["/tmp", "/usr"], os.tmpdir());
		expect(resolved.basePath).toBe(path.parse(resolved.basePath).root);
		expect(resolved.targetBases).toEqual(["/tmp", "/usr"]);
	});

	it("fans out per-path targets instead of walking an unrequested shared ancestor", async () => {
		// `.` and a cousin-tree file only share a parent the caller never asked to search (the real-world case:
		// `.` + `~/.gitconfig` walks all of `$HOME` until the grep timeout).
		const repo = path.join(root, "repo");
		await Bun.write(path.join(repo, "src", "a.ts"), "alpha\n");
		const cousinFile = path.join(root, "homeish", ".gitconfig");
		await Bun.write(cousinFile, "[push]\n");
		expect((await resolve([".", cousinFile], repo)).targetBases).toEqual([repo, cousinFile].sort());
	});

	it("keeps a single walk when the common ancestor is a requested scope, however spelled, unless file fan-out is asked", async () => {
		// `ast_edit` applies rewrites once per target: a dir + nested-file input must stay one walk or overlapping
		// targets would double-apply rewrites to the nested file. #11584: a non-canonical absolute ancestor (trailing
		// separator or embedded `..`) must collapse too.
		const repo = path.join(root, "repo");
		await Bun.write(path.join(repo, "src", "a.ts"), "alpha\n");
		for (const ancestor of [".", `${repo}${path.sep}`, `${repo}${path.sep}src${path.sep}..`]) {
			const resolved = await resolve([ancestor, "src/a.ts"], repo);
			expect(resolved.targets).toBeUndefined();
			expect(resolved.basePath).toBe(repo);
		}
		expect((await resolve([".", "src/a.ts"], repo, true)).targetBases).toEqual(
			[repo, path.join(repo, "src", "a.ts")].sort(),
		);
	});
});

describe.skipIf(!isWindows)("resolveExplicitSearchPaths Windows casing", () => {
	it("collapses overlapping scopes whose drive letters differ in case", async () => {
		await Bun.write(path.join(root, "src", "a.ts"), "alpha\n");
		const drive = root[0]!;
		const otherCase = drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase();
		const resolved = await resolve([`${otherCase}${root.slice(1)}`, "src/a.ts"], root);
		expect(resolved.targets).toBeUndefined();
		expect(resolved.basePath.toLowerCase()).toBe(root.toLowerCase());
	});
});

describe.skipIf(isWindows)("grep path handling", () => {
	it("defaults to the workspace root when paths are omitted or an empty JSON array", async () => {
		// Omission must degrade to a workspace-root scan rather than fail schema validation.
		await Bun.write(path.join(root, "rooted.txt"), "default-needle here\n");
		const omitted = await grep(root, { pattern: "default-needle" });
		expect(omitted.text).toContain("default-needle here");
		expect(omitted.details?.fileCount).toBe(1);
		expect((await grep(root, { pattern: "default-needle", path: "[]" })).text).toContain("default-needle here");
	});

	it("returns matches from unrelated trees without rooting the scan at /", async () => {
		const dirA = await fs.mkdtemp(path.join("/tmp", "pi-search-multi-A-"));
		const dirB = await fs.mkdtemp(path.join("/var/tmp", "pi-search-multi-B-"));
		try {
			await Bun.write(path.join(dirA, "alpha.txt"), "shared-needle alpha\n");
			await Bun.write(path.join(dirB, "beta.txt"), "shared-needle beta\n");
			const start = performance.now();
			const { text, details } = await grep(root, { pattern: "shared-needle", path: `${dirA}; ${dirB}` });
			expect(text).toContain("shared-needle alpha");
			expect(text).toContain("shared-needle beta");
			expect(details).toMatchObject({ fileCount: 2, matchCount: 2 });
			// A regression that re-roots the scan at `/` typically takes seconds.
			expect(performance.now() - start).toBeLessThan(5000);
		} finally {
			await Promise.all([removeWithRetries(dirA), removeWithRetries(dirB)]);
		}
	});

	it("reads an explicit walker-pruned .git/config target, and dedupes a file overlapping a directory", async () => {
		// The directory walker prunes `.git`, so the explicit file must be read as its own target.
		await Bun.write(path.join(root, ".git", "config"), "[push]\n\tfollowTags = true\n");
		await Bun.write(path.join(root, "readme.txt"), "no needle here\n");
		await Bun.write(path.join(root, "src", "a.ts"), "needle-dup\n");
		const git = await grep(root, { pattern: "followTags", path: ".; .git/config" });
		expect(git.text).toContain("followTags = true");
		expect(git.details).toMatchObject({ matchCount: 1, files: [".git/config"] });
		expect((await grep(root, { pattern: "needle-dup", path: ".; src/a.ts" })).details?.matchCount).toBe(1);
	});
});

describe("search match-limit disclosure", () => {
	let cwd: string;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-limits-"));
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
	});

	function createTool(totalMatchLimit?: number): GrepTool {
		return new GrepTool(
			{
				cwd,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
			},
			{ totalMatchLimit },
		);
	}

	it("discloses omitted per-file matches and retrieves them with narrower queries", async () => {
		for (const name of ["alpha", "beta"]) {
			await Bun.write(
				path.join(cwd, `${name}.txt`),
				`${Array.from({ length: MULTI_FILE_PER_FILE_MATCHES + 5 }, (_, i) => `needle ${name} ${i + 1}`).join("\n")}\nlate-callsite ${name}\n`,
			);
		}
		const tool = createTool();
		const broad = await tool.execute("broad", {
			pattern: "needle|late-callsite",
			path: "alpha.txt;beta.txt",
		});
		const broadText = getText(broad);
		expect(broad.details?.matchCount).toBe(MULTI_FILE_PER_FILE_MATCHES * 2);
		expect(broad.details?.truncated).toBe(true);
		expect(broadText).not.toContain("late-callsite alpha");
		expect(broadText).not.toContain("late-callsite beta");
		expect(broadText).toMatch(/per-file.*limit/i);
		expect(broadText).toMatch(/alpha\.txt:\d+-/);
		expect(broad.details?.displayContent).toMatch(/per-file.*limit/i);

		const narrow = await tool.execute("narrow", { pattern: "late-callsite", path: "alpha.txt" });
		expect(getText(narrow)).toContain("late-callsite alpha");
		expect(narrow.details?.truncated).toBe(false);
		const ranged = await tool.execute("range", {
			pattern: "needle|late-callsite",
			path: `alpha.txt:${MULTI_FILE_PER_FILE_MATCHES + 1}-;beta.txt:${MULTI_FILE_PER_FILE_MATCHES + 1}-`,
		});
		expect(getText(ranged)).toContain("late-callsite alpha");
		expect(getText(ranged)).toContain("late-callsite beta");
		expect(ranged.details?.truncated).toBe(false);
	});

	it("does not report overflow at the exact per-file boundary or for absent matches", async () => {
		for (const name of ["alpha", "beta"]) {
			await Bun.write(
				path.join(cwd, `${name}.txt`),
				Array.from({ length: MULTI_FILE_PER_FILE_MATCHES }, (_, i) => `needle ${name} ${i}`).join("\n"),
			);
		}
		const tool = createTool();
		const boundary = await tool.execute("boundary", { pattern: "needle", path: "alpha.txt;beta.txt" });
		expect(boundary.details?.matchCount).toBe(MULTI_FILE_PER_FILE_MATCHES * 2);
		expect(boundary.details?.truncated).toBe(false);
		const absent = await tool.execute("absent", { pattern: "absent", path: "alpha.txt;beta.txt" });
		expect(absent.details?.matchCount).toBe(0);
		expect(absent.details?.truncated).toBe(false);
		expect(getText(absent)).not.toMatch(/limit|omitted|truncated/i);
	});

	it("discloses a caller's total match cap without treating it as a per-file cap", async () => {
		for (const name of ["alpha", "beta"]) {
			await Bun.write(path.join(cwd, `${name}.txt`), `needle ${name} first\nneedle ${name} second\n`);
		}
		const tool = createTool(2);
		const result = await tool.execute("total-cap", { pattern: "needle", path: "alpha.txt;beta.txt" });
		expect(result.details?.matchCount).toBe(2);
		expect(result.details?.truncated).toBe(true);
		expect(getText(result)).toMatch(/total.*match.*limit/i);
		expect(getText(result)).not.toMatch(/per-file.*limit/i);
		expect(result.details?.displayContent).toMatch(/total.*match.*limit/i);
		expect(result.details?.perFileLimitReached).toBeUndefined();
	});

	it("retains retrieval instructions when the byte cap clips matches", async () => {
		// A single capped file fits the current 50 KiB budget; several files exercise byte clipping independently.
		await Promise.all(
			Array.from({ length: 12 }, (_, fileIndex) =>
				Bun.write(
					path.join(cwd, `large-${String(fileIndex).padStart(2, "0")}.txt`),
					Array.from({ length: SINGLE_FILE_MATCHES + 1 }, (_, i) => `needle ${i} ${"x".repeat(450)}`).join("\n"),
				),
			),
		);
		const tool = createTool();
		const result = await tool.execute("byte-cap", { pattern: "needle", path: "large-*.txt" });
		const text = getText(result);
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(50 * 1024);
		expect(text).toMatch(/per-file.*limit/i);
		expect(text).toMatch(/large-\d+\.txt:\d+-/);
		expect(text).toMatch(/byte.*limit/i);
		expect(result.details?.displayContent).toMatch(/byte.*limit/i);
		const recovered = await tool.execute("byte-cap-narrow", { pattern: "needle 50", path: "large-11.txt" });
		expect(getText(recovered)).toContain("needle 50");
		expect(recovered.details?.truncated).toBe(false);
	});

	it("discloses native total clipping and keeps exhausted collected pages partial", async () => {
		await Promise.all(
			// 201 × 11 collected matches exceed the native 2000-match ceiling; the old 101-file corpus did not.
			Array.from({ length: 201 }, (_, fileIndex) =>
				Bun.write(
					path.join(cwd, `${String(fileIndex).padStart(3, "0")}.txt`),
					Array.from(
						{ length: MULTI_FILE_PER_FILE_MATCHES + 1 },
						(_, lineIndex) => `needle ${fileIndex} ${lineIndex}`,
					).join("\n"),
				),
			),
		);
		const tool = createTool();
		const first = await tool.execute("native-total", { pattern: "needle", path: "." });
		expect(first.details?.truncated).toBe(true);
		expect(getText(first)).toMatch(/native total.*limit/i);
		const pastCollected = await tool.execute("past-collected", { pattern: "needle", path: ".", skip: 201 });
		expect(pastCollected.details?.matchCount).toBe(0);
		expect(pastCollected.details?.truncated).toBe(true);
		expect(getText(pastCollected)).toMatch(/collected results/i);
		expect(getText(pastCollected)).toMatch(/may be omitted/i);
		const narrow = await tool.execute("native-total-narrow", { pattern: "needle", path: "200.txt" });
		expect(narrow.details?.matchCount).toBe(MULTI_FILE_PER_FILE_MATCHES + 1);
		expect(narrow.details?.truncated).toBe(false);
	});
});
