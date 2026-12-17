import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditFuzzyMatch, cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { type EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { resolveEditMode } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Type, type } from "@oh-my-pi/omptype";
import { EditTool, hashlineEditParamsSchema } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const ENV_KEYS = ["PI_EDIT_VARIANT", "PI_STRICT_EDIT_MODE", "PI_EDIT_FUZZY"] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, Bun.env[key]]));

beforeEach(() => {
	for (const key of ENV_KEYS) delete Bun.env[key];
});
afterEach(() => {
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) delete Bun.env[key];
		else Bun.env[key] = originalEnv[key];
	}
});

function resolve(activeModel: string, options: { modelVariant?: EditMode; settingsMode?: EditMode } = {}) {
	// Persisted (global-layer) values: a runtime override would outrank `PI_EDIT_VARIANT`.
	const settings = Settings.isolated();
	if (options.settingsMode) cfgEditMode.set(settings, options.settingsMode);
	if (options.modelVariant) cfgEditModelVariants.set(settings, { [activeModel]: options.modelVariant });
	return resolveEditMode({ getActiveModelString: () => activeModel, settings });
}

describe("resolveEditMode", () => {
	test.each(["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5", "fal-deepseek/deepseek-v4.1-flash"])(
		"uses sloppy for %s without an edit override",
		model => expect(resolve(model)).toBe("sloppy"),
	);

	test.each([
		"openrouter/moonshotai/Kimi-K2-Instruct",
		"k3",
		"kimi-code/k3",
		"kimi-coding/K3",
		"k3-256k",
		"K3-256K",
		"kimi-code/k3-256k",
		"kimi-coding/K3-256K",
		"xiaomi/MiMo-V2.5-Pro",
		"tensormesh/deepseek-ai/DeepSeek-V4-Flash",
		"deepseek/deepseek-chat",
		"deepseek/deepseek-reasoner",
		"kilo/stepfun/step-3.7-flash:free",
		"openai-codex/gpt-5.3-codex-spark",
		"openrouter/minimax/minimax-m1",
		"minimax/MiniMax-M2.5",
		"minimax/MiniMax-M3",
		"zai/glm-5.3-flash",
		"omlx/Qwen3.8-Flash-Next-oQ6e-mtp",
		"lm-studio/qwen3.8-27b",
	])("falls back from hashline to replace for %s", model => {
		expect(resolve(model, { settingsMode: "hashline" })).toBe("replace");
	});

	test.each([
		"openai/gpt-5.5",
		"k30",
		"k3-custom",
		"k3-256kb",
		"kimi-code/k3-256k-custom",
		"openai-codex/gpt-5.3-codex",
		"zai/glm-5.3",
		"zai/glm-4.7-flash",
		"openrouter/qwen/qwen3-coder",
		"openrouter/qwen/qwen3.5-35b-a3b",
		"moonshot/moonshot-v1-128k",
	])("keeps hashline for near-miss or unrelated model %s", model => {
		expect(resolve(model, { settingsMode: "hashline" })).toBe("hashline");
	});

	test.each(["openrouter/moonshotai/Kimi-K2-Instruct", "kimi-coding/K3-256K"])(
		"keeps explicit edit-mode choices ahead of the fallback for %s",
		model => {
			expect(resolve(model, { modelVariant: "hashline" })).toBe("hashline");
			// Only a resolved hashline mode falls back.
			expect(resolve(model, { settingsMode: "apply_patch" })).toBe("apply_patch");
			Bun.env.PI_EDIT_VARIANT = "hashline";
			expect(resolve(model)).toBe("hashline");
			delete Bun.env.PI_EDIT_VARIANT;
			Bun.env.PI_STRICT_EDIT_MODE = "1";
			expect(resolve(model, { settingsMode: "hashline" })).toBe("hashline");
		},
	);
});

