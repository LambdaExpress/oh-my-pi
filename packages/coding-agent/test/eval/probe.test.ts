// Integration tests spawn and kill real subprocesses, so timeout/abort teardown
// is inherently wall-clock bound. Fake timers cannot
// advance a child process's execution or resolve its `exited` promise, so the
// real-timer exception in ts-no-test-timers applies here.
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { BaseKernel } from "../../src/eval/kernel-base";
import { probeCandidates, runBoundedProbe } from "../../src/eval/probe";
import { resolveTestPythonPath } from "../helpers/codingagen-18";

// A cross-platform "hangs forever" command: re-invoke the running Bun to sleep.
const bun = process.execPath;
const HANG = [bun, "-e", "await Bun.sleep(60_000)"];
const IGNORE_TERM = [bun, "-e", 'process.on("SIGTERM", () => {}); await Bun.sleep(60_000)'];
const opts = (extra: { timeoutMs?: number; signal?: AbortSignal }) => ({
	cwd: process.cwd(),
	env: { ...process.env },
	...extra,
});
const candidate = (command: string[], label: string) => ({ command, env: { ...process.env }, label });

async function expectExited(child: Process | null): Promise<void> {
	if (child) expect(await child.waitForExit({ timeoutMs: 2_000 })).toBe(true);
}

class ProbeKernel extends BaseKernel {
	constructor() {
		super("probe-eof", {
			languageName: "Probe",
			traceIpc: false,
			exitPayload: JSON.stringify({ type: "exit" }),
			interruptEscalationMs: 100,
			shutdownGraceMs: 100,
			buildPayload: (code, id) => JSON.stringify({ code, id }),
		});
	}
}

test("retires a live process on stdout EOF, retains its last output, and never replays the cell", async () => {
	using directory = TempDir.createSync("probe-kernel-eof-");
	const executions = directory.join("executions.txt");
	const proc = Bun.spawn(
		[
			resolveTestPythonPath(),
			"-X",
			"utf8",
			"-u",
			"-c",
			[
				"import json, os, sys, time",
				"for line in sys.stdin:",
				"    request = json.loads(line)",
				"    if request.get('type') == 'exit': break",
				`    with open(${JSON.stringify(executions)}, 'a', encoding='utf-8', newline='') as file:`,
				"        file.write(request['code'] + '\\n')",
				"    frame = {'type': 'stdout', 'id': request['id'], 'data': 'last cell output\\n'}",
				"    os.write(sys.stdout.fileno(), (json.dumps(frame) + '\\n').encode('utf-8'))",
				"    os.close(sys.stdout.fileno())",
				"    time.sleep(60)",
			].join("\n"),
		],
		{
			cwd: directory.path(),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			detached: process.platform !== "win32",
		},
	);
	const kernel = new ProbeKernel();
	kernel.setProcess(proc);
	const controller = new AbortController();
	const removed = spyOn(controller.signal, "removeEventListener");
	let output = "";
	let watchdogFired = false;
	// Reap a real child if EOF handling regresses; fake timers cannot advance its process exit.
	const watchdog = setTimeout(() => {
		watchdogFired = true;
		proc.kill("SIGKILL");
	}, 15_000);
	try {
		const result = await kernel.execute("first", {
			signal: controller.signal,
			onChunk: chunk => {
				output += chunk;
			},
		});
		expect(watchdogFired).toBe(false);
		expect(result).toMatchObject({ status: "error", cancelled: true, kernelKilled: true });
		expect(output).toContain("last cell output");
		await kernel.whenDead();
		expect(kernel.isAlive()).toBe(false);
		expect(removed.mock.calls.map(call => call[0])).toContain("abort");
		await expect(kernel.execute("second")).rejects.toThrow();
		expect(await Bun.file(executions).text()).toBe("first\n");
		await kernel.shutdown();
		await proc.exited;
	} finally {
		clearTimeout(watchdog);
		removed.mockRestore();
		await kernel.shutdown();
		proc.kill("SIGKILL");
		await proc.exited;
	}
}, 20_000);

