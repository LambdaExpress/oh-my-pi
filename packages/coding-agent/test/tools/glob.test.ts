import * as fsSync from "node:fs";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { toolSession } from "../helpers/Ucodingagen5";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { GlobToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/glob";
import { postProcessToolResult } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { FileType } from "@oh-my-pi/pi-natives";
import { formatGroupedPaths } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { GlobTool, type GlobToolInput } from "../../src/tools/glob";
import { findUniqueWorkspaceSuffixWithGlobForTest } from "../../src/tools/path-utils";
import { DEFAULT_MAX_BYTES } from "../../src/tools/streaming-output";
import { ToolAbortError, ToolError } from "../../src/tools/tool-errors";

type GlobOptions = ConstructorParameters<typeof GlobTool>[1];

function globTool(options?: GlobOptions): GlobTool {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated({}),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
	return new GlobTool(session, options);
}

function textOf(result: AgentToolResult<GlobToolDetails>): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

/** Tracks whether `promise` has settled, without consuming its rejection. */
function settledFlag(promise: Promise<unknown>): () => boolean {
	let settled = false;
	const mark = () => {
		settled = true;
	};
	void promise.then(mark, mark);
	return () => settled;
}

describe("GlobTool.execute", () => {
	test.each(["/", "//", "/.", "/usr/..", "/**/*.ts", "/usr/../**/*.ts"])(
		"rejects root search path %s",
		async searchPath => {
			const error = await globTool()
				.execute("glob-root", { path: searchPath })
				.catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(ToolError);
			expect((error as Error).message).toStartWith("Refusing to search the filesystem root `");
		},
	);

	test("rejects an undeclared argument instead of dropping it", async () => {
		await expect(globTool().execute("glob-glob-arg", { path: ".", glob: "*.ts" } as GlobToolInput)).rejects.toThrow(
			"glob has no `glob` argument; put the glob in `path`",
		);
	});

	test("matches only direct-child directories before limiting a trailing-slash glob", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "glob-directory-suffix-"));
		try {
			const directory = path.join(root, "match directory");
			const file = path.join(root, "match.txt");
			await fs.mkdir(path.join(directory, "match nested"), { recursive: true });
			await Bun.write(file, "newer matching file\n");
			await fs.utimes(directory, 1_000_000_000, 1_000_000_000);
			await fs.utimes(file, 1_100_000_000, 1_100_000_000);

			const tool = new GlobTool(toolSession(root));
			const result = await tool.execute("glob-directory-suffix", {
				path: `${root}/match*/`,
				hidden: true,
				gitignore: false,
				limit: 1,
			});

			expect(result.details?.files).toEqual(["match directory/"]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("prunes implicit .git directories, retains pointer files, and honors explicit .git patterns", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "glob-git-file-"));
		try {
			const worktree = path.join(root, "linked-worktree");
			const repository = path.join(root, "repository");
			await fs.mkdir(worktree);
			await fs.mkdir(path.join(repository, ".git"), { recursive: true });
			await fs.writeFile(path.join(worktree, ".git"), "gitdir: ../repository/.git/worktrees/linked-worktree\n");
			await fs.writeFile(path.join(worktree, ".hidden"), "ordinary hidden file\n");
			await fs.writeFile(path.join(repository, ".git", "config"), "[core]\n");

			const tool = new GlobTool(toolSession(root));
			const implicit = await tool.execute("glob-implicit-git-pruning", {
				path: `${root}/**/*`,
				hidden: true,
				gitignore: false,
			});
			expect(implicit.details?.files).toContain("linked-worktree/.git");
			expect(implicit.details?.files?.some(file => file.startsWith("repository/.git"))).toBe(false);
			const result = await tool.execute("glob-linked-worktree-git-file", {
				path: path.join(root, "*", ".git"),
				hidden: true,
				gitignore: false,
			});

			expect(result.details?.files?.toSorted()).toEqual(["linked-worktree/.git", "repository/.git/"]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("rejects a caller abort during preparation without launching a native scan", async () => {
		const controller = new AbortController();
		const statStarted = Promise.withResolvers<void>();
		const releaseStat = Promise.withResolvers<void>();
		let nativeStarted = false;
		const tool = globTool({
			stat: async () => {
				statStarted.resolve();
				await releaseStat.promise;
				throw new Error("Released blocked stat");
			},
			nativeGlob: async () => {
				nativeStarted = true;
				return { matches: [], totalMatches: 0 };
			},
		});
		const execution = tool.execute("glob-preparation-abort", { path: "." }, controller.signal);
		await statStarted.promise;
		controller.abort();
		await expect(execution).rejects.toThrow("Aborted");
		releaseStat.resolve();
		await Bun.sleep(0);
		expect(nativeStarted).toBe(false);
	});

	test("does not finish a timeout until the native scan has stopped", async () => {
		const timeoutObserved = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let nativeSettled = false;
		const tool = globTool({
			timeoutMs: 100,
			nativeGlob: async options => {
				if (!(options.signal instanceof AbortSignal)) throw new Error("Missing native cancellation signal");
				options.signal.addEventListener("abort", () => timeoutObserved.resolve(), { once: true });
				await timeoutObserved.promise;
				await release.promise;
				nativeSettled = true;
				throw new Error("GenericFailure, Aborted: Timeout");
			},
		});
		const execution = tool.execute("glob-timeout-cleanup", { path: "." });
		const settled = settledFlag(execution);
		await timeoutObserved.promise;
		await Bun.sleep(0);
		expect(settled()).toBe(false);

		release.resolve();
		const result = await execution;
		expect(nativeSettled).toBe(true);
		expect(textOf(result)).toContain("Glob timed out after 0.1s");
	});

	test("waits for every native scan to settle before rejecting an abort", async () => {
		const controller = new AbortController();
		const allStarted = Promise.withResolvers<void>();
		const allAborted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let started = 0;
		let aborted = 0;
		let settledScans = 0;
		const tool = globTool({
			timeoutMs: 5000,
			nativeGlob: async options => {
				if (!(options.signal instanceof AbortSignal)) throw new Error("Missing native cancellation signal");
				const abortObserved = Promise.withResolvers<void>();
				options.signal.addEventListener(
					"abort",
					() => {
						if (++aborted === 2) allAborted.resolve();
						abortObserved.resolve();
					},
					{ once: true },
				);
				if (++started === 2) allStarted.resolve();
				await abortObserved.promise;
				await release.promise;
				settledScans += 1;
				throw new Error("GenericFailure, Aborted: Signal");
			},
		});
		const execution = tool.execute(
			"glob-abort-cleanup",
			{ path: `.; ${path.dirname(process.cwd())}` },
			controller.signal,
		);
		const settled = settledFlag(execution);
		await allStarted.promise;
		controller.abort();
		await allAborted.promise;
		await Bun.sleep(0);
		expect(settled()).toBe(false);

		release.resolve();
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
		expect(settledScans).toBe(2);
	});

	test("suffix recovery rejects a caller abort after native completion", async () => {
		const controller = new AbortController();
		const nativeCompleted = Promise.withResolvers<void>();
		const releaseResult = Promise.withResolvers<void>();
		const execution = findUniqueWorkspaceSuffixWithGlobForTest(
			"target.ts",
			"/workspace",
			controller.signal,
			async () => {
				nativeCompleted.resolve();
				await releaseResult.promise;
				return { matches: [{ path: "nested/target.ts", fileType: FileType.File }], totalMatches: 1 };
			},
		);
		await nativeCompleted.promise;
		controller.abort();
		releaseResult.resolve();
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
	});
});

describe("GlobTool `!glob` exclusions", () => {
	function workspace(files: string[]): { root: TempDir; tool: GlobTool } {
		const root = TempDir.createSync("pi-glob-exclude-");
		for (const file of files) {
			fsSync.mkdirSync(path.dirname(path.join(root.path(), file)), { recursive: true });
			fsSync.writeFileSync(path.join(root.path(), file), "");
		}
		const session: ToolSession = {
			cwd: root.path(),
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		return { root, tool: new GlobTool(session) };
	}

	const FILES = ["src/a.ts", "src/a.test.ts", "src/gen/b.ts", "gen/c.ts", "docs/x.md"];

	test.each([
		{ path: "**/*.ts;!**/*.test.ts", files: ["gen/c.ts", "src/a.ts", "src/gen/b.ts"] },
		{ path: "**/*.ts !**/*.test.ts", files: ["gen/c.ts", "src/a.ts", "src/gen/b.ts"] },
		// A slashless name matches at any depth; `./gen` is anchored to cwd and leaves `src/gen` alone.
		{ path: "**/*.ts;!gen", files: ["src/a.test.ts", "src/a.ts"] },
		{ path: "**/*.ts;!./gen", files: ["src/a.test.ts", "src/a.ts", "src/gen/b.ts"] },
		// Rebased onto a deeper search root.
		{ path: "src/**/*.ts;!src/gen", files: ["src/a.test.ts", "src/a.ts"] },
		// Only exclusions: the whole workspace minus them.
		{ path: "!src;!gen", files: ["docs/", "docs/x.md"] },
	])("$path", async ({ path: searchPath, files }) => {
		const { root, tool } = workspace(FILES);
		using _root = root;
		const result = await tool.execute("glob-exclude", { path: searchPath });
		expect(result.details?.files?.toSorted()).toEqual([...files]);
	});

	test("an absolute exclusion applies to the roots it lies under", async () => {
		const { root, tool } = workspace(FILES);
		using _root = root;
		const result = await tool.execute("glob-exclude-abs", {
			path: `**/*.ts;!${path.join(root.path(), "src", "gen")}`,
		});
		expect(result.details?.files?.toSorted()).toEqual(["gen/c.ts", "src/a.test.ts", "src/a.ts"]);
	});

	test("an existing path whose name starts with `!` is globbed, not excluded", async () => {
		const { root, tool } = workspace(["!keep/a.md", "b.md"]);
		using _root = root;
		const result = await tool.execute("glob-bang-dir", { path: "!keep" });
		expect(result.details?.files).toEqual(["!keep/a.md"]);
	});
});

describe("GlobTool hard-cap limit notice", () => {
	const files5200 = Array.from({ length: 5200 }, (_, i) => `file-${String(i).padStart(3, "0")}.txt`);

	/** Native scan that, like the real one, returns at most `maxResults` matches; records each budget it was given. */
	function globToolWith(files: string[], scanBudgets: (number | undefined)[] = []): GlobTool {
		return globTool({
			nativeGlob: async options => {
				scanBudgets.push(options.maxResults);
				return {
					matches: files
						.slice(0, options.maxResults)
						.map(file => ({ path: file, mtime: 0, fileType: FileType.File })),
					totalMatches: files.length,
				};
			},
		});
	}

	const limitNotice = (result: AgentToolResult<GlobToolDetails>) => formatOutputNotice(result.details?.meta);

	/** A clamp report names the requested 6000 before the effective hard cap 5000. */
	const CLAMPED_FROM_6000 = /\b6000\b.*clamp.*\b5000\b/i;

	test("defaults to 200 and offers a larger usable result budget", async () => {
		const scanBudgets: (number | undefined)[] = [];
		const result = await globToolWith(files5200, scanBudgets).execute("glob-default", { path: "." });
		expect(scanBudgets).toEqual([200]);
		expect(result.details?.files).toHaveLength(200);
		expect(limitNotice(result)).toContain("200 results limit reached. Use limit=400 for more");
		expect(limitNotice(result)).not.toMatch(/clamp/i);
	});

	test.each([
		{ name: "an explicit hard cap", requested: 5000, clamped: false },
		{ name: "a limit above the hard cap", requested: 6000, clamped: true },
	])("caps a scan at 5000 with $name without suggesting a larger limit", async ({ requested, clamped }) => {
		const scanBudgets: (number | undefined)[] = [];
		const result = await globToolWith(files5200, scanBudgets).execute("glob-cap", { path: ".", limit: requested });
		expect(scanBudgets).toEqual([5000]);
		expect(result.details?.files).toHaveLength(5000);
		expect(limitNotice(result)).toContain("5000 results limit reached");
		expect(limitNotice(result)).not.toContain("Use limit=");
		expect(CLAMPED_FROM_6000.test(limitNotice(result))).toBe(clamped);
	});

	test("honors a requested limit above the default and below the hard cap", async () => {
		const scanBudgets: (number | undefined)[] = [];
		const result = await globToolWith(files5200, scanBudgets).execute("glob-larger", { path: ".", limit: 400 });
		expect(scanBudgets).toEqual([400]);
		expect(result.details?.files).toHaveLength(400);
		expect(limitNotice(result)).toContain("400 results limit reached. Use limit=800 for more");
		expect(limitNotice(result)).not.toMatch(/clamp/i);
	});

	test("discloses a requested clamp even when the corpus is smaller than the cap", async () => {
		const result = await globToolWith(files5200.slice(0, 50)).execute("glob-clamp-uncut", { path: ".", limit: 6000 });
		expect(result.details?.files).toHaveLength(50);
		expect(textOf(result)).toMatch(CLAMPED_FROM_6000);
	});

	test("retains an unreached clamp when the byte cap clips long paths", async () => {
		// Separate roots keep the directory chains from collapsing into one shared header.
		const longNames = files5200
			.slice(0, 50)
			.map((file, index) => `scope-${index}/${"directory/".repeat(180)}${file}`);
		const complete = formatGroupedPaths(longNames);
		expect(Buffer.byteLength(complete)).toBeGreaterThan(DEFAULT_MAX_BYTES);
		const result = await globToolWith(longNames).execute("glob-clamp-uncut-long", { path: ".", limit: 6000 });
		expect(result.details?.resultLimitReached).toBeUndefined();
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.files).toEqual(longNames);
		expect(result.details?.truncation?.totalBytes).toBe(Buffer.byteLength(complete));
		expect(result.details?.truncation?.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(textOf(result)).toMatch(CLAMPED_FROM_6000);
	});

	test("keeps the clamp notice in model-facing text when long paths overflow the byte cap", async () => {
		const longNames = files5200.map(file => `${"x".repeat(300)}-${file}`);
		const result = await globToolWith(longNames).execute("glob-clamp-long", { path: ".", limit: 6000 });
		const processed = await postProcessToolResult(result, "glob");
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(textOf(processed)).toMatch(CLAMPED_FROM_6000);
	});

	test("below the cap the doubled suggestion stays usable", async () => {
		const result = await globToolWith(files5200).execute("glob-below-cap", {
			path: ".",
			limit: 50,
			gitignore: false,
		});
		expect(limitNotice(result)).toContain("[50 results limit reached. Use limit=100 for more]");
	});
});

describe("GlobTool custom backend contract", () => {
	test.each([
		// A custom backend is third-party code that can hang forever, in glob() or in exists() (a cold SSH round
		// trip): the call must return at the deadline, and an unanswered exists() must not read as a missing root.
		{ name: "glob() never settles", hangExists: false },
		{ name: "exists() never settles", hangExists: true },
	])("reports a timeout, not absence, when $name", async ({ hangExists }) => {
		let receivedSignal: AbortSignal | undefined;
		const tool = globTool({
			timeoutMs: 150,
			operations: {
				exists: () => (hangExists ? Promise.withResolvers<boolean>().promise : true),
				glob: (_pattern, _cwd, options) => {
					receivedSignal = options.signal;
					return hangExists ? ["src/kept.ts"] : Promise.withResolvers<string[]>().promise;
				},
			},
		});
		const started = Date.now();
		const result = await tool.execute("glob-custom-deadline", { path: "src/**/*.ts" });
		expect(Date.now() - started).toBeLessThan(3000);
		if (!hangExists) expect(receivedSignal?.aborted).toBe(true);
		expect(result.details?.timedOut).toBe(true);
		expect(textOf(result)).toContain("timed out");
		// A zero-match scan that died mid-walk is not proof of absence.
		expect(textOf(result)).not.toContain("No files found");
	});

	test("applies the caller's hidden and gitignore policy through the backend options", async () => {
		// The backend reads both flags as decisions: a field that never arrives (undefined) is not the caller's `false`.
		const corpus = ["hidden", "gitignored", "plain"].flatMap(kind =>
			[0, 1, 2].map(i => (kind === "hidden" ? `src/.hidden-${i}.ts` : `src/${kind}-${i}.ts`)),
		);
		const tool = globTool({
			operations: {
				exists: () => true,
				glob: (_pattern, _cwd, options) =>
					corpus.filter(
						p =>
							!(options.hidden === false && p.includes("/.")) &&
							!(options.gitignore !== false && p.includes("gitignored-")),
					),
			},
		});
		const result = await tool.execute("glob-custom-policy-flags", {
			path: "src/**/*.ts",
			hidden: false,
			gitignore: false,
		});
		expect(textOf(result)).not.toContain(".hidden-");
		expect(textOf(result)).toContain("gitignored-");
		expect(result.details?.fileCount).toBe(6);
	});

	test("applies the caller's result limit inside the custom backend", async () => {
		// The tool re-caps the returned array at its own limit (keeping the oldest), so the backend slices from the end:
		// only a backend that honored `options.limit` returns the newest seven.
		const corpus = Array.from({ length: 20 }, (_, i) => `src/file-${String(i).padStart(2, "0")}.ts`);
		const tool = globTool({
			operations: { exists: () => true, glob: (_pattern, _cwd, options) => corpus.slice(-options.limit) },
		});
		const result = await tool.execute("glob-custom-policy-limit", { path: "src/**/*.ts", limit: 7 });
		expect(textOf(result)).toContain("file-19.ts");
		expect(textOf(result)).not.toContain("file-06.ts");
		expect(result.details?.fileCount).toBe(7);
	});
});