test("PI_EDIT_FUZZY forces fuzzy matching with 1/true and 0/false, deferring to edit.fuzzyMatch otherwise", () => {
	const fuzzyWith = (raw: string, configured: boolean) => {
		Bun.env.PI_EDIT_FUZZY = raw;
		const settings = Settings.isolated();
		cfgEditFuzzyMatch.set(settings, configured);
		return cfgEditFuzzyMatch.get(settings);
	};
	expect(
		[
			["1", false],
			["true", false],
			["0", true],
			["false", true],
			["auto", true],
			["auto", false],
			["bogus", true],
		].map(([raw, configured]) => fuzzyWith(raw as string, configured as boolean)),
	).toEqual([true, true, false, false, true, false, true]);
});

describe("hashlineEditParamsSchema", () => {
	const input = "[x.ts]\nPUT <1:\n+x";

	function arkSafeParse<S extends Type>(schema: S, data: unknown) {
		const result = schema(data);
		if (result instanceof type.errors) {
			return { success: false as const, data: undefined, error: result };
		}
		return { success: true as const, data: result as S["infer"], error: undefined };
	}

	test("declares only input as the model-facing field", () => {
		const jsonSchema = hashlineEditParamsSchema.toJsonSchema() as {
			properties?: Record<string, unknown>;
			required?: string[];
		};

		expect(Object.keys(jsonSchema.properties ?? {})).toEqual(["input"]);
		expect(jsonSchema.required).toEqual(["input"]);
	});

	test("tolerates provider extra fields without declaring path", () => {
		const result = arkSafeParse(hashlineEditParamsSchema, { path: "x.ts", input });

		expect(result.success).toBe(true);
	});

	test("rejects _input as an alias for input", () => {
		const result = arkSafeParse(hashlineEditParamsSchema, { _input: input });

		expect(result.success).toBe(false);
	});

	test("still requires input", () => {
		const result = arkSafeParse(hashlineEditParamsSchema, { path: "x.ts" });

		expect(result.success).toBe(false);
	});
});

function createApplyPatchSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		enableLsp: false,
		settings: Settings.isolated({ "edit.mode": "apply_patch" }),
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
	} as unknown as ToolSession;
}

function applyPatchEnvelope(lines: readonly string[]): string {
	return ["*** Begin Patch", ...lines, "*** End Patch", ""].join("\n");
}

