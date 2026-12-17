import { expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { providerIds, useRegistryFixture } from "./helpers/t-model-3";

const fx = useRegistryFixture("siwc-models-");

test.each(["openai-siwc", "openai-codex"])(
	"%s resolves Astra 6.3 extended input from live and cached discovery",
	async provider => {
		await fx.auth.credentials.set(provider, {
			type: "oauth",
			access: "test",
			accountId: "test",
			refresh: "test",
			expires: Date.now() + 3_600_000,
			...(provider === "openai-siwc" ? { siwcClientId: "issued", scope: "chatgpt.tokens.use.direct" } : {}),
		});
		const settings = Settings.isolated();
		cfgExtendedContext.set(settings, false);
		const registry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"), {
			cacheDbPath: fx.dir.join("models.db"),
			settings,
			fetch: async () =>
				Response.json({
					models: [
						{ slug: "gpt-6.3-astra", visibility: "list", context_window: 272_000, max_context_window: 872_000 },
						{
							slug: "gpt-6.3-astra-wm",
							visibility: "list",
							context_window: 272_000,
							max_context_window: 950_000,
						},
					],
				}),
		});
		await registry.refreshProvider(provider, "online");
		expect(registry.find(provider, "gpt-6.3-astra")?.contextWindow).toBe(272_000);
		cfgExtendedContext.set(settings, true);
		await registry.reapplyModelPolicies();
		await registry.refreshProvider(provider, "offline");
		expect(registry.find(provider, "gpt-6.3-astra")?.contextWindow).toBe(922_000);
		expect(registry.find(provider, "gpt-6.3-astra-wm")?.contextWindow).toBe(950_000);
		cfgExtendedContext.set(settings, false);
		await registry.reapplyModelPolicies();
		expect(registry.find(provider, "gpt-6.3-astra")?.contextWindow).toBe(272_000);
	},
);

test("ChatGPT plan discovery is gated by consent and isolated from API keys and other workspaces", async () => {
	const provider = "openai-siwc";
	const seen: string[] = [];
	const open = () =>
		new ModelRegistry(fx.auth, fx.dir.join("models.yml"), {
			cacheDbPath: fx.dir.join("models.db"),
			settings: Settings.isolated(),
			fetch: async (url, init) => {
				const auth = new Headers(init?.headers).get("Authorization");
				seen.push(String(url) + " " + auth);
				return Response.json({
					models: [{ slug: auth === "Bearer first" ? "gpt-5.5" : "gpt-5.4", visibility: "list" }],
				});
			},
		});
	const grant = async (access: string, scope = "chatgpt.tokens.use.direct") => {
		await fx.auth.credentials.set(provider, {
			type: "oauth",
			access,
			scope,
			accountId: "sub",
			orgId: access,
			siwcClientId: access,
			refresh: "r",
			expires: Date.now() + 3600000,
		});
	};
	await fx.auth.oauth.login("openai", { onAuth: () => {}, onPrompt: async () => "sk-test" });
	await grant("disabled", "openid");
	const registry = open();
	await registry.refreshProvider(provider, "online");
	expect(seen).toEqual([]);
	await grant("first");
	await registry.refreshProvider(provider, "online");
	expect(providerIds(registry, provider)).toEqual(["gpt-5.5"]);
	expect(await registry.getApiKeyForProvider(provider)).toBe("first");
	const restart = open();
	await restart.refreshProvider(provider, "offline");
	expect(providerIds(restart, provider)).toEqual(["gpt-5.5"]);
	await fx.auth.credentials.remove(provider);
	await grant("second");
	await restart.refreshProvider(provider, "online-if-uncached");
	expect(providerIds(restart, provider)).toEqual(["gpt-5.4"]);
	expect(seen).toEqual([
		"https://api.openai.com/v1/models Bearer first",
		"https://api.openai.com/v1/models Bearer second",
	]);
});
