/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `setup/<scene>` corpus: each onboarding scene's body mounted the way the
 * wizard mounts it, with the body budget (`maxLines`) the case records.
 */
import { afterAll, describe, expect, it } from "bun:test";
import type { StaticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { listThemes, loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import type { OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import type { CorpusCase } from "@oh-my-pi/pi-tui/testing/corpus";
import {
	composerScene,
	modelScene,
	type SceneView,
	signInScene,
	glyphScene,
	type SetupScene,
	type ThemeLook,
	themeScene,
	updatesScene,
} from "../../../src/ui/setup";
import { webSearchScene } from "../../../src/ui/setup/scenes/web-search";
import { mountLayer } from "../../helpers/layer-terminal";
import { corpusSuite, type Driver, type Mounted, settle } from "./harness";
import { corpusModel, type FakeHostOptions, fakeHost, sceneContext } from "./host";

// This file publishes corpus themes as the active theme; put the previous one back for later files.
const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

interface SceneInputs {
	readonly maxLines: number | null;
	readonly host: { readonly composerShape: string; readonly autoUpdate: boolean };
}

function mountScene(
	scene: SetupScene,
	corpusCase: CorpusCase,
	options: FakeHostOptions = {},
	steps: (view: SceneView) => Mounted["steps"] = () => ({}),
): Mounted {
	const inputs = corpusCase.inputs as SceneInputs;
	const host = fakeHost({ composerShape: inputs.host.composerShape, autoUpdate: inputs.host.autoUpdate, ...options });
	const view = scene.mount(sceneContext(host, inputs.maxLines ?? undefined));
	return {
		view: () => view.body,
		steps: steps(view),
		focus: driver => view.focusTarget?.(driver.root) ?? driver.root,
		events: () => host.events.splice(0),
		dispose: () => view.dispose?.(),
	};
}

corpusSuite({ dir: "setup/glyph", mount: (_name, corpusCase) => mountScene(glyphScene, corpusCase) });
corpusSuite({ dir: "setup/updates", mount: (_name, corpusCase) => mountScene(updatesScene, corpusCase) });
corpusSuite({ dir: "setup/composer", mount: (_name, corpusCase) => mountScene(composerScene, corpusCase) });

/** Previews apply to the whole UI: the paint environment and the runtime theme the scene's texts read. */
function lookHost(env: StaticEnvironment): FakeHostOptions {
	const apply = (look: ThemeLook | null): void => {
		const name = look === null || look.theme === "auto" ? "dark" : look.theme;
		const theme = loadThemeSync(name, {
			symbolPreset: look?.symbols ?? "unicode",
			colorBlindMode: look?.colorBlind ?? false,
		});
		env.setTheme(theme);
		setCurrentTheme(theme);
	};
	apply(null);
	return { previewTheme: apply, listThemes: () => listThemes() };
}

corpusSuite({
	dir: "setup/theme",
	mount: (_name, corpusCase, env) =>
		mountScene(themeScene, corpusCase, lookHost(env), () => ({
			// The capture painted before the theme list loaded.
			"key enter (loading themes)": driver => driver.press("\r"),
			"themes loaded": settle,
		})),
});

setAgentDir("/corpus-home/.omp/agent");

type Login = NonNullable<FakeHostOptions["login"]>;

const LOGINS: Record<string, Login> = {
	"pending-browser-auth": async (_provider, callbacks) => {
		const cb = callbacks as OAuthLoginCallbacks;
		cb.onAuth({ url: "https://example.com/oauth/authorize?state=pending&very=long&query=string&for=wrapping" });
		cb.onProgress?.("Waiting for the browser…");
		const pending = Promise.withResolvers<void>();
		cb.signal?.addEventListener("abort", () => pending.reject(new Error("Login cancelled")));
		await pending.promise;
	},
	success: async (_provider, callbacks) => {
		(callbacks as OAuthLoginCallbacks).onAuth({ url: "https://example.com/oauth/authorize?state=ok" });
	},
	failure: async () => {
		throw new Error("token exchange failed — ünïcode détail");
	},
};

corpusSuite({
	dir: "setup/sign-in",
	mount: (name, corpusCase) => {
		const flow = name.replace(/-(unbounded|maxlines-\d+)$/, "");
		return mountScene(signInScene, corpusCase, { login: LOGINS[flow] });
	},
});

const MODELS = [
	corpusModel("anthropic", "claude-sonnet"),
	corpusModel("anthropic", "claude-opus"),
	corpusModel("openai", "gpt-5"),
	corpusModel("openai", "gpt-5-mini"),
	corpusModel("google", "gemini-pro-ünïcode-very-long-model-name-that-overflows-the-columns"),
];
const never = () => new Promise<void>(() => {});
const fail = async () => {
	throw new Error("network down");
};

const MODEL_HOSTS: Record<string, FakeHostOptions> = {
	"listed-current-gpt-5-saving": { models: MODELS, current: MODELS[2], selectModel: never },
	"save-fails": { models: MODELS, selectModel: fail },
	"save-fails-small-budget": { models: MODELS, selectModel: fail },
	"discovery-fails-empty": { models: [], refreshModels: fail },
	"discovery-fails-models-listed": { models: MODELS, refreshModels: fail },
	discovering: { models: [], refreshModels: never },
	"retry-and-skip-after-failed-discovery": { models: [], refreshModels: fail },
	"escape-skips": { models: MODELS },
};

const action = (act: string) => (driver: Driver) => void driver.emit({ type: "action", key: "picker", act, mods: [] });

corpusSuite({
	dir: "setup/model",
	mount: (name, corpusCase) => {
		return mountScene(modelScene, corpusCase, MODEL_HOSTS[name], view => ({
			"onMount (discovery starts)": () => view.onMount?.(),
			"discovery settled": settle,
			"discovery pending": settle,
			"retry settled": settle,
			"save settled": settle,
			"native picker clear": action("clear"),
			"native picker select openai/gpt-5": driver =>
				void driver.emit({ type: "select", key: "picker", item: "openai/gpt-5" }),
			"native select on another key (ignored)": driver =>
				void driver.emit({ type: "select", key: "other", item: "openai/gpt-5-mini" }),
			"native picker save": action("save"),
			"native picker retry": action("retry"),
			"native picker skip": action("skip"),
		}));
	},
});

describe("web search setup scene", () => {
	it("checks the selected provider, shows readiness, and saves the exact choice", async () => {
		const readiness = Promise.withResolvers<boolean>();
		const checked: string[] = [];
		const host = fakeHost({
			webSearchOrder: ["codex"],
			isSearchProviderAvailable: id => {
				checked.push(id);
				return readiness.promise;
			},
		});
		const view = webSearchScene.mount(sceneContext(host, 20));
		const scene = mountLayer(() => view.body, { focusKind: "col", columns: 100, rows: 40 });
		try {
			view.onMount?.();
			expect(checked).toEqual(["codex"]);
			expect(scene.text()).toContain("OpenAI Codex");
			expect(scene.text()).toContain("Checking availability");
			readiness.resolve(true);
			await Bun.sleep(0);
			expect(scene.text()).toContain("Ready to use");

			scene.press("enter");
			await Bun.sleep(0);
			expect(host.events).toEqual([
				"isSearchProviderAvailable codex",
				"saveSearchProvider codex",
				"finish done",
			]);
		} finally {
			view.dispose?.();
			scene.dispose();
		}
	});

	it("saves automatic selection without probing credentials", async () => {
		const host = fakeHost();
		const view = webSearchScene.mount(sceneContext(host, undefined));
		const scene = mountLayer(() => view.body, { focusKind: "col" });
		try {
			view.onMount?.();
			expect(host.events).toEqual([]);
			expect(scene.text()).toContain("Automatically uses the first configured provider");
			scene.press("enter");
			await Bun.sleep(0);
			expect(host.events).toEqual(["saveSearchProvider auto", "finish done"]);
		} finally {
			view.dispose?.();
			scene.dispose();
		}
	});

	it.each([20, 6])("keeps the wrapped provider visible in a %i-row body and saves it", async maxLines => {
		const host = fakeHost({ availableSearchProviders: ["public"] });
		const view = webSearchScene.mount(sceneContext(host, maxLines));
		const scene = mountLayer(() => view.body, { focusKind: "col" });
		try {
			view.onMount?.();
			scene.press("up");
			await Bun.sleep(0);
			expect(scene.text()).toContain("Public Web");
			expect(scene.text()).toContain("Ready to use");
			scene.press("enter");
			await Bun.sleep(0);
			expect(host.events).toEqual([
				"isSearchProviderAvailable public",
				"saveSearchProvider public",
				"finish done",
			]);
		} finally {
			view.dispose?.();
			scene.dispose();
		}
	});

	it("lets an explicit grounded provider save even when readiness says credentials are missing", async () => {
		const host = fakeHost({ webSearchOrder: ["gemini"] });
		const view = webSearchScene.mount(sceneContext(host, 20));
		const scene = mountLayer(() => view.body, { focusKind: "col" });
		try {
			view.onMount?.();
			await Bun.sleep(0);
			expect(scene.text()).toContain("Needs credentials");
			scene.press("enter");
			await Bun.sleep(0);
			expect(host.events).toEqual([
				"isSearchProviderAvailable gemini",
				"saveSearchProvider gemini",
				"finish done",
			]);
		} finally {
			view.dispose?.();
			scene.dispose();
		}
	});

	it("keeps a failed save visible and retryable without completing the wizard", async () => {
		let attempts = 0;
		const saved: string[] = [];
		const host = fakeHost({
			webSearchOrder: ["exa"],
			availableSearchProviders: ["exa"],
			saveSearchProvider: async id => {
				saved.push(id);
				if (++attempts === 1) throw new Error("Could not save search preference");
			},
		});
		const view = webSearchScene.mount(sceneContext(host, 20));
		const scene = mountLayer(() => view.body, { focusKind: "col" });
		try {
			view.onMount?.();
			await Bun.sleep(0);
			scene.press("enter");
			await Bun.sleep(0);
			expect(scene.text()).toContain("Could not save search preference");
			expect(host.events).not.toContain("finish done");
			scene.press("enter");
			await Bun.sleep(0);
			expect(saved).toEqual(["exa", "exa"]);
			expect(host.events.filter(event => event === "finish done")).toHaveLength(1);
		} finally {
			view.dispose?.();
			scene.dispose();
		}
	});

	it("skips without saving and ignores readiness that arrives after disposal", async () => {
		const readiness = Promise.withResolvers<boolean>();
		const host = fakeHost({ webSearchOrder: ["tavily"], isSearchProviderAvailable: () => readiness.promise });
		const view = webSearchScene.mount(sceneContext(host, 20));
		const scene = mountLayer(() => view.body, { focusKind: "col" });
		try {
			view.onMount?.();
			scene.press("escape");
			view.dispose?.();
			readiness.resolve(true);
			await Bun.sleep(0);
			scene.press("enter");
			expect(host.events).toEqual(["isSearchProviderAvailable tavily", "finish skipped"]);
			expect(scene.text()).not.toContain("Ready to use");
		} finally {
			view.dispose?.();
			scene.dispose();
		}
	});
});
