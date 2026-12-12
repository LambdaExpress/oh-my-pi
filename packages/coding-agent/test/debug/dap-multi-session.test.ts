import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { DapClient, DapRequestRejectedError } from "@oh-my-pi/pi-coding-agent/dap/client";
import { DapSessionManager } from "@oh-my-pi/pi-coding-agent/dap/session";
import type { DapResolvedAdapter } from "@oh-my-pi/pi-coding-agent/dap/types";
import { type ChildProcess, ptree } from "@oh-my-pi/pi-utils";
import { FakeDapClient, type FakeDapOptions, stubDapClients } from "../helpers/tcodingagen38";

const TEST_ADAPTER: DapResolvedAdapter = {
	name: "js-debug-adapter",
	command: "node",
	args: ["dapDebugServer.js", "$" + "{port}", "127.0.0.1"],
	resolvedCommand: "node",
	languages: ["javascript", "typescript"],
	fileTypes: [".js", ".ts"],
	rootMarkers: ["package.json"],
	launchDefaults: { request: "launch", type: "pwa-node", stopOnEntry: true },
	attachDefaults: { request: "attach", type: "pwa-node" },
	connectMode: "tcp",
	acceptsDirectoryProgram: false,
};

const fake = (options: FakeDapOptions = {}) => new FakeDapClient({ stopOnLaunch: true, ...options });
const countRequests = (client: FakeDapClient, command: string) =>
	client.requests.filter(request => request.command === command).length;

/** Launches `program` through the stubbed root adapter. */
async function launch(program: string, timeout = 1_000) {
	const manager = new DapSessionManager();
	const launched = await manager.launch({ adapter: TEST_ADAPTER, program, cwd: "/tmp" }, undefined, timeout);
	return { manager, launched };
}

