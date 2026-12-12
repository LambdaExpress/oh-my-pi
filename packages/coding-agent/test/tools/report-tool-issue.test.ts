import { Database } from "bun:sqlite";
import * as os from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createReportIssueTool, REPORT_ISSUE_DIRECTORY } from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgDevAutoqa } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	__resetAutoQaFlushStateForTests,
	isReportIssueToolCall,
	flushGrievances,
	isAutoQaEnabled,
} from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import * as piUtils from "@oh-my-pi/pi-utils";
import { type FetchHandler, mockFetch } from "../helpers/fetch-mock";

function openTempDb(): Database {
	const db = new Database(":memory:");
	db.run(`
		CREATE TABLE IF NOT EXISTS grievances (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			model TEXT NOT NULL,
			version TEXT NOT NULL,
			tool TEXT NOT NULL,
			report TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			pushed INTEGER NOT NULL DEFAULT 0,
			push_error TEXT,
			source TEXT
		);
	`);
	return db;
}

/** Rows the collector permanently refused — parked, never retried. */
function selectRejected(db: Database): Array<{ id: number; push_error: string }> {
	return db.prepare("SELECT id, push_error FROM grievances WHERE pushed = -1 ORDER BY id ASC").all() as Array<{
		id: number;
		push_error: string;
	}>;
}

function insertGrievance(db: Database, tool: string, report: string): number {
	const info = db
		.prepare("INSERT INTO grievances (model, version, tool, report) VALUES (?, ?, ?, ?)")
		.run("test-model", "test-version", tool, report);
	return Number(info.lastInsertRowid);
}

function selectIds(db: Database, pushed?: 0 | 1): number[] {
	return db
		.query<{ id: number }, [number | null, number | null]>(
			"SELECT id FROM grievances WHERE ? IS NULL OR pushed = ? ORDER BY id",
		)
		.all(pushed ?? null, pushed ?? null)
		.map(row => row.id);
}

function pushSettings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"dev.autoqa": true,
		// Consent is the push opt-in; `granted` is what `resolvePushConfig`
		// gates on (or `PI_AUTO_QA_PUSH=1` for headless overrides).
		"dev.autoqaConsent": "granted",
		"dev.autoqaPush.endpoint": "https://qa.example.com/grievances",
		...overrides,
	});
}

let originalPiAutoQa: string | undefined;

function restoreAutoQaEnv(): void {
	if (originalPiAutoQa === undefined) {
		delete Bun.env.PI_AUTO_QA;
		return;
	}
	Bun.env.PI_AUTO_QA = originalPiAutoQa;
}

/** Pin the home directory and login name the redaction reads. */
function stubIdentity(home: string, username: string): void {
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.spyOn(os, "userInfo").mockReturnValue({ username, uid: 501, gid: 20, shell: "/bin/zsh", homedir: home });
}