describe("EditTool apply_patch local path contract", () => {
	let tempRoot: string;
	let workspace: string;
	let settingsState: SettingsTestState;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-apply-patch-paths-"));
		workspace = path.join(tempRoot, "21cp");
		await fs.mkdir(workspace);
		await Settings.init({ inMemory: true, cwd: workspace });
	});

	afterEach(async () => {
		restoreSettingsTestState(settingsState);
		await removeWithRetries(tempRoot);
	});

	test("applies absolute update paths both inside and outside the workspace", async () => {
		const insidePath = path.join(workspace, "inside.txt");
		const outsidePath = path.join(tempRoot, "outside.txt");
		await Bun.write(insidePath, "original\n");
		await Bun.write(outsidePath, "original\n");
		const tool = new EditTool(createApplyPatchSession(workspace), "apply_patch");

		for (const absolutePath of [insidePath, outsidePath]) {
			const input = applyPatchEnvelope([`*** Update File: ${absolutePath}`, "@@", "-original", "+modified"]);
			const result = await tool.execute(`absolute-${absolutePath}`, { input });
			expect(result.isError).toBeUndefined();
		}

		expect(await Bun.file(insidePath).text()).toBe("modified\n");
		expect(await Bun.file(outsidePath).text()).toBe("modified\n");
	});

	test("applies absolute sibling-worktree updates outside the workspace", async () => {
		// User-reported flow: apply_patch editing sibling-worktree paths while
		// the session cwd is a different project root (D:/project/21cp-worktrees/…).
		const outsideRoot = path.join(tempRoot, "sibling-worktree");
		const targetPath = path.join(outsideRoot, "src", "File.cs");
		await fs.mkdir(path.dirname(targetPath), { recursive: true });
		await Bun.write(targetPath, "old\n");
		const tool = new EditTool(createApplyPatchSession(workspace), "apply_patch");
		const input = applyPatchEnvelope([`*** Update File: ${targetPath}`, "@@", "-old", "+new"]);

		const result = await tool.execute("absolute-sibling-update", { input });

		expect(result.isError).toBeUndefined();
		expect(await Bun.file(targetPath).text()).toBe("new\n");
	});

	test("applies absolute paths to create, update, and delete operations", async () => {
		const createdPath = path.join(tempRoot, "created.txt");
		const updatedPath = path.join(tempRoot, "updated.txt");
		const deletedPath = path.join(tempRoot, "deleted.txt");
		await Bun.write(updatedPath, "old\n");
		await Bun.write(deletedPath, "delete-me\n");
		const tool = new EditTool(createApplyPatchSession(workspace), "apply_patch");

		const createResult = await tool.execute("absolute-create", {
			input: applyPatchEnvelope([`*** Add File: ${createdPath}`, "+created"]),
		});
		expect(createResult.isError).toBeUndefined();
		expect(await Bun.file(createdPath).text()).toBe("created\n");

		const updateResult = await tool.execute("absolute-update", {
			input: applyPatchEnvelope([`*** Update File: ${updatedPath}`, "@@", "-old", "+new"]),
		});
		expect(updateResult.isError).toBeUndefined();
		expect(await Bun.file(updatedPath).text()).toBe("new\n");

		const deleteResult = await tool.execute("absolute-delete", {
			input: applyPatchEnvelope([`*** Delete File: ${deletedPath}`]),
		});
		expect(deleteResult.isError).toBeUndefined();
		expect(await Bun.file(deletedPath).exists()).toBe(false);
	});

	test("moves a relative source to an absolute destination", async () => {
		const tool = new EditTool(createApplyPatchSession(workspace), "apply_patch");
		const destinations = [path.join(workspace, "inside-moved.txt"), path.join(tempRoot, "outside-moved.txt")];

		for (let index = 0; index < destinations.length; index++) {
			const sourceName = `source-${index}.txt`;
			const sourcePath = path.join(workspace, sourceName);
			const destinationPath = destinations[index];
			await Bun.write(sourcePath, "original\n");
			const input = applyPatchEnvelope([
				`*** Update File: ${sourceName}`,
				`*** Move to: ${destinationPath}`,
				"@@",
				"-original",
				"+modified",
			]);

			const result = await tool.execute(`absolute-move-${index}`, { input });
			expect(result.isError).toBeUndefined();
			expect(await Bun.file(sourcePath).exists()).toBe(false);
			expect(await Bun.file(destinationPath).text()).toBe("modified\n");
		}
	});

	test("applies a mixed relative-and-absolute patch in one call", async () => {
		const relativePath = path.join(workspace, "relative-first.txt");
		const absoluteCreatedPath = path.join(tempRoot, "created-after.txt");
		await Bun.write(relativePath, "original\n");
		const tool = new EditTool(createApplyPatchSession(workspace), "apply_patch");
		const input = applyPatchEnvelope([
			"*** Update File: relative-first.txt",
			"@@",
			"-original",
			"+modified",
			`*** Add File: ${absoluteCreatedPath}`,
			"+created",
		]);

		const result = await tool.execute("absolute-preflight", { input });
		expect(result.isError).toBeUndefined();
		expect(await Bun.file(relativePath).text()).toBe("modified\n");
		expect(await Bun.file(absoluteCreatedPath).text()).toBe("created\n");
	});

	test("continues to apply workspace-relative paths", async () => {
		const targetPath = path.join(workspace, "relative.txt");
		await Bun.write(targetPath, "original\n");
		const tool = new EditTool(createApplyPatchSession(workspace), "apply_patch");
		const input = applyPatchEnvelope(["*** Update File: relative.txt", "@@", "-original", "+modified"]);

		const result = await tool.execute("relative-success", { input });

		expect(result.isError).toBeUndefined();
		expect(await Bun.file(targetPath).text()).toBe("modified\n");
	});
});
