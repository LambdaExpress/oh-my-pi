/**
 * End-to-end contract for the session-room model and thinking controls: guests
 * request the available models with `model-list` (targeted reply after
 * background discovery settles) and switch the session model with
 * `model-change` (write-gated; unknown models and setModel failures surface
 * as targeted `error` frames; success flows through the existing state
 * broadcast). Runs over the same in-process relay + fake WebSocket transport
 * as the other collab host suites.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { type CollabHostContext, createHeadlessCollabContext } from "@oh-my-pi/pi-coding-agent/collab/host-context";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "../helpers/t-agent-session-7";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

interface ModelHarness {
	models: Model[];
	/** Number of times the host awaited background discovery. */
	refreshCount: number;
	/** Models the real session accepted via setModel, in call order. */
	switched: { provider: string; id: string }[];
	configuredThinkingLevel: ConfiguredThinkingLevel | undefined;
	setModelError?: Error;
	session: AgentSession;
	ctx: CollabHostContext;
}

function makeHostContext(): ModelHarness {
	const dir = harnessDir();
	onDispose(() => {
		closeModelCache(dir.join("models.db"));
		AgentStorage.close(dir.join("agent.db"));
	});
	const models = [
		buildModel({
			id: "flash-lite",
			name: "Flash Lite",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://example.invalid",
			input: ["text"],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 8192,
		}),
		buildModel({
			id: "opus",
			name: "Opus",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://example.invalid",
			input: ["text"],
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High], defaultLevel: Effort.Medium },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		}),
	];
	const { session, modelRegistry, authStorage } = createTestSession({
		model: models[1],
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "memory.backend": "off" }),
	});
	authStorage.keys.setRuntime("google", "test-key");
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => models);
	session.setThinkingLevel(Effort.Medium);
	const harness: ModelHarness = {
		models,
		refreshCount: 0,
		switched: [],
		get configuredThinkingLevel() {
			return session.configuredThinkingLevel();
		},
		set configuredThinkingLevel(level) {
			session.setThinkingLevel(level);
		},
		session,
		ctx: createHeadlessCollabContext(session),
	};
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
		harness.refreshCount++;
	});
	const setModel = session.setModel.bind(session);
	vi.spyOn(session, "setModel").mockImplementation(async (...args) => {
		if (harness.setModelError) throw harness.setModelError;
		const result = await setModel(...args);
		harness.switched.push({ provider: args[0].provider, id: args[0].id });
		return result;
	});
	return harness;
}

interface TestGuest {
	socket: CollabSocket;
	nextFrame(predicate?: (frame: CollabFrame) => boolean): Promise<CollabFrame>;
}

const FILTERED_FRAME_TYPES: Record<string, true> = {
	state: true,
	agents: true,
	entry: true,
	event: true,
	bus: true,
	"snapshot-chunk": true,
};

async function joinAsGuest(link: string, name: string, includeState = false): Promise<TestGuest> {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	const key = await importRoomKey(parsed.key);
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
	const queue: CollabFrame[] = [];
	const waiters: { predicate: (frame: CollabFrame) => boolean; resolve: (frame: CollabFrame) => void }[] = [];
	socket.onFrame = frame => {
		if (FILTERED_FRAME_TYPES[frame.t] && !(includeState && frame.t === "state")) return;
		const index = waiters.findIndex(waiter => waiter.predicate(frame));
		const waiter = index >= 0 ? waiters.splice(index, 1)[0] : undefined;
		if (waiter) waiter.resolve(frame);
		else queue.push(frame);
	};
	socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name, writeToken });
	socket.connect();
	const nextFrame = (predicate: (frame: CollabFrame) => boolean = () => true): Promise<CollabFrame> => {
		const index = queue.findIndex(predicate);
		if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]!);
		const { promise, resolve } = Promise.withResolvers<CollabFrame>();
		waiters.push({ predicate, resolve });
		return promise;
	};
	return { socket, nextFrame };
}

let host: CollabHost;
let harness: ModelHarness;
const guestCleanups: (() => void)[] = [];

beforeAll(async () => {
	installInMemoryRelay();
});

afterAll(async () => {
	for (const cleanup of guestCleanups.splice(0)) cleanup();
	await host.stop("test over");
	uninstallInMemoryRelay();
});

beforeEach(async () => {
	harness = makeHostContext();
	host = new CollabHost(harness.ctx);
	await host.start("ws://localhost:8787");
});

afterEach(async () => {
	for (const cleanup of guestCleanups.splice(0)) cleanup();
	await host.stop("test end");
	vi.restoreAllMocks();
	await disposeTestSessions();
});

