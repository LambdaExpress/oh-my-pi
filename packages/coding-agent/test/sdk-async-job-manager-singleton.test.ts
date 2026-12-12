import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as advisorModule from "../src/advisor";
import { type } from "@oh-my-pi/omptype";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("AsyncJobManager ownership across concurrent top-level sessions", () => {
	// One network-free registry for every session: manager ownership is independent of model resolution.
	const kit = new LeanSessionKit("pi-sdk-async-singleton-", { keys: ["openai"] });
	const spawn = (extensions: ExtensionFactory[] = []) =>
		kit.start({
			settings: Settings.isolated(),
			extensions,
			sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
		});

	afterEach(async () => {
		await kit.disposeSessions();
		AsyncJobManager.resetForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	it("does not cancel the primary session's running jobs when a secondary session disposes (#1923)", async () => {
		const primary = await spawn();
		const manager = primary.asyncJobManager!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register(
			"bash",
			"sleep",
			async ({ signal }) => {
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([release.promise, aborted.promise]);
				return signal.aborted ? "aborted" : "completed";
			},
			{ ownerId: "Main", scopeId: primary.getAgentScopeId() },
		);
		expect(primary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(true);

		const secondary = await spawn();
		expect(secondary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(false);
		await secondary.dispose();

		expect(manager.getJob(jobId)?.status).toBe("running");
		release.resolve("done");
		await manager.waitForAll();
	}, 60000);

	it("exposes the owning session's jobs through a production extension context", async () => {
		let observed: AsyncJobSnapshot | null | undefined;
		const session = await spawn([
			pi =>
				pi.registerTool({
					name: "capture_async_job_snapshot",
					label: "Capture async job snapshot",
					description: "Capture the session-owned async job snapshot for this test.",
					parameters: type({}),
					approval: "read",
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						observed = ctx.getAsyncJobSnapshot();
						return { content: [{ type: "text", text: "captured" }] };
					},
				}),
		]);
		const manager = session.asyncJobManager!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register("bash", "extension snapshot test", () => release.promise, {
			ownerId: "Main",
			scopeId: session.getAgentScopeId(),
		});
		try {
			await session.getToolByName("capture_async_job_snapshot")!.execute("call-snapshot", {});
			expect(observed?.running.some(job => job.id === jobId)).toBe(true);
		} finally {
			release.resolve("done");
			await manager.waitForAll();
		}
	}, 60000);

	it("retires the previous session's agents and async state before starting a new session", async () => {
		const primary = await spawn();
		const manager = primary.asyncJobManager;
		if (!manager) throw new Error("Expected primary session to own the async job manager");

		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const previousScopeId = primary.getAgentScopeId();
		let idleDisposeCalls = 0;
		let parkedReviveCalls = 0;
		const idleSession = {
			dispose: async () => {
				idleDisposeCalls++;
			},
		} as AgentSession;

		const idleRef = registry.register({
			id: "PreviousIdle",
			displayName: "Previous idle agent",
			kind: "sub",
			parentId: "Main",
			scopeId: previousScopeId,
			session: idleSession,
			sessionFile: path.join(primary.sessionFile!.slice(0, -6), "PreviousIdle.jsonl"),
			status: "idle",
		});
		lifecycle.adopt("PreviousIdle", { idleTtlMs: 0 }, idleRef);
		const parkedRef = registry.register({
			id: "PreviousParked",
			displayName: "Previous parked agent",
			kind: "sub",
			parentId: "Main",
			scopeId: previousScopeId,
			session: null,
			sessionFile: path.join(primary.sessionFile!.slice(0, -6), "PreviousParked.jsonl"),
			status: "parked",
		});
		lifecycle.adopt(
			"PreviousParked",
			{
				idleTtlMs: 0,
				revive: async () => {
					parkedReviveCalls++;
					return idleSession;
				},
			},
			parkedRef,
		);

		const descendantAborted = Promise.withResolvers<void>();
		const descendantJobId = manager.register(
			"task",
			"previous descendant work",
			async ({ signal }) => {
				if (!signal.aborted) {
					await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
				}
				descendantAborted.resolve();
				return "old result";
			},
			{ id: "PreviousIdle-job", ownerId: "PreviousIdle", scopeId: previousScopeId },
		);
		await primary.sendCustomMessage(
			{ customType: "async-result", content: "must not reach the new session", display: true },
			{ deliverAs: "nextTurn", triggerTurn: false },
		);

		try {
			const previousSessionId = primary.sessionId;
			expect(await primary.newSession()).toBe(true);

			expect(primary.sessionId).not.toBe(previousSessionId);
			expect(registry.get("PreviousIdle")).toBeUndefined();
			expect(registry.get("PreviousParked")).toBeUndefined();
			expect(lifecycle.has("PreviousIdle")).toBe(false);
			expect(lifecycle.has("PreviousParked")).toBe(false);
			expect(idleDisposeCalls).toBe(1);
			expect(parkedReviveCalls).toBe(0);
			expect(manager.getJob(descendantJobId)).toBeUndefined();
			expect(primary.getAsyncJobSnapshot()?.delivery?.queued).toBe(0);
			expect(primary.messages).not.toContainEqual(expect.objectContaining({ customType: "async-result" }));
			await descendantAborted.promise;
		} finally {
			await primary.dispose();
		}
	}, 60000);

	it("resumes a retired conversation without reopening its old agent and job scope", async () => {
		const primary = await spawn();
		const manager = primary.asyncJobManager;
		if (!manager) throw new Error("Expected primary session to own the async job manager");
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const oldScopeId = primary.getAgentScopeId();
		const oldSessionId = primary.sessionManager.getSessionId();
		const oldFile = primary.sessionFile!;
		const message = { role: "user" as const, content: "Remember this conversation", timestamp: Date.now() };
		primary.sessionManager.appendMessage(message);

		try {
			await primary.sessionManager.ensureOnDisk();
			expect(await primary.newSession()).toBe(true);
			const newFile = primary.sessionFile!;
			expect(await primary.switchSession(oldFile)).toBe(true);
			expect(primary.sessionManager.getSessionId()).toBe(oldSessionId);
			expect(primary.messages).toContainEqual(message);

			const resumedScopeId = primary.getAgentScopeId();
			expect(resumedScopeId).not.toBe(oldScopeId);
			expect(() =>
				registry.register({
					id: "LateResumePeer",
					displayName: "Late resume peer",
					kind: "sub",
					scopeId: oldScopeId,
					session: null,
				}),
			).toThrow(/retired scope/);
			expect(() =>
				manager.register("task", "late old work", async () => "stale", {
					ownerId: "Main",
					scopeId: oldScopeId,
				}),
			).toThrow(/scope is retired/);
			expect(
				(await bus.send({ from: "LateResumePeer", to: "Main", body: "stale", scopeId: oldScopeId })).outcome,
			).toBe("failed");

			// Reloads and a round trip must preserve the resumed runtime, so its
			// still-live peers remain able to reach Main.
			await primary.reload();
			expect(await primary.switchSession(newFile)).toBe(true);
			expect(await primary.switchSession(oldFile)).toBe(true);
			const reply = bus.wait("Main", { from: "ResumePeer" }, 1_000, undefined, { scopeId: resumedScopeId });
			expect(
				(await bus.send({ from: "ResumePeer", to: "Main", body: "resumed reply", scopeId: resumedScopeId }))
					.outcome,
			).toBe("injected");
			expect((await reply)?.body).toBe("resumed reply");

			const jobId = manager.register("task", "resumed work", async () => "resumed result", {
				ownerId: "Main",
				scopeId: primary.getAgentScopeId(),
			});
			await manager.waitForAll();
			expect(manager.getJob(jobId)?.resultText).toBe("resumed result");

			// Retiring a resumed generation must not prevent another resume, or
			// allow delayed callbacks from that generation to mutate Main.
			expect(await primary.newSession()).toBe(true);
			expect(await primary.switchSession(oldFile)).toBe(true);
			registry.updateScope("Main", oldScopeId, resumedScopeId);
			expect(primary.messages).toContainEqual(message);
			const nextScopeId = primary.getAgentScopeId();
			const nextReply = bus.wait("Main", { from: "ResumePeer" }, 1_000, undefined, { scopeId: nextScopeId });
			expect(
				(await bus.send({ from: "ResumePeer", to: "Main", body: "second resume", scopeId: nextScopeId })).outcome,
			).toBe("injected");
			expect((await nextReply)?.body).toBe("second resume");
			expect(() =>
				manager.register("task", "late resumed work", async () => "stale", {
					ownerId: "Main",
					scopeId: resumedScopeId,
				}),
			).toThrow(/scope is retired/);
		} finally {
			await primary.dispose();
		}
	}, 60000);

	it("keeps both the source and fork resumable after retiring the fork's runtime", async () => {
		const primary = await spawn();
		try {
			const sourceMessage = { role: "user" as const, content: "Source conversation", timestamp: Date.now() };
			primary.sessionManager.appendMessage(sourceMessage);
			await primary.sessionManager.ensureOnDisk();
			const sourceFile = primary.sessionFile!;
			expect(await primary.fork()).toBe(true);
			const forkFile = primary.sessionFile!;
			const forkMessage = { role: "user" as const, content: "Fork-only conversation", timestamp: Date.now() };
			primary.sessionManager.appendMessage(forkMessage);

			expect(await primary.newSession()).toBe(true);
			expect(await primary.switchSession(sourceFile)).toBe(true);
			expect(primary.messages).toContainEqual(sourceMessage);
			expect(primary.messages).not.toContainEqual(forkMessage);
			expect(await primary.switchSession(forkFile)).toBe(true);
			expect(primary.messages).toContainEqual(sourceMessage);
			expect(primary.messages).toContainEqual(forkMessage);
		} finally {
			await primary.dispose();
		}
	}, 60000);

	it("restores the active runtime scope when resume fails after rebinding Main", async () => {
		const primary = await spawn();
		try {
			await primary.sessionManager.ensureOnDisk();
			const oldFile = primary.sessionFile!;
			expect(await primary.newSession()).toBe(true);
			const activeFile = primary.sessionFile;
			const activeScopeId = primary.getAgentScopeId();
			const message = { role: "user" as const, content: "Keep the current conversation", timestamp: Date.now() };
			primary.sessionManager.appendMessage(message);
			primary.agent.appendMessage(message);
			using costRestore = spyOn(advisorModule, "loadAdvisorTranscriptCosts");
			costRestore.mockRejectedValueOnce(new Error("advisor transcript unavailable"));

			await expect(primary.switchSession(oldFile)).rejects.toThrow("advisor transcript unavailable");
			expect(primary.sessionFile).toBe(activeFile);
			expect(primary.messages).toContainEqual(message);
			const bus = IrcBus.global();
			const reply = bus.wait("Main", { from: "ActivePeer" }, 1_000, undefined, { scopeId: activeScopeId });
			expect(
				(await bus.send({ from: "ActivePeer", to: "Main", body: "still active", scopeId: activeScopeId })).outcome,
			).toBe("injected");
			expect((await reply)?.body).toBe("still active");
			expect(primary.getAgentScopeId()).toBe(activeScopeId);
			expect(await primary.switchSession(oldFile)).toBe(true);
		} finally {
			await primary.dispose();
		}
	}, 60000);

	it("clears a manager installed before a top-level session startup failure takes ownership", async () => {
		await expect(
			kit.create({
				settings: Settings.isolated(),
				systemPrompt: () => {
					throw new Error("forced startup failure");
				},
			}),
		).rejects.toThrow("forced startup failure");
		expect(AsyncJobManager.instance()).toBeUndefined();

		const replacement = await spawn();
		expect(AsyncJobManager.instance()).toBeDefined();
		expect(replacement.getAsyncJobSnapshot()).not.toBeNull();
	}, 60000);
});
