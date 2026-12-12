// Native execution is gated explicitly and deadline observations use a controlled clock, so no
// npm install, wall-clock sleep, or long-lived child
// is needed to reproduce a missing/stalled command behind a running job row.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { OutputSink, type OutputSummary } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { AsyncJobManager } from "../src/async";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { executeBash } from "../src/exec/bash-executor";
import * as direnv from "../src/exec/direnv";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { ProcProtocolHandler } from "../src/internal-urls/proc-protocol";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import * as snapshots from "../src/utils/shell-snapshot";

const COMPLETED_SHELL_RUN: natives.ShellRunResult = {
	exitCode: 0,
	cancelled: false,
	timedOut: false,
	exited: false,
	movedCwd: false,
	errexit: false,
	outputIncomplete: false,
	jobs: [],
};

// Rust's Instant does not follow Bun's fake timers; control the deadline's observed clock as well.
function fakeDeadlineClock(remainingMs: number) {
	vi.useFakeTimers();
	return vi.spyOn(natives.ShellDeadline.prototype, "remainingMs").mockReturnValue(remainingMs);
}

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-shell-launch-deadline-"));
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd });
	vi.spyOn(snapshots, "getOrCreateSnapshot").mockResolvedValue(null);
	vi.spyOn(direnv, "loadDirenvEnv").mockResolvedValue(null);
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	resetSettingsForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