describe("collab session-room model frames", () => {
	it("preserves the configured auto selector independently of the effective thinking effort", async () => {
		harness.configuredThinkingLevel = "auto";
		const guest = await joinAsGuest(host.link, "thinking-browser");
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);

		expect(welcome.state.thinkingLevel).toBe(harness.session.thinkingLevel);
		expect(welcome.state.configuredThinkingLevel).toBe("auto");
	});

	it("serves a discovered catalog whose selection updates the guest's active model", async () => {
		const guest = await joinAsGuest(host.link, "model-browser", true);
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);

		guest.socket.send({ t: "model-list" });
		const reply = await guest.nextFrame(frame => frame.t === "model-list" || frame.t === "error");
		expect(reply.t).toBe("model-list");
		// CollabFrame unions the guest `model-list` and host `model-list`
		// variants under the same discriminant; the reply is the host variant.
		if (!("models" in reply)) throw new Error("expected host model-list frame with models");
		// Background discovery settles before the list is served (cold-start providers).
		expect(harness.refreshCount).toBe(1);
		const selected = reply.models.find(model => model.provider === "google" && model.id === "flash-lite");
		if (!selected) throw new Error("expected discovered Google model");
		guest.socket.send({ t: "model-change", provider: selected.provider, id: selected.id });
		const update = await guest.nextFrame(
			frame => frame.t === "error" || (frame.t === "state" && frame.state.model?.id === selected.id),
		);
		if (update.t !== "state") throw new Error(`expected model update, got ${update.t}`);
		expect(update.state.model?.provider).toBe(selected.provider);
		expect(update.state.model?.contextWindow).toBe(1_000_000);
	});

	it("broadcasts a writable guest's model switch to another guest", async () => {
		const guest = await joinAsGuest(host.link, "model-switcher", true);
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);
		const observer = await joinAsGuest(host.viewLink, "model-observer", true);
		guestCleanups.push(() => observer.socket.close());
		const observerWelcome = await observer.nextFrame();
		if (observerWelcome.t !== "welcome") throw new Error(`expected welcome, got ${observerWelcome.t}`);

		guest.socket.send({ t: "model-change", provider: "google", id: "flash-lite" });
		// Consume the observable update, not a wall-clock delay or a mock call.
		const update = await guest.nextFrame(
			frame => frame.t === "error" || (frame.t === "state" && frame.state.model?.id === "flash-lite"),
		);
		if (update.t !== "state") throw new Error(`expected model update, got ${update.t}`);
		expect(update.state.model?.provider).toBe("google");
		const observed = await observer.nextFrame(
			frame => frame.t === "error" || (frame.t === "state" && frame.state.model?.id === "flash-lite"),
		);
		if (observed.t !== "state") throw new Error(`expected observer model update, got ${observed.t}`);
		expect(observed.state.model?.provider).toBe("google");
	});

	it("refreshes discovery once before declaring an unknown model missing", async () => {
		const guest = await joinAsGuest(host.link, "model-miss");
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);

		guest.socket.send({ t: "model-change", provider: "openai", id: "ghost" });
		const reply = await guest.nextFrame();
		expect(reply.t).toBe("error");
		expect(harness.refreshCount).toBe(1);
		expect(harness.switched).toEqual([]);
	});

	it("rejects model-change from a read-only guest without touching the session", async () => {
		const guest = await joinAsGuest(host.viewLink, "model-viewer");
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);
		expect(welcome.readOnly).toBe(true);

		guest.socket.send({ t: "model-change", provider: "google", id: "flash-lite" });
		const reply = await guest.nextFrame();
		expect(reply.t).toBe("error");
		expect(harness.switched).toEqual([]);
		expect(harness.refreshCount).toBe(0);
	});

	it("surfaces a setModel failure as a targeted error frame", async () => {
		harness.setModelError = new Error("provider session reset failed");
		const observer = await joinAsGuest(host.link, "model-observer");
		guestCleanups.push(() => observer.socket.close());
		const observerWelcome = await observer.nextFrame();
		if (observerWelcome.t !== "welcome") throw new Error(`expected welcome, got ${observerWelcome.t}`);
		const guest = await joinAsGuest(host.link, "model-fail");
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);

		guest.socket.send({ t: "model-change", provider: "anthropic", id: "opus" });
		const reply = await guest.nextFrame();
		if (reply.t !== "error") throw new Error(`expected error, got ${reply.t}`);
		expect(reply.message).toContain(harness.setModelError.message);
		expect(harness.switched).toEqual([]);
		observer.socket.send({ t: "model-list" });
		const observerReply = await observer.nextFrame();
		expect(observerReply.t).toBe("model-list");
	});

	it("changes thinking for a writable guest and rejects unsupported selectors", async () => {
		const guest = await joinAsGuest(host.link, "thinking-switcher", true);
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);

		guest.socket.send({ t: "thinking-change", level: "high" });
		let update = await guest.nextFrame();
		while (update.t === "state" && update.state.configuredThinkingLevel !== "high") {
			update = await guest.nextFrame();
		}
		if (update.t !== "state") throw new Error(`expected state, got ${update.t}`);
		expect(update.state.configuredThinkingLevel).toBe("high");
		expect(update.state.thinkingLevel).toBe("high");

		guest.socket.send({ t: "thinking-change", level: "max" });
		const reply = await guest.nextFrame();
		expect(reply.t).toBe("error");
		const observer = await joinAsGuest(host.link, "thinking-after-rejection");
		guestCleanups.push(() => observer.socket.close());
		const observed = await observer.nextFrame();
		if (observed.t !== "welcome") throw new Error(`expected welcome, got ${observed.t}`);
		expect(observed.state.configuredThinkingLevel).toBe("high");
		expect(observed.state.thinkingLevel).toBe("high");
	});

	it("rejects thinking changes from a read-only guest", async () => {
		const guest = await joinAsGuest(host.viewLink, "thinking-viewer");
		guestCleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);

		guest.socket.send({ t: "thinking-change", level: "low" });
		const reply = await guest.nextFrame();
		expect(reply.t).toBe("error");
		const observer = await joinAsGuest(host.link, "thinking-after-read-only");
		guestCleanups.push(() => observer.socket.close());
		const observed = await observer.nextFrame();
		if (observed.t !== "welcome") throw new Error(`expected welcome, got ${observed.t}`);
		expect(observed.state.configuredThinkingLevel).toBe(welcome.state.configuredThinkingLevel);
		expect(observed.state.thinkingLevel).toBe(welcome.state.thinkingLevel);
	});
});
