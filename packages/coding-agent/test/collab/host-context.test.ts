/**
 * Contract tests for the headless collab context: session context facts
 * remain available without a terminal, and embedded web assets materialize once.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHeadlessCollabContext } from "../../src/collab/host-context";
import { materializeCollabWebFiles } from "../../src/collab/web-assets";
import type { AgentSession } from "../../src/session/agent-session";

const cacheDirs: string[] = [];

afterEach(async () => {
	await Promise.all(cacheDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function makeSession(getContextUsage: () => unknown): AgentSession {
	return { getContextUsage } as unknown as AgentSession;
}

describe("createHeadlessCollabContext", () => {
	it("maps the session's context usage into the status-line breakdown", () => {
		const ctx = createHeadlessCollabContext(makeSession(() => ({ tokens: 100, contextWindow: 200, percent: 50 })));
		expect(ctx.statusLine.facts().context).toEqual({ tokens: 100, window: 200 });
	});

	it("reports zeroes when the session has no context usage yet", () => {
		const ctx = createHeadlessCollabContext(makeSession(() => undefined));
		expect(ctx.statusLine.facts().context).toEqual({ tokens: 0, window: 0 });
	});
});

describe("materializeCollabWebFiles", () => {
	it("writes embedded files to a content-hashed cache dir and reuses it", async () => {
		const cacheRoot = path.join(os.tmpdir(), `omp-collab-materialize-${Date.now()}`);
		cacheDirs.push(cacheRoot);
		const files = {
			"index.html": Buffer.from("<html>embedded</html>").toString("base64"),
			"sub/app.js": Buffer.from("console.log(1)").toString("base64"),
		};

		const dir = await materializeCollabWebFiles(cacheRoot, files, "v1");
		expect(dir).toBe(path.join(cacheRoot, "v1"));
		if (!dir) throw new Error("expected a materialized dir");
		expect(await Bun.file(path.join(dir, "index.html")).text()).toBe("<html>embedded</html>");
		expect(await Bun.file(path.join(dir, "sub/app.js")).text()).toBe("console.log(1)");

		// Idempotent: a second call returns the same dir without re-extraction.
		expect(await materializeCollabWebFiles(cacheRoot, files, "v1")).toBe(dir);
		expect(await Bun.file(path.join(dir, "index.html")).text()).toBe("<html>embedded</html>");
	});

	it("returns null for an empty file set (nothing embedded)", async () => {
		const cacheRoot = path.join(os.tmpdir(), `omp-collab-materialize-${Date.now()}`);
		cacheDirs.push(cacheRoot);
		expect(await materializeCollabWebFiles(cacheRoot, {}, "v1")).toBeNull();
	});
});
