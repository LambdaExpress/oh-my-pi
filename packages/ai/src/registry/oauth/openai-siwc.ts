import { createPublicKey, verify } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent, isRecord, withFileLock } from "@oh-my-pi/pi-utils";
import { OAuthError } from "../../error";
import type { FetchImpl } from "../../types";
import type { ProviderTransport } from "../build";
import { OAuthCallbackFlow } from "./callback-server";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const REGISTER = "dynamic_agent_client";
const PLAN = "chatgpt.tokens.use.direct";
const PROVIDER = "openai-siwc";

// Both peek (model discovery) and live request selection use this encoder.
export const siwcTransport: ProviderTransport = {
	// Plan requests are stateless. An interrupted generation resumes with the
	// user's correction in the next ordinary Responses request.
	mapSimpleOptions: options => ({ userSteeringSignal: options.userSteeringSignal }),
	prepareRequest(model, options) {
		if (model.baseUrl.replace(/\/+$/, "") !== RESOURCE || model.api !== "openai-responses")
			throw invalid("ChatGPT plan credentials require the official Responses API endpoint.");
		return { model, options: { ...options, statefulResponses: false, storeResponses: false } };
	},
	getApiKey(credentials) {
		if (!credentials.siwcClientId || !credentials.scope?.split(" ").includes(PLAN))
			throw invalid("ChatGPT plan usage is off. Run /login openai-siwc to enable it.");
		return credentials.access;
	},
};

function invalid(message: string): OAuthError {
	return new OAuthError(message, { kind: "validation", provider: PROVIDER });
}

// This identifier belongs to the installation, independently of account and workspace.
async function installationId(dir: string, signal?: AbortSignal): Promise<string> {
	const file = path.join(dir, "siwc-host-id");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	return withFileLock(
		file,
		async () => {
			try {
				const id = (await Bun.file(file).text()).trim();
				if (!/^urn:uuid:[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id))
					throw invalid("Invalid SIWC host identifier");
				return id;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			const id = "urn:uuid:" + crypto.randomUUID();
			await fs.writeFile(file, id, { flag: "wx", mode: 0o600 });
			return id;
		},
		{ signal },
	);
}

function decodePart(part: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString());
		if (isRecord(value)) return value;
	} catch {
		// Never include a token segment in the diagnostic.
	}
	throw invalid("Malformed ChatGPT ID token");
}

async function validateIdentity(
	token: unknown,
	clientId: string,
	nonce: string,
	request: FetchImpl,
	signal: AbortSignal,
) {
	const parts = typeof token === "string" ? token.split(".") : [];
	if (parts.length !== 3) throw invalid("Missing or malformed ChatGPT ID token");
	const header = decodePart(parts[0]!);
	if (header.alg !== "RS256" || typeof header.kid !== "string") throw invalid("Invalid ChatGPT signing algorithm");
	const response = await request(ISSUER + "/.well-known/jwks.json", { signal, redirect: "error" });
	if (!response.ok) throw invalid("Could not retrieve ChatGPT signing keys");
	const jwks: unknown = await response.json();
	const keys: unknown[] = isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys : [];
	const key = keys.find(k => isRecord(k) && k.kid === header.kid && k.kty === "RSA");
	if (
		!isRecord(key) ||
		typeof key.n !== "string" ||
		typeof key.e !== "string" ||
		(key.use !== undefined && key.use !== "sig") ||
		(key.alg !== undefined && key.alg !== "RS256")
	)
		throw invalid("Unknown ChatGPT signing key");
	const publicKey = createPublicKey({ key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" });
	if (!verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), publicKey, Buffer.from(parts[2]!, "base64url")))
		throw invalid("Invalid ChatGPT ID token signature");
	const claims = decodePart(parts[1]!);
	const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (
		claims.iss !== ISSUER ||
		!audience.includes(clientId) ||
		((claims.azp !== undefined || audience.length > 1) && claims.azp !== clientId) ||
		typeof claims.exp !== "number" ||
		claims.exp <= Date.now() / 1000 ||
		claims.nonce !== nonce ||
		typeof claims.sub !== "string" ||
		!claims.sub
	)
		throw invalid("Invalid ChatGPT ID token claims");
	return { accountId: claims.sub, email: typeof claims.email === "string" ? claims.email : undefined };
}

