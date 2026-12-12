// Vision-fallback approval timeout contract: the configured
// `images.visionApprovalTimeoutMs` value must reach the confirm dialog as
// `dialogOptions.timeout`, and a timed-out prompt denies the vision request
// (onTimeout fires and the confirm resolves non-true), leaving the image
// undescribed.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIDialogOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { LEAN_STARTUP } from "../helpers/sdk-lean-session";

// 1x1 transparent PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const PROVIDER = "vision-approval-test";
const SOURCE_ID = "vision-approval-timeout.test";
const API = "vision-approval-timeout-test" as Api;
const DESCRIPTION = "A single transparent pixel.";
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

describe("vision approval timeout", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let confirmCalls: Array<{ title: string; message: string; dialogOptions?: ExtensionUIDialogOptions }>;
	let timeoutFired: number;
	let modelRegistry: ModelRegistry;

	async function createSession(settings: Settings, visionAvailable = true) {
		const mock = createMockModel({ provider: PROVIDER, id: "text-only", handler: { content: ["ok"] } });
		const vision = createMockModel({ provider: PROVIDER, id: "vision", handler: { content: [DESCRIPTION] } });
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const providerConfig: ProviderConfigInput = {
			api: API,
			baseUrl: "mock://vision-approval-test",
			apiKey: "test-key",
			streamSimple: (model, context, options) =>
				(model.id === "vision" ? vision : mock).stream(model, context, options),
			models: [
				{
					id: "text-only",
					name: "Text only",
					reasoning: false,
					input: ["text"],
					cost: COST,
					contextWindow: 128_000,
					maxTokens: 4096,
				},
				...(visionAvailable
					? [
							{
								id: "vision",
								name: "Vision",
								reasoning: false,
								input: ["text" as const, "image" as const],
								cost: COST,
								contextWindow: 128_000,
								maxTokens: 4096,
							},
						]
					: []),
			],
		};
		modelRegistry.registerProvider(PROVIDER, providerConfig, SOURCE_ID);
		const textModel = modelRegistry
			.getAvailable()
			.find(model => model.provider === PROVIDER && model.id === "text-only");
		if (!textModel) throw new Error("Expected the private text-only model");
		settings.set("models.offline", true);
		settings.set("images.noAutoResize", true);
		if (visionAvailable) settings.setModelRole("vision", `${PROVIDER}/vision`);
		const result = await createAgentSession({
			...LEAN_STARTUP,
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			model: textModel,
			systemPrompt: ["t"],
			toolNames: [],
			enableIrc: false,
			autoTitle: false,
			bindProcessState: false,
			cacheWarming: "off",
			sessionManager: SessionManager.create(tempDir, path.join(tempDir, "sessions")),
			settings,
			modelRegistry,
			extensions: [pi => pi.registerProvider(PROVIDER, providerConfig)],
		});
		session = result.session;
		confirmCalls = [];
		timeoutFired = 0;
		session.setVisionFallbackUIContext({
			confirm: async (title, message, dialogOptions) => {
				confirmCalls.push({ title, message, dialogOptions });
				dialogOptions?.onTimeout?.();
				timeoutFired++;
				return false;
			},
		});
		return { session, mock, vision };
	}

	beforeEach(async () => {
		session = undefined;
		tempDir = path.join(os.tmpdir(), `pi-vision-approval-${Snowflake.next()}`);
		await fs.mkdir(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorage.keys.setRuntime(PROVIDER, "test-key");
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			try {
				await session?.sessionManager.close();
			} finally {
				modelRegistry?.clearSourceRegistrations(SOURCE_ID);
				vi.restoreAllMocks();
				authStorage?.close();
				await removeWithRetries(tempDir);
			}
		}
	});

	it("uses the configured setting value as the approval timeout", async () => {
		const { session } = await createSession(
			Settings.isolated({ "images.visionApproval": true, "images.visionApprovalTimeoutMs": 5000 }),
		);
		await session.prompt("hello", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});

		expect(confirmCalls[0]?.dialogOptions?.timeout).toBe(5000);
	});

	it("does not arm a confirm timeout when disabled (0)", async () => {
		const { session } = await createSession(
			Settings.isolated({ "images.visionApproval": true, "images.visionApprovalTimeoutMs": 0 }),
		);
		await session.prompt("hello", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});

		expect(confirmCalls[0]?.dialogOptions?.timeout).toBeUndefined();
		expect(confirmCalls[0]?.dialogOptions?.onTimeout).toBeUndefined();
	});

	it("fires onTimeout and denies when the approval prompt times out", async () => {
		const { session, mock, vision } = await createSession(Settings.isolated({ "images.visionApproval": true }));
		await session.prompt("hello", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});

		// The fake confirm simulates the timeout path: onTimeout fires and the
		// dialog resolves non-true, so the vision request is denied and the turn
		// still completes.
		expect(timeoutFired).toBe(1);
		expect(confirmCalls[0]?.dialogOptions?.onTimeout).toBeTypeOf("function");
		expect(vision.calls).toHaveLength(0);
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain("not approved");
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).not.toContain(DESCRIPTION);
		expect(session.agent.state.messages.find(message => message.role === "user")).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([expect.objectContaining({ type: "image", data: TINY_PNG_BASE64 })]),
			}),
		);
	});

	it("describes without an approval prompt when images.visionApproval is off (default)", async () => {
		const { session, mock, vision } = await createSession(Settings.isolated());
		const result = await session.prompt("hello", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});

		expect(result).toBe(true);
		expect(confirmCalls).toHaveLength(0);
		expect(timeoutFired).toBe(0);
		expect(vision.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(DESCRIPTION);
	});

	it("keeps the saved-image fallback without an approval prompt when no vision model is available", async () => {
		const { session, mock, vision } = await createSession(Settings.isolated(), false);
		await session.prompt("hello", { images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] });
		expect(confirmCalls).toEqual([]);
		expect(vision.calls).toHaveLength(0);
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain("local://image-");
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).not.toContain(DESCRIPTION);
	});

	it("denies an enabled vision approval without a UI instead of sending the image", async () => {
		const { session, mock, vision } = await createSession(Settings.isolated({ "images.visionApproval": true }));
		session.setVisionFallbackUIContext(undefined);
		await session.prompt("hello", { images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] });
		expect(confirmCalls).toEqual([]);
		expect(vision.calls).toHaveLength(0);
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain("not approved");
		expect(session.agent.state.messages.find(message => message.role === "user")).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([expect.objectContaining({ type: "image", data: TINY_PNG_BASE64 })]),
			}),
		);
	});

	it("cancels a pending confirm at the configured deadline even when the UI only watches its signal", async () => {
		const { session, mock, vision } = await createSession(
			Settings.isolated({ "images.visionApproval": true, "images.visionApprovalTimeoutMs": 20 }),
		);
		let signal: AbortSignal | undefined;
		session.setVisionFallbackUIContext({
			confirm: async (_title, _message, options) => {
				signal = options?.signal;
				if (!signal) throw new Error("Expected the confirm cancellation signal");
				if (signal.aborted) return false;
				return new Promise<boolean>(resolve =>
					signal!.addEventListener("abort", () => resolve(false), { once: true }),
				);
			},
		});
		await session.prompt("hello", { images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] });
		expect(signal?.aborted).toBe(true);
		expect(vision.calls).toHaveLength(0);
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain("not approved");
	});

	it("aborts authorization before either provider dispatches and can resume without a UI", async () => {
		const { session, mock, vision } = await createSession(
			Settings.isolated({ "images.visionApproval": true, "images.visionApprovalTimeoutMs": 0 }),
		);
		const started = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		session.setVisionFallbackUIContext({
			confirm: async (_title, _message, options) => {
				signal = options?.signal;
				started.resolve();
				if (!signal) throw new Error("Expected the caller's authorization signal");
				if (signal.aborted) return false;
				return new Promise<boolean>(resolve =>
					signal!.addEventListener("abort", () => resolve(false), { once: true }),
				);
			},
		});
		const running = session.prompt("hello", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});
		await started.promise;
		await session.abort();
		await running;
		expect(signal?.aborted).toBe(true);
		expect(vision.calls).toHaveLength(0);
		expect(mock.calls).toHaveLength(0);
		expect(session.agent.state.messages.find(message => message.role === "user")).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([expect.objectContaining({ type: "image", data: TINY_PNG_BASE64 })]),
			}),
		);
		session.setVisionFallbackUIContext(undefined);
		await session.prompt("continue without vision access");
		expect(vision.calls).toHaveLength(0);
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("not approved");
	});
});
