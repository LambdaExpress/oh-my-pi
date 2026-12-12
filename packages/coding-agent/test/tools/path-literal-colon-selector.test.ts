import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { splitPathAndSel } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import {
	expandPath,
	probeLiteralPathExists,
	resolveToCwd,
	splitPathAndSelPreferringLiteral,
	splitPathAndSelPreferringLiteralSync,
} from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { GrepOutputMode } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runGrepCommand } from "../../src/cli/grep-cli";
import { GrepTool } from "../../src/tools/grep";
import { initTheme } from "../../src/ui/theme/service";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text)
		.join("\n");
}

let temp: TempDir;
let session: ToolSession;
beforeEach(() => {
	temp = TempDir.createSync("omp-colon-path-");
	session = {
		cwd: temp.path(),
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"grep.contextBefore": 0,
			"grep.contextAfter": 0,
			"read.summarize.enabled": false,
			"edit.mode": "patch",
		}),
	};
});
afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	temp.removeSync();
});

async function write(file: string, body: string | Uint8Array): Promise<string> {
	const absolute = path.join(session.cwd, file);
	await Bun.write(absolute, body);
	return absolute;
}

async function read(file: string): Promise<string> {
	return text(await new ReadTool(session).execute("read-colon", { path: file }));
}

async function grep(file: string, pattern = "needle"): Promise<string> {
	return text(await new GrepTool(session).execute("grep-colon", { path: file, pattern }));
}

async function expectBothSplits(file: string, expected: { path: string; sel?: string }) {
	expect(await splitPathAndSelPreferringLiteral(file, session.cwd)).toEqual(expected);
	expect(splitPathAndSelPreferringLiteralSync(file, session.cwd)).toEqual(expected);
}

async function underWindows(run: () => Promise<void>) {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	try {
		await run();
	} finally {
		Object.defineProperty(process, "platform", descriptor);
	}
}

const posixOnly = process.platform === "win32";
const emptyZip = new Uint8Array(22);
emptyZip.set([0x50, 0x4b, 0x05, 0x06]);
const sqliteHeader = new Uint8Array(4096);
sqliteHeader.set(Buffer.from("SQLite format 3\0"));

describe("literal colon filename resolution (#4618)", () => {
	it("interprets a range until a real literal name exists, unlike the strict splitter", async () => {
		const file = "notes:1-2";
		const strict = { path: "notes", sel: "1-2" };
		expect(splitPathAndSel(file)).toEqual(strict);
		await expectBothSplits(file, strict);
		await write("notes", "base line\n");
		await write(file, "literal file\n");
		await expectBothSplits(file, { path: file });
		const output = await read(file);
		expect(output).toContain("literal file");
		expect(output).not.toContain("base line");
	});

	it("prefers raw-looking names and dangling symlinks", async () => {
		await write("log:raw", "literal raw file\n");
		await expectBothSplits("log:raw", { path: "log:raw" });
		const dangling = path.join(session.cwd, "missing:1-2");
		await fs.promises.symlink(path.join(session.cwd, "missing"), dangling);
		expect(await probeLiteralPathExists(dangling, session.cwd)).toBe("exists");
		await expectBothSplits(dangling, { path: dangling });
	});

	it("treats overlong components as missing so delimited splits can continue (#7597)", async () => {
		expect(await probeLiteralPathExists("x".repeat(300), session.cwd)).toBe("missing");
	});

	it("uses only confirmed Windows literal paths, not an indeterminate lstat", async () => {
		const file = "base.txt:1-2";
		const absolute = await write(file, "stream\n");
		await underWindows(async () => {
			await expectBothSplits(file, { path: file });
			await fs.promises.rm(absolute);
			const busy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
			spyOn(fs.promises, "lstat").mockRejectedValue(busy);
			spyOn(fs, "lstatSync").mockImplementation(() => {
				throw busy;
			});
			await expectBothSplits(file, { path: "base.txt", sel: "1-2" });
		});
	});

	it("preserves a range if Windows lstat reports a nonexistent NTFS stream as present", async () => {
		const base = await write("notes.md", "line one\nline two\nline three\n");
		const stream = `${base}:1-2`;
		const stat = await fs.promises.lstat(base);
		const { lstatSync } = fs;
		const { lstat } = fs.promises;
		const bunFile = Bun.file.bind(Bun);
		await underWindows(async () => {
			spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike) =>
				String(file) === stream ? stat : lstat(file)) as typeof lstat);
			spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike) =>
				String(file) === stream ? stat : lstatSync(file)) as typeof lstatSync);
			spyOn(Bun, "file").mockImplementation((source, options) => {
				const file = bunFile(source as string, options);
				if (source === stream) file.stat = async () => stat;
				return file;
			});
			await expectBothSplits(stream, { path: base, sel: "1-2" });
			const output = await read(stream);
			expect(output).toContain("line one");
			expect(output).toContain("line two");
			expect(output).not.toContain("ENOENT");
		});
	});

	it.skipIf(posixOnly)("handles escapes before testing the literal path in read and grep", async () => {
		const file = "dir/a\\ b:1-2";
		await write("dir/a b:1-2", "escaped literal needle\n");
		await expectBothSplits(file, { path: file });
		for (const output of [await read(file), await grep(file)]) expect(output).toContain("escaped literal needle");
	});

	it.each([
		["data.zip", emptyZip, true],
		["notes.db", sqliteHeader, false],
	] as const)("prefers a literal colon file to the virtual resolver for %s", async (base, bytes, searchable) => {
		await write(base, bytes);
		const file = await write(`${base}:1-2`, "literal file needle\n");
		expect(await read(file)).toContain("literal file needle");
		if (searchable) expect(await grep(file)).toContain("literal file needle");
	});

	it("keeps a literal file name containing the grep path-list separator", async () => {
		const file = await write("a;b:1-2", "literal semicolon needle\n");
		expect(await grep(file)).toContain("literal semicolon needle");
	});

	it.each(["{proposal} {acme} offer.md", "a;b[1].md"])("ranges a literal glob-shaped grep path: %s", async name => {
		const file = await write(name, "needle included\nignored\nneedle excluded\n");
		const output = await grep(`${file}:1-2`);
		expect(output).toContain("needle included");
		expect(output).not.toContain("needle excluded");
	});

	it("honors line selectors in read and grep when only the base file exists", async () => {
		const lines = ["first row", "needle one", "needle two", ...Array(35).fill("other row"), "needle excluded"];
		const file = await write("notes.txt", lines.join("\n"));
		const noncanonical = `${path.dirname(file).replaceAll("\\", "/")}/./notes.txt:2-3`;
		for (const output of [await read(`${file}:2-3`), await grep(noncanonical)]) {
			expect(output).toContain("needle one");
			expect(output).toContain("needle two");
			expect(output).not.toContain("needle excluded");
		}
	});
});