async function exchange(
	request: FetchImpl,
	clientId: string,
	grant: Record<string, string>,
	signal: AbortSignal,
	previousScope?: string,
) {
	const refreshing = grant.grant_type === "refresh_token";
	const response = await request(ISSUER + "/api/accounts/oauth/token", {
		method: "POST",
		signal,
		redirect: "error",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ ...grant, client_id: clientId, resource: RESOURCE }),
	});
	if (!response.ok) {
		const body: unknown = await response.json().catch(() => null);
		const revoked = isRecord(body) && body.error === "invalid_grant";
		throw new OAuthError(
			revoked
				? "ChatGPT grant expired. Sign in again."
				: "ChatGPT token request failed (HTTP " + response.status + ")",
			{
				kind: refreshing ? "token-refresh" : "token-exchange",
				provider: PROVIDER,
				status: response.status,
				definitive: refreshing && revoked,
			},
		);
	}
	const data: unknown = await response.json();
	if (
		!isRecord(data) ||
		typeof data.access_token !== "string" ||
		!data.access_token ||
		typeof data.refresh_token !== "string" ||
		!data.refresh_token ||
		typeof data.expires_in !== "number" ||
		!Number.isFinite(data.expires_in) ||
		data.expires_in <= 0 ||
		typeof data.token_type !== "string" ||
		data.token_type.toLowerCase() !== "bearer"
	)
		throw invalid("Incomplete ChatGPT token response. Sign in again.");
	// RFC 6749 §5.1 allows scope to be omitted when unchanged. Never infer consent on first sign-in.
	const scope =
		typeof data.scope === "string"
			? data.scope.trim().split(/\s+/).join(" ")
			: data.scope === undefined && refreshing
				? (previousScope ?? "")
				: "";
	return {
		idToken: data.id_token,
		credentials: {
			siwcClientId: clientId,
			access: data.access_token,
			refresh: data.refresh_token,
			expires: Date.now() + data.expires_in * 1000,
			scope,
		},
	};
}

class SiwcFlow extends OAuthCallbackFlow {
	readonly #nonce = crypto.randomUUID();
	readonly #pkce = generatePKCE();
	readonly #host: string;
	readonly #registration?: OAuthController["registration"];

	constructor(ctrl: OAuthController, host: string) {
		// Initial registration must receive the issued client ID through the state-checked loopback callback.
		super(
			{ ...ctrl, onManualCodeInput: undefined },
			{ preferredPort: 0, callbackHostname: "127.0.0.1", callbackPath: "/auth/callback" },
		);
		this.#host = host;
		this.#registration = ctrl.registration;
	}

	async generateAuthUrl(state: string, redirectUri: string) {
		const params = new URLSearchParams({
			response_type: "code",
			client_id: this.#registration?.clientId ?? REGISTER,
			ext_agent_host_id: this.#host,
			redirect_uri: redirectUri,
			resource: RESOURCE,
			scope: "openid profile email offline_access resource.invoke " + PLAN,
			state,
			nonce: this.#nonce,
			code_challenge_method: "S256",
			code_challenge: (await this.#pkce).challenge,
		});
		if (!this.#registration) params.set("agent_name_hint", "Oh My Pi");
		else params.set("prompt", "consent");
		return {
			url: ISSUER + "/api/accounts/authorize?" + params,
			instructions: "Continue with ChatGPT and allow Oh My Pi to use your ChatGPT plan.",
		};
	}

	async exchangeToken(code: string, _state: string, redirectUri: string, issued?: string): Promise<OAuthCredentials> {
		const clientId = issued ?? this.#registration?.clientId;
		if (
			!clientId?.trim() ||
			clientId === REGISTER ||
			(this.#registration && clientId !== this.#registration.clientId)
		)
			throw invalid("Missing or mismatched ChatGPT client registration");
		const request = this.ctrl.fetch ?? fetch;
		const timeout = AbortSignal.timeout(30000);
		const signal = this.ctrl.signal ? AbortSignal.any([this.ctrl.signal, timeout]) : timeout;
		const result = await exchange(
			request,
			clientId,
			{
				grant_type: "authorization_code",
				code,
				code_verifier: (await this.#pkce).verifier,
				redirect_uri: redirectUri,
			},
			signal,
		);
		const identity = await validateIdentity(result.idToken, clientId, this.#nonce, request, signal);
		if (this.#registration && identity.accountId !== this.#registration.subject)
			throw invalid("ChatGPT account changed. Run /logout openai-siwc before switching accounts.");
		// A dynamic registration is scoped to one workspace.
		return { ...result.credentials, ...identity, orgId: clientId };
	}
}

export async function loginSiwc(ctrl: OAuthController, dir = getAgentDir()): Promise<OAuthCredentials> {
	// Reauthorize the same workspace. Switching accounts requires an explicit logout.
	return new SiwcFlow(ctrl, await installationId(dir, ctrl.signal)).login();
}

export async function refreshSiwc(
	stored: OAuthCredentials,
	signal?: AbortSignal,
	request: FetchImpl = fetch,
): Promise<OAuthCredentials> {
	if (!stored.siwcClientId || !stored.refresh) throw invalid("Sign in with ChatGPT again to renew access");
	const timeout = AbortSignal.timeout(15000);
	const result = await exchange(
		request,
		stored.siwcClientId,
		{
			grant_type: "refresh_token",
			refresh_token: stored.refresh,
		},
		signal ? AbortSignal.any([signal, timeout]) : timeout,
		stored.scope,
	);
	return { ...stored, ...result.credentials };
}
