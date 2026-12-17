/** Read the local Codex account for usage displays only. Never use this
 * snapshot to route SIWC traffic, authorize overage, or trigger automatic resets. */
import * as os from "node:os";
import * as path from "node:path";
import type { UsageLimit, UsageReport, UsageResetCredit } from "@oh-my-pi/pi-ai";
import { pickSoonestExpiringCredit } from "@oh-my-pi/pi-ai/usage/openai-codex-reset";
import { percentUsageAmount, usageStatus } from "@oh-my-pi/pi-ai/usage/shared";
import { $which, isRecord, sanitizeText, VERSION, WhichCachePolicy } from "@oh-my-pi/pi-utils";
import { readJsonl } from "@oh-my-pi/pi-utils/stream";
import { t } from "../i18n";
import type {
	AuthStorage,
	OAuthAccountSummary,
	ResetCreditAccountStatus,
	ResetCreditRedeemOutcome,
	ResetCreditTarget,
} from "./auth-storage";

export const SIWC_PROVIDER = "openai-siwc";
const LIMITS = "account/rateLimits/read";
const CONSUME = "account/rateLimitResetCredit/consume";
type Method = "account/read" | typeof LIMITS | typeof CONSUME;
type Call = (method: Method, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Run = <T>(signal: AbortSignal | undefined, task: (call: Call) => Promise<T>) => Promise<T>;

class CodexUnavailable extends Error {}

/** Only accept the installed desktop package, never a relative path or another publisher. */
export function windowsCodexCliPath(location: string): string | undefined {
	const root = location.trim();
	if (!/^[a-z]:\\/i.test(root) || /[\r\n]/.test(root)) return undefined;
	if (!/^OpenAI\.Codex_[\d.]+_(?:x64|arm64|x86)__2p2nqsd0c76g0$/i.test(path.win32.basename(root))) return undefined;
	return path.win32.join(root, "app", "resources", "codex.exe");
}

// Desktop adds its private CLI directory to its own children’s PATH only.
// Resolve the current user's registered package on demand so updates can change its path.
async function findCodex(cwd: string, env: Record<string, string>, signal: AbortSignal): Promise<string | undefined> {
	const cli = $which("codex", { cwd, requireAbsolutePaths: true, cache: WhichCachePolicy.Fresh });
	if (cli || process.platform !== "win32") return cli ?? undefined;
	const shell = path.join(env.SYSTEMROOT || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
	const query = [
		"$ErrorActionPreference = 'Stop'",
		"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
		"Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | Select-Object -First 1 -ExpandProperty InstallLocation",
	].join("; ");
	const probe = Bun.spawn([path.join(shell, "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", query], {
		cwd,
		env: { ...env, PSModulePath: path.join(shell, "Modules") },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		windowsHide: true,
		signal,
	});
	const [code, stdout] = await Promise.all([probe.exited, new Response(probe.stdout).text()]);
	signal.throwIfAborted();
	if (code !== 0)
		throw new CodexUnavailable(t("Could not query the Codex desktop installation. Check your Codex CLI path."));
	const bundled = windowsCodexCliPath(stdout);
	return bundled && (await Bun.file(bundled).exists()) ? bundled : undefined;
}

// Codex owns its login. Never forward the SIWC bearer, OMP settings, project
// directory, or an API key to the subprocess. Only one RPC is outstanding.
const runCodex: Run = async (signal, task) => {
	const cwd = os.homedir();
	const timeout = AbortSignal.timeout(15_000);
	const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
	stop.throwIfAborted();
	const env: Record<string, string> = {};
	for (const name of [
		"PATH",
		"HOME",
		"USERPROFILE",
		"SYSTEMROOT",
		"APPDATA",
		"LOCALAPPDATA",
		"TEMP",
		"TMP",
		"TMPDIR",
		"CODEX_HOME",
		"HTTPS_PROXY",
		"HTTP_PROXY",
		"NO_PROXY",
		"SSL_CERT_FILE",
		"SSL_CERT_DIR",
		"LANG",
	]) {
		const value = process.env[name];
		if (value) env[name] = value;
	}
	const exe = await findCodex(cwd, env, stop);
	if (!exe) throw new CodexUnavailable(t("Codex CLI not found. Check your installation and PATH."));
	const child = Bun.spawn([exe, "app-server", "--listen", "stdio://"], {
		cwd,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		windowsHide: true,
		signal: stop,
	});
	let sequence = 0;
	const replies = readJsonl<unknown>(child.stdout, stop);
	const send = async (method: string, params?: Record<string, unknown>, id?: number) => {
		stop.throwIfAborted();
		child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
		await child.stdin.flush();
	};
	const request = async (method: Method | "initialize", params?: Record<string, unknown>) => {
		const id = ++sequence;
		await send(method, params, id);
		for (;;) {
			const { value, done } = await replies.next();
			if (done) throw new Error("Codex disconnected");
			if (!isRecord(value) || value.id !== id || value.method !== undefined) continue;
			if (value.error || !isRecord(value.result)) throw new Error("Codex request failed");
			return value.result;
		}
	};
	try {
		await request("initialize", { clientInfo: { name: "oh_my_pi", title: "Oh My Pi", version: VERSION } });
		await send("initialized");
		return await task(request);
	} finally {
		child.stdin.end();
		child.kill();
		await child.exited;
		await replies.return(undefined);
	}
};

function timestamp(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	const ms = value < 1e12 ? value * 1000 : value;
	return ms <= 8.64e15 ? ms : undefined;
}

// Empty limit lists mean "unlimited" on the dashboard. Absence of a Codex
// window instead means we cannot assess the subscription.
function unavailableWindow(): UsageLimit {
	return {
		id: SIWC_PROVIDER + ":unavailable",
		scope: { provider: SIWC_PROVIDER },
		label: t("Local Codex usage unavailable"),
		status: "unknown",
		amount: { unit: "unknown" },
	};
}

function windows(data: Record<string, unknown>): UsageLimit[] {
	const limits: UsageLimit[] = [];
	if (!isRecord(data.rateLimits)) throw new Error("Missing Codex limits");
	for (const key of ["primary", "secondary"]) {
		const w = data.rateLimits[key];
		if (!isRecord(w) || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) continue;
		const minutes = w.windowDurationMins;
		const duration =
			typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : undefined;
		const id =
			duration === undefined
				? key
				: duration % 1440 === 0
					? duration / 1440 + "d"
					: duration % 60 === 0
						? duration / 60 + "h"
						: duration + "m";
		const amount = percentUsageAmount(w.usedPercent);
		const status = usageStatus(amount.usedFraction);
		limits.push({
			id: SIWC_PROVIDER + ":" + key,
			label: "Codex " + id,
			scope: { provider: SIWC_PROVIDER, windowId: id },
			window: {
				id,
				label: id,
				durationMs: duration ? duration * 60_000 : undefined,
				resetsAt: timestamp(w.resetsAt),
			},
			amount,
			status: status === "exhausted" && data.ordinaryUsageAllowed === true ? "warning" : status,
		});
	}
	if (!limits.length) limits.push(unavailableWindow());
	const credits = data.rateLimits.credits;
	if (isRecord(credits) && credits.unlimited !== true) {
		const balance =
			typeof credits.balance === "string" && credits.balance.trim() ? Number(credits.balance) : credits.balance;
		if (typeof balance === "number" && Number.isFinite(balance) && balance >= 0) {
			limits.push({
				id: SIWC_PROVIDER + ":credits",
				label: t("Codex extra credits"),
				scope: { provider: SIWC_PROVIDER, windowId: "credits" },
				amount: { unit: "credits", remaining: balance },
			});
		}
	}
	return limits;
}

function savedResets(raw: unknown) {
	if (
		!isRecord(raw) ||
		typeof raw.availableCount !== "number" ||
		!Number.isSafeInteger(raw.availableCount) ||
		raw.availableCount < 0
	)
		return undefined;
	const credits: UsageResetCredit[] = [];
	const now = Date.now();
	for (const item of Array.isArray(raw.credits) ? raw.credits : []) {
		if (
			!isRecord(item) ||
			typeof item.id !== "string" ||
			!item.id.trim() ||
			item.status !== "available" ||
			item.resetType !== "codexRateLimits"
		)
			continue;
		const expiry = timestamp(item.expiresAt);
		if (item.expiresAt != null && (!expiry || expiry <= now)) continue;
		const grant = timestamp(item.grantedAt);
		credits.push({
			id: item.id,
			status: "available",
			usable: true,
			expiresAt: expiry ? new Date(expiry).toISOString() : undefined,
			grantedAt: grant ? new Date(grant).toISOString() : undefined,
		});
	}
	const redeemableCount = Math.min(raw.availableCount, credits.length);
	const nextCreditId = redeemableCount ? pickSoonestExpiringCredit(credits)?.id : undefined;
	return { availableCount: raw.availableCount, credits, redeemableCount, nextCreditId };
}

interface Snapshot {
	report: UsageReport;
	status: ResetCreditAccountStatus;
}

export function siwcAccount(storage: AuthStorage, sessionId?: string) {
	const accounts = storage.oauth?.accounts?.(SIWC_PROVIDER, sessionId);
	return accounts?.length === 1 ? accounts[0] : undefined;
}

async function snapshot(call: Call, account: OAuthAccountSummary): Promise<Snapshot> {
	const identity = await call("account/read", { refreshToken: false });
	const local = identity.account;
	if (!isRecord(local) || local.type !== "chatgpt")
		throw new CodexUnavailable(t("Sign in to Codex CLI with ChatGPT to see Codex usage."));
	if (
		!account.email?.trim() ||
		typeof local.email !== "string" ||
		local.email.trim().toLowerCase() !== account.email.trim().toLowerCase()
	) {
		throw new CodexUnavailable(t("The local Codex and SIWC email addresses must match."));
	}
	const workspace = isRecord(identity.workspaceRouting) ? identity.workspaceRouting.chatgptAccountId : undefined;
	const data = await call(LIMITS, {});
	if (typeof workspace !== "string" || !workspace.trim() || data.accountId !== workspace) {
		throw new CodexUnavailable(t("Could not verify the active Codex workspace. Check your Codex login."));
	}
	const orgName =
		typeof local.workspaceName === "string" && local.workspaceName.trim()
			? sanitizeText(local.workspaceName.replace(/[\r\n\t]/g, " "))
			: undefined;
	const resetCredits = savedResets(data.rateLimitResetCredits);
	const report: UsageReport = {
		provider: SIWC_PROVIDER,
		fetchedAt: Date.now(),
		limits: windows(data),
		resetCredits,
		notes: [t("Local Codex account only. Check SIWC app limits at https://chatgpt.com/settings/usage")],
		metadata: {
			source: "codex-app-server",
			email: account.email,
			accountId: account.accountId,
			orgName: orgName ?? t("Local Codex"),
			orgId: account.orgId,
			credentialId: account.credentialId,
			subscriptionPlan: typeof local.planType === "string" ? local.planType : undefined,
		},
	};
	return {
		report,
		status: {
			provider: SIWC_PROVIDER,
			credentialId: account.credentialId,
			active: account.active,
			email: account.email,
			accountId: workspace,
			orgName,
			...(resetCredits ?? {
				availableCount: 0,
				credits: [],
				error: t("Codex did not return saved reset information."),
			}),
		},
	};
}

export async function readCodexAppUsage(
	storage: AuthStorage,
	signal?: AbortSignal,
	sessionId?: string,
	run: Run = runCodex,
): Promise<Snapshot | undefined> {
	const account = siwcAccount(storage, sessionId);
	if (!account) return undefined;
	try {
		return await run(signal, call => snapshot(call, account));
	} catch (error) {
		signal?.throwIfAborted();
		const message =
			error instanceof CodexUnavailable
				? error.message
				: t("Local Codex usage unavailable. Check Codex CLI and its ChatGPT login.");
		return {
			report: {
				provider: SIWC_PROVIDER,
				fetchedAt: Date.now(),
				limits: [unavailableWindow()],
				notes: [message, "https://chatgpt.com/settings/usage"],
				metadata: {
					source: "codex-app-server",
					email: account.email,
					orgId: account.orgId,
					orgName: t("Local Codex"),
				},
			},
			status: {
				provider: SIWC_PROVIDER,
				credentialId: account.credentialId,
				active: account.active,
				email: account.email,
				availableCount: 0,
				credits: [],
				error: message,
			},
		};
	}
}

// Caller holds the same account fence as legacy Codex. Never redeem by
// position or let the server substitute another credit after a UI refresh.
export async function redeemCodexAppReset(
	storage: AuthStorage,
	target: ResetCreditTarget,
	signal?: AbortSignal,
	run: Run = runCodex,
): Promise<ResetCreditRedeemOutcome> {
	const account = siwcAccount(storage);
	const { creditId, provider } = target;
	const refused = (code: string): ResetCreditRedeemOutcome => ({ ok: false, provider, code, creditId });
	if (
		provider !== SIWC_PROVIDER ||
		!account ||
		account.credentialId !== target.credentialId ||
		account.email !== target.email ||
		!target.accountId ||
		!creditId
	)
		return refused("offer_changed");
	let submitted = false;
	try {
		return await run(signal, async call => {
			const { status } = await snapshot(call, account);
			if (status.accountId !== target.accountId || status.nextCreditId !== creditId) return refused("offer_changed");
			signal?.throwIfAborted();
			submitted = true;
			const result = await call(CONSUME, { creditId, idempotencyKey: crypto.randomUUID() });
			switch (result.outcome) {
				case "reset":
				case "alreadyRedeemed":
					// Refresh the official account view without retrying a confirmed spend.
					await call(LIMITS, {}).catch(() => undefined);
					return result.outcome === "reset"
						? { ok: true, provider, code: "reset", creditId }
						: refused("already_redeemed");
				case "nothingToReset":
					return refused("nothing_to_reset");
				case "noCredit":
					return refused("no_credit");
				default:
					return refused("reset_unconfirmed");
			}
		});
	} catch {
		return refused(submitted ? "reset_unconfirmed" : "credit_list_failed");
	}
}
