import { resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { siwcModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import { mergeRefreshedCredential } from "../src/auth/refresh";
import { getOAuthApiKey } from "../src/registry/oauth";
import { loginSiwc, refreshSiwc } from "../src/registry/oauth/openai-siwc";
import type { OAuthController } from "../src/registry/oauth/types";
import { stream } from "../src/stream";
import type { FetchImpl } from "../src/types";

const provider = "openai-siwc";
const scope = "openid profile email resource.invoke offline_access chatgpt.tokens.use.direct";
const tokens = { access_token: "access", refresh_token: "refresh", expires_in: 3600, token_type: "Bearer", scope };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("Sign in with ChatGPT", () => {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	async function signIn(
		dir: string,
		options: {
			claims?: Record<string, unknown>;
			clientId?: string;
			registration?: OAuthController["registration"];
			scope?: string;
			badSignature?: boolean;
		} = {},
	) {
		const ready = Promise.withResolvers<URL>();
		const abort = new AbortController();
		let auth: URLSearchParams;
		const request: FetchImpl = async (url, init) => {
			if (String(url).endsWith("/.well-known/jwks.json"))
				return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key" }] });
			expect(String(url)).toBe("https://auth.openai.com/api/accounts/oauth/token");
			const form = new URLSearchParams(String(init?.body));
			expect(form.get("client_id")).toBe("issued");
			expect(form.get("resource")).toBe("https://api.openai.com/v1");
			expect(form.get("redirect_uri")).toBe(auth.get("redirect_uri"));
			expect(form.get("code")).toBe("valid");
			expect(new Bun.CryptoHasher("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(
				auth.get("code_challenge")!,
			);
			const claims = {
				iss: "https://auth.openai.com",
				sub: "user",
				aud: "issued",
				nonce: auth.get("nonce"),
				exp: Date.now() / 1000 + 60,
				...options.claims,
			};
			const data = encode({ alg: "RS256", kid: "key" }) + "." + encode(claims);
			const signature = sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
			return Response.json({
				...tokens,
				scope: options.scope ?? scope,
				id_token: data + "." + (options.badSignature ? "bad" : signature),
			});
		};
		const login = loginSiwc(
			{
				registration: options.registration,
				signal: abort.signal,
				onAuth: info => ready.resolve(new URL(info.url)),
				fetch: request,
			},
			dir,
		);
		login.catch(ready.reject);
		try {
			auth = (await ready.promise).searchParams;
			const callback = new URL(auth.get("redirect_uri")!);
			expect(callback.hostname).toBe("127.0.0.1");
			callback.searchParams.set("code", "wrong");
			callback.searchParams.set("state", "forged");
			expect((await fetch(callback)).ok).toBe(false);
			callback.searchParams.set("state", auth.get("state")!);
			callback.searchParams.set("code", "valid");
			if (options.clientId !== "") callback.searchParams.set("client_id", options.clientId ?? "issued");
			await fetch(callback);
			return { credentials: await login, auth };
		} finally {
			abort.abort();
			await login.catch(() => undefined);
		}
	}

	it("binds the issued client to the host and subject, gates plan access and rotates credentials", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-"));
		try {
			const first = await signIn(dir, { scope: "openid email" });
			expect(first.auth.get("client_id")).toBe("dynamic_agent_client");
			expect(first.auth.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
			await expect(getOAuthApiKey(provider, { [provider]: first.credentials })).rejects.toThrow("plan usage");
			const registration = { clientId: first.credentials.siwcClientId!, subject: first.credentials.accountId! };
			const second = await signIn(dir, { registration, clientId: "" });
			expect(second.auth.get("ext_agent_host_id")).toBe(first.auth.get("ext_agent_host_id"));
			expect(second.auth.get("client_id")).toBe("issued");
			expect(second.auth.has("agent_name_hint")).toBe(false);
			const rotated = await refreshSiwc(second.credentials, undefined, async (_url, init) => {
				const form = new URLSearchParams(String(init?.body));
				expect(form.get("client_id")).toBe("issued");
				expect(form.get("refresh_token")).toBe("refresh");
				return Response.json({ ...tokens, refresh_token: "rotated", access_token: "next", scope: undefined });
			});
			expect(rotated.refresh).toBe("rotated");
			expect((await getOAuthApiKey(provider, { [provider]: rotated }))?.apiKey).toBe("next");
			const revoked = await refreshSiwc(rotated, undefined, async () =>
				Response.json({ ...tokens, scope: "openid" }),
			);
			const updated = mergeRefreshedCredential({ ...rotated, type: "oauth" }, revoked);
			await expect(getOAuthApiKey(provider, { [provider]: updated })).rejects.toThrow("plan usage");
			await expect(signIn(dir, { registration, clientId: "other" })).rejects.toThrow("registration");
			await expect(signIn(dir, { registration, claims: { sub: "another-user" } })).rejects.toThrow(
				"account changed",
			);
			await expect(signIn(dir, { clientId: "" })).rejects.toThrow("registration");
			await expect(signIn(dir, { badSignature: true })).rejects.toThrow("signature");
			for (const claims of [{ nonce: "other" }, { aud: "other" }, { exp: 1 }, { iss: "wrong" }])
				await expect(signIn(dir, { claims })).rejects.toThrow("claims");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps Astra plan requests on text and images with extended context available", async () => {
		const manager = siwcModelManagerOptions("access", async () =>
			Response.json({
				models: [{ slug: "gpt-6.3-astra", visibility: "list", input_modalities: ["text", "image", "audio"] }],
			}),
		);
		const models = await manager.fetchDynamicModels!();
		const model = buildModel(models![0]!);
		expect(model.input).toEqual(["text", "image"]);
		expect(resolveMaxContextWindow(model)).toBe(922000);
	});

	it("discovers listed models only and streams stateless Responses using the plan token", async () => {
		const manager = siwcModelManagerOptions("access", async (url, init) => {
			expect(String(url)).toBe("https://api.openai.com/v1/models");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access");
			return Response.json({
				models: [
					{ slug: "hidden", visibility: "hide" },
					{ slug: "gpt-5.5", visibility: "list", display_name: "Plan model", context_window: 200000 },
					{ slug: "unlisted" },
				],
			});
		});
		expect(manager.cacheProviderId).not.toBe(siwcModelManagerOptions("other").cacheProviderId);
		const models = await manager.fetchDynamicModels!();
		expect(models?.map(m => m.id)).toEqual(["gpt-5.5"]);
		const model = buildModel(models![0]!);
		let body: Record<string, unknown> = {};
		const request: FetchImpl = async (url, init) => {
			expect(String(url)).toBe("https://api.openai.com/v1/responses");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access");
			body = JSON.parse(String(init?.body));
			const item = { type: "message", role: "assistant", id: "msg_1" };
			const events = [
				{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
				{ type: "response.output_item.added", item: { ...item, content: [], status: "in_progress" } },
				{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
				{ type: "response.output_text.delta", delta: "hello" },
				{
					type: "response.output_item.done",
					item: { ...item, status: "completed", content: [{ type: "output_text", text: "hello" }] },
				},
				{
					type: "response.completed",
					response: {
						id: "resp_1",
						status: "completed",
						usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
					},
				},
			];
			return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		};
		const result = await stream(
			model,
			{ systemPrompt: ["system"], messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: "access",
				fetch: request,
				maxTokens: 100,
				temperature: 0.7,
				topP: 0.9,
				cacheRetention: "long",
				sessionId: "test",
			},
		).result();
		expect(result.errorMessage).toBeUndefined();
		expect(result.content[0]).toMatchObject({ type: "text", text: "hello" });
		expect(body).toMatchObject({ model: "gpt-5.5", store: false, stream: true });
		for (const field of [
			"max_output_tokens",
			"temperature",
			"top_p",
			"prompt_cache_retention",
			"previous_response_id",
		])
			expect(body).not.toHaveProperty(field);
	});
});
