import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type completeSimple, Effort, type ImageContent, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgImagesNoAutoResize } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { ImageAttachmentEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as pdfRead from "@oh-my-pi/pi-coding-agent/tools/read-pdf";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

import { pathToFileURL } from "node:url";
import type { ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { MAX_IMAGE_INPUT_BYTES } from "@oh-my-pi/pi-coding-agent/utils/image-input";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TINY_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="7"><rect width="12" height="7" fill="red"/></svg>';

type ResponsesModel = Model<"openai-responses">;

const visionModel: ResponsesModel = buildModel({
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
	contextWindow: 128000,
	maxTokens: 4096,
});
const textOnlyModel: ResponsesModel = { ...visionModel, id: "gpt-4.1", input: ["text"] };
const otherProviderVision: ResponsesModel = { ...visionModel, provider: "other", id: "other-vision" };
const reasoningVisionModel: ResponsesModel = {
	...visionModel,
	id: "gpt-5-vision",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
};

interface SessionOptions {
	/** Model the `vision` role names; defaults to the active model. */
	vision?: ResponsesModel;
	/** Explicit `vision` role selector, replacing the default one. */
	visionRole?: string;
	activeModel?: ResponsesModel;
	availableModels?: ResponsesModel[];
	settings?: Record<string, unknown>;
	imageAttachments?: ImageAttachmentEntry[];
}

function createSession(options: SessionOptions = {}): ToolSession {
	const activeModel = options.activeModel ?? options.vision ?? visionModel;
	const vision = options.vision ?? activeModel;
	const settings = Settings.isolated(options.settings);
	cfgImagesNoAutoResize.set(settings, true);
	settings.setModelRole("vision", options.visionRole ?? `${vision.provider}/${vision.id}`);
	const session: ToolSession = {
		cwd: testDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getModelString: () => `${activeModel.provider}/${activeModel.id}`,
		getActiveModelString: () => `${activeModel.provider}/${activeModel.id}`,
		getActiveModel: () => activeModel,
		settings,
		modelRegistry: {
			getAvailable: () => options.availableModels ?? [vision],
			getApiKey: async () => "test-key",
			getApiKeyForProvider: async () => "test-key",
			authStorage: { rotateSessionCredential: async () => false },
			resolver: () => async () => "test-key",
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
	};
	if (options.imageAttachments) session.getImageAttachments = () => options.imageAttachments ?? [];
	return session;
}

/**
 * A `completeSimple` stand-in recording its calls: answers `text`, refuses (`text` null), or with `hang` waits for
 * the request's abort.
 */
function completion(text: string | null, hang = false) {
	const calls: unknown[][] = [];
	const fn = (async (...args: unknown[]) => {
		calls.push(args);
		if (text === null && !hang) throw new Error("completeSimple should not be called");
		if (hang) {
			const signal = (args[2] as { signal: AbortSignal }).signal;
			const aborted = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
		}
		return {
			role: "assistant",
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: hang ? "aborted" : "stop",
			timestamp: Date.now(),
			content: hang ? [] : [{ type: "text", text }],
		};
	}) as unknown as typeof completeSimple;
	return { calls, fn };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(entry => (entry.type === "text" ? [entry.text ?? ""] : [])).join("\n");
}

/** The content parts of the first message a recorded completion request sent. */
function sentParts(calls: unknown[][]): Array<{ type: string; text?: string; mimeType?: string }> {
	return (calls[0][1] as { messages: Array<{ content: Array<{ type: string }> }> }).messages[0].content;
}

let testDir: string;
let imagePath: string;

beforeAll(() => {
	testDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-read-image-question-"));
	imagePath = path.join(testDir, "screen.png");
	fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));
});

afterAll(() => {
	removeSyncWithRetries(testDir);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("read image questions", () => {
	it.each(["path", "file URL"])(
		"returns only answer text from a %s and sends image before the question",
		async kind => {
			const stub = completion("Detected text: Settings");
			const target = kind === "path" ? imagePath : pathToFileURL(imagePath).href;
			const result = await new ReadTool(createSession(), stub.fn).execute("call", {
				path: `${target}?q=What text is visible?`,
			});
			expect(result.content).toEqual([{ type: "text", text: "Detected text: Settings" }]);
			expect(stub.calls).toHaveLength(1);
			const parts = sentParts(stub.calls);
			expect(parts[0]?.type).toBe("image");
			expect(parts[1]).toEqual({ type: "text", text: "What text is visible?" });
		},
	);

	it("answers questions about attachment URLs and rasters behind a JSON backup suffix", async () => {
		const image: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
		const attachments = [{ label: "Image #1", uri: "attachment://1", image, sourcePath: imagePath }];
		const backupPath = path.join(testDir, "screen.json.bak");
		await Bun.write(backupPath, Buffer.from(TINY_PNG_BASE64, "base64"));
		for (const target of ["attachment://1", backupPath, pathToFileURL(backupPath).href]) {
			const stub = completion("Image answer");
			const result = await new ReadTool(createSession({ imageAttachments: attachments }), stub.fn).execute("call", {
				path: `${target}?q=Describe the image`,
			});
			expect(result.content).toEqual([{ type: "text", text: "Image answer" }]);
			expect(stub.calls).toHaveLength(1);
		}
	});

	it("keeps a file URL query on real JSON bytes instead of submitting a vision request", async () => {
		const backupPath = path.join(testDir, "query.json.bak");
		const source = '{"answer":"JSON query answer"}';
		await Bun.write(backupPath, source);
		const stub = completion(null);
		const result = await new ReadTool(createSession(), stub.fn).execute("file-json-query", {
			path: `${pathToFileURL(backupPath).href}?q=.answer&raw=true`,
		});
		expect(result.content).toEqual([{ type: "text", text: "JSON query answer" }]);
		expect(stub.calls).toHaveLength(0);
		expect(await Bun.file(backupPath).text()).toBe(source);
	});

	it("keeps PDF-page questions on the screenshot route instead of the JSON route", async () => {
		const pdfPath = path.join(testDir, "question.pdf");
		await Bun.write(pdfPath, "%PDF-fixture");
		const render = vi.spyOn(pdfRead, "renderPdfPageScreenshot").mockResolvedValue({
			dest: imagePath,
			mimeType: "image/png",
			bytes: Buffer.byteLength(TINY_PNG_BASE64, "base64"),
			width: 1,
			height: 1,
		});
		const result = await new ReadTool(createSession(), completion("PDF page two").fn).execute("pdf-question", {
			path: `${pdfPath}:page2.png?q=Describe the page`,
		});
		expect(result.content).toEqual([{ type: "text", text: "PDF page two" }]);
		expect(render).toHaveBeenCalledWith(expect.anything(), pdfPath, 2, undefined);
	});

	it("rasterizes selected SVGs before asking the vision model", async () => {
		const svgPath = path.join(testDir, "diagram.svg");
		fs.writeFileSync(svgPath, TINY_SVG);
		const stub = completion("Red rectangle");
		const result = await new ReadTool(createSession(), stub.fn).execute("call", {
			path: `${svgPath}:img?q=Describe the diagram`,
		});
		expect(result.content).toEqual([{ type: "text", text: "Red rectangle" }]);
		expect(sentParts(stub.calls)[0]?.mimeType).toBe("image/png");
	});

	it("forwards configured thinking effort", async () => {
		const stub = completion("Red");
		const session = createSession({
			vision: reasoningVisionModel,
			visionRole: `${reasoningVisionModel.provider}/${reasoningVisionModel.id}:high`,
		});
		await new ReadTool(session, stub.fn).execute("call", { path: `${imagePath}?q=What color?` });
		expect(stub.calls[0]?.[2]).toMatchObject({ reasoning: "high" });
	});

	it.each([
		["a:max", "a:max"],
		["a:auto", "a:auto"],
		["a:max", "A:max"],
		["a:auto", "A:auto"],
	])("selects literal vision id %s by case-insensitive selector %s without inventing effort", async (id, selector) => {
		const literalVisionModel = { ...reasoningVisionModel, id };
		const stub = completion("Red");
		await new ReadTool(createSession({ vision: literalVisionModel, visionRole: selector }), stub.fn).execute("call", {
			path: `${imagePath}?q=What color?`,
		});
		expect((stub.calls[0][0] as ResponsesModel).id).toBe(id);
		expect((stub.calls[0][2] as { reasoning?: unknown }).reasoning).toBeUndefined();
	});

	it("maps a stalled vision request to the image question timeout", async () => {
		const stub = completion(null, true);
		const tool = new ReadTool(createSession({ settings: { "images.questionTimeoutMs": 50 } }), stub.fn);
		const timeoutController = new AbortController();
		const nativeTimeout = AbortSignal.timeout;
		let sawConfiguredTimeout = false;
		vi.spyOn(AbortSignal, "timeout").mockImplementation(timeoutMs => {
			if (timeoutMs !== 50) return nativeTimeout(timeoutMs);
			sawConfiguredTimeout = true;
			queueMicrotask(() => timeoutController.abort());
			return timeoutController.signal;
		});
		await expect(tool.execute("call", { path: `${imagePath}?q=Anything?` })).rejects.toThrow(
			/Image question timed out/,
		);
		expect(sawConfiguredTimeout).toBe(true);
		expect(stub.calls).toHaveLength(1);
	});

	it.each<[string, SessionOptions, RegExp]>([
		["image submission is disabled", { settings: { "images.blockImages": true } }, /Image submission is disabled/],
		["the registry holds only text-only models", { vision: textOnlyModel }, /does not support image input/],
		[
			"active-only routing would cross providers",
			{
				vision: otherProviderVision,
				activeModel: textOnlyModel,
				availableModels: [textOnlyModel, otherProviderVision],
				settings: { "images.questionRouting": "active" },
			},
			/Active model openai\/gpt-4\.1 does not support image input/,
		],
	])("refuses delegated image questions when %s", async (_name, options, error) => {
		const stub = completion(null);
		const session = createSession(options);
		await expect(
			new ReadTool(session, stub.fn).execute("call", { path: `${imagePath}?q=What is visible?` }),
		).rejects.toThrow(error);
		expect(stub.calls).toHaveLength(0);
		if (options.settings?.["images.questionRouting"]) {
			expect(textOf(await new ReadTool(session).execute("call", { path: imagePath }))).not.toContain("?q=");
		}
	});

	it("answers with the exact active SDK endpoint instead of its catalog namesake or the vision role", async () => {
		const privateModel = { ...visionModel, baseUrl: "https://private.example/v1" };
		const stub = completion("Active answer");
		const session = createSession({
			vision: otherProviderVision,
			activeModel: privateModel,
			availableModels: [otherProviderVision, visionModel],
			settings: { "images.questionRouting": "active" },
		});
		const result = await new ReadTool(session, stub.fn).execute("call", { path: `${imagePath}?q=What is visible?` });
		expect(result.content).toEqual([{ type: "text", text: "Active answer" }]);
		expect(stub.calls[0]?.[0]).toBe(privateModel);
	});

	it("answers with an SDK model and its credential without a model registry", async () => {
		const session = createSession({ settings: { "images.questionRouting": "active" } });
		session.modelRegistry = undefined;
		session.getApiKey = model => {
			expect(model).toBe(visionModel);
			return "sdk-key";
		};
		const stub = completion("SDK answer");
		const result = await new ReadTool(session, stub.fn).execute("call", { path: `${imagePath}?q=What is visible?` });
		expect(result.content).toEqual([{ type: "text", text: "SDK answer" }]);
		expect(stub.calls[0]?.[0]).toBe(visionModel);
		expect(stub.calls[0]?.[2]).toMatchObject({ apiKey: "sdk-key" });
	});

	it("returns metadata and a question hint without pixels for text-only active models", async () => {
		const session = createSession({
			vision: visionModel,
			activeModel: textOnlyModel,
			availableModels: [textOnlyModel, visionModel],
		});
		const result = await new ReadTool(session).execute("call", { path: imagePath });
		expect(textOf(result)).toContain("Dimensions:");
		expect(textOf(result)).toContain("screen.png?q=<question>");
		expect(result.content.some(entry => entry.type === "image")).toBe(false);
	});
});

function providerFailure(throwError = false) {
	const stub = completion("");
	const errorMessage = "401 Insufficient balance: https://opencode.ai/workspace/private-workspace/billing";
	const fn: typeof completeSimple = async (model, context, options) => {
		const response = await stub.fn(model, context, options);
		if (throwError) throw new Error(errorMessage);
		return { ...response, stopReason: "error", errorMessage };
	};
	return { calls: stub.calls, fn };
}

describe("image question local failure and cancellation boundaries", () => {
	it("prompts for explicit questions without changing ordinary read approval", () => {
		const tool = new ReadTool(createSession());
		const promptDecision = {
			tier: "read",
			policy: "prompt",
			reason: "Sends an image to a configured vision model for analysis",
		} satisfies ToolApprovalDecision;

		expect(tool.approval({ path: imagePath })).toBe("read");
		expect(tool.approval({ path: `${imagePath}?q=` })).toBe("read");
		expect(tool.approval({ path: `${imagePath}?q=What is visible?` })).toEqual(promptDecision);
		expect(tool.approval({ path: `${pathToFileURL(imagePath).href}?q=What is visible?` })).toEqual(promptDecision);
		expect(tool.approval({ path: `${path.join(testDir, "not-an-image.txt")}?q=What is visible?` })).toEqual(
			promptDecision,
		);
	});

	it("returns the local PNG without private billing details when the vision provider fails", async () => {
		const stub = providerFailure();
		const tool = new ReadTool(createSession(), stub.fn);

		const result = await tool.execute("call", { path: `${imagePath}?q=What is visible?` });

		expect(result.content.find(entry => entry.type === "image")).toEqual({
			type: "image",
			data: TINY_PNG_BASE64,
			mimeType: "image/png",
		});
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(textOf(result)).not.toContain("opencode.ai");
		expect(textOf(result)).not.toContain("private-workspace");
		expect(stub.calls).toHaveLength(1);
	});

	it("returns metadata, not pixels, to a text model after a thrown provider failure without retrying", async () => {
		const stub = providerFailure(true);
		const session = createSession({
			activeModel: textOnlyModel,
			availableModels: [textOnlyModel, visionModel, reasoningVisionModel],
		});

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: `${imagePath}?q=What is visible?`,
		});

		expect(result.content.some(entry => entry.type === "image")).toBe(false);
		expect(textOf(result)).toContain("Dimensions: 1x1");
		expect(textOf(result)).toContain("MIME: image/png");
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(textOf(result)).toContain("screen.png?q=<question>");
		expect(textOf(result)).not.toContain("private-workspace");
		expect(stub.calls).toHaveLength(1);
	});

	it("still loads a local image when the model registry is unavailable", async () => {
		const stub = completion(null);
		const session = createSession();
		session.modelRegistry = undefined;

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: `${imagePath}?q=What is visible?`,
		});

		expect(result.content.find(entry => entry.type === "image")?.data).toBe(TINY_PNG_BASE64);
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(stub.calls).toHaveLength(0);
	});

	it("returns local metadata when no question model is available", async () => {
		const stub = completion(null);
		const session = createSession({
			activeModel: textOnlyModel,
			availableModels: [],
		});

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: `${imagePath}?q=What is visible?`,
		});

		expect(result.content.some(entry => entry.type === "image")).toBe(false);
		expect(textOf(result)).toContain("Dimensions: 1x1");
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(stub.calls).toHaveLength(0);
	});

	it("returns the local image without submitting when vision credentials are unavailable", async () => {
		const stub = completion(null);
		const session = createSession();
		session.modelRegistry!.getApiKey = async () => undefined;
		session.modelRegistry!.getApiKeyForProvider = async () => undefined;
		session.modelRegistry!.resolver = () => async () => undefined;

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: `${imagePath}?q=What is visible?`,
		});

		expect(result.content.find(entry => entry.type === "image")?.data).toBe(TINY_PNG_BASE64);
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(stub.calls).toHaveLength(0);
	});

	it("converts a failed question's WebP locally for an active model that cannot decode WebP", async () => {
		const webpPath = path.join(testDir, "screen.webp");
		const webp = await new Bun.Image(Buffer.from(TINY_PNG_BASE64, "base64")).webp().bytes();
		await Bun.write(webpPath, webp);
		const stub = providerFailure();
		const session = createSession({
			vision: visionModel,
			activeModel: { ...visionModel, imageInputDecoder: "stb" },
			availableModels: [visionModel],
		});

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: `${webpPath}?q=What is visible?`,
		});

		const image = result.content.find(entry => entry.type === "image");
		expect(image?.mimeType).toBe("image/png");
		expect((await new Bun.Image(Buffer.from(image!.data, "base64")).metadata()).format).toBe("png");
		const request = stub.calls[0]?.[1] as { messages: Array<{ content: ImageContent[] }> };
		expect(request.messages[0]?.content[0]?.mimeType).toBe("image/webp");
		expect(stub.calls).toHaveLength(1);
	});

	it.each(["screen.png", "diagram.svg:img"])("answers questions about the %s archive image member", async member => {
		const bundlePath = path.join(testDir, "images.zip");
		await writeArchive(bundlePath, "zip", [
			["screen.png", Buffer.from(TINY_PNG_BASE64, "base64")],
			["diagram.svg", TINY_SVG],
		]);
		const stub = completion("Archived image");
		const tool = new ReadTool(createSession(), stub.fn);

		const result = await tool.execute("call", {
			path: `${bundlePath}:${member}?q=Describe the archived image`,
		});

		expect(result.content).toEqual([{ type: "text", text: "Archived image" }]);
		expect(stub.calls).toHaveLength(1);
	});

	it("keeps a literal question-mark archive member ahead of image query admission", async () => {
		const bundlePath = path.join(testDir, "literal-question.zip");
		await writeArchive(bundlePath, "zip", [
			["screen.png", Buffer.from(TINY_PNG_BASE64, "base64")],
			["screen.png?q=literal", "literal archive member\n"],
		]);
		const stub = completion(null);
		const result = await new ReadTool(createSession(), stub.fn).execute("literal", {
			path: `${bundlePath}:screen.png?q=literal`,
		});
		expect(textOf(result)).toContain("literal archive member");
		expect(result.content.some(entry => entry.type === "image")).toBe(false);
		expect(stub.calls).toHaveLength(0);
	});

	it("returns an archive member image when its delegated question fails", async () => {
		const bundlePath = path.join(testDir, "failed-question.zip");
		await writeArchive(bundlePath, "zip", Object.entries({ "screen.png": Buffer.from(TINY_PNG_BASE64, "base64") }));
		const stub = providerFailure();

		const result = await new ReadTool(createSession(), stub.fn).execute("call", {
			path: `${bundlePath}:screen.png?q=Describe the archived image`,
		});

		expect(result.content.find(entry => entry.type === "image")?.data).toBe(TINY_PNG_BASE64);
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(textOf(result)).not.toContain("private-workspace");
		expect(stub.calls).toHaveLength(1);
	});

	it("keeps the attachment URL actionable in a text-only failure fallback", async () => {
		const image: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
		const stub = providerFailure();
		const session = createSession({
			vision: visionModel,
			activeModel: textOnlyModel,
			availableModels: [textOnlyModel, visionModel],
			imageAttachments: [{ label: "Image #1", uri: "attachment://1", image, sourcePath: imagePath }],
		});

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: "attachment://1?q=Describe the attachment",
		});

		expect(result.content.some(entry => entry.type === "image")).toBe(false);
		expect(textOf(result)).toContain("Dimensions: 1x1");
		expect(textOf(result)).toContain("attachment://1?q=<question>");
		expect(textOf(result)).toContain("No image analysis was obtained");
		expect(stub.calls).toHaveLength(1);
	});

	it("keeps image blocking a hard failure even when no model can be resolved", async () => {
		const stub = completion(null);
		const session = createSession({ settings: { "images.blockImages": true }, availableModels: [] });

		await expect(
			new ReadTool(session, stub.fn).execute("call", { path: `${imagePath}?q=What is visible?` }),
		).rejects.toThrow(/Image submission is disabled/);
		expect(stub.calls).toHaveLength(0);
	});

	it("does not turn a provider cancellation into a successful image fallback", async () => {
		const stub = completion("");
		const complete: typeof completeSimple = async (model, context, options) => ({
			...(await stub.fn(model, context, options)),
			stopReason: "aborted",
		});

		await expect(
			new ReadTool(createSession(), complete).execute("call", {
				path: `${imagePath}?q=What is visible?`,
			}),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(stub.calls).toHaveLength(1);
	});

	it("honors parent cancellation even when the provider returns a billing error", async () => {
		const controller = new AbortController();
		const stub = providerFailure();
		const complete: typeof completeSimple = async (model, context, options) => {
			const response = await stub.fn(model, context, options);
			controller.abort();
			return response;
		};

		await expect(
			new ReadTool(createSession(), complete).execute(
				"call",
				{ path: `${imagePath}?q=What is visible?` },
				controller.signal,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(stub.calls).toHaveLength(1);
	});

	it("rejects corrupt input instead of falling back when the model registry is unavailable", async () => {
		const corruptPath = path.join(testDir, "corrupt.png");
		await Bun.write(corruptPath, Buffer.from(TINY_PNG_BASE64, "base64").subarray(0, 33));
		const stub = completion(null);
		const session = createSession();
		session.modelRegistry = undefined;

		await expect(
			new ReadTool(session, stub.fn).execute("call", { path: `${corruptPath}?q=What is visible?` }),
		).rejects.toThrow(/not a decodable/);
		expect(stub.calls).toHaveLength(0);
	});

	it("rejects oversized input before attempting an image question or fallback", async () => {
		const oversizedPath = path.join(testDir, "oversized.png");
		await Bun.write(oversizedPath, Buffer.from(TINY_PNG_BASE64, "base64"));
		await fs.promises.truncate(oversizedPath, MAX_IMAGE_INPUT_BYTES + 1);
		const stub = completion(null);

		await expect(
			new ReadTool(createSession(), stub.fn).execute("call", {
				path: `${oversizedPath}?q=What is visible?`,
			}),
		).rejects.toThrow(/Image file too large/);
		expect(stub.calls).toHaveLength(0);
	});
});