describe("runBoundedProbe", () => {
	test.each([
		["a hung probe (regression: #9466)", HANG],
		["a probe that ignores SIGTERM (force-kill)", IGNORE_TERM],
	])("bounds %s by its timeout instead of hanging", async (_label, command) => {
		const start = Date.now();
		expect(await runBoundedProbe(command, opts({ timeoutMs: 300 }))).toEqual({
			exitCode: null,
			timedOut: true,
			aborted: false,
		});
		expect(Date.now() - start).toBeLessThan(5_000);
	});

	test("kills descendants spawned by an interpreter shim", async () => {
		const pidFile = path.join(os.tmpdir(), `omp-probe-grandchild-${process.pid}-${Date.now()}.pid`);
		let grandchild: Process | null = null;
		const wrapper = [
			bun,
			"-e",
			`const child=Bun.spawn([process.execPath,"-e","await Bun.sleep(60_000)"],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});await Bun.write(${JSON.stringify(pidFile)},String(child.pid));await child.exited`,
		];
		try {
			expect(await runBoundedProbe(wrapper, opts({ timeoutMs: 1_000 }))).toEqual({
				exitCode: null,
				timedOut: true,
				aborted: false,
			});
			const grandchildPid = Number(await Bun.file(pidFile).text());
			expect(grandchildPid).toBeGreaterThan(0);
			grandchild = Process.fromPid(grandchildPid);
			await expectExited(grandchild);
		} finally {
			if (grandchild?.status() === ProcessStatus.Running) grandchild.killTree();
			await fs.rm(pidFile, { force: true });
		}
	});

	test.skipIf(process.platform === "win32")("kills a probe group after its leader exits", async () => {
		const leader = Bun.spawn(
			[
				bun,
				"-e",
				`const child = Bun.spawn(${JSON.stringify(HANG)}, { stdio: ["ignore", "ignore", "ignore"] });
				child.unref();
				console.log(child.pid);`,
			],
			{ detached: true, stdout: "pipe" },
		);
		try {
			const pid = Number((await new Response(leader.stdout).text()).trim());
			expect(await leader.exited).toBe(0);
			const orphan = Process.fromPid(pid);
			expect(orphan?.status()).toBe(ProcessStatus.Running);
			expect(Process.killGroup(leader.pid)).toBe(true);
			await expectExited(orphan);
		} finally {
			Process.killGroup(leader.pid);
		}
	});

	test("an aborted signal short-circuits before spawning or kills an in-flight probe", async () => {
		const aborted = { exitCode: null, timedOut: false, aborted: true };
		expect(await runBoundedProbe(HANG, opts({ signal: AbortSignal.abort() }))).toEqual(aborted);
		const start = Date.now();
		expect(await runBoundedProbe(HANG, opts({ signal: AbortSignal.timeout(100) }))).toMatchObject({
			exitCode: null,
			aborted: true,
		});
		expect(Date.now() - start).toBeLessThan(5_000);
	});

	test.each([0, 3])("a fast probe reports its real exit code %d", async code => {
		expect(await runBoundedProbe([bun, "-e", `process.exit(${code})`], opts({ timeoutMs: 5_000 }))).toEqual({
			exitCode: code,
			timedOut: false,
			aborted: false,
		});
	});
});

describe("probeCandidates", () => {
	test("shares one discovery deadline across hung candidates instead of paying it per candidate", async () => {
		const admitted: string[] = [];
		const spawn = Bun.spawn;
		const observer = spyOn(Bun, "spawn").mockImplementation((...args) => {
			const command = args[0];
			if (Array.isArray(command)) {
				const candidate = command.find(arg => typeof arg === "string" && arg.startsWith("probe-candidate-"));
				if (candidate) admitted.push(candidate);
			}
			return Reflect.apply(spawn, Bun, args);
		});
		try {
			const result = await probeCandidates(
				[
					candidate([...HANG, "probe-candidate-a"], "cand-a"),
					candidate([...HANG, "probe-candidate-b"], "cand-b"),
					candidate([...HANG, "probe-candidate-c"], "cand-c"),
				],
				{ cwd: process.cwd(), timeoutMs: 300 },
			);
			expect(result).toMatchObject({ ok: false, aborted: false, timedOut: true, failures: expect.any(Array) });
			// The shared deadline stops candidate admission. OS scheduling and
			// process-tree teardown may legitimately outlast that deadline.
			expect(admitted).not.toContain("probe-candidate-b");
			expect(admitted).not.toContain("probe-candidate-c");
		} finally {
			observer.mockRestore();
		}
	});
	test("returns the first candidate that exits 0 and skips the rest", async () => {
		const result = await probeCandidates(
			[
				candidate([bun, "-e", "process.exit(1)"], "bad"),
				candidate([bun, "-e", "process.exit(0)"], "good"),
				candidate(HANG, "would-hang"),
			],
			{ cwd: process.cwd(), timeoutMs: 5_000 },
		);
		expect(result).toEqual({ ok: true, index: 1 });
	});
});
