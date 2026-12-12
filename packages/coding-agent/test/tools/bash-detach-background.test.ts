import { describe, expect, it } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { TempDir } from "@oh-my-pi/pi-utils";

function session(cwd: string, asyncJobManager: AsyncJobManager): ToolSession {
	return {
		cwd,
		hasUI: false,
		timedPromotion: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"launch.enabled": false,
			"bashInterceptor.enabled": false,
			"astGrep.enabled": false,
			"astEdit.enabled": false,
			"grep.enabled": false,
			"glob.enabled": false,
		}),
		asyncJobManager,
		getClientBridge: () => undefined,
	} as unknown as ToolSession;
}

function context(detachSignal: AbortSignal): AgentToolContext {
	return {
		abort: () => {},
		hasQueuedMessages: () => false,
		toolCall: { batchId: "b", index: 0, total: 1, toolCalls: [{ id: "call-1", name: "bash" }], detachSignal },
	} as unknown as AgentToolContext;
}

const text = (result: { content: readonly { type: string; text?: string }[] }) =>
	result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");

/**
 * Defends the interrupt contract for a foreground bash command: a detaching
 * interrupt (`AgentSession.abort({ detachTools: true })`, the empty-prompt
 * interrupt-and-send and Esc with queued input) keeps the command running as a
 * job. The detach signal and the hard abort land in the same tick, so the
 * decision must come from the request — the settlement race may report the
 * abort first, and cancelling there would kill work the user asked to keep.
 */
describe("BashTool detaching abort", () => {
	it("backgrounds the command when the detach request is up alongside the abort", async () => {
		using cwd = TempDir.createSync("bash-detach-");
		const asyncJobManager = new AsyncJobManager({});
		const tool = new BashTool(session(cwd.path(), asyncJobManager));
		const abort = new AbortController();
		const detach = new AbortController();
		const started = Promise.withResolvers<void>();
		try {
			const execution = tool.execute(
				"call-1",
				{ command: "printf 'running\\n'; while :; do sleep 1; done", timeout: 30 },
				abort.signal,
				update => {
					if (text(update).includes("running")) started.resolve();
				},
				context(detach.signal),
			);
			await started.promise;
			detach.abort();
			abort.abort();
			const result = await execution;
			expect(result.details?.async).toMatchObject({ state: "running", type: "bash" });
			const id = result.details?.async?.jobId;
			if (!id) throw new Error("expected the live command's background job");
			expect(asyncJobManager.getJob(id)?.status).toBe("running");
			expect(text(result)).toContain("running");
		} finally {
			abort.abort();
			await asyncJobManager.dispose();
		}
	});

	it("cancels the command when the abort carried no detach request", async () => {
		using cwd = TempDir.createSync("bash-abort-");
		const asyncJobManager = new AsyncJobManager({});
		const tool = new BashTool(session(cwd.path(), asyncJobManager));
		const abort = new AbortController();
		const started = Promise.withResolvers<void>();
		try {
			const outcome = tool.execute(
				"call-1",
				{ command: "printf 'running\\n'; while :; do sleep 1; done", timeout: 30 },
				abort.signal,
				update => {
					if (text(update).includes("running")) started.resolve();
				},
				context(new AbortController().signal),
			);
			await started.promise;
			abort.abort();
			await expect(outcome).rejects.toBeInstanceOf(ToolAbortError);
			await asyncJobManager.waitForAll();
			expect(asyncJobManager.getAllJobs()).toEqual([]);
		} finally {
			abort.abort();
			await asyncJobManager.dispose();
		}
	});

	it("does not launch fresh work for an already-aborted call, even with a detach request", async () => {
		using cwd = TempDir.createSync("bash-before-launch-");
		const asyncJobManager = new AsyncJobManager({});
		const abort = new AbortController();
		const detach = new AbortController();
		abort.abort();
		detach.abort();
		try {
			const result = await new BashTool(session(cwd.path(), asyncJobManager)).execute(
				"call-1",
				{ command: "printf should-not-run", timeout: 30 },
				abort.signal,
				undefined,
				context(detach.signal),
			);
			expect(result.isError).toBe(true);
			expect(result.details?.timedOut).toBe(false);
			expect(result.details?.async).toBeUndefined();
			expect(asyncJobManager.getAllJobs()).toEqual([]);
		} finally {
			await asyncJobManager.dispose();
		}
	});
});
