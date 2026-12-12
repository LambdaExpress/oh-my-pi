import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { selectRpcEntries } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-compat";
import { RpcWordPredictor } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { TextPrediction } from "@oh-my-pi/pi-coding-agent/predict/client";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { RpcAgentProcess } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { joinRawGuest, runDeferred } from "./helpers/tcodingagen21";
import { isRecord, ptree, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

const chain = (count: number): SessionEntry[] =>
	Array.from({ length: count }, (_, index) => ({
		type: "custom",
		id: `e${index + 1}`,
		parentId: index === 0 ? null : `e${index}`,
		timestamp: new Date().toISOString(),
		customType: "probe",
	}));

describe("RPC Pi-compatible get_entries slice", () => {
	test.each([
		{
			label: "no since returns all entries in append order",
			count: 3,
			leaf: "e3",
			since: undefined,
			ids: ["e1", "e2", "e3"],
		},
		{
			label: "since returns entries strictly after the cursor",
			count: 3,
			leaf: "e3",
			since: "e1",
			ids: ["e2", "e3"],
		},
		{ label: "since at the tail returns an empty append", count: 2, leaf: "e2", since: "e2", ids: [] },
		{ label: "a null leaf passes through for empty history", count: 0, leaf: null, since: undefined, ids: [] },
	])("$label with the current leaf", ({ count, leaf, since, ids }) => {
		const result = selectRpcEntries(chain(count), leaf, since);
		expect(result.entries.map(entry => entry.id)).toEqual([...ids]);
		expect(result.leafId).toBe(leaf);
	});

	test("unknown since fails explicitly", () => {
		expect(() => selectRpcEntries(chain(1), "e1", "missing")).toThrow("Unknown entries cursor: missing");
	});
});

describe("RPC durable history (persisted SessionManager)", () => {
	// Guards Orca's delta sync: reordered append-history, dropped branch siblings, or lost
	// IDs/parentage across close/reopen break `get_entries(since)` consumers.
	test("linear history, branch siblings, and resume preserve IDs/parentage/tree/leaf", async () => {
		await using cwdDir = await TempDir.create("rpc-durable-cwd-");
		await using sessionsDir = await TempDir.create("rpc-durable-sessions-");
		type TreeShape = { id: string; children: TreeShape[] };
		const shape = (nodes: SessionTreeNode[]): TreeShape[] =>
			nodes.map(node => ({ id: node.entry.id, children: shape(node.children) }));
		const ids = (manager: SessionManager) => manager.getEntries().map(entry => entry.id);

		const first = SessionManager.create(cwdDir.path(), sessionsDir.path());
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile()!;
		const [a, b, c] = [1, 2, 3].map(n => first.appendCustomEntry("step", { n }));
		expect(first.getLeafId()).toBe(c);

		// Moving the leaf back keeps append-history stable; appending there adds a sibling subtree.
		first.branch(a);
		expect(first.getLeafId()).toBe(a);
		expect(ids(first)).toEqual([a, b, c]);
		const d = first.appendCustomEntry("step", { n: 4 });
		expect(ids(first)).toEqual([a, b, c, d]);
		expect(first.getLeafId()).toBe(d);
		const treeShape = [
			{
				id: a,
				children: [
					{ id: b, children: [{ id: c, children: [] }] },
					{ id: d, children: [] },
				],
			},
		];
		expect(shape(first.getTree())).toEqual(treeShape);
		const parents = first.getEntries().map(entry => [entry.id, entry.parentId]);
		await first.close();

		const second = await SessionManager.open(sessionFile, sessionsDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(second.getEntries().map(entry => [entry.id, entry.parentId])).toEqual(parents);
			expect(shape(second.getTree())).toEqual(treeShape);
			expect(second.getLeafId()).toBe(d);
			// The exact algorithm Orca runs: delta since a durable cursor on reloaded state.
			const delta = selectRpcEntries(second.getEntries(), second.getLeafId(), b);
			expect(delta.entries.map(entry => entry.id)).toEqual([c, d]);
			expect(delta.leafId).toBe(d);
		} finally {
			await second.close();
		}
	});
});

type RpcFrame = Record<string, unknown>;

/**
 * One RPC-mode CLI over its stdin/stdout. `next` resolves with the next command response;
 * unsolicited frames (ready, available_commands_update, widget state, etc.) are skipped so
 * they cannot steal another command's correlation slot.
 */
interface RpcServer {
	send(frame: object): void;
	sendRaw(line: string): void;
	next(): Promise<RpcFrame>;
	ready(): Promise<RpcFrame>;
	close(): Promise<void>;
}

async function startRpcServer({ desktop = false } = {}): Promise<RpcServer> {
	const temp = await TempDir.create("rpc-compatible-primitives-");
	const daemon = await IsolatedDaemon.create();
	let child: ptree.ChildProcess<"pipe">;
	try {
		child = ptree.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "..", "src", "cli.ts"),
				"--mode",
				desktop ? "rpc-ui" : "rpc",
				"--no-extensions",
				"--no-skills",
				"--no-tools",
				...(desktop ? ["--session-dir", temp.join("sessions")] : ["--no-session"]),
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
			],
			{
				cwd: temp.path(),
				env: {
					PATH: Bun.env.PATH,
					HOME: temp.join("home"),
					USERPROFILE: temp.join("home"),
					PI_CODING_AGENT_DIR: temp.join("agent"),
					XDG_CONFIG_HOME: temp.join("config"),
					XDG_DATA_HOME: temp.join("data"),
					XDG_CACHE_HOME: temp.join("cache"),
					OMP_DAEMON_DIR: daemon.dir,
					...(desktop ? { OMP_DESKTOP_HOST: "1" } : {}),
					CI: "true",
					PI_NO_TITLE: "1",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "pipe",
			},
		);
	} catch (error) {
		await daemon.dispose();
		await temp.remove();
		throw error;
	}
	// The production process transport owns eager stderr draining and tree termination.
	const agentProcess: RpcAgentProcess = child;
	void agentProcess.exited.catch(() => {});
	const frames = readJsonl<unknown>(agentProcess.stdout)[Symbol.asyncIterator]();
	let readyFrame: RpcFrame | undefined;
	const frame = async (): Promise<RpcFrame> => {
		for (;;) {
			const { value, done } = await frames.next();
			if (done) throw new Error(`RPC stream ended early: ${agentProcess.peekStderr()}`);
			if (isRecord(value)) return value;
		}
	};
	const sendRaw = (line: string): void => {
		child.stdin.write(`${line}\n`);
		void child.stdin.flush();
	};
	return {
		send: value => sendRaw(JSON.stringify(value)),
		sendRaw,
		ready: async () => {
			if (readyFrame) return readyFrame;
			for (;;) {
				const value = await frame();
				if (value.type === "ready") return (readyFrame = value);
			}
		},
		next: async () => {
			for (;;) {
				const value = await frame();
				if (value.type === "ready") readyFrame = value;
				else if (value.type === "response") return value;
			}
		},
		close: async () => {
			try {
				agentProcess.kill();
				await agentProcess.exited.catch(() => {});
			} finally {
				await daemon.dispose();
				await temp.remove();
			}
		},
	};
}

