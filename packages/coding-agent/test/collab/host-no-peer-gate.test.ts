/**
 * Contract: an auto-started collab host mirrors nothing while no guest is
 * joined (events, entries and state refreshes are all skipped), the first
 * frame after a guest's welcome reaches it, and the state dedupe baseline
 * restarts from the welcome so a change made while the room was empty is not
 * mistaken for one guests already have.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { type CollabHostContext, createHeadlessCollabContext } from "@oh-my-pi/pi-coding-agent/collab/host-context";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { cleanupCollab, onCleanup, type TestGuest } from "../helpers/ucodingagen12";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "../helpers/t-agent-session-7";
import { installInMemoryRelay } from "./helpers/in-memory-relay";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
});

afterEach(async () => {
	vi.useRealTimers();
	await cleanupCollab();
	vi.restoreAllMocks();
	await disposeTestSessions();
	AgentRegistry.resetGlobalForTests();
});

/** Snapshot seams retain the real session, manager and callback types. */
function hostFixture() {
	const dir = harnessDir();
	onDispose(() => {
		closeModelCache(dir.join("models.db"));
		AgentStorage.close(dir.join("agent.db"));
	});
	const { session } = createTestSession({ mock: { handler: { content: ["Done"] } } });
	const ctx = createHeadlessCollabContext(session);
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const subscribe = session.subscribe.bind(session);
	vi.spyOn(session, "subscribe").mockImplementation(listener => {
		listeners.add(listener);
		const stop = subscribe(listener);
		return () => {
			listeners.delete(listener);
			stop();
		};
	});
	return {
		ctx,
		emit(event: AgentSessionEvent) {
			for (const listener of [...listeners]) listener(event);
		},
		append(entry: SessionEntry) {
			session.sessionManager.ingestReplicatedEntry(entry);
		},
	};
}

async function startHost(ctx: CollabHostContext) {
	const host = new CollabHost(ctx);
	onCleanup(() => host.stop("test done"));
	await host.start("ws://localhost:8788");
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const key = await importRoomKey(parsed.key);
	return {
		host,
		join(name: string): TestGuest {
			const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
			onCleanup(() => socket.close());
			const frames: CollabFrame[] = [];
			socket.onFrame = frame => {
				frames.push(frame);
			};
			socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name });
			socket.connect();
			return { socket, frames };
		},
	};
}

/** A host whose transport sends are recorded (and swallowed) by frame tag. */
async function quietHost() {
	const fixture = hostFixture();
	const connect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		return connect.call(this);
	});
	await startHost(fixture.ctx);
	capture.mockRestore();
	if (!transport) throw new Error("host transport missing");
	const socket = transport;
	const send = spyOn(socket, "send").mockImplementation(() => true);
	spyOn(socket, "broadcastAdvisory").mockImplementation(frame => socket.send(frame));
	spyOn(socket, "sendBatch").mockImplementation((frames, peer) => {
		for (const frame of frames) socket.send(frame, peer);
		return true;
	});
	const states = () =>
		send.mock.calls
			.map(([frame]): CollabFrame => (typeof frame === "string" ? (JSON.parse(frame) as CollabFrame) : frame))
			.filter((frame): frame is Extract<CollabFrame, { t: "state" }> => frame.t === "state");
	const hello = (peer: number) => socket.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "guest" }, peer);
	return { ...fixture, socket, send, states, hello };
}

async function liveHost() {
	const fixture = hostFixture();
	const connect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		return connect.call(this);
	});
	const hosted = await startHost(fixture.ctx);
	capture.mockRestore();
	if (!transport) throw new Error("Host transport missing");
	const send = spyOn(transport, "send");
	const sendBatch = spyOn(transport, "sendBatch");
	let streaming = false;
	Object.defineProperty(fixture.ctx.session, "isStreaming", { configurable: true, get: () => streaming });
	onDispose(() => {
		Reflect.deleteProperty(fixture.ctx.session, "isStreaming");
	});
	const setStreaming = (isStreaming: boolean) => {
		streaming = isStreaming;
		fixture.emit(isStreaming ? { type: "agent_start" } : { type: "agent_end", messages: [] });
	};
	return { ...fixture, ...hosted, send, sendBatch, setStreaming };
}

async function participants(ctx: CollabHostContext, count: number, action: () => void): Promise<void> {
	const observed = Promise.withResolvers<void>();
	const set = ctx.statusLine.setCollabStatus;
	ctx.statusLine.setCollabStatus = status => {
		set(status);
		if (status?.participantCount === count) observed.resolve();
	};
	try {
		action();
		await observed.promise;
	} finally {
		ctx.statusLine.setCollabStatus = set;
	}
}

function nextFrame(guest: TestGuest, predicate: (frame: CollabFrame) => boolean): Promise<CollabFrame> {
	const existing = guest.frames.find(predicate);
	if (existing) return Promise.resolve(existing);
	const received = Promise.withResolvers<CollabFrame>();
	const previous = guest.socket.onFrame;
	guest.socket.onFrame = (frame, peer) => {
		previous?.(frame, peer);
		if (predicate(frame)) {
			guest.socket.onFrame = previous;
			received.resolve(frame);
		}
	};
	return received.promise;
}