describe("leading-colon path recovery (#5508)", () => {
	it.each(["/tmp/file", "./file", "../file"])("strips the stray colon before %s", name => {
		expect(resolveToCwd(`:${name}`, session.cwd)).toBe(resolveToCwd(name, session.cwd));
	});

	it.each(["C:\\repo\\file.ts", ".\\src", "..\\sibling", "\\\\server\\share"])(
		"strips a colon before Windows path %s (#5624)",
		name => {
			expect(expandPath(`:${name}`)).toBe(name);
		},
	);

	it.each([":raw", ":name.txt", ":cache"])("keeps a colon that is not a mangled path prefix: %s", name => {
		expect(expandPath(name)).toBe(name);
		expect(resolveToCwd(name, session.cwd)).toBe(path.join(session.cwd, name));
	});

	it("lets read and grep open a file addressed with a leading colon", async () => {
		const file = await write("notes.txt", "needle here\n");
		for (const output of [await read(`:${file}`), await read(":./notes.txt"), await grep(`:${file}`)]) {
			expect(output).toContain("needle here");
		}
	});

	it("lets edit update a file addressed with a leading colon", async () => {
		const file = await write("notes.txt", "old text\nkeep me\n");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: session.cwd });
		const result = await new EditTool(session).execute("edit-colon", {
			path: `:${file}`,
			edits: [{ op: "update", diff: "@@\n-old text\n+new text" }],
		});
		expect(result.isError).toBeFalsy();
		expect(await Bun.file(file).text()).toBe("new text\nkeep me\n");
	});

	it("lets the grep CLI search an absolute path with a leading colon (#5624)", async () => {
		initTheme();
		const file = await write("notes.txt", "needle here\n");
		const output: string[] = [];
		for (const method of ["log", "error"] as const) {
			spyOn(console, method).mockImplementation((...args: unknown[]) => {
				output.push(args.map(String).join(" "));
			});
		}
		await runGrepCommand({
			pattern: "needle",
			path: `:${file}`,
			limit: 20,
			context: 2,
			mode: GrepOutputMode.Content,
			gitignore: true,
		});
		expect(output.join("\n")).toContain(`Searching in: ${file}`);
		expect(output.join("\n")).toContain("needle here");
	});
});

it("names the expected path type for non-string input (#16618)", () => {
	expect(() => resolveToCwd(123 as never, session.cwd)).toThrow("Expected a file path string; got number.");
	expect(() => expandPath(null as never)).toThrow("Expected a file path string; got null.");
});