describe("RpcWordPredictor", () => {
	const answer = (suffix: string | null): TextPrediction => ({
		engine: "ngram",
		suggestion: suffix === null ? null : { suffix, confidence: 0.9 },
	});

	test("asks the engine for the prose word ending the line and returns its suffix", async () => {
		const calls: unknown[][] = [];
		const draft = "Check it\nthe weath";
		const predictor = new RpcWordPredictor(async (...args) => {
			calls.push(args);
			return answer("er");
		});
		expect(await predictor.predict("ngram", draft, draft.length)).toBe("er");
		expect(calls).toEqual([["ngram", "Check it\nthe ", "weath"]]);
	});

	test("never asks the engine mid-line or when completion is off", async () => {
		const predictor = new RpcWordPredictor(async () => {
			throw new Error("engine must not be asked");
		});
		expect(await predictor.predict("ngram", "the weath and more", 9)).toBeNull();
		expect(await predictor.predict("off", "the weath", 9)).toBeNull();
	});

	test("no suggestion is null and an unreachable daemon rejects", async () => {
		expect(await new RpcWordPredictor(async () => answer(null)).predict("ngram", "the weath", 9)).toBeNull();
		const down = new RpcWordPredictor(async () => {
			throw new Error("text-predict daemon unavailable");
		});
		await expect(down.predict("ngram", "the weath", 9)).rejects.toThrow("text-predict daemon unavailable");
	});

	test("a burst keeps one request in flight and only the newest waiting one reaches the engine", async () => {
		const first = Promise.withResolvers<TextPrediction>();
		const prefixes: string[] = [];
		const predictor = new RpcWordPredictor(async (_engine, _before, prefix) => {
			prefixes.push(prefix);
			return prefixes.length === 1 ? first.promise : answer(`${prefix}!`);
		});
		const a = predictor.predict("ngram", "w", 1);
		const b = predictor.predict("ngram", "we", 2);
		const c = predictor.predict("ngram", "wea", 3);
		expect(await b).toBeNull();
		expect(prefixes).toEqual(["w"]);
		first.resolve(answer("hat"));
		expect(await a).toBe("hat");
		expect(await c).toBe("wea!");
		expect(prefixes).toEqual(["w", "wea"]);
	});
});

