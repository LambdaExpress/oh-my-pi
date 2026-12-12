import { describe, expect, it } from "bun:test";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { BashTool } from "../src/tools/bash";
import * as path from "node:path";
import { runBun } from "./helpers/Ucodingagen30";

const probe = path.join(import.meta.dir, "fixtures", "bash-autobg-exit-probe.ts");

it("publishes the children of a promoted command before reporting its exit", async () => {
	const dir = TempDir.createSync("omp-timed-job-");
	const manager = new AsyncJobManager({});
	try {
		const tool = new BashTool({
			cwd: dir.path(),
			getSessionFile: () => null,
			getSessionId: () => dir.path(),
			getSessionSpawns: () => "*",
			hasUI: false,
			settings: Settings.isolated(),
			asyncJobManager: manager,
		});
		const result = await tool.execute("promoted", {
			command: "until test -e release; do sleep 0.02; done; sleep 20 & echo started",
			timeout: 1.5,
		});
		const id = result.details?.async?.jobId;
		if (!id) throw new Error("expected timer promotion");
		const parent = manager.getJob(id);
		if (!parent) throw new Error("missing command job");
		await Bun.write(dir.join("release"), "");
		await parent.promise;
		const child = manager.getAllJobs().find(job => job.origin === "shellChild");
		if (!child) throw new Error("missing promoted child");
		expect(parent.status).toBe("completed");
		expect(parent.resultText).toContain(`proc://${child.id}`);
		expect(child.id).not.toBe(id);
		expect(child.holdsRun).toBe(false); // Even a finite shell child does not hold a headless final answer.
	} finally {
		manager.cancelAll();
		await manager.dispose();
		releaseShellSessions(dir.path());
		await dir.remove();
	}
});

it("does not keep the event loop alive after a fast bash command completes (#7235)", async () => {
	const start = performance.now();
	const { exitCode, stdout, stderr } = await runBun([probe], path.resolve(import.meta.dir, "../../.."));
	expect(exitCode, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ done: true, output: "hi" });
	// A leaked auto-background timer keeps the process alive for the entire foreground window.
	expect(performance.now() - start).toBeLessThan(15_000);
}, 32_000);

describe("Bash foreground execution", () => {
	it.each([
		{ exitCode: 0, timeout: 600 },
		{ exitCode: 7, timeout: 300 },
	])(
		"returns the final result when timed promotion is disabled (exit code $exitCode)",
		async ({ exitCode, timeout }) => {
			const deliveries: string[] = [];
			const notifications: string[] = [];
			const manager = new AsyncJobManager({});
			manager.registerDeliverySink("Main", (_jobId, text) => {
				deliveries.push(text);
			});
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				timedPromotion: false,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getSessionId: () => "foreground-autobg-regression",
				getAgentId: () => "Main",
				asyncJobManager: manager,
				settings: Settings.isolated({
					"bashInterceptor.enabled": false,
					"launch.enabled": false,
				}),
				openAsyncNotify: () => batch => {
					notifications.push(batch.lines.join("\n"));
				},
			};

			try {
				const result = await new BashTool(session).execute("foreground-call", {
					command: `printf 'start\\n'; sleep 0.05; printf 'done\\n'; exit ${exitCode}`,
					timeout,
					pty: false,
					notify: "done",
				});
				const text = result.content.find(block => block.type === "text")?.text ?? "";

				expect(text).toContain("start\ndone");
				expect(result.isError).toBe(exitCode === 0 ? undefined : true);
				// Successful commands omit exit-code details; failures retain the final status.
				expect(result.details?.exitCode).toBe(exitCode === 0 ? undefined : exitCode);
				expect(result.details?.timeoutSeconds).toBe(timeout);
				expect(result.details?.async).toBeUndefined();
				await manager.waitForAll();
				await manager.drainDeliveries({ timeoutMs: 1 });
				expect(manager.getAllJobs()).toEqual([]);
				expect(deliveries).toEqual([]);
				expect(notifications).toEqual([]);
			} finally {
				await manager.dispose();
				releaseShellSessions("foreground-autobg-regression");
			}
		},
	);
});
