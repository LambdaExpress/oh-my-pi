import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { mockFetch } from "../helpers/fetch-mock";
import { InternalUrlRouter } from "../../src/internal-urls/router";

function createSession(testDir: string, request: Parameters<typeof mockFetch>[0]): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	const artifactsDir = sessionFile.slice(0, -6);
	let nextArtifactId = 0;
	return {
		cwd: testDir,
		hasUI: false,
		fetch: mockFetch(request),
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => "*",
		allocateOutputArtifact: async () => {
			const id = String(nextArtifactId++);
			return { id, path: path.join(artifactsDir, `${id}.log`) };
		},
		settings: Settings.isolated({
			"fetch.enabled": true,
			"grep.contextBefore": 0,
			"grep.contextAfter": 0,
			"astGrep.enabled": true,
			"astEdit.enabled": true,
			"tools.commands": false,
		}),
	};
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(entry => (entry.type === "text" ? [entry.text ?? ""] : [])).join("\n");
}

function stubTextResponse(url: string, body: string | (() => string)) {
	return vi.fn<Parameters<typeof mockFetch>[0]>(input =>
		input === url
			? new Response(typeof body === "function" ? body() : body, { headers: { "content-type": "text/plain" } })
			: new Response(null, { status: 404 }),
	);
}

describe("search tools with external URL paths", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "search-url-paths-"));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	/** The `name` tool of a session whose fetches only answer `url` with `body`. */
	async function toolWith(name: string, url: string, body: string | (() => string)) {
		const request = stubTextResponse(url, body);
		const tool = (await createTools(createSession(testDir, request))).find(entry => entry.name === name);
		if (!tool) throw new Error(`${name} is not available`);
		return { tool, request };
	}

	it.each([
		["fetches a URL and greps the rendered text", "https://example.com/notes.txt", "https://example.com/notes.txt"],
		[
			"materializes a scheme-less www. scope like its canonical spelling",
			"www.example.com/notes.txt",
			"https://www.example.com/notes.txt",
		],
		[
			"repairs a collapsed https:/ scheme before materializing",
			"https:/example.com/notes.txt",
			"https://example.com/notes.txt",
		],
	])("search %s", async (_name, input, canonical) => {
		const { tool, request } = await toolWith("grep", canonical, "alpha\nremote needle\nomega\n");
		const text = resultText(await tool.execute("search-url", { pattern: "remote needle", path: input }));
		expect(text).toContain("remote needle");
		expect(text).not.toContain("Cannot search external URL");
		expect(request).toHaveBeenCalledWith(canonical, expect.anything());
	});

	it("refetches the same URL before each search", async () => {
		let body = "first needle\n";
		const { tool, request } = await toolWith("grep", "https://example.com/live.txt", () => body);
		const args = { pattern: "first|second", path: "https://example.com/live.txt" };
		const first = await tool.execute("search-url-first", args);
		body = "second needle\n";
		const second = await tool.execute("search-url-second", args);

		expect(resultText(first)).toContain("first needle");
		expect(resultText(second)).toContain("second needle");
		expect(resultText(second)).not.toContain("first needle");
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("search applies URL line-range selectors after materialization", async () => {
		const { tool } = await toolWith(
			"grep",
			"https://example.com/notes.txt",
			"outside before\nremote needle\noutside after\n",
		);
		const text = resultText(
			await tool.execute("search-url-range", {
				pattern: "outside|remote needle",
				path: "https://example.com/notes.txt:2-2",
			}),
		);
		expect(text).toContain("remote needle");
		expect(text).not.toContain("outside");
	});

	it("ast_edit rejects external URLs instead of staging read-cache files", async () => {
		const { tool } = await toolWith("ast_edit", "https://example.com/snippet.ts", "legacyWrap(x, value)\n");
		await expect(
			tool.execute("ast-edit-url", {
				ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
				paths: ["https://example.com/snippet.ts"],
			}),
		).rejects.toThrow("Cannot rewrite external URL");
	});

	it("ast_grep materializes URL content with the source extension", async () => {
		const { tool } = await toolWith(
			"ast_grep",
			"https://example.com/snippet.ts",
			"export function remoteNeedle() {\n\treturn 1;\n}\n",
		);
		const text = resultText(
			await tool.execute("ast-grep-url", { pat: "remoteNeedle", path: "https://example.com/snippet.ts" }),
		);
		expect(text).toContain("remoteNeedle");
		expect(text).not.toContain("Parse issues");
	});

	it.each([
		["an existing local directory named like a www. host", "www.example.com", "notes.txt"],
		["plain relative paths", "src", "notes.txt"],
	])("search prefers %s over URL materialization", async (_name, dir, file) => {
		const { tool, request } = await toolWith("grep", `https://${dir}/`, "remote body\n");
		await Bun.write(path.join(testDir, dir, file), "local needle\n");
		const target = dir === "src" ? `${dir}/${file}` : dir;
		expect(resultText(await tool.execute("search-local", { pattern: "local needle", path: target }))).toContain(
			"local needle",
		);
		expect(request).not.toHaveBeenCalled();
	});

	it("search rejects unsupported URL schemes explicitly", async () => {
		const { tool } = await toolWith("grep", "ftp://example.com/notes.txt", "remote body\n");
		await expect(
			tool.execute("search-url-ftp", { pattern: "needle", path: "ftp://example.com/notes.txt" }),
		).rejects.toThrow("Cannot search external URL");
	});
});

