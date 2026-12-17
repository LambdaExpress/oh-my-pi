import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { PersistedSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

const tempDirs: TempDir[] = [];
const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function tempDir(): string {
	const dir = TempDir.createSync("pi-peek-");
	tempDirs.push(dir);
	return dir.path();
}

/**
 * Plain file storage reporting a 9 MiB file and refusing a full read, so only streaming can load it.
 * Instance overrides keep it plain: a subclass counts as a custom backend, which never streams.
 */
function largeFileStorage(): FileSessionStorage {
	const storage = new FileSessionStorage();
	const statSync = storage.statSync.bind(storage);
	storage.statSync = filePath => ({ ...statSync(filePath), size: 9 * 1024 * 1024 });
	storage.readText = async () => {
		throw new Error("Large sessions must stream");
	};
	return storage;
}

/** A persisted session holding `inits`, flushed to storage by a trailing assistant message. */
async function persistedSession(inits: PersistedSessionInit[], storage?: SessionStorage) {
	const cwd = tempDir();
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
	managers.push(manager);
	for (const init of inits) manager.appendSessionInit(init);
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
	return { cwd: manager.getCwd(), file: manager.getSessionFile()! };
}

async function writeJsonl(entries: object[]): Promise<string> {
	const file = path.join(tempDir(), "session.jsonl");
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

describe("SessionManager.peekSessionInit", () => {
	it.each([
		{ name: "the default file storage", makeStorage: () => undefined, owns: false },
		{
			name: "large file storage, streaming without a full read",
			makeStorage: largeFileStorage,
			owns: false,
		},
		{ name: "non-file storage", makeStorage: () => new MemorySessionStorage(), owns: true },
	])("returns the latest session_init contract and the header cwd from $name", async ({ makeStorage, owns }) => {
		const storage = makeStorage();
		const latest = {
			systemPrompt: ["second", "rules"],
			task: "t2",
			context: "shared goal",
			tools: ["read", "bash", "yield"],
			mountedTools: ["bash"],
			spawns: "task",
			readSummarize: false,
			restrictToolNames: true,
		};
		const first = { systemPrompt: ["first"], task: "t1", tools: ["read"], spawns: "" };
		const { cwd, file } = await persistedSession([first, latest], owns ? storage : undefined);
		// Latest init wins: the reviver must rebuild from the most recent contract.
		expect(await SessionManager.peekSessionInit(file, storage)).toMatchObject({ cwd, init: latest });
	});

	it("returns init: null for a session file with no session_init (a main/legacy session)", async () => {
		const { cwd, file } = await persistedSession([]);
		expect(await SessionManager.peekSessionInit(file)).toEqual({ cwd, init: null });
	});

	it("reads a legacy joined-string system prompt as one block", async () => {
		const file = await writeJsonl([
			{ type: "session", id: "legacy", cwd: "/tmp" },
			{ type: "session_init", id: "init", systemPrompt: "base\n\nrules" },
		]);
		expect((await SessionManager.peekSessionInit(file))?.init?.systemPrompt).toEqual(["base\n\nrules"]);
	});

	it("returns null when the first entry is not a session header, or the file cannot be read", async () => {
		const file = await writeJsonl([
			{ type: "session_init", id: "invalid-first", systemPrompt: "invalid" },
			{ type: "session", id: "late-header", cwd: "/wrong" },
			{ type: "session_init", id: "late-init", parentId: "late-header", systemPrompt: "late" },
		]);
		expect(await SessionManager.peekSessionInit(file)).toBeNull();
		expect(await SessionManager.peekSessionInit(file, largeFileStorage())).toBeNull();
		expect(await SessionManager.peekSessionInit(path.join(tempDir(), "nope.jsonl"))).toBeNull();
	});
	it.each([
		{ name: "buffered", storage: () => new FileSessionStorage() },
		{ name: "streamed", storage: largeFileStorage },
	])(
		"normalizes legacy mounted permissions with current-field precedence on $name open and cold peek",
		async ({ storage }) => {
			for (const [init, mountedTools] of [
				[{ mountedXdevTools: ["mcp__legacy_query"] }, ["mcp__legacy_query"]],
				[{ mountedXdevTools: ["mcp__legacy_query"], mountedTools: ["mcp__current_query"] }, ["mcp__current_query"]],
				[{ mountedXdevTools: ["mcp__legacy_query"], mountedTools: [] }, []],
			] as const) {
				const cwd = tempDir();
				const file = await writeJsonl([
					{ type: "session", id: crypto.randomUUID(), cwd, timestamp: new Date().toISOString() },
					{ type: "session_init", id: "init", systemPrompt: ["base"], tools: ["read", "bash"], ...init },
				]);
				const peek = await SessionManager.peekSessionInit(file, storage());
				expect(peek?.init).toMatchObject({ mountedTools });
				expect(peek?.init).not.toHaveProperty("mountedXdevTools");
				const manager = await SessionManager.open(file, path.dirname(file), storage(), {
					suppressBreadcrumb: true,
				});
				managers.push(manager);
				const loaded = manager.getEntries().find(entry => entry.type === "session_init");
				expect(loaded).toMatchObject({ mountedTools });
				expect(loaded).not.toHaveProperty("mountedXdevTools");
			}
		},
	);
});
