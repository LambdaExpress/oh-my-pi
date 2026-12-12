import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Api } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { attachTerminal, createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { LEAN_STARTUP } from "../helpers/sdk-lean-session";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PROVIDER = "vision-queue-test";
const SOURCE_ID = "vision-queue-timing.test";
const REPRO_API = "vision-queue-timing-test" as Api;
const DESCRIPTION = "VISION_DESCRIPTION_MARKER: a single red pixel";

function messageLabel(message: AgentMessage): string {
	if (message.role === "custom") return message.customType;
	if (message.role !== "user") return message.role;
	if (typeof message.content === "string") return message.content;
	return message.content.find(part => part.type === "text")?.text ?? message.role;
}

function renderPendingMessages(session: AgentSession): string {
	const ctx = createInteractiveModeContext({
		session,
		viewSession: session,
		sessionManager: session.sessionManager,
		settings: session.settings,
	});
	const terminal = attachTerminal(ctx, { columns: 120, rows: 40 });
	try {
		new UiHelpers(ctx).updatePendingMessagesDisplay();
		terminal.render();
		return terminal.screen().join("\n");
	} finally {
		terminal.dispose();
		ctx.shell.transcript.clear();
		ctx.shell.overlays.closeAll();
		ctx.shell.surface.dispose();
	}
}

describe("vision-backed queued message timing", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let session: AgentSession | undefined;
	let running: Promise<boolean> | undefined;
	let releaseVision: PromiseWithResolvers<void> | undefined;
	let releasePrimary: PromiseWithResolvers<void> | undefined;
	let releaseInput: PromiseWithResolvers<void> | undefined;
	let visionPending: Promise<unknown> | undefined;

	beforeEach(async () => {
		session = undefined;
		running = undefined;
		releaseVision = undefined;
		releasePrimary = undefined;
		releaseInput = undefined;
		visionPending = undefined;
		tempDir = TempDir.createSync("@pi-vision-queue-timing-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		releaseVision?.resolve();
		releasePrimary?.resolve();
		releaseInput?.resolve();
		try {
			session?.clearQueue();
			await session?.abort();
			await running;
			await visionPending;
		} finally {
			try {
				await session?.dispose();
			} finally {
				try {
					await session?.sessionManager.close();
				} finally {
					vi.restoreAllMocks();
					registry?.clearSourceRegistrations(SOURCE_ID);
					authStorage?.close();
					tempDir?.removeSync();
				}
			}
		}
	});

	async function createRunningSession() {
		const activeStarted = Promise.withResolvers<void>();
		const visionStarted = Promise.withResolvers<void>();
		const visionStreamSettled = Promise.withResolvers<void>();
		releaseVision = Promise.withResolvers<void>();
		releasePrimary = Promise.withResolvers<void>();
		releaseInput = Promise.withResolvers<void>();
		let mainRequests = 0;
		const mainMock = createMockModel({
			provider: PROVIDER,
			id: "text",
			handler: async (_context, options) => {
				if (mainRequests++ === 0) {
					activeStarted.resolve();
					await untilAborted(options?.signal, releasePrimary!.promise);
				}
				return { content: ["working"] };
			},
		});
		const visionMock = createMockModel({
			provider: PROVIDER,
			id: "vision",
			handler: async (_context, options) => {
				visionStarted.resolve();
				await untilAborted(options?.signal, releaseVision!.promise);
				return { content: [DESCRIPTION] };
			},
		});
		authStorage.keys.setRuntime(PROVIDER, "test-key");
		const providerConfig: ProviderConfigInput = {
			baseUrl: "mock://vision-queue-test",
			api: REPRO_API,
			apiKey: "test-key",
			streamSimple: (model, context, options) => {
				const mock = model.id === "vision" ? visionMock : mainMock;
				const stream = mock.stream(model, context, options);
				if (model.id === "vision") {
					visionPending = stream.result();
					void visionPending.then(
						() => visionStreamSettled.resolve(),
						() => visionStreamSettled.resolve(),
					);
				}
				return stream;
			},
			models: [
				{
					id: "text",
					name: "Text",
					reasoning: false,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 100_000,
					maxTokens: 4096,
				},
				{
					id: "vision",
					name: "Vision",
					reasoning: false,
					input: ["text", "image"],
					cost: ZERO_COST,
					contextWindow: 100_000,
					maxTokens: 4096,
				},
			],
		};
		registry.registerProvider(PROVIDER, providerConfig, SOURCE_ID);
		const textModel = registry.getAvailable().find(model => model.provider === PROVIDER && model.id === "text");
		if (!textModel) throw new Error("text model missing");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"memory.backend": "off",
			"models.offline": true,
			"images.noAutoResize": true,
			interruptMode: "wait",
		});
		settings.setModelRole("vision", `${PROVIDER}/vision`);
		const result = await createAgentSession({
			...LEAN_STARTUP,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			model: textModel,
			systemPrompt: ["Test"],
			toolNames: [],
			enableIrc: false,
			autoTitle: false,
			bindProcessState: false,
			cacheWarming: "off",
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry: registry,
			extensions: [pi => pi.registerProvider(PROVIDER, providerConfig)],
		});
		session = result.session;
		const deliveredBatches: AgentMessage[][] = [];
		const steerBatch = session.agent.steerBatch.bind(session.agent);
		session.agent.steerBatch = messages => {
			deliveredBatches.push([...messages]);
			steerBatch(messages);
		};
		const prompt = session.prompt("keep working");
		running = prompt;
		await activeStarted.promise;
		expect(session.isStreaming).toBe(true);
		return { session, running: prompt, mainMock, visionMock, visionStarted, visionStreamSettled, deliveredBatches };
	}

	it("admits image and later text in order before describing the image once at provider delivery", async () => {
		const { session, running, mainMock, visionMock, visionStarted, deliveredBatches } = await createRunningSession();
		await Promise.all([
			session.steer("queued image", [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }]),
			session.steer("queued after image"),
		]);

		expect(visionMock.calls).toHaveLength(0);
		expect(session.getQueuedMessages().steering).toEqual(["queued image", "queued after image"]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
		expect(session.queuedUserMessageCount).toBe(2);
		expect(session.queuedMessageCount).toBe(2);
		expect(session.hasRunnableQueuedMessages).toBe(true);
		expect(session.agent.hasQueuedMessages()).toBe(true);
		expect(renderPendingMessages(session)).toContain("1. queued image");
		expect(renderPendingMessages(session)).toContain("2. queued after image");
		expect(deliveredBatches).toHaveLength(2);
		expect(deliveredBatches.map(batch => batch.filter(message => message.role === "user").map(messageLabel))).toEqual(
			[["queued image"], ["queued after image"]],
		);
		expect(deliveredBatches.flat().map(messageLabel)).not.toContain("image-attachment-description");
		expect(deliveredBatches[0]?.find(message => message.role === "user")).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([expect.objectContaining({ type: "image", data: TINY_PNG_BASE64 })]),
			}),
		);

		releasePrimary!.resolve();
		await visionStarted.promise;
		expect(mainMock.calls).toHaveLength(1);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(DESCRIPTION);
		releaseVision!.resolve();
		await running;

		const imageRequest = mainMock.calls.find(call =>
			call.context.messages.some(message => messageLabel(message).endsWith("queued image")),
		);
		expect(imageRequest).toBeDefined();
		const imageMessage = imageRequest!.context.messages.find(message =>
			messageLabel(message).endsWith("queued image"),
		);
		expect(JSON.stringify(imageMessage)).toContain(DESCRIPTION);
		expect(
			imageMessage &&
				Array.isArray(imageMessage.content) &&
				imageMessage.content.some(block => block.type === "image"),
		).toBe(false);
		const users = mainMock.calls
			.at(-1)!
			.context.messages.filter(message => message.role === "user")
			.map(messageLabel);
		const imageIndex = users.findIndex(label => label.endsWith("queued image"));
		expect(imageIndex).toBeGreaterThanOrEqual(0);
		expect(users.findIndex(label => label.endsWith("queued after image"))).toBeGreaterThan(imageIndex);
		const journalImage = session.sessionManager
			.getBranch()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					messageLabel(entry.message) === "queued image",
			);
		expect(journalImage?.type === "message" && journalImage.message).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([expect.objectContaining({ type: "image", data: TINY_PNG_BASE64 })]),
			}),
		);
		await session.sessionManager.flush();
		expect(await Bun.file(session.sessionFile!).text()).not.toContain(DESCRIPTION);
		await session.prompt("reuse the image description");
		expect(JSON.stringify(mainMock.calls.at(-1)!.context.messages)).toContain(DESCRIPTION);
		expect(visionMock.calls).toHaveLength(1);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(DESCRIPTION);
	});

	it("reserves FIFO before an earlier image submission's secret authorization yields", async () => {
		const { session, deliveredBatches, visionMock } = await createRunningSession();
		await session.registerNamedSecret("queue-gate", "fixture-only-secret");
		const inputStarted = Promise.withResolvers<void>();
		const activate = session.activateNamedSecret.bind(session);
		vi.spyOn(session, "activateNamedSecret").mockImplementation(async id => {
			inputStarted.resolve();
			await releaseInput!.promise;
			return activate(id);
		});
		const earlier = session.steer("queued image @s:queue-gate", [
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		]);
		await inputStarted.promise;
		await session.steer("queued after image");
		expect(deliveredBatches).toEqual([]);
		expect(session.agent.hasQueuedMessages()).toBe(false);

		releaseInput!.resolve();
		await earlier;
		expect(deliveredBatches.map(batch => batch.filter(message => message.role === "user").map(messageLabel))).toEqual(
			[["queued image @s:queue-gate"], ["queued after image"]],
		);
		expect(session.getQueuedMessages().steering).toEqual(["queued image @s:queue-gate", "queued after image"]);
		expect(session.queuedUserMessageCount).toBe(2);
		expect(session.hasRunnableQueuedMessages).toBe(true);
		expect(visionMock.calls).toHaveLength(0);
	});

	it("does not requeue an approved image message after the user restores it", async () => {
		const { session, running, visionMock } = await createRunningSession();
		await session.steer("restore me", [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }]);

		const restored = session.clearQueue();
		expect(restored.steering).toHaveLength(1);
		expect(restored.steering[0]?.text).toBe("restore me");
		expect(restored.steering[0]?.images).toHaveLength(1);
		expect(restored.steering[0]?.images?.[0]?.type).toBe("image");
		expect(restored.steering[0]?.images?.[0]?.data).toBe(TINY_PNG_BASE64);
		expect(session.queuedMessageCount).toBe(0);

		releasePrimary!.resolve();
		await running;

		expect(visionMock.calls).toHaveLength(0);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
		expect(renderPendingMessages(session)).not.toContain("restore me");
	});

	it("withdraws an interrupted image without requeueing a late shared description, then reuses it", async () => {
		const { session, running, mainMock, visionMock, visionStarted, visionStreamSettled } =
			await createRunningSession();
		await session.steer("queued image", [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }]);
		releasePrimary!.resolve();
		await visionStarted.promise;
		const restored = session.clearQueue({ forInterrupt: true });
		expect(restored.steering).toEqual([
			expect.objectContaining({
				text: "queued image",
				images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			}),
		]);
		await session.abort();
		await running;
		expect(mainMock.calls).toHaveLength(1);
		expect(session.getQueuedMessages().steering).toEqual([]);

		releaseVision!.resolve();
		await visionStreamSettled.promise;
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.getQueuedMessages().steering).toEqual([]);
		await session.prompt(restored.steering[0]!.text, { images: restored.steering[0]!.images });
		expect(visionMock.calls).toHaveLength(1);
		expect(JSON.stringify(mainMock.calls.at(-1)!.context.messages)).toContain(DESCRIPTION);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(DESCRIPTION);
	});
});
