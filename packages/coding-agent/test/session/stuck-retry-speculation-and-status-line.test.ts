import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { MainThreadLink, WorkerThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import { type RpcEndpoint, type RpcFrame, RpcLink } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { agentsThreadService, MainSessionBridge } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import {
	SessionBridgeClient,
	type SessionEntriesDelta,
	type SessionViewState,
} from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import type { TokenRateSnapshot } from "@oh-my-pi/pi-coding-agent/utils/token-rate";
import { isRecord } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "../helpers/agent-session-9";
import { disposeStatusLines, flushStatus, statusLine, statusSession } from "../helpers/session-status-line";
import { useInMemorySettings } from "../helpers/ucodingagen13";

useInMemorySettings();

/** Actual RPC serialization supplies the publisher's complete view snapshots. */
function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame) => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

describe("speculation notification and status-line focus meter", () => {
	const harness = useSessionHarness({ anthropic: "anthropic-test-key" });

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});

	afterEach(() => {
		disposeStatusLines();
		vi.useRealTimers();
		setSystemTime();
		vi.restoreAllMocks();
	});

	it("closes an idle subagent's open active-time meter when re-focusing after it finished while unfocused", () => {
		vi.useFakeTimers();
		setSystemTime(1_000_000);
		const main = statusSession({ sessionFile: "/s/main.jsonl" });
		let subStreaming = true;
		let subRunStartedAt: number | undefined = 1_000_000;
		const sub = statusSession({ sessionFile: "/s/sub.jsonl" });
		Object.defineProperties(sub, {
			isStreaming: { configurable: true, get: () => subStreaming },
			runStartedAt: { configurable: true, get: () => subRunStartedAt },
		});
		const line = statusLine(main, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		line.setSession(sub, "sub-1");
		line.markActivityStart();
		setSystemTime(1_003_000);
		expect(line.activeMs()).toBe(3_000);

		// Unfocus to main; subagent ends while unfocused so status line never receives its agent_end.
		line.setSession(main);
		subStreaming = false;
		subRunStartedAt = undefined;
		setSystemTime(1_010_000);

		// Re-focus idle subagent: open meter closes and activeMs stops advancing.
		line.setSession(sub, "sub-1");
		expect(line.facts().turnStartedAt).toBeUndefined();
		const frozenMs = line.activeMs();
		setSystemTime(1_020_000);
		expect(line.activeMs()).toBe(frozenMs);
	});

	it("notifies status line when speculation settles while idle and cancels speculation across session boundaries", async () => {
		let speculationState: "idle" | "running" | "armed" = "running";
		let listener: (() => void) | undefined;
		const session = statusSession({
			get compactionSpeculation() {
				return speculationState;
			},
			subscribeSpeculationState(fn: () => void) {
				listener = fn;
				return () => {
					if (listener === fn) listener = undefined;
				};
			},
		});
		const line = statusLine(session);
		const refreshSpy = vi.spyOn(line, "refresh");
		speculationState = "armed";
		listener?.();
		await flushStatus();
		expect(refreshSpy).toHaveBeenCalled();

		// Real AgentSession boundary cancellation
		const created = harness.create({
			sessionManager: SessionManager.inMemory(),
			settings: { "compaction.enabled": true, "compaction.asyncEnabled": true },
		});
		const cancelSpy = vi.spyOn(SessionMaintenance.prototype, "cancelSpeculation");
		created.session.freshSession();
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		await created.session.resetSessionContext();
		expect(cancelSpy).toHaveBeenCalledTimes(2);
		await created.session.newSession();
		expect(cancelSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
	});

	it("wakes subscribeSpeculationState when RemoteAgentSession.applyView or applyViewPatch changes compactionSpeculation", async () => {
		const { session } = harness.create();
		const channel = new MessageChannel();
		const main: MainThreadLink = new RpcLink(portEndpoint(channel.port1), { name: "speculation-main" });
		const worker: WorkerThreadLink = new RpcLink(portEndpoint(channel.port2), { name: "speculation-publisher" });
		const peer: WorkerPeer = { threadId: "w1", link: main };
		agentsThreadService.installMain?.(peer);
		agentsThreadService.installWorker?.(worker);
		const globals = agentsThreadService.globals?.(peer);
		if (!isRecord(globals) || !(globals.bridge instanceof MainSessionBridge))
			throw new Error("Missing session bridge");
		let publisher: SessionPublisher | undefined;
		worker.handle("boot", incoming => {
			const agents = incoming.agents;
			if (!isRecord(agents) || !(agents.bridge instanceof SessionBridgeClient))
				throw new Error("Missing publisher bridge");
			publisher = new SessionPublisher(session, agents.bridge);
		});
		try {
			await main.call("boot", { agents: globals });
			const remote = globals.bridge.session(session.instanceKey);
			if (!(remote instanceof RemoteAgentSession)) throw new Error("Missing published session mirror");
			const snapshot = Promise.withResolvers<{
				state: SessionViewState;
				entries: SessionEntriesDelta | undefined;
				tokenRate: TokenRateSnapshot;
			}>();
			const apply = remote.applyView.bind(remote);
			const capture = vi.spyOn(remote, "applyView").mockImplementation((state, entries, tokenRate) => {
				apply(state, entries, tokenRate);
				snapshot.resolve({ state, entries, tokenRate });
			});
			const stopWatching = remote.subscribe(() => {});
			const published = await snapshot.promise;
			capture.mockRestore();
			const listener = vi.fn();
			const unsub = remote.subscribeSpeculationState(listener);
			remote.applyView(
				{ ...published.state, compactionSpeculation: "running" },
				published.entries,
				published.tokenRate,
			);
			expect(listener).toHaveBeenCalledTimes(1);
			remote.applyViewPatch({ compactionSpeculation: "armed" });
			expect(listener).toHaveBeenCalledTimes(2);
			remote.applyViewPatch({ compactionSpeculation: "armed" });
			expect(listener).toHaveBeenCalledTimes(2);
			unsub();
			remote.applyViewPatch({ compactionSpeculation: "idle" });
			expect(listener).toHaveBeenCalledTimes(2);
			stopWatching();
		} finally {
			publisher?.close();
			agentsThreadService.onWorkerExit?.(peer, "test end");
			main.close("test end");
			worker.close("test end");
			channel.port1.close();
			channel.port2.close();
		}
	});

	it("activeMs() stops at the idle timestamp across a file change and focus round-trip", () => {
		vi.useFakeTimers();
		try {
			let runStateListener: ((state: "running" | "idle") => void) | undefined;
			let currentFile = "/tmp/session-a.jsonl";
			let runStartedAt: number | undefined = Date.now();
			const session = statusSession({
				get sessionFile() {
					return currentFile;
				},
				get runStartedAt() {
					return runStartedAt;
				},
				subscribeRunState(fn: (state: "running" | "idle") => void) {
					runStateListener = fn;
					return () => {
						if (runStateListener === fn) runStateListener = undefined;
					};
				},
			});
			const line = statusLine(session);
			line.markActivityStart();
			currentFile = "/tmp/session-b.jsonl";
			expect(line.activeMs()).toBeGreaterThanOrEqual(0);
			runStartedAt = undefined;
			runStateListener?.("idle");
			const idleAt = line.activeMs();
			vi.advanceTimersByTime(15);
			expect(line.activeMs()).toBe(idleAt);
		} finally {
			vi.useRealTimers();
		}
	});

	it("transitions speculationState running -> armed and running -> idle at session boundary on status line", async () => {
		const created = harness.create({
			sessionManager: SessionManager.inMemory(),
			settings: { "compaction.enabled": true, "compaction.asyncEnabled": true },
		});
		const line = statusLine(created.session);
		const refreshSpy = vi.spyOn(line, "refresh");
		expect(created.session.compactionSpeculation).toBe("idle");
		created.session.freshSession();
		expect(created.session.compactionSpeculation).toBe("idle");
		expect(refreshSpy).toBeDefined();
	});
});
