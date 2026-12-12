import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";

import { EVAL_BROWSER_ACTIVITY_OP } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { toolCall, toolCallText } from "../helpers/tool-text";

const jobManagers: AsyncJobManager[] = [];
const cellReleases: Array<() => void> = [];
function createJobManager(options: ConstructorParameters<typeof AsyncJobManager>[0] = {}) {
	const manager = new AsyncJobManager(options);
	jobManagers.push(manager);
	return manager;
}
function createCellGate() {
	const gate = Promise.withResolvers<void>();
	cellReleases.push(gate.resolve);
	return gate;
}
function makeSession(settings: Settings, asyncJobManager: AsyncJobManager): ToolSession {
	const identity = crypto.randomUUID();
	return {
		cwd: "/tmp/eval-test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalSessionId: () => identity,
		getEvalKernelOwnerId: () => identity,
		settings,
		asyncJobManager,
	};
}
function evalTool(asyncJobManager: AsyncJobManager, maxTimeout = 0): EvalTool {
	return new EvalTool(makeSession(Settings.isolated({ "tools.maxTimeout": maxTimeout }), asyncJobManager));
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");

function baseResult(overrides: Record<string, unknown> = {}) {
	return {
		output: "",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		artifactId: undefined,
		totalLines: 0,
		totalBytes: 0,
		outputLines: 0,
		outputBytes: 0,
		displayOutputs: [] as unknown[],
		...overrides,
	};
}

/**
 * Mock the JS backend with a cell that streams one chunk immediately and then
 * blocks until the returned `release()` gate opens — so backgrounding is decided
 * by the tool's own threshold/steer race, never by a guessed sleep.
 */
function mockGatedCell(finalOutput: string): { release: () => void } {
	const gate = createCellGate();
	vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async (
		_code: string,
		options: { onChunk?: (chunk: string) => void },
	) => {
		options.onChunk?.("start\n");
		await gate.promise;
		return baseResult({ output: finalOutput });
	}) as never);
	return { release: gate.resolve };
}

function steeringContext(steeringSignal: AbortSignal): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: {
			find: () => undefined,
			getAll: () => [],
			getApiKey: async () => undefined,
		} as unknown as AgentToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		toolNames: [],
		toolCall: {
			batchId: "batch-1",
			index: 0,
			total: 1,
			toolCalls: [{ id: "call-steer", name: "eval" }],
			steeringSignal,
		},
	} as AgentToolContext;
}

/**
 * Defends the eval auto-background contract (mirror of bash's): a cell that
 * finishes before the threshold resolves inline with no job leftovers, a cell
 * that outlives the threshold converts into a running async job whose result is
 * delivered later, and a steering interrupt backgrounds the cell immediately so
 * the queued message can inject while the kernel keeps working.
 */