describe("shell launch deadlines", () => {
	it("keeps the native abort adapter Promise-returning without an active command", async () => {
		const shell = new natives.Shell();
		const completion = shell.abort();
		expect(completion).toBeInstanceOf(Promise);
		await completion;
	});

	it("bounds settings startup and never launches after a late settings resolution", async () => {
		const settings = await Settings.init();
		const clock = fakeDeadlineClock(25);
		const gate = Promise.withResolvers<Settings>();
		vi.spyOn(Settings, "init").mockImplementation(() => gate.promise);
		const run = vi.spyOn(natives.Shell.prototype, "run").mockResolvedValue(COMPLETED_SHELL_RUN);
		try {
			const pending = executeBash("printf should-not-run", { cwd, timeout: 25 });
			clock.mockReturnValue(0);
			vi.advanceTimersByTime(25);
			const result = await pending;
			expect(result).toMatchObject({ cancelled: true, timedOut: true, exitCode: undefined });
			expect(run).not.toHaveBeenCalled();
		} finally {
			gate.resolve(settings);
			await gate.promise;
		}
		await Promise.resolve();
		expect(run).not.toHaveBeenCalled();
	});

	it("bounds a preflight backend that never acknowledges cancellation", async () => {
		const clock = fakeDeadlineClock(25);
		const gate = Promise.withResolvers<null>();
		const entered = Promise.withResolvers<void>();
		const preflight = vi.spyOn(direnv, "loadDirenvEnv").mockImplementation(() => {
			entered.resolve();
			return gate.promise;
		});
		const run = vi.spyOn(natives.Shell.prototype, "run").mockResolvedValue(COMPLETED_SHELL_RUN);
		try {
			const pending = executeBash("printf should-not-run", { cwd, timeout: 25 });
			await entered.promise;
			clock.mockReturnValue(0);
			vi.advanceTimersByTime(25);
			const result = await pending;
			expect(result.timedOut).toBe(true);
			expect(preflight.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
			expect(run).not.toHaveBeenCalled();
		} finally {
			gate.resolve(null);
			await gate.promise;
		}
		await Promise.resolve();
		expect(run).not.toHaveBeenCalled();
	});

	it("passes only the remaining launch budget to the native backend", async () => {
		const run = vi.spyOn(natives.Shell.prototype, "run").mockResolvedValue(COMPLETED_SHELL_RUN);
		const deadline = new natives.ShellDeadline(500);
		const result = await executeBash("true", {
			cwd,
			timeout: 2_000,
			deadline,
			sessionKey: "remaining-launch-budget",
		});
		expect(result.cancelled).toBe(false);
		expect(run.mock.calls[0]?.[0].timeoutMs).toBeGreaterThan(0);
		expect(run.mock.calls[0]?.[0].timeoutMs).toBeLessThanOrEqual(500);
	});

	it("settles with explicit cleanup state when result capture is wedged", async () => {
		const clock = fakeDeadlineClock(25);
		const capture = Promise.withResolvers<OutputSummary>();
		const captureStarted = Promise.withResolvers<void>();
		vi.spyOn(OutputSink.prototype, "dump").mockImplementation(() => {
			captureStarted.resolve();
			return capture.promise;
		});
		vi.spyOn(natives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "captured-before-stall\n");
			return Promise.resolve(COMPLETED_SHELL_RUN);
		});
		try {
			const pending = executeBash("true", { cwd, timeout: 25, sessionKey: "capture-backstop" });
			await captureStarted.promise;
			clock.mockReturnValue(0);
			vi.advanceTimersByTime(5_025);
			const result = await pending;
			expect(result).toMatchObject({ cancelled: true, timedOut: true, exitCode: undefined });
			expect(result.output).toContain("captured-before-stall");
			expect(result.truncated).toBe(true);
			expect(result.artifactId).toBeUndefined();
		} finally {
			capture.resolve({
				output: "",
				truncated: false,
				totalLines: 0,
				totalBytes: 0,
				outputLines: 0,
				outputBytes: 0,
			});
			await capture.promise;
		}
	});

	it("keeps a promoted unlaunched command inspectable until its launch deadline", async () => {
		const clock = fakeDeadlineClock(1_000);
		const artifact = Promise.withResolvers<{ path: string; id: string }>();
		const manager = new AsyncJobManager({});
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => cwd,
			getSessionSpawns: () => "*",
			asyncJobManager: manager,
			allocateOutputArtifact: () => artifact.promise,
			settings: Settings.isolated({ "launch.enabled": false, "bashInterceptor.enabled": false }),
		};
		const run = vi.spyOn(natives.Shell.prototype, "run").mockResolvedValue(COMPLETED_SHELL_RUN);
		try {
			const result = await new BashTool(session).execute("launch-pending", {
				command: "npm.cmd ci",
				timeout: 1,
				pty: false,
			});
			const id = result.details?.async?.jobId;
			if (!id) throw new Error("expected managed bash job");
			expect(result.details?.async?.state).toBe("running");
			expect(manager.getJob(id)?.process?.phase?.()).toBe("starting");
			expect(manager.getJob(id)?.process?.pids()).toEqual([]);
			const proc = new ProcProtocolHandler();
			const inspection = await proc.resolve(parseInternalUrl(`proc://${id}`), { session });
			expect(inspection.content).toContain("npm.cmd ci");
			const roster = await proc.resolve(parseInternalUrl("proc://"), { session });
			expect(roster.content).toContain("npm.cmd ci");
			clock.mockReturnValue(0);
			vi.advanceTimersByTime(1_000);
			await manager.waitForAll();
			expect(manager.getJob(id)?.status).toBe("failed");
			expect(run).not.toHaveBeenCalled();
		} finally {
			artifact.resolve({ path: path.join(cwd, "late-artifact"), id: "late-artifact" });
			await manager.dispose();
		}
		expect(run).not.toHaveBeenCalled();
	});

	it("keeps a session without timed promotion finite while launch preflight is stalled", async () => {
		const clock = fakeDeadlineClock(1_000);
		const preflight = Promise.withResolvers<null>();
		const preflightStarted = Promise.withResolvers<void>();
		vi.spyOn(direnv, "loadDirenvEnv").mockImplementation(() => {
			preflightStarted.resolve();
			return preflight.promise;
		});
		const manager = new AsyncJobManager({});
		const allocate = vi.fn(async () => ({ path: path.join(cwd, "unused-artifact"), id: "unused-artifact" }));
		const session: ToolSession = {
			cwd,
			hasUI: false,
			timedPromotion: false,
			getSessionFile: () => null,
			getSessionId: () => cwd,
			getSessionSpawns: () => "*",
			asyncJobManager: manager,
			allocateOutputArtifact: allocate,
			settings: Settings.isolated({
				"launch.enabled": false,
				"bashInterceptor.enabled": false,
			}),
		};
		const run = vi.spyOn(natives.Shell.prototype, "run").mockResolvedValue(COMPLETED_SHELL_RUN);
		try {
			const pending = new BashTool(session).execute("foreground-launch", {
				command: "printf should-not-run",
				timeout: 1,
			});
			await preflightStarted.promise;
			clock.mockReturnValue(0);
			vi.advanceTimersByTime(1_000);
			const result = await pending;
			expect(result.isError).toBe(true);
			expect(result.details?.timedOut).toBe(true);
			expect(result.details?.async).toBeUndefined();
			expect(manager.getAllJobs()).toEqual([]);
			expect(run).not.toHaveBeenCalled();
			// Output artifacts are claimed on demand, not before an unlaunched command emits output.
			expect(allocate).not.toHaveBeenCalled();
		} finally {
			preflight.resolve(null);
			await manager.dispose();
		}
		expect(run).not.toHaveBeenCalled();
	});
});