/** Root launcher answering `threads` with nothing whose launch requests a `main` child, and two children. */
function threadlessTree(program: string, mainThreads: string, workerThreads: string) {
	const root = fake({
		child: { name: program, type: "pwa-node", __pendingTargetId: "main", program: `/tmp/${program}` },
		threads: [],
	});
	const main = fake({ threads: [{ id: 1, name: mainThreads }], stopThreadId: 1 });
	const worker = fake({ stopOnLaunch: false, threads: [{ id: 1, name: workerThreads }] });
	stubDapClients(root, main, worker);
	return root;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("DAP multi-session debugging", () => {
	it("routes recursive js-debug children, breakpoints, and termination through one session tree", async () => {
		const root = fake({
			child: { name: "target.js", type: "pwa-node", __pendingTargetId: "child", program: "/tmp/target.js" },
		});
		const child = fake({ child: { name: "[worker 1]", type: "pwa-node", __pendingTargetId: "grandchild" } });
		const grandchild = fake();
		stubDapClients(root, child, grandchild);

		const { manager, launched } = await launch("/tmp/target.js");

		expect(launched.status).toBe("stopped");
		expect(launched.parentSessionId).toBeDefined();
		expect(launched.line).toBe(2);
		expect(manager.listSessions()).toHaveLength(3);

		const breakpoint = await manager.setBreakpoint("/tmp/target.js", 2, undefined, undefined, 1_000);
		expect(breakpoint.breakpoints).toEqual([
			{ line: 2, condition: undefined, id: 0, verified: true, message: undefined },
		]);
		for (const client of [root, child, grandchild]) expect(countRequests(client, "setBreakpoints")).toBe(1);

		await manager.terminate(undefined, 1_000);
		expect(manager.listSessions()).toEqual([]);
		for (const client of [root, child, grandchild]) {
			expect(countRequests(client, "disconnect")).toBeGreaterThan(0);
			expect(client.disposed).toBe(true);
		}
	});

	it("targets a running attach child before it emits a stopped event", async () => {
		const root = fake({
			child: { name: "attached.js", type: "pwa-node", __pendingTargetId: "attached-child" },
			childRequest: "attach",
			threads: [],
		});
		const child = fake({ stopOnLaunch: false });
		stubDapClients(root, child);

		const { manager } = await launch("/tmp/attached.js", 25);
		const threads = await manager.threads(undefined, 100);

		expect(manager.getActiveSession()?.parentSessionId).toBeDefined();
		expect(threads.threads).toEqual([{ id: 7, name: "target.js" }]);
		expect(countRequests(child, "threads")).toBe(1);
		// The threadless root is queried too (no topology guess) but contributes nothing.
		expect(countRequests(root, "threads")).toBe(1);
		await manager.terminate(undefined, 100);
	});

	it("reactivates a live session when the active child terminates", async () => {
		const root = fake({ child: { name: "target.js", type: "pwa-node", __pendingTargetId: "child" } });
		const child = fake();
		stubDapClients(root, child);
		const { manager, launched } = await launch("/tmp/target.js");
		expect(launched.parentSessionId).toBeDefined();

		child.emit("terminated", {});
		await child.dispose();

		const active = manager.getActiveSession();
		expect(active).not.toBeNull();
		expect(active?.id).not.toBe(launched.id);
		expect(active?.status).not.toBe("terminated");
		expect((await manager.threads(undefined, 100)).threads).toEqual([{ id: 7, name: "target.js" }]);
		expect(countRequests(root, "threads")).toBe(1);
		await manager.terminate(undefined, 100);
	});

	it("late-reads a stop after non-blocking continue returns", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		expect(started).toMatchObject({ executionId: "exec_1", state: "running" });

		root.emit("stopped", {
			reason: "breakpoint",
			threadId: 7,
			description: "request handler",
			hitBreakpointIds: [42],
		});
		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);

		expect(outcome).toMatchObject({
			executionId: "exec_1",
			reason: "stopped",
			state: "stopped",
			timedOut: false,
			sourceSessionId: started.snapshot.id,
			stoppedEvent: {
				reason: "breakpoint",
				threadId: 7,
				description: "request handler",
				hitBreakpointIds: [42],
			},
		});
		await manager.terminate(undefined, 100);
	});

	it("keeps an execution late-readable across timeout and abort", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		const timedOut = await manager.waitForExecution(started.executionId, undefined, 1);
		expect(timedOut).toMatchObject({ executionId: "exec_1", reason: "timeout", timedOut: true });

		const abortController = new AbortController();
		abortController.abort(new Error("cancel this observation"));
		await expect(manager.waitForExecution(started.executionId, abortController.signal, 1_000)).rejects.toThrow(
			"cancel this observation",
		);

		root.emit("stopped", { reason: "breakpoint", threadId: 7 });
		const retried = await manager.waitForExecution(started.executionId, undefined, 1_000);
		expect(retried).toMatchObject({ executionId: "exec_1", reason: "stopped", timedOut: false });
		await manager.terminate(undefined, 100);
	});

	it("settles an execution with the target exit source", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		root.emit("exited", { exitCode: 17 });
		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);

		expect(outcome).toMatchObject({
			executionId: "exec_1",
			reason: "exited",
			state: "terminated",
			sourceSessionId: started.snapshot.id,
			exitCode: 17,
		});
		await manager.terminate(undefined, 100);
	});

	it("ignores an unrelated sibling termination while the control target stays live", async () => {
		const root = fake({ child: { name: "first.js", type: "pwa-node" } });
		const firstChild = fake();
		const secondChild = fake();
		const children = [firstChild, secondChild];
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		spyOn(DapClient, "connect").mockImplementation(async () => {
			const next = children.shift();
			if (!next) throw new Error("Unexpected child DAP connection");
			return next as unknown as DapClient;
		});
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/root.js", cwd: "/tmp" }, undefined, 1_000);
		await root.startChild({ name: "second.js", type: "pwa-node" });
		const started = await manager.startContinue(undefined, 1_000);

		firstChild.emit("terminated", {});
		const stillRunning = await manager.waitForExecution(started.executionId, undefined, 1);
		expect(stillRunning).toMatchObject({ reason: "timeout", state: "running", timedOut: true });

		secondChild.emit("stopped", { reason: "breakpoint", threadId: 7 });
		const stopped = await manager.waitForExecution(started.executionId, undefined, 1_000);
		expect(stopped).toMatchObject({
			reason: "stopped",
			sourceSessionId: started.snapshot.id,
			targetSessionId: started.snapshot.id,
		});
		await manager.terminate(undefined, 100);
	});

	it("latches a stop emitted before the continue response", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		root.stopBeforeNextContinueResponse({ reason: "breakpoint", threadId: 7, hitBreakpointIds: [9] });
		const started = await manager.startContinue(undefined, 1_000);
		expect(started).toMatchObject({ executionId: "exec_1", state: "stopped" });

		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);
		expect(outcome).toMatchObject({
			reason: "stopped",
			stoppedEvent: { reason: "breakpoint", threadId: 7, hitBreakpointIds: [9] },
		});
		await manager.terminate(undefined, 100);
	});

	it("settles a wait that was already observing when the stop arrives", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		const waiting = manager.waitForExecution(started.executionId, undefined, 1_000);
		root.emit("stopped", { reason: "step", threadId: 7 });

		await expect(waiting).resolves.toMatchObject({
			executionId: "exec_1",
			reason: "stopped",
			stoppedEvent: { reason: "step", threadId: 7 },
		});
		await manager.terminate(undefined, 100);
	});

	it("does not let the previous stop satisfy a new execution and rejects concurrent control", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		const launched = await manager.launch(
			{ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" },
			undefined,
			1_000,
		);
		expect(launched.stopReason).toBe("entry");
		const started = await manager.startContinue(undefined, 1_000);
		expect(manager.getExecutionOutcome(started.executionId)).toBeNull();
		await expect(manager.startContinue(undefined, 1_000)).rejects.toThrow(
			"Debug target debug-1 is already running under execution exec_1.",
		);
		await expect(manager.waitForExecution(started.executionId, undefined, 1)).resolves.toMatchObject({
			reason: "timeout",
			timedOut: true,
		});

		root.emit("stopped", { reason: "breakpoint", threadId: 7 });
		await manager.waitForExecution(started.executionId, undefined, 1_000);
		await manager.terminate(undefined, 100);
	});

	it("rolls back state and removes the record after an explicit continue rejection", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		root.rejectNextContinue(new DapRequestRejectedError("continue", "continue rejected"));
		await expect(manager.startContinue(undefined, 1_000)).rejects.toThrow("continue rejected");
		expect(manager.getExecutionOutcome("exec_1")).toBeNull();
		expect(manager.getActiveSession()).toMatchObject({ status: "stopped", stopReason: "entry", threadId: 7 });

		root.stopBeforeNextContinueResponse({ reason: "breakpoint", threadId: 7 });
		const retried = await manager.startContinue(undefined, 1_000);
		expect(retried.executionId).toBe("exec_2");
		await manager.waitForExecution(retried.executionId, undefined, 1_000);
		await manager.terminate(undefined, 100);
	});

	it("retains an uncertain execution and exposes its id after a transport failure", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		root.rejectNextContinue(new Error("connection closed"));
		await expect(manager.startContinue(undefined, 1_000)).rejects.toThrow(
			'connection closed Debug execution exec_1 may have started; call wait_for_stop with execution_id="exec_1".',
		);
		expect(manager.getExecutionOutcome("exec_1")).toBeNull();

		root.emit("stopped", { reason: "breakpoint", threadId: 7 });
		await expect(manager.waitForExecution("exec_1", undefined, 1_000)).resolves.toMatchObject({
			reason: "stopped",
		});
		await manager.terminate(undefined, 100);
	});

	it("settles on a target terminated event", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		root.emit("terminated", {});

		await expect(manager.waitForExecution(started.executionId, undefined, 1_000)).resolves.toMatchObject({
			reason: "terminated",
			state: "terminated",
			sourceSessionId: started.snapshot.id,
		});
		await manager.terminate(undefined, 100);
	});

	it("settles on adapter process exit", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		const waiting = manager.waitForExecution(started.executionId, undefined, 1_000);
		await root.exitAdapter();

		await expect(waiting).resolves.toMatchObject({
			reason: "adapter_exit",
			state: "terminated",
			sourceSessionId: started.snapshot.id,
		});
		await manager.terminate(undefined, 100);
	});

	it("settles an active observer before session disposal removes the record", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		const waiting = manager.waitForExecution(started.executionId, undefined, 1_000);
		await manager.terminate(undefined, 100);

		await expect(waiting).resolves.toMatchObject({
			reason: "session_disposed",
			state: "terminated",
			sourceSessionId: started.snapshot.id,
		});
		expect(manager.listSessions()).toEqual([]);
	});

	it("preserves the child source when another tree member initiated control", async () => {
		const root = fake({ child: { name: "child.js", type: "pwa-node" } });
		const child = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		spyOn(DapClient, "connect").mockResolvedValue(child as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/root.js", cwd: "/tmp" }, undefined, 1_000);
		const childSession = manager.listSessions().find(session => session.parentSessionId !== undefined);
		expect(childSession).toBeDefined();
		root.emit("stopped", { reason: "pause", threadId: 7 });
		const started = await manager.startContinue(undefined, 1_000);
		expect(started.snapshot.parentSessionId).toBeUndefined();

		child.emit("stopped", { reason: "breakpoint", threadId: 7 });
		await expect(manager.waitForExecution(started.executionId, undefined, 1_000)).resolves.toMatchObject({
			reason: "stopped",
			sourceSessionId: childSession?.id,
			targetSessionId: started.snapshot.id,
		});
		await manager.terminate(undefined, 100);
	});

	it("captures a bounded snapshot from the child that actually stopped", async () => {
		const root = fake({ child: { name: "child.js", type: "pwa-node" } });
		const child = fake();
		child.setCapabilities({ supportsVariablePaging: true });
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		spyOn(DapClient, "connect").mockResolvedValue(child as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/root.js", cwd: "/tmp" }, undefined, 1_000);
		const childSession = manager.listSessions().find(session => session.parentSessionId !== undefined);
		if (!childSession) throw new Error("Expected a child session");
		root.emit("stopped", { reason: "pause", threadId: 7 });
		const started = await manager.startContinue(undefined, 1_000);

		child.setThreads(Array.from({ length: 60 }, (_, index) => ({ id: index + 7, name: `fresh-thread-${index}` })));
		child.setStackFrames(
			Array.from({ length: 25 }, (_, index) => ({
				id: 700 + index,
				name: `frame-${index}`,
				line: index + 1,
				column: 1,
				source: { path: `/tmp/source-${index}.ts` },
			})),
			100,
		);
		child.setScopes([
			{ name: "Registers", presentationHint: "registers", variablesReference: 30, expensive: false },
			{ name: "Expensive", variablesReference: 99, expensive: true },
			{ name: "Other", variablesReference: 40, expensive: false },
			{ name: "Locals", presentationHint: "locals", variablesReference: 20, expensive: false },
			{ name: "Arguments", presentationHint: "arguments", variablesReference: 10, expensive: false },
			{ name: "Extra", variablesReference: 50, expensive: false },
		]);
		child.setVariables(
			10,
			Array.from({ length: 55 }, (_, index) => ({
				name: `argument-${index}`,
				value: index === 0 ? "v".repeat(2_100) : String(index),
				variablesReference: 0,
			})),
		);
		child.setVariables(20, [{ name: "local", value: "ok", variablesReference: 0 }]);
		child.setVariables(30, [{ name: "register", value: "0x1", variablesReference: 0 }]);
		child.setVariables(40, [{ name: "other", value: "value", variablesReference: 0 }]);
		root.requests.length = 0;
		child.requests.length = 0;

		const stoppedEvent = {
			reason: "breakpoint",
			description: "request handler",
			threadId: 7,
			preserveFocusHint: true,
			text: "breakpoint condition matched",
			allThreadsStopped: true,
			hitBreakpointIds: [3, 4],
		};
		child.emit("output", { output: `${"x".repeat(17 * 1024)}TAIL` });
		child.emit("stopped", stoppedEvent);
		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);
		const snapshot = outcome.stopSnapshot;
		if (!snapshot) throw new Error("Expected a stop snapshot");

		expect(snapshot.complete).toBe(true);
		expect(snapshot.sessionId).toBe(childSession.id);
		expect(snapshot.stoppedEvent).toEqual(stoppedEvent);
		expect(snapshot.threads).toHaveLength(50);
		expect(snapshot.threads[0]?.name).toBe("fresh-thread-0");
		expect(snapshot.threadsTruncated).toBe(true);
		expect(snapshot.stackFrames).toHaveLength(20);
		expect(snapshot.stackFramesTruncated).toBe(true);
		expect(snapshot.totalFrames).toBe(100);
		expect(snapshot.scopes.map(entry => entry.scope.name)).toEqual(["Arguments", "Locals", "Registers", "Other"]);
		expect(snapshot.scopesTruncated).toBe(true);
		expect(snapshot.scopes[0]).toMatchObject({
			variablesTruncated: true,
			truncatedValueCount: 1,
		});
		expect(snapshot.scopes[0]?.variables).toHaveLength(50);
		expect(snapshot.scopes[0]?.variables[0]?.value).toHaveLength(2_000);
		expect(Buffer.byteLength(snapshot.output, "utf-8")).toBeLessThanOrEqual(16 * 1024);
		expect(snapshot.output.endsWith("TAIL")).toBe(true);
		expect(snapshot.outputTruncated).toBe(true);
		expect(root.requests).toEqual([]);
		expect(child.requests.map(request => request.command)).toEqual([
			"threads",
			"stackTrace",
			"scopes",
			"variables",
			"variables",
			"variables",
			"variables",
		]);
		expect(child.requests.find(request => request.command === "variables")?.args).toEqual({
			variablesReference: 10,
			start: 0,
			count: 50,
		});
		await manager.terminate(undefined, 100);
	});

	it("omits variable paging for adapters that do not advertise it", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		root.setScopes([{ name: "Locals", presentationHint: "locals", variablesReference: 20, expensive: false }]);
		root.setVariables(
			20,
			Array.from({ length: 51 }, (_, index) => ({
				name: `local-${index}`,
				value: String(index),
				variablesReference: 0,
			})),
		);
		root.requests.length = 0;
		const started = await manager.startContinue(undefined, 1_000);
		root.emit("stopped", { reason: "breakpoint", threadId: 7 });

		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);
		expect(root.requests.find(request => request.command === "variables")?.args).toEqual({
			variablesReference: 20,
		});
		expect(outcome.stopSnapshot?.scopes[0]).toMatchObject({
			variablesTruncated: true,
		});
		expect(outcome.stopSnapshot?.scopes[0]?.variables).toHaveLength(50);
		await manager.terminate(undefined, 100);
	});

	it("returns retained data and a structured error when one scope variable request fails", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		root.setScopes([
			{ name: "Arguments", presentationHint: "arguments", variablesReference: 10, expensive: false },
			{ name: "Locals", presentationHint: "locals", variablesReference: 20, expensive: false },
		]);
		root.setVariables(10, [{ name: "request", value: "kept", variablesReference: 0 }]);
		root.failVariables(20, new Error("locals unavailable"));
		const started = await manager.startContinue(undefined, 1_000);
		root.emit("stopped", { reason: "breakpoint", threadId: 7 });

		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);
		expect(outcome.reason).toBe("stopped");
		expect(outcome.timedOut).toBe(false);
		expect(outcome.stopSnapshot).toMatchObject({
			complete: false,
			scopes: [
				{ scope: { name: "Arguments" }, variables: [{ name: "request", value: "kept" }] },
				{ scope: { name: "Locals" }, variables: [] },
			],
			errors: [
				{
					stage: "variables",
					message: "locals unavailable",
					scopeName: "Locals",
					variablesReference: 20,
				},
			],
		});
		await manager.terminate(undefined, 100);
	});

	it("returns a state error without mixing a later stop generation", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		root.setScopes([{ name: "Locals", presentationHint: "locals", variablesReference: 20, expensive: false }]);
		root.stopOnRequest("scopes", { reason: "step", threadId: 7, description: "later stop" });
		const started = await manager.startContinue(undefined, 1_000);
		root.emit("stopped", { reason: "breakpoint", threadId: 7, description: "original stop" });

		const outcome = await manager.waitForExecution(started.executionId, undefined, 1_000);
		expect(outcome.reason).toBe("stopped");
		expect(outcome.stopSnapshot).toMatchObject({
			complete: false,
			stoppedEvent: { reason: "breakpoint", description: "original stop" },
			scopes: [],
			errors: [{ stage: "state" }],
		});
		expect(outcome.stopSnapshot?.errors[0]?.message).toContain("generation");
		await manager.terminate(undefined, 100);
	});

	it("keeps shared snapshot capture alive when one observer aborts", async () => {
		const root = fake();
		spyOn(DapClient, "spawn").mockResolvedValue(root as unknown as DapClient);
		const manager = new DapSessionManager();

		await manager.launch({ adapter: TEST_ADAPTER, program: "/tmp/target.js", cwd: "/tmp" }, undefined, 1_000);
		const started = await manager.startContinue(undefined, 1_000);
		const threadsGate = root.holdNextRequest("threads");
		root.emit("stopped", { reason: "breakpoint", threadId: 7 });
		const abortController = new AbortController();
		const firstObserver = manager.waitForExecution(started.executionId, abortController.signal, 1_000);
		await threadsGate.entered;
		expect(root.requests.filter(request => request.command === "threads")).toHaveLength(1);

		abortController.abort(new Error("stop observing"));
		await expect(firstObserver).rejects.toThrow("stop observing");
		const retry = manager.waitForExecution(started.executionId, undefined, 1_000);
		threadsGate.release();
		await expect(retry).resolves.toMatchObject({
			reason: "stopped",
			stopSnapshot: { complete: true },
		});
		expect(root.requests.filter(request => request.command === "threads")).toHaveLength(1);
		await manager.terminate(undefined, 100);
	});
	it("keeps focus on the stopped script child when a worker attaches later", async () => {
		const root = threadlessTree("script.mts", "script.mts", "[worker 1]");
		const { manager, launched } = await launch("/tmp/script.mts");
		expect(launched.status).toBe("stopped");

		// A worker_threads spawn triggers a late child attach on the launcher.
		await root.triggerReverse("startDebugging", {
			request: "launch",
			configuration: { name: "[worker 1]", type: "pwa-node" },
		});
		expect(manager.listSessions()).toHaveLength(3);
		const active = manager.getActiveSession();
		expect(active?.id).toBe(launched.id);
		expect(active?.threadId).toBe(1);

		// `threads` surfaces every live thread across the tree.
		const threads = await manager.threads(undefined, 1_000);
		expect(threads.threads).toHaveLength(2);
		expect(threads.threads).toEqual(
			expect.arrayContaining([
				{ id: 1, name: "script.mts" },
				{ id: 1, name: "[worker 1]" },
			]),
		);
		expect(countRequests(root, "threads")).toBe(1);
		await manager.terminate(undefined, 1_000);
	});

	it("preserves per-session threads that share an id and name across children", async () => {
		const root = threadlessTree("pool.mjs", "worker.js", "worker.js");
		const { manager } = await launch("/tmp/pool.mjs");
		await root.triggerReverse("startDebugging", {
			request: "launch",
			configuration: { name: "worker #2", type: "pwa-node" },
		});
		expect(manager.listSessions()).toHaveLength(3);

		// DAP scopes thread ids per session, so identical threads are not collapsed.
		expect((await manager.threads(undefined, 1_000)).threads).toEqual([
			{ id: 1, name: "worker.js" },
			{ id: 1, name: "worker.js" },
		]);
		await manager.terminate(undefined, 1_000);
	});

	it("drains a runInTerminal debuggee's stdout into the session output buffer", async () => {
		const root = fake();
		stubDapClients(root);

		// >64KB ahead of a unique marker, then a sentinel and EOF: undrained, the marker never reaches the buffer.
		// The sentinel guarantees the marker chunk is routed before `closed` resolves.
		const marker = "__RUNINTERMINAL_MARKER__";
		const enc = new TextEncoder();
		const chunks = [enc.encode("x".repeat(128 * 1024)), enc.encode(`${marker}\n`), enc.encode("tail\n")];
		const closed = Promise.withResolvers<void>();
		const stdout = new ReadableStream<Uint8Array>({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk) return controller.enqueue(chunk);
				controller.close();
				closed.resolve();
			},
		});
		const spawnSpy = spyOn(ptree, "spawn").mockReturnValue({ pid: 4242, stdout } as unknown as ChildProcess);

		const { manager } = await launch("/tmp/target.js");
		await root.triggerReverse("runInTerminal", { args: ["/usr/bin/debuggee", "--verbose"] });
		await closed.promise;

		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy.mock.calls[0]?.[0]).toEqual(["/usr/bin/debuggee", "--verbose"]);
		const output = manager.getOutput();
		expect(output.output).toContain(marker);
		expect(output.snapshot.outputBytes).toBeGreaterThan(128 * 1024);
		expect(output.snapshot.outputTruncated).toBe(true);
		expect(Buffer.byteLength(output.output, "utf-8")).toBeLessThanOrEqual(128 * 1024);
		await manager.terminate(undefined, 1_000);
	});
});