describe("glob unions of internal URLs and workspace paths", () => {
	let testDir: string;
	let localDir: string;
	let tool: GlobTool;
	const mixedPattern =
		"local://*backend*;AvatarLibrary/SettingsReadback/*;**/SettingsPage*;**/StreamingAssetsMode*;**/*Configuration*.cs";
	const expectedFiles = [
		"local://avatar-library-backend-notes.md",
		"AvatarLibrary/SettingsReadback/settings.html",
		"AvatarLibrary/Pages/SettingsPage.cs",
		"AvatarLibrary/Features/StreamingAssetsMode.cs",
		"Config/AppConfiguration.cs",
	];

	async function writeFixture(filePath: string, mtime: number): Promise<void> {
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, "fixture\n");
		await fs.utimes(filePath, mtime, mtime);
	}

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "glob-url-union-"));
		const session = createSession(testDir, () => new Response(null, { status: 404 }));
		localDir = resolveLocalRoot({ getArtifactsDir: () => session.getArtifactsDir!() });
		tool = new GlobTool(session);
		for (const [index, entry] of expectedFiles.entries()) {
			const filePath = entry.startsWith("local://")
				? path.join(localDir, entry.slice("local://".length))
				: path.join(testDir, entry);
			await writeFixture(filePath, 1_600_000_000 - index * 10);
		}
		await writeFixture(path.join(testDir, "unrelated.txt"), 1_600_000_100);
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("returns the real native-walk union for the reported mixed glob", async () => {
		const result = await tool.execute("mixed-glob", {
			path: mixedPattern,
			hidden: true,
			gitignore: false,
			limit: 120,
		});

		expect(result.details?.files).toEqual(expectedFiles);
		expect(resultText(result)).toContain("avatar-library-backend-notes.md");
		expect(resultText(result)).toContain("settings.html");
	});

	it("unions exact URL and workspace entries and reports a missing trailing filename", async () => {
		const result = await tool.execute("exact-mixed-glob", {
			path: "local://avatar-library-backend-notes.md;AvatarLibrary/SettingsReadback/settings.html;missing.txt",
			gitignore: false,
		});

		expect(result.details?.files).toEqual(expectedFiles.slice(0, 2));
		expect(result.details?.missingPaths).toEqual(["missing.txt"]);
	});

	it("deduplicates overlapping targets before applying the globally ranked limit", async () => {
		const result = await tool.execute("mixed-glob-limit", {
			path: `${mixedPattern};AvatarLibrary/SettingsReadback/settings.html`,
			hidden: true,
			gitignore: false,
			limit: 2,
		});

		expect(result.details?.files).toEqual(expectedFiles.slice(0, 2));
		expect(result.details?.truncated).toBe(true);
	});

	it("preserves literal URL and workspace semicolons alongside brace-glob commas", async () => {
		await writeFixture(path.join(localDir, "avatar;backend.md"), 1_600_000_200);
		await writeFixture(path.join(localDir, "scratch,copy.md"), 1_600_000_195);
		await writeFixture(path.join(testDir, "backend.md"), 1_600_000_210);
		await writeFixture(path.join(testDir, "a;b.txt"), 1_600_000_190);
		await writeFixture(path.join(testDir, "src", "a.txt"), 1_600_000_180);
		await writeFixture(path.join(testDir, "src", "b.txt"), 1_600_000_170);
		await writeFixture(path.join(testDir, "src", "c.txt"), 1_600_000_220);

		const literal = await tool.execute("literal-url", {
			path: "local://avatar;backend.md",
			gitignore: false,
		});
		expect(literal.details?.files).toEqual(["local://avatar;backend.md"]);

		const mixed = await tool.execute("literal-mixed-glob", {
			path: "local://avatar;backend.md;a;b.txt;local://scratch,copy.md;src/{a,b}.txt",
			gitignore: false,
		});
		expect(mixed.details?.files).toEqual([
			"local://avatar;backend.md",
			"local://scratch,copy.md",
			"a;b.txt",
			"src/a.txt",
			"src/b.txt",
		]);
	});

	it("composes brace and semicolon pattern lists under a bare URL root without dropping its slashes", async () => {
		await writeFixture(path.join(localDir, "a;b.md"), 1_600_000_300);
		await writeFixture(path.join(localDir, "c.md"), 1_600_000_290);
		await writeFixture(path.join(localDir, "other.txt"), 1_600_000_280);
		const result = await tool.execute("url-root-pattern-list", {
			path: "local://{a;b,c}.md;local://*.txt",
			gitignore: false,
		});
		expect(result.details?.files).toEqual(["local://a;b.md", "local://c.md", "local://other.txt"]);
	});

	it("reports missing mixed targets while retaining surviving URL and workspace matches", async () => {
		const result = await tool.execute("mixed-glob-missing", {
			path: `${mixedPattern};missing/**/*.txt`,
			gitignore: false,
		});
		expect(result.details?.files).toEqual(expectedFiles);
		expect(result.details?.missingPaths).toEqual(["missing/**/*.txt"]);

		const missingFile = await tool.execute("url-glob-missing-file", {
			path: "local://*backend*;missing.txt",
			gitignore: false,
		});
		expect(missingFile.details?.files).toEqual([expectedFiles[0]]);
		expect(missingFile.details?.missingPaths).toEqual(["missing.txt"]);

		await expect(
			tool.execute("mixed-glob-all-missing", {
				path: "local://missing/*.md;missing/**/*.txt",
				gitignore: false,
			}),
		).rejects.toThrow(ToolError);
	});

	it("keeps URL access-tier refusals fatal instead of treating them as missing targets", async () => {
		const router = InternalUrlRouter.instance();
		const resolve = vi.fn(async (url: { href: string }) => ({
			url: url.href,
			content: "",
			contentType: "text/plain" as const,
			isDirectory: true,
		}));
		router.register({
			scheme: "exec-only-search",
			spec: { backing: "remote", selectors: "none", immutable: true, readTier: "exec" },
			resolve,
		});
		// Fixed SSH transfer reads now need only read approval; use an actual higher-tier scheme at read tier.
		const approval = vi.spyOn(tool, "approval").mockReturnValue("read");
		try {
			await expect(
				tool.execute("restricted-mixed-glob", {
					path: "exec-only-search://fixture/root/*.md;AvatarLibrary/SettingsReadback/*",
					gitignore: false,
				}),
			).rejects.toMatchObject({ code: "EACCES" });
			expect(resolve).not.toHaveBeenCalled();
		} finally {
			approval.mockRestore();
			router.unregister("exec-only-search");
		}
	});
});
