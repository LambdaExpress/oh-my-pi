import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model, OpenAICompat } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	SessionProviderBoundary,
	type SessionProviderBoundaryHost,
} from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	ImageDescriptions,
	shouldDescribeImagesForTextModel,
	type ImageDescriptionDeps,
} from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "./helpers/agent-session-8";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// 1x1 transparent PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const image: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };

/**
 * A declared-vision completions fixture with an explicit endpoint override.
 * Wire-level stripping is not a bundled DeepSeek metadata default.
 */
function deepseekFlash(compat: OpenAICompat): Model<"openai-completions"> {
	return buildModel({
		id: "deepseek-v4-flash",
		name: "DeepSeek V4 Flash",
		api: "openai-completions",
		provider: "deepseek",
		baseUrl: "https://api.deepseek.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		compat,
	});
}

function textOnlyModel(): Model<"openai-completions"> {
	return buildModel({
		id: "deepseek-v4-pro",
		name: "DeepSeek V4 Pro",
		api: "openai-completions",
		provider: "deepseek",
		baseUrl: "https://api.deepseek.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 384_000,
	});
}

describe("session side-request image description gate", () => {
	let testDir: string;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	const managers: SessionManager[] = [];
	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "image-description-gate-"));
		auth = createInMemoryAuthStorage();
		registry = new ModelRegistry(auth, path.join(testDir, "models.yml"));
	});
	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.close();
		auth.close();
		await removeWithRetries(testDir);
	});

	function boundary(model: Model, settings = Settings.isolated(), deps: Partial<ImageDescriptionDeps> = {}) {
		const messages: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "Before image" }, image, { type: "text", text: "After image" }],
				timestamp: 1,
			},
		];
		const manager = SessionManager.inMemory(testDir);
		managers.push(manager);
		const localProtocolOptions = () => ({ getArtifactsDir: () => testDir, getSessionId: () => "test-session" });
		const descriptions = new ImageDescriptions(() => ({
			modelRegistry: registry,
			settings,
			localProtocolOptions: localProtocolOptions(),
			sessionId: "test-session",
			...deps,
		}));
		const agent = new Agent({ initialState: { model, systemPrompt: [], tools: [], messages } });
		const host: SessionProviderBoundaryHost = {
			agent,
			sessionManager: manager,
			settings,
			model: () => model,
			localProtocolOptions,
			imageDescriptions: descriptions,
			transformContext: messages => messages,
			convertToLlm: (messages, model) => convertToLlm(messages, model),
			onPayload: undefined,
			onResponse: undefined,
			onSseEvent: undefined,
			obfuscator: () => undefined,
			runToolCallIds: () => new Set(),
		};
		return { boundary: new SessionProviderBoundary(host), messages, agent };
	}

	async function projection(model: Model, settings = Settings.isolated()) {
		const fixture = boundary(model, settings);
		const original = structuredClone(fixture.messages);
		await fixture.boundary.prepareImageDescriptions(fixture.messages, model);
		const projected = fixture.boundary.convertToLlmForSideRequest(fixture.messages, model, {
			withImageDescriptions: true,
		});
		expect(fixture.agent.state.messages).toEqual(original);
		expect(fixture.messages).toEqual(original);
		return projected;
	}

	const hasImage = (messages: ReturnType<SessionProviderBoundary["convertToLlmForSideRequest"]>) =>
		messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === "image"));

	it("replaces stripped declared-vision input by a saved-image note without mutating model history", async () => {
		const model = deepseekFlash({ stripImageInput: true });
		expect(model.input).toEqual(["text", "image"]);
		expect(model.compat.stripImageInput).toBe(true);
		expect(shouldDescribeImagesForTextModel(model, Settings.isolated())).toBe(true);
		const projected = await projection(model);
		expect(hasImage(projected)).toBe(false);
		expect(JSON.stringify(projected)).toContain("image-");
		expect(JSON.stringify(projected)).toContain("saved");
		expect(JSON.stringify(projected)).not.toContain('"customType"');
	});

	it("leaves declared-vision input alone when the endpoint actually sends images", async () => {
		const model = deepseekFlash({ stripImageInput: false });
		expect(shouldDescribeImagesForTextModel(model, Settings.isolated())).toBe(false);
		expect(hasImage(await projection(model))).toBe(true);
	});

	it("uses actual native wire delivery instead of the retired strip-only decision", async () => {
		const model: Model<"openai-completions"> = {
			...deepseekFlash({ stripImageInput: true }),
			transport: "pi-native",
		};
		expect(sendsImageInputOnWire(model)).toBe(true);
		expect(model.compat.stripImageInput).toBe(true);
		expect(shouldDescribeImagesForTextModel(model, Settings.isolated())).toBe(false);
		expect(hasImage(await projection(model))).toBe(true);
	});

	it("keeps a useful saved-image replacement for text-only models", async () => {
		const model = textOnlyModel();
		expect(shouldDescribeImagesForTextModel(model, Settings.isolated())).toBe(true);
		expect(hasImage(await projection(model))).toBe(false);
	});

	it.each([
		{ "images.describeForTextModels": false },
		{ "images.blockImages": true, "images.describeForTextModels": true },
	])("does not prepare descriptions when settings forbid them: %j", async values => {
		const settings = Settings.isolated(values);
		for (const model of [textOnlyModel(), deepseekFlash({ stripImageInput: true })]) {
			expect(shouldDescribeImagesForTextModel(model, settings)).toBe(false);
			expect(hasImage(await projection(model, settings))).toBe(true);
		}
	});

	it("keeps approval before the vision request and projects its real description only into the side context", async () => {
		auth.keys.setRuntime("vision-fixture", "test-key");
		registry.registerProvider("vision-fixture", {
			api: "openai-completions",
			baseUrl: "https://vision.example.test",
			apiKey: "test-key",
			models: [
				{
					id: "image-reader",
					name: "Image reader",
					input: ["text", "image"],
					reasoning: false,
					contextWindow: 128000,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		const settings = Settings.isolated({ modelRoles: { vision: "vision-fixture/image-reader" } });
		const order: string[] = [];
		const model = textOnlyModel();
		const fixture = boundary(model, settings, {
			requestVisionApproval: async () => {
				order.push("approval");
				return true;
			},
			onVisionApproved: () => order.push("authorized"),
			completeImpl: async () => {
				order.push("request");
				return assistantMessage("A transparent pixel.");
			},
		});
		const before = structuredClone(fixture.messages);
		await fixture.boundary.prepareImageDescriptions(fixture.messages, model);
		const described = fixture.boundary.convertToLlmForSideRequest(fixture.messages, model, {
			withImageDescriptions: true,
		});
		expect(order).toEqual(["approval", "authorized", "request"]);
		expect(JSON.stringify(described)).toContain("A transparent pixel.");
		expect(JSON.stringify(described)).toContain("Before image");
		expect(JSON.stringify(described)).toContain("After image");
		expect(hasImage(described)).toBe(false);
		expect(fixture.agent.state.messages).toEqual(before);
		expect(fixture.messages).toEqual(before);
		await fixture.boundary.prepareImageDescriptions(fixture.messages, model);
		expect(
			fixture.boundary.convertToLlmForSideRequest(fixture.messages, model, { withImageDescriptions: true }),
		).toEqual(described);
		expect(order).toEqual(["approval", "authorized", "request"]);
		expect(fixture.agent.state.messages).toEqual(before);
	});

	it("does not describe images without an active model", () => {
		expect(shouldDescribeImagesForTextModel(undefined, Settings.isolated())).toBe(false);
	});
});