describe("RPC Pi-compatible primitives (live server)", () => {
	// One server for every case: each drives independent commands and reads back only state it set
	// itself (thinking level), so sharing the process spares a CLI cold start per case.
	let server: RpcServer;
	beforeAll(async () => {
		server = await startRpcServer();
		await server.ready();
	});
	afterAll(() => server.close());

	/** Send one command and resolve with its response. */
	const request = (frame: { type: string; id: string } & Record<string, unknown>) => {
		server.send(frame);
		return server.next();
	};
	const failed = (id: string, command: string) => ({ id, type: "response", command, success: false });
	const succeeded = (id: string, command: string, data?: unknown) => ({
		id,
		type: "response",
		command,
		success: true,
		data,
	});

	test("validates cache warming, slow mode, and clear_context arguments", async () => {
		expect(await request({ type: "set_cache_warming", id: "bad-warming", mode: "always" })).toEqual({
			...failed("bad-warming", "set_cache_warming"),
			error: "Invalid cache warming mode: always",
		});
		expect(await request({ type: "set_cache_warming", id: "warming-off", mode: "off" })).toEqual(
			succeeded("warming-off", "set_cache_warming", { mode: "off" }),
		);

		// set_slow_mode rejects a non-boolean before touching the persisted Claude setting.
		expect(await request({ type: "get_state", id: "slow-state" })).toMatchObject({
			data: { slowModeSupported: true, slowModeScope: "global" },
		});
		expect(await request({ type: "set_slow_mode", id: "slow-bad", enabled: "false" })).toEqual({
			...failed("slow-bad", "set_slow_mode"),
			error: "set_slow_mode requires boolean enabled",
		});

		// clear_context empties the conversation in place.
		expect(await request({ type: "clear_context", id: "clear" })).toEqual(
			succeeded("clear", "clear_context", { droppedCount: 0 }),
		);
		expect(await request({ type: "get_state", id: "clear-after" })).toMatchObject({ data: { messageCount: 0 } });
	}, 60000);

	test("get_entries, get_tree, thinking levels, and command-discovery dialect", async () => {
		const entries = await request({ type: "get_entries", id: "entries-base" });
		const { leafId } = entries.data as { leafId: string | null };
		expect(entries).toMatchObject(succeeded("entries-base", "get_entries", { entries: expect.any(Array) }));
		expect(leafId === null || typeof leafId === "string").toBe(true);
		expect(await request({ type: "get_tree", id: "tree-base" })).toMatchObject(
			succeeded("tree-base", "get_tree", { tree: expect.any(Array), leafId }),
		);

		// Pi-compatible discovery: selectable string levels with `off` first, and `off` round-trips.
		const levels = await request({ type: "get_available_thinking_levels", id: "levels" });
		// Read before matching: bun's toMatchObject rewrites matched asymmetric fields in place.
		const discovered = (levels.data as { levels: unknown[] }).levels;
		expect(levels).toMatchObject(succeeded("levels", "get_available_thinking_levels", { levels: expect.any(Array) }));
		expect(discovered[0]).toBe("off");
		for (const level of discovered) expect(typeof level).toBe("string");
		expect(await request({ type: "set_thinking_level", id: "set-off", level: "off" })).toMatchObject({
			success: true,
		});
		expect(await request({ type: "get_state", id: "state-off" })).toMatchObject({ data: { thinkingLevel: "off" } });

		// Command discovery stays an OMP dialect: the Pi-spelled alias is not served (issue #6).
		expect(await request({ type: "get_available_commands", id: "cmds-a" })).toMatchObject(
			succeeded("cmds-a", "get_available_commands", { commands: expect.any(Array) }),
		);
		expect(await request({ type: "get_commands", id: "cmds-b" })).toMatchObject(failed("cmds-b", "get_commands"));
	}, 60000);

	test("ordinary failures preserve ids; malformed JSON stays uncorrelated", async () => {
		for (const frame of [
			{ type: "definitely_not_a_command", id: "unknown-1" },
			{ type: "set_session_name", id: "bad-arg", name: "   " },
			{ type: "get_entries", id: "unknown-since", since: "missing-entry-id" },
		]) {
			expect(await request(frame)).toMatchObject(failed(frame.id, frame.type));
		}
		// The server reports an uncorrelated parse error and keeps serving later commands.
		server.sendRaw("this is not json");
		const parseError = await server.next();
		expect(parseError).toMatchObject({ command: "parse", success: false });
		expect(parseError.id).toBeUndefined();
		expect(await request({ type: "get_state", id: "after-malformed" })).toMatchObject({
			id: "after-malformed",
			success: true,
		});
	}, 60000);

	test("predict_word gates non-prose words and rejects cursors outside the text", async () => {
		// A word inside a fenced block: code never gets ghost text, so no engine is asked.
		const fenced = "Look:\n```ts\nconst val";
		expect(await request({ type: "predict_word", id: "fenced", text: fenced, cursor: fenced.length })).toMatchObject(
			succeeded("fenced", "predict_word", { suffix: null }),
		);
		expect(await request({ type: "predict_word", id: "past-end", text: "hello", cursor: 6 })).toMatchObject(
			failed("past-end", "predict_word"),
		);
		expect(
			await request({
				type: "predict_word_feedback",
				id: "fb-bad",
				text: "hi",
				cursor: 1.5,
				suggestion: "x",
				accepted: true,
			}),
		).toMatchObject(failed("fb-bad", "predict_word_feedback"));
	}, 60000);
});