describe("workspace suffix recovery and oversized native ranges", () => {
	it("reads a unique workspace suffix candidate and discloses the correction", async () => {
		const candidateDir = path.join(session.cwd, "fixtures");
		await fs.promises.mkdir(candidateDir, { recursive: true });
		await Bun.write(path.join(candidateDir, ".lsp.json"), "fixture-only content\n");

		const tool = new ReadTool(session);
		const result = await tool.execute("read-missing-with-suggestion", { path: ".lsp.json" });
		const output = text(result);

		expect(output).toContain("fixture-only content");
		expect(output).toContain("'.lsp.json'");
		expect(output).toContain("fixtures/.lsp.json");
		expect(result.details?.suffixResolution).toEqual({ from: ".lsp.json", to: "fixtures/.lsp.json" });
	});

	it("omits suffix suggestions when multiple candidates are ambiguous", async () => {
		await fs.promises.mkdir(path.join(session.cwd, "one"), { recursive: true });
		await fs.promises.mkdir(path.join(session.cwd, "two"), { recursive: true });
		await Bun.write(path.join(session.cwd, "one", ".lsp.json"), "first candidate\n");
		await Bun.write(path.join(session.cwd, "two", ".lsp.json"), "second candidate\n");

		const tool = new ReadTool(session);
		await expect(tool.execute("read-missing-ambiguous", { path: ".lsp.json" })).rejects.toThrow(
			/^Path '\.lsp\.json' not found$/,
		);
	});

	it("prefers an exact path when a nested suffix candidate also exists", async () => {
		await fs.promises.mkdir(path.join(session.cwd, "fixtures"), { recursive: true });
		await Bun.write(path.join(session.cwd, ".lsp.json"), "exact content\n");
		await Bun.write(path.join(session.cwd, "fixtures", ".lsp.json"), "nested content\n");

		const tool = new ReadTool(session);
		const output = text(await tool.execute("read-exact-over-suffix", { path: ".lsp.json" }));

		expect(output).toContain("exact content");
		expect(output).not.toContain("nested content");
	});

	it("opens a suffix-matched nested archive and discloses the correction", async () => {
		const candidateDir = path.join(session.cwd, "fixtures");
		await fs.promises.mkdir(candidateDir, { recursive: true });
		await Bun.write(path.join(candidateDir, "bundle.zip"), emptyZip);

		const tool = new ReadTool(session);
		const result = await tool.execute("read-missing-archive", { path: "bundle.zip" });
		const output = text(result);

		// Archive listing output (not raw bytes) proves the resolved archive was
		// opened as an archive; the notice reports the substituted path.
		expect(output).toContain("(empty archive directory)");
		expect(output).toContain("'bundle.zip'");
		expect(output).toContain("fixtures/bundle.zip");
		expect(result.details?.suffixResolution).toEqual({ from: "bundle.zip", to: "fixtures/bundle.zip" });
		expect(result.details?.resolvedPath).toBe(path.join(candidateDir, "bundle.zip"));
	});

	it("opens a suffix-matched SQLite database and discloses the correction", async () => {
		const candidateDir = path.join(session.cwd, "fixtures");
		await fs.promises.mkdir(candidateDir, { recursive: true });
		const candidateDb = path.join(candidateDir, "data.db");
		const db = new Database(candidateDb);
		db.exec("CREATE TABLE widgets (id INTEGER PRIMARY KEY, label TEXT)");
		db.close();

		const tool = new ReadTool(session);
		const result = await tool.execute("read-missing-sqlite", { path: "data.db" });
		const output = text(result);

		// The table list (not the raw header bytes) proves the resolved file was
		// opened as a database; the notice reports the substituted path.
		expect(output).toContain("widgets (0 rows)");
		expect(output).toContain("'data.db'");
		expect(output).toContain("fixtures/data.db");
		expect(result.details?.suffixResolution).toEqual({ from: "data.db", to: "fixtures/data.db" });
		expect(result.details?.resolvedPath).toBe(candidateDb);
	});

	it.skipIf(process.platform !== "win32")(
		"searches a late range in an oversized physical file selected by an absolute Windows path",
		async () => {
			const absolute = path.win32.resolve(session.cwd, "oversized-range.txt");
			const filler = "filler text keeps this physical file beyond the native grep window ";
			const lines = Array.from({ length: 65_000 }, (_, index) => {
				if (index === 100) return "early-outside-needle";
				if (index === 60_000) return "late-in-range-needle";
				return `${filler}${String(index).padStart(5, "0")}`;
			});
			await fs.promises.writeFile(absolute, `${lines.join("\n")}\n`);
			const fileSize = (await fs.promises.stat(absolute)).size;
			expect(fileSize).toBeGreaterThan(4 * 1024 * 1024);

			const tool = new GrepTool(session);
			const result = await tool.execute("grep-oversized-late-range", {
				pattern: "needle",
				path: `${absolute}:60000-60020`,
			});
			const output = text(result);

			expect(output).toContain("late-in-range-needle");
			expect(output).not.toContain("early-outside-needle");
			expect(output).not.toContain("Searched only the first 4MB");
		},
	);
});
