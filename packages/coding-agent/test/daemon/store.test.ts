/**
 * The daemon store as its consumers see it: the offline reader (`omp ps`
 * without a daemon), env deduplication, and what a daemon restarted after a
 * crash makes of the units the dead one persisted.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { readStoredUnits } from "../../src/daemon/store";
import { type DaemonConn, pidAlive, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
});

async function startDaemon(): Promise<{ daemon: TestDaemon; conn: DaemonConn; root: string }> {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	return { ...started, root: started.daemon.root };
}

function envRowCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM envs").get()?.count ?? 0;
	} finally {
		db.close();
	}
}

async function logText(conn: DaemonConn, unit: string, lines: number, head = false): Promise<string> {
	return (await conn.request({ op: "logs", unit, lines, head, follow: false, timeoutMs: 0 })).text;
}

/** Poll until `unit` has logged past `tick N`; returns the highest tick seen. */
function tickPast(conn: DaemonConn, unit: string, tick: number): Promise<number> {
	return until(async () => {
		let last = 0;
		for (const match of (await logText(conn, unit, 5)).matchAll(/tick (\d+)/g))
			last = Math.max(last, Number(match[1]));
		return last > tick ? last : undefined;
	}, `${unit} past tick ${tick}`);
}

describe.skipIf(process.platform === "win32")("daemon store", () => {
	it("readStoredUnits gives the offline reader each unit a running daemon persisted with its launch env restored; identical envs are stored once whatever their key order", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const PATH = process.env.PATH ?? "/usr/bin:/bin";
		const env = { PATH, ALPHA: "1", BETA: "2" };
		const proc = (vars: Record<string, string>) => shProc("exec sleep 60", root, { env: vars });
		const opened = await conn.openProc("stored", proc(env), {
			label: "Stored service",
			owner: "store-owner",
			policy: { hold: "persist" },
		});
		await conn.openProc("reordered", proc({ BETA: "2", ALPHA: "1", PATH }));
		expect(envRowCount(d.dbPath)).toBe(1);
		await conn.openProc("other", proc({ PATH, ALPHA: "other" }));
		expect(envRowCount(d.dbPath)).toBe(2);

		const stored = readStoredUnits(d.dbPath);
		expect(stored.find(unit => unit.id === opened.unit.id)).toMatchObject({
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "stored",
			label: "Stored service",
			owner: "store-owner",
			policy: { hold: "persist" },
			proc: { application: "/bin/sh", args: ["-c", "exec sleep 60"], env, cwd: root },
			pid: opened.unit.pids[0],
			snapshot: { state: "running" },
		});
		const envByKey = new Map(stored.map(unit => [unit.key, unit.proc?.env]));
		expect(envByKey.get("reordered")).toEqual(env);
		expect(envByKey.get("other")).toEqual({ PATH, ALPHA: "other" });
	}, 30_000);

	it("does not rewrite settled history during subscriber changes or daemon recovery", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const opened = await conn.openProc("historical", shProc("exit 0", root));
		await conn.request({ op: "wait", unit: opened.unit.id, for: "exit", timeoutMs: 5000 });
		const readRow = () => {
			const db = new Database(d.dbPath, { readonly: true });
			try {
				return db
					.query<{ snapshot: string; proc: string; env_hash: string; updated_at: number }, [string]>(
						"SELECT snapshot,proc,env_hash,updated_at FROM units WHERE id=?",
					)
					.get(opened.unit.id);
			} finally {
				db.close();
			}
		};
		const before = readRow();
		const subscriber = await d.connect();
		await subscriber.request({ op: "subscribe", subscriptionId: "one", owners: ["unused-owner"] });
		await subscriber.request({ op: "ping" });
		await subscriber.close();
		expect(readRow()).toEqual(before);
		await d.kill();
		const resumed = await d.spawn();
		await resumed.request({ op: "ping" });
		expect(readRow()).toEqual(before);
	}, 30_000);

	it("keeps large launch env data outside changing lifecycle snapshots", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const marker = "SPEC_ONLY_MARKER_".repeat(64);
		const opened = await conn.openProc(
			"separated",
			shProc("read go; exit 0", root, {
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMP_SPEC_TEST_MARKER: marker },
			}),
		);
		await conn.request({ op: "send", unit: opened.unit.id, data: "go\n" });
		await conn.request({ op: "wait", unit: opened.unit.id, for: "exit", timeoutMs: 5000 });
		const db = new Database(d.dbPath, { readonly: true });
		try {
			const row = db
				.query<{ snapshot: string; proc: string; env: string }, [string]>(
					"SELECT units.snapshot,units.proc,envs.env FROM units JOIN envs ON envs.hash=units.env_hash WHERE units.id=?",
				)
				.get(opened.unit.id);
			expect(row?.snapshot).not.toContain(marker);
			expect(row?.proc).not.toContain(marker);
			expect(row?.env).toContain(marker);
			expect(JSON.parse(row!.snapshot).state).toBe("exited");
		} finally {
			db.close();
		}
	}, 30_000);

	it("readStoredUnits returns nothing instead of throwing when no daemon ever created a store", () => {
		const missing = path.join(os.tmpdir(), `omp-no-daemon-${crypto.randomUUID()}`, "daemon.db");
		expect(readStoredUnits(missing)).toEqual([]);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it("after a daemon crash and restart, a live pipe unit is reported exited and its orphan killed, while a hold: detached unit is re-adopted with its log kept", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const session = await conn.openProc("session-svc", shProc("exec sleep 60", root));
		const ticker = 'i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 0.05; done';
		const detached = await conn.openProc("detached-svc", shProc(ticker, root), { policy: { hold: "detached" } });
		await tickPast(conn, "detached-svc", 2);

		await d.kill();
		const offline = new Map(readStoredUnits(d.dbPath).map(unit => [unit.key, unit.snapshot.state]));
		expect(offline.get("session-svc")).toBe("running");
		expect(offline.get("detached-svc")).toBe("running");

		const next = await d.spawn();
		const sessionAfter = await next.describe("session-svc");
		expect(sessionAfter).toMatchObject({ state: "exited", exitReason: "daemon exited", pids: [] });
		await until(() => (pidAlive(session.unit.pids[0]) ? undefined : true), "orphaned pipe unit to be killed");

		const detachedAfter = await next.describe("detached-svc");
		expect(detachedAfter.state).toBe("running");
		expect(detachedAfter.pids[0]).toBe(detached.unit.pids[0]);
		expect((await logText(next, "detached-svc", 1, true)).split("\n")[0]).toBe("tick 1");
	}, 30_000);
});