describe("real desktop RPC ready producer", () => {
	test("publishes live collab links only after the fresh session is resumable and listable", async () => {
		const server = await startRpcServer({ desktop: true });
		try {
			const ready = await server.ready();
			expect(ready).toMatchObject({
				type: "ready",
				protocolVersion: 1,
				supportedProtocolVersions: [1, 2],
				supportsBashExcludeFromContext: true,
			});
			const links = ready.collab;
			if (!isRecord(links) || typeof links.controlLink !== "string" || typeof links.sessionLink !== "string")
				throw new Error("Desktop ready must carry real control/session links");
			const control = await joinRawGuest(links.controlLink, { control: true, name: "desktop-controller" });
			expect((await control.expect("ctrl-welcome")).readOnly).toBeUndefined();
			const guest = await joinRawGuest(links.sessionLink, { name: "desktop-session" });
			const welcome = await guest.expect("welcome");
			control.send({ t: "ctrl-list" });
			const listed = await control.until("ctrl-sessions");
			expect(listed.sessions).toContainEqual(
				expect.objectContaining({ id: welcome.header.id, link: links.sessionLink, running: true, messageCount: 0 }),
			);
			server.send({ type: "get_state", id: "desktop-state" });
			const response = await server.next();
			expect(response).toMatchObject({ id: "desktop-state", type: "response", command: "get_state", success: true });
			const state = response.data;
			if (!isRecord(state) || typeof state.sessionFile !== "string" || typeof state.sessionId !== "string")
				throw new Error("Desktop state must name its persisted session file and identity");
			expect(state.sessionId).toBe(welcome.header.id);
			const resumed = await SessionManager.open(state.sessionFile);
			try {
				expect(resumed.getHeader()).toMatchObject({ type: "session", id: welcome.header.id });
				expect(resumed.getSessionId()).toBe(state.sessionId);
			} finally {
				await resumed.close();
			}
		} finally {
			await runDeferred();
			await server.close();
		}
	}, 60_000);
});