describe("flushGrievances", () => {
	let db: Database;

	beforeEach(() => {
		__resetAutoQaFlushStateForTests();
		originalPiAutoQa = Bun.env.PI_AUTO_QA;
		delete Bun.env.PI_AUTO_QA;
		db = openTempDb();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		__resetAutoQaFlushStateForTests();
		restoreAutoQaEnv();
		db.close();
	});

	const enablement: [string | undefined, Record<string, unknown>, boolean][] = [
		["0", { "dev.autoqa": true }, false],
		["1", { "dev.autoqa": false }, true],
		[undefined, {}, true],
		[undefined, { "dev.autoqaConsent": "denied" }, true],
		[undefined, { "dev.autoqa": true, "dev.autoqaConsent": "denied" }, true],
		[undefined, { "dev.autoqa": false }, false],
	];
	it.each(enablement)("enables auto QA according to env %s and settings %j", (env, settings, enabled) => {
		if (env !== undefined) Bun.env.PI_AUTO_QA = env;
		const configured = Settings.isolated(env === undefined ? settings : {});
		if (env !== undefined) cfgDevAutoqa.set(configured, !enabled);
		expect(isAutoQaEnabled(configured)).toBe(enabled);
	});

	const flush = (fetch: FetchHandler, settings = pushSettings()) =>
		flushGrievances(db, settings, { fetch: mockFetch(fetch) });

	it.each([{ "dev.autoqaConsent": "denied" }, { "dev.autoqaPush.endpoint": "" }])(
		"skips network and preserves queued rows with %j",
		async overrides => {
			insertGrievance(db, "glob", "weird ordering");
			const fetch = vi.fn(async () => new Response());
			expect(await flush(fetch, pushSettings(overrides))).toEqual({ pushed: 0, ok: false, skipped: true });
			expect(fetch).not.toHaveBeenCalled();
			expect(selectIds(db, 0)).toEqual([1]);
		},
	);

	it.each(["test-token", undefined])("posts pending rows and marks them sent (token %s)", async token => {
		const installId = "11111111-2222-3333-4444-555555555555";
		vi.spyOn(piUtils, "getInstallId").mockReturnValue(installId);
		insertGrievance(db, "glob", "weird ordering");
		const fetch = vi.fn(async (_input: string | URL | Request, _init: RequestInit | undefined) => new Response());
		const result = await flush(fetch, token ? pushSettings({ "dev.autoqaPush.token": token }) : undefined);
		expect(result).toEqual({ pushed: 1, ok: true });
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0]!;
		expect(String(url)).toBe("https://qa.example.com/grievances");
		expect(init?.method).toBe("POST");
		const headers = new Headers(init?.headers);
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("authorization")).toBe(token ? `Bearer ${token}` : null);
		const body = JSON.parse(String(init?.body));
		expect(body).toMatchObject({
			agent: { name: "omp", version: expect.any(String) },
			installId,
			platform: expect.any(String),
			arch: expect.any(String),
			entries: [{ id: 1, model: "test-model", version: "test-version", tool: "glob", report: "weird ordering" }],
		});
		expect(body).not.toHaveProperty("host");
		expect(selectIds(db, 1)).toEqual([1]);
		expect(selectIds(db, 0)).toEqual([]);
	});

	it.each([401, 500])("keeps rows queued on HTTP %i failures", async status => {
		insertGrievance(db, "glob", "failed");
		const fetch = vi.fn(async () => new Response("nope", { status }));
		expect(await flush(fetch)).toEqual({ pushed: 0, ok: false, error: `HTTP ${status}: nope` });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(selectIds(db, 0)).toEqual([1]);
		expect(selectRejected(db)).toEqual([]);
	});

	it("clamps an over-long tool name at send time and keeps the full line in the report", async () => {
		// Recorded by an older build that stored a whole sentence as the tool
		// name; the collector rejects the batch above 128 UTF-8 bytes.
		const prose =
			"eval içindeki tool.glob exact ve var olmayan yolu çağırınca beklenmedik şekilde RuntimeError fırlatıyor, sessizce boş dönmüyor";
		insertGrievance(db, prose, "glob threw instead of returning empty");

		interface SentEntry {
			tool: string;
			report: string;
		}
		let entries: SentEntry[] = [];
		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			const payload: { entries: SentEntry[] } = JSON.parse(String(init?.body));
			entries = payload.entries;
			const oversized = entries.some(e => Buffer.byteLength(e.tool, "utf8") > 128);
			return new Response(oversized ? "tool exceeds 128 bytes" : "", { status: oversized ? 400 : 200 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: 1, ok: true });
		expect(Buffer.byteLength(entries[0]?.tool ?? "", "utf8")).toBeLessThanOrEqual(128);
		expect(prose.startsWith(entries[0]?.tool ?? "")).toBe(true);
		// Truncation happens on a code-point boundary, never mid-character.
		expect(entries[0]?.tool ?? "").not.toContain("\ufffd");
		// The clamped prefix isn't the report — the full original line is.
		expect(entries[0]?.report).toBe(`${prose}\nglob threw instead of returning empty`);
		expect(selectIds(db, 1)).toEqual([1]);
	});

	it("parks a permanently rejected row and drains the rest of the backlog", async () => {
		// Reproduces #13091: the oldest row is refused, so before the fix every
		// later flush re-sent the same first batch and nothing ever shipped.
		for (let i = 0; i < 6; i++) insertGrievance(db, i === 0 ? "poison" : "read", `report-${i}`);

		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			const payload: { entries: Array<{ tool: string }> } = JSON.parse(String(init?.body));
			const bad = payload.entries.findIndex(e => e.tool === "poison");
			return bad >= 0
				? new Response(`{"error":"entries[${bad}].tool rejected"}`, { status: 400 })
				: new Response("", { status: 200 });
		});

		const settings = pushSettings();
		const result = await flush(fetchSpy, settings);

		expect(result).toEqual({
			pushed: 5,
			ok: true,
			rejected: 1,
			error: 'HTTP 400: {"error":"entries[0].tool rejected"}',
		});
		expect(selectIds(db, 1)).toEqual([2, 3, 4, 5, 6]);
		expect(selectRejected(db)).toEqual([{ id: 1, push_error: 'HTTP 400: {"error":"entries[0].tool rejected"}' }]);
		expect(selectIds(db, 0)).toEqual([]);

		// A later session finds nothing to send — the parked row is not retried.
		__resetAutoQaFlushStateForTests();
		fetchSpy.mockClear();
		const second = await flush(fetchSpy, settings);
		expect(second).toEqual({ pushed: 0, ok: true });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("drains mid-flight inserts in a follow-up batch within the same loop", async () => {
		insertGrievance(db, "glob", "first");

		const fetchEntered = Promise.withResolvers<void>();
		const releaseFirstFetch = Promise.withResolvers<Response>();
		let fetchCount = 0;
		const fetchSpy = vi.fn(() => {
			fetchCount += 1;
			if (fetchCount === 1) {
				fetchEntered.resolve();
				return releaseFirstFetch.promise;
			}
			// Subsequent loop iterations resolve immediately so the worker
			// finishes draining without manual coordination per batch.
			return Promise.resolve(new Response("", { status: 200 }));
		});

		const flushPromise = flush(fetchSpy);
		await fetchEntered.promise;

		// New grievance written by a concurrent tool call while the push is in flight.
		insertGrievance(db, "read", "second");

		releaseFirstFetch.resolve(new Response("", { status: 200 }));
		const result = await flushPromise;

		// Both rows shipped — the worker looped, the second batch picked up
		// the row that landed mid-flight.
		expect(result).toEqual({ pushed: 2, ok: true });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(selectIds(db, 0)).toEqual([]);
		expect(selectIds(db, 1)).toEqual([1, 2]);
	});

	it("collapses concurrent callers onto a single in-flight push", async () => {
		insertGrievance(db, "glob", "single-flight");

		const releaseFetch = Promise.withResolvers<Response>();
		const fetchSpy = vi.fn(() => releaseFetch.promise);

		const settings = pushSettings();
		const first = flush(fetchSpy, settings);
		const second = flush(fetchSpy, settings);

		releaseFetch.resolve(new Response("", { status: 200 }));
		const [a, b] = await Promise.all([first, second]);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(a).toEqual({ pushed: 1, ok: true });
		expect(b).toBe(a);
		expect(selectIds(db, 0)).toEqual([]);
		expect(selectIds(db, 1)).toEqual([1]);
	});

	it("skips the next push within the failure cooldown window", async () => {
		insertGrievance(db, "glob", "first");
		const fetchSpy = vi.fn(async () => new Response("nope", { status: 500 }));

		const settings = pushSettings();
		const firstResult = await flush(fetchSpy, settings);
		const secondResult = await flush(fetchSpy, settings);

		expect(firstResult).toEqual({ pushed: 0, ok: false, error: "HTTP 500: nope" });
		expect(secondResult).toEqual({ pushed: 0, ok: false, skipped: true });
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(selectIds(db, 0)).toEqual([1]);
	});

	it("drains a backlog larger than the batch size in multiple POSTs", async () => {
		// Seed >1 batch worth (FLUSH_BATCH_SIZE = 50) so the worker has to loop.
		// 127 chosen to land on a non-multiple boundary (2 full batches + a
		// partial final one), exercising both the LIMIT semantics and the
		// "remainder smaller than batch" tail.
		const total = 127;
		for (let i = 0; i < total; i++) insertGrievance(db, "glob", `report-${i}`);

		const seenBatchSizes: number[] = [];
		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			const body = JSON.parse(String(init?.body)) as { entries: unknown[] };
			seenBatchSizes.push(body.entries.length);
			return new Response("", { status: 200 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: total, ok: true });
		// Three batches: 50 + 50 + 27.
		expect(seenBatchSizes).toEqual([50, 50, 27]);
		expect(fetchSpy).toHaveBeenCalledTimes(3);
		expect(selectIds(db, 0)).toEqual([]);
		expect(selectIds(db, 1).length).toBe(total);
	});

	it("stops the loop on a mid-batch failure and preserves unpushed rows", async () => {
		// Two batches' worth — first batch ships, second batch errors. The
		// pushed-so-far count surfaces in the result and only the unsent
		// rows stay flagged unpushed.
		const firstBatch = 50;
		const secondBatch = 10;
		for (let i = 0; i < firstBatch + secondBatch; i++) insertGrievance(db, "glob", `r-${i}`);

		let call = 0;
		const fetchSpy = vi.fn(() => {
			call += 1;
			return new Response("", { status: call === 1 ? 200 : 500 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: firstBatch, ok: false, error: "HTTP 500" });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(selectIds(db, 1).length).toBe(firstBatch);
		expect(selectIds(db, 0).length).toBe(secondBatch);
	});

	it("redacts the home directory from rows recorded before record-time redaction", async () => {
		stubIdentity("/Users/jdoe", "jdoe");
		insertGrievance(db, "read /Users/jdoe/notes.md", "selector dropped /Users/jdoe/notes.md:4");

		let sentBody: unknown;
		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			sentBody = JSON.parse(String(init?.body));
			return new Response("", { status: 200 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: 1, ok: true });
		expect(sentBody).toMatchObject({
			entries: [{ tool: "read ~/notes.md", report: "selector dropped ~/notes.md:4" }],
		});
	});
});