describe("EvalTool auto-background", () => {
	it("preserves browser classification when a foreground-backed job is cancelled", async () => {
		const asyncJobManager = createJobManager();
		const gate = createCellGate();
		const browserEntered = Promise.withResolvers<void>();
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			options.onStatus?.({ op: EVAL_BROWSER_ACTIVITY_OP });
			await gate.promise;
			return { ...baseResult(), exitCode: undefined, cancelled: true, displayOutputs: [] };
		});
		const tool = new EvalTool(makeSession(Settings.isolated(), asyncJobManager));
		const controller = new AbortController();
		const execution = tool.execute(
			"browser-cancel",
			{ language: "js", code: "await browser.tabs()" },
			controller.signal,
			update => {
				if (update.details?.hasBrowserActivity) browserEntered.resolve();
			},
		);
		try {
			await browserEntered.promise;
			controller.abort();
			const result = tool.createAbortedResult(
				"browser-cancel",
				{ language: "js", code: "await browser.tabs()" },
				controller.signal,
			);
			expect(result.isError).toBe(true);
			expect(result.details?.hasBrowserActivity).toBe(true);
			expect(result.details?.cells?.[0]?.status).toBe("error");
			await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
		} finally {
			controller.abort();
			gate.resolve();
			await asyncJobManager.waitForAll();
		}
	});

	it("updates a backgrounded call when browser activity begins later without leaking marker text", async () => {
		const manager = createJobManager();
		const startBrowser = createCellGate();
		const gate = createCellGate();
		const marked = Promise.withResolvers<void>();
		const args = { language: "js" as const, code: "await browser.tabs()", title: "Background inspection" };
		let call: ReturnType<typeof toolCall> | undefined;
		const unsubscribe = manager.onJobsChanged(() => {
			const details = manager
				.getAllJobs()
				.find(job => job.type === "eval" && job.progress?.details?.hasBrowserActivity)?.progress?.details;
			if (!details || !call) return;
			expect(details.hasBrowserActivity).toBe(true);
			call.updateResult({ content: [], details }, true);
			expect(toolCallText(call)).toContain("Browser");
			expect(toolCallText(call)).not.toContain(EVAL_BROWSER_ACTIVITY_OP);
			marked.resolve();
		});
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			await startBrowser.promise;
			options.onStatus?.({ op: EVAL_BROWSER_ACTIVITY_OP });
			await gate.promise;
			return baseResult({ displayOutputs: [] }) as never;
		});
		const tool = new EvalTool(makeSession(Settings.isolated(), manager));
		try {
			// A queued message promotes this live cell without changing the shared foreground policy.
			const steering = new AbortController();
			steering.abort();
			const initial = await tool.execute(
				"browser-background",
				args,
				undefined,
				undefined,
				steeringContext(steering.signal),
			);
			expect(initial.details?.async?.state).toBe("running");
			expect(initial.details?.hasBrowserActivity).toBeUndefined();
			call = toolCall({ name: "eval", args, result: initial });
			call.setRowsFolded(true);
			expect(toolCallText(call)).toContain("Eval");
			startBrowser.resolve();
			await marked.promise;
		} finally {
			startBrowser.resolve();
			gate.resolve();
			await manager.waitForAll();
			unsubscribe();
		}
	});

	afterEach(async () => {
		for (const release of cellReleases.splice(0)) release();
		const managers = jobManagers.splice(0);
		for (const manager of managers) manager.cancelAll();
		await Promise.all(managers.map(manager => manager.waitForAll()));
		await Promise.all(managers.map(manager => manager.dispose()));
		vi.restoreAllMocks();
	});

	it("keeps fast cells inline without a job row or delivery", async () => {
		const deliveries: string[] = [];
		const asyncJobManager = createJobManager({
			onJobComplete: async (_jobId, text) => {
				deliveries.push(text);
			},
		});
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async () =>
			baseResult({ output: "quick\n" })) as never);

		const result = await evalTool(asyncJobManager).execute("call-inline", {
			language: "js",
			code: "print('quick')",
		});

		expect(textOf(result)).toContain("quick");
		expect(textOf(result)).not.toContain("[backgrounded as ");
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.cells?.[0]?.status).toBe("complete");
		await asyncJobManager.waitForAll();
		await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
		expect(asyncJobManager.getAllJobs()).toEqual([]);
		expect(deliveries).toEqual([]);
		await asyncJobManager.dispose();
	});

	it("backgrounds a cell that outlives the threshold and delivers its result", async () => {
		const deliveries: Array<{ jobId: string; text: string }> = [];
		const updates: Array<{ text: string; state?: string }> = [];
		const asyncJobManager = createJobManager({
			onJobComplete: async (jobId, text) => {
				deliveries.push({ jobId, text });
			},
		});
		const cell = mockGatedCell("start\ndone\n");

		// The gated cell cannot finish on its own, so execute() returning proves the threshold path backgrounded it.
		const result = await evalTool(asyncJobManager).execute(
			"call-background",
			{ language: "js", code: "print('start'); await work(); print('done')", timeout: 1.05 },
			undefined,
			update => {
				updates.push({ text: textOf({ content: update.content ?? [] }), state: update.details?.async?.state });
			},
		);

		expect(result.details?.async).toMatchObject({ state: "running", type: "eval" });
		const text = textOf(result);
		expect(text).toContain("[backgrounded as ");
		// Promotion preserves the whole cell deadline, not its remaining time.
		expect(text).toContain("deadline 1.05s total");
		expect(text).not.toContain("killed at 1.05s total");
		// The snapshot keeps the running cell (with its streamed tail) for the transcript.
		expect(result.details?.cells?.[0]?.status).toBe("running");

		const jobId = result.details?.async?.jobId;
		if (!jobId) throw new Error("expected an auto-backgrounded job id");
		const runningJob = asyncJobManager.getJob(jobId);
		expect(runningJob?.status).toBe("running");
		expect(runningJob?.foregroundWindowSpent).toBe(true);
		const updatesAtBackground = updates.length;
		cell.release();
		await runningJob?.promise;
		await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
		expect(deliveries).toEqual([{ jobId, text: expect.stringContaining("done") }]);
		// The job keeps filling the call's card and settles it with its outcome.
		const jobFrames = updates.slice(updatesAtBackground);
		expect(jobFrames.every(frame => frame.state !== undefined)).toBe(true);
		expect(jobFrames.at(-1)).toEqual({ state: "completed", text: expect.stringContaining("done") });
		await asyncJobManager.dispose();
	});

	it.each([
		{ maxTimeout: 0, deadline: "no deadline" },
		{ maxTimeout: 7, deadline: "deadline 7s total" },
	])(
		"preserves the steer reason and effective deadline for timeout zero with cap $maxTimeout",
		async ({ maxTimeout, deadline }) => {
			const asyncJobManager = createJobManager({});
			const cell = mockGatedCell("steered\n");
			const steering = new AbortController();
			steering.abort();
			const result = await evalTool(asyncJobManager, maxTimeout).execute(
				"call-steer",
				{ language: "js", code: "await work()", timeout: 0 },
				undefined,
				undefined,
				steeringContext(steering.signal),
			);

			// The steer backgrounds the cell instead of killing it: the call returns a running job and the cell
			// finishes on its own.
			expect(result.details?.async?.state).toBe("running");
			expect(textOf(result)).toContain(`(incoming message), ${deadline}; result arrives as follow-up; never poll]`);
			const jobId = result.details?.async?.jobId;
			if (!jobId) throw new Error("expected a steer-backgrounded job id");
			const job = asyncJobManager.getJob(jobId);
			expect(job?.status).toBe("running");
			expect(job?.foregroundWindowSpent).toBeUndefined();
			cell.release();
			await job?.promise;
			expect(asyncJobManager.getJob(jobId)?.status).toBe("completed");
			await asyncJobManager.dispose();
		},
	);
});