const note = (id: string) => ({
	type: "custom_message" as const,
	id,
	parentId: null,
	timestamp: "2026-07-20T00:00:00Z",
	customType: "note",
	content: id,
	display: true,
});

const compactionStart: AgentSessionEvent = {
	type: "auto_compaction_start",
	reason: "threshold",
	action: "context-full",
};
const compactionEnd: AgentSessionEvent = {
	type: "auto_compaction_end",
	action: "context-full",
	result: undefined,
	aborted: false,
	willRetry: false,
};

describe("collab host with no joined guest", () => {
	it("mirrors no events or entries until a guest joins, then delivers the first frame after its welcome", async () => {
		const h = await liveHost();
		h.emit({ type: "agent_start" });
		h.append(note("before-join"));
		expect(h.send.mock.calls).toEqual([]);
		expect(h.sendBatch.mock.calls).toEqual([]);
		let guest!: TestGuest;
		await participants(h.ctx, 2, () => {
			guest = h.join("guest");
		});
		h.emit({ type: "agent_start" });
		h.append(note("after-join"));
		await nextFrame(guest, frame => frame.t === "entry" && frame.entry.id === "after-join");
		const types = guest.frames.map(frame => frame.t);
		expect(types[0]).toBe("welcome");
		expect(types).toEqual(expect.arrayContaining(["event", "entry"]));
	});

	it("re-sends a state that matches the last one sent before the room emptied", async () => {
		const h = await liveHost();
		let first!: TestGuest;
		await participants(h.ctx, 2, () => {
			first = h.join("first");
		});
		vi.useFakeTimers();
		h.setStreaming(true);
		vi.advanceTimersByTime(500);
		const busy = await nextFrame(first, frame => frame.t === "state" && frame.state.isStreaming);
		expect(first.frames.filter(frame => frame.t === "state")).toHaveLength(1);

		await participants(h.ctx, 1, () => first.socket.close());
		h.setStreaming(false);
		vi.advanceTimersByTime(500);
		expect(first.frames.filter(frame => frame.t === "state")).toHaveLength(1);
		let rejoined!: TestGuest;
		await participants(h.ctx, 2, () => {
			rejoined = h.join("first");
		});
		h.setStreaming(true);
		vi.advanceTimersByTime(500);
		const welcome = await nextFrame(rejoined, frame => frame.t === "welcome");
		if (welcome.t !== "welcome") throw new Error("Expected welcome");
		expect(welcome.state.isStreaming).toBe(false);
		expect(await nextFrame(rejoined, frame => frame.t === "state" && frame.state.isStreaming)).toEqual(busy);
		expect(rejoined.frames.filter(frame => frame.t === "state")).toHaveLength(1);
	});

	it("re-arms state broadcast when auto_compaction_end fires before session.isCompacting clears", async () => {
		const h = await quietHost();
		vi.useFakeTimers();
		h.hello(1);

		let compacting = true;
		Object.defineProperty(h.ctx.session, "isCompacting", { configurable: true, get: () => compacting });
		onDispose(() => {
			Reflect.deleteProperty(h.ctx.session, "isCompacting");
		});
		h.emit(compactionStart);
		vi.advanceTimersByTime(150);
		expect(h.states().at(-1)?.state.isCompacting).toBe(true);

		// auto_compaction_end fires while isCompacting is still true (e.g. a slow hook >100 ms).
		h.emit(compactionEnd);
		vi.advanceTimersByTime(150);
		expect(h.states().at(-1)?.state.isCompacting).toBe(true);

		// Once the finally block clears isCompacting, the re-armed debounce emits isCompacting: false.
		compacting = false;
		vi.advanceTimersByTime(150);
		expect(h.states().at(-1)?.state.isCompacting).toBe(false);
	});

	it("sends the settled snapshot when compaction starts and ends inside one debounce window", async () => {
		const h = await quietHost();
		vi.useFakeTimers();
		h.hello(1);
		vi.advanceTimersByTime(150);
		const before = h.states().length;

		// The snapshot never changed, but a guest that saw the start and lost the end needs a settled frame.
		let compacting = true;
		Object.defineProperty(h.ctx.session, "isCompacting", { configurable: true, get: () => compacting });
		onDispose(() => {
			Reflect.deleteProperty(h.ctx.session, "isCompacting");
		});
		h.emit(compactionStart);
		compacting = false;
		h.emit(compactionEnd);
		vi.advanceTimersByTime(150);
		expect(h.states().length).toBe(before + 1);
		expect(h.states().at(-1)?.state.isCompacting).toBe(false);

		// Only once: the end edge is spent.
		vi.advanceTimersByTime(500);
		expect(h.states().length).toBe(before + 1);
	});
});