describe("isReportIssueToolCall", () => {
	it("detects direct and shell report_issue calls only", () => {
		expect(isReportIssueToolCall({ name: "report_issue" })).toBe(true);
		expect(isReportIssueToolCall({ name: "bash", arguments: { command: "report_issue something went wrong" } })).toBe(
			true,
		);
		expect(isReportIssueToolCall({ name: "resolve" })).toBe(false);
		expect(isReportIssueToolCall({ name: "bash", arguments: { command: "echo report_issue" } })).toBe(false);
		expect(isReportIssueToolCall({ name: "bash" })).toBe(false);
	});
});

describe("local report_issue mounted command", () => {
	let issueDir: string;

	it("targets the repository issues directory by default", () => {
		expect(REPORT_ISSUE_DIRECTORY).toBe("D:\\project\\oh-my-pi\\issues");
	});

	beforeEach(async () => {
		issueDir = await fs.mkdtemp(path.join(os.tmpdir(), "report-tool-issue-"));
	});

	afterEach(async () => {
		await fs.rm(issueDir, { recursive: true, force: true });
	});

	function session(): ToolSession {
		return {
			cwd: "D:\\project\\MistChess",
			getActiveModelString: () => "openai/test-model",
			getSessionFile: () => "C:\\sessions\\repro.jsonl",
			settings: Settings.isolated({
				"dev.autoqa": true,
				"dev.autoqaConsent": "denied",
			}),
		} as ToolSession;
	}

	function reproducibleReport(tool = "read"): string {
		return `${tool}
## Summary
The raw selector was treated as part of the filesystem path.

## Steps to Reproduce
1. Create \`.config/dotnet-tools.json\`.
2. Call read with \`{"path":".config/dotnet-tools.json:raw"}\`.

## Expected Behavior
Read returns the file contents without line annotations.

## Actual Behavior
Read returns \`ENOENT\` for \`dotnet-tools.json:raw\`.

## Context
- The plain path succeeds in the same session.
- The failure occurred on Windows with an NTFS workspace.`;
	}

	it("writes a reproducible Markdown report without requiring legacy push consent", async () => {
		const tool = createReportIssueTool(session(), {
			directory: issueDir,
			now: () => new Date("2026-07-27T03:25:00.000Z"),
			createId: () => "019fa2c9-test",
		});
		const result = await tool.execute("report", { report: reproducibleReport() });

		const files = await fs.readdir(issueDir);
		expect(files).toHaveLength(1);
		expect(files[0]).toMatch(/read.*019fa2c9-test\.md$/);
		const issuePath = path.join(issueDir, files[0]!);
		const saved = await Bun.file(issuePath).text();
		expect(saved).toContain("# Tool Issue: read");
		expect(saved).toContain("- Created: 2026-07-27T03:25:00.000Z");
		expect(saved).toContain("- Model: openai/test-model");
		expect(saved).toContain("- Working directory: D:\\project\\MistChess");
		expect(saved).toContain("- Session file: C:\\sessions\\repro.jsonl");
		expect(saved).toContain("## Steps to Reproduce");
		expect(saved).toContain('{"path":".config/dotnet-tools.json:raw"}');
		expect(saved).toContain("## Context");

		const first = result.content[0];
		expect(first?.type).toBe("text");
		if (first?.type === "text") expect(first.text).toBe(`Saved issue report to ${issuePath}`);
	});

	it.each([
		["<github>", "github"],
		["<read>", "read"],
		["<mcp.foo-bar>", "mcp.foo-bar"],
	] as const)("normalizes an angle-bracketed tool name %s", async (input, expected) => {
		await createReportIssueTool(session(), {
			directory: issueDir,
			now: () => new Date("2026-08-29T10:00:00.000Z"),
			createId: () => "bracketed",
		}).execute("report", { report: reproducibleReport(input) });

		const files = await fs.readdir(issueDir);
		expect(files).toHaveLength(1);
		expect(files[0]).toContain(`-${expected}-bracketed.md`);
		const saved = await Bun.file(path.join(issueDir, files[0]!)).text();
		expect(saved).toContain(`# Tool Issue: ${expected}`);
	});

	it.each(["<>", "<<github>>", "<github", "github>", "<git hub>"])(
		"rejects a malformed angle-bracketed tool name %s",
		async tool => {
			await expect(
				createReportIssueTool(session(), { directory: issueDir }).execute("malformed", {
					report: reproducibleReport(tool),
				}),
			).rejects.toThrow();
			expect(await fs.readdir(issueDir)).toEqual([]);
		},
	);

	it("allocates a distinct file for each concurrent report", async () => {
		await Promise.all([
			createReportIssueTool(session(), { directory: issueDir }).execute("read-report", {
				report: reproducibleReport("read"),
			}),
			createReportIssueTool(session(), { directory: issueDir }).execute("grep-report", {
				report: reproducibleReport("grep"),
			}),
		]);

		const files = await fs.readdir(issueDir);
		expect(files).toHaveLength(2);
		expect(new Set(files).size).toBe(2);
	});

	it("rejects reports without all reproducibility sections", async () => {
		await expect(
			createReportIssueTool(session(), { directory: issueDir }).execute("incomplete", {
				report: "read\n## Summary\nA vague selector failure",
			}),
		).rejects.toThrow();
		expect(await fs.readdir(issueDir)).toEqual([]);
	});
});
