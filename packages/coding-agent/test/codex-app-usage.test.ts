import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { setLocale } from "../src/i18n";
import { renderUsageReports } from "../src/modes/controllers/command-controller";
import { usageDashboardView } from "../src/modes/controllers/selector-views";
import { UsageDashboard } from "../src/ui/overlays/panels/usage-dashboard";
import { UsageDashboardModel, buildProviderCards } from "../src/ui/overlays/panels/usage-dashboard-model";
import { ResetUsageSelector } from "../src/ui/overlays/pickers/reset-usage-selector";
import { initTheme } from "../src/ui/theme/service";
import { mountLayer } from "./helpers/layer-terminal";
import { AuthStorage } from "../src/session/auth-storage";
import {
	readCodexAppUsage,
	redeemCodexAppReset,
	SIWC_PROVIDER,
	windowsCodexCliPath,
} from "../src/session/codex-app-usage";
import { resetAccountLockKey } from "../src/session/codex-auto-reset";
import { resolveResetUsageTarget, toResetUsageAccount } from "../src/slash-commands/helpers/reset-usage";

test("Windows Store discovery follows the installed version and rejects unrelated package paths", () => {
	const root = "D:\\WindowsApps\\OpenAI.Codex_26.1212.5555.0_arm64__2p2nqsd0c76g0";
	expect(windowsCodexCliPath(root + "\r\n")).toBe(root + "\\app\\resources\\codex.exe");
	expect(windowsCodexCliPath(root.slice(3))).toBeUndefined();
	expect(windowsCodexCliPath(root.replace("2p2nqsd0c76g0", "anotherpublisher"))).toBeUndefined();
	expect(windowsCodexCliPath(root + "\r\n" + root)).toBeUndefined();
});

const email = "local@example.test";
const workspace = "codex-personal";
const read = "account/rateLimits/read";
const spend = "account/rateLimitResetCredit/consume";
const until = () => Math.trunc(Date.now() / 1000) + 3600;
function fixture() {
	const identity = {
		account: { type: "chatgpt", email, planType: "pro", workspaceName: "Personal" },
		workspaceRouting: { chatgptAccountId: workspace },
	};
	const window = { usedPercent: 35, windowDurationMins: 10080, resetsAt: until() };
	const credit = { id: "soon", status: "available", resetType: "codexRateLimits", expiresAt: until() };
	const data = {
		accountId: workspace,
		rateLimits: { primary: window, secondary: null, credits: { balance: "17.25", unlimited: false } },
		rateLimitResetCredits: {
			availableCount: 2,
			credits: [{ ...credit, id: "later", expiresAt: until() + 9999 }, credit],
		},
	};
	const requests: string[] = [];
	const params: Record<string, unknown>[] = [];
	const respond = async (method: string, args?: Record<string, unknown>) => {
		requests.push(method);
		params.push(args ?? {});
		if (method === "account/read") return identity;
		if (method === read) return data;
		if (method === spend) return { outcome: "reset" };
		throw new Error("unexpected method");
	};
	return { identity, window, credit, data, requests, params, respond };
}

describe("on-demand local Codex usage for SIWC", () => {
	let auth: AuthStorage;
	beforeEach(async () => {
		auth = await AuthStorage.create(":memory:");
		await auth.credentials.set(SIWC_PROVIDER, {
			type: "oauth",
			access: "never-forward",
			refresh: "refresh",
			expires: Date.now() + 60000,
			email,
			accountId: "pairwise",
			orgId: "app",
			siwcClientId: "app",
			scope: "chatgpt.tokens.use.direct",
		});
	});
	afterEach(() => auth.close());
	async function load(f: {
		respond: (method: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
	}) {
		const result = await readCodexAppUsage(auth, undefined, undefined, (_, task) => task(f.respond));
		if (!result) throw new Error("missing SIWC");
		return result;
	}
	test("reports the actual single weekly window, credit balance and earliest eligible card without credentials", async () => {
		const f = fixture();
		const { report, status } = await load(f);
		expect(f.requests).toEqual(["account/read", read]);
		expect(JSON.stringify(f.params)).not.toContain("never-forward");
		expect(report.limits).toMatchObject([
			{ window: { id: "7d", resetsAt: f.window.resetsAt * 1000 }, amount: { remaining: 65 } },
			{ amount: { unit: "credits", remaining: 17.25 } },
		]);
		expect(status.nextCreditId).toBe("soon");
		const row = toResetUsageAccount(status);
		const resolved = resolveResetUsageTarget([row], "siwc/" + status.credentialId, "/usage reset");
		expect(resolved).toMatchObject({ account: { target: { creditId: "soon", accountId: workspace } } });
		expect(resetAccountLockKey(row.target)).toBe(
			resetAccountLockKey({ provider: "openai-codex", accountId: workspace }),
		);
	});
	test("skips the local executable without SIWC", async () => {
		const other = await AuthStorage.create(":memory:");
		try {
			expect(
				await readCodexAppUsage(other, undefined, undefined, () => {
					throw new Error("unexpected spawn");
				}),
			).toBeUndefined();
		} finally {
			other.close();
		}
	});
	test("rejects a different email before fetching limits", async () => {
		const f = fixture();
		f.identity.account.email = "other@example.test";
		const result = await load(f);
		expect(buildProviderCards([result.report], Date.now())[0]).toMatchObject({
			unlimited: false,
			idle: false,
			windows: [{ status: "unknown" }],
		});
		expect(result.status.error).toBeDefined();
		expect(f.requests).toEqual(["account/read"]);
	});
	test("Chinese dashboard identifies the quota source and the picker requires a second confirmation", async () => {
		initTheme();
		setLocale("zh-CN");
		try {
			const { report, status } = await load(fixture());
			const model = new UsageDashboardModel({
				reports: [report],
				terminalRows: () => 40,
				renderDetail: (width, data) => renderUsageReports(data.reports, currentTheme(), Date.now(), width),
				loadActivity: async push => push([]),
				onClose: () => {},
			});
			await model.loaded;
			const dashboard = mountLayer(() =>
				usageDashboardView(false, UsageDashboard({ model }), key => model.key(key.id)),
			);
			try {
				expect(dashboard.text()).toContain("Codex 7d");
				expect(dashboard.text()).toContain("65%");
				dashboard.press("enter");
				expect(dashboard.text()).toContain("https://chatgpt.com/settings/usage");
			} finally {
				model.close();
				dashboard.dispose();
			}
			const confirmed: string[] = [];
			const picker = mountLayer(() =>
				ResetUsageSelector({
					accounts: [toResetUsageAccount(status)],
					onCancel: () => {},
					onSelect: row => confirmed.push(row.target.creditId ?? ""),
				}),
			);
			try {
				expect(picker.text()).toContain("本机 Codex");
				picker.press("enter");
				expect(confirmed).toEqual([]);
				picker.press("escape", "enter");
				expect(confirmed).toEqual([]);
				picker.press("enter");
				expect(confirmed).toEqual(["soon"]);
			} finally {
				picker.dispose();
			}
		} finally {
			setLocale(null);
		}
	});

	test("does not guess a card when details are expired or missing", async () => {
		const f = fixture();
		f.credit.expiresAt = 1;
		f.data.rateLimitResetCredits.credits.shift();
		const result = await load(f);
		expect(result.status).toMatchObject({ availableCount: 2, redeemableCount: 0 });
		expect(result.status.nextCreditId).toBeUndefined();
	});
	test.each(["workspace", "card", "identity", "routing"])("does not spend after a change of %s", async change => {
		const f = fixture();
		const { target } = toResetUsageAccount((await load(f)).status);
		if (change === "workspace") f.data.accountId = f.identity.workspaceRouting.chatgptAccountId = "new";
		if (change === "card") f.credit.id = "new";
		if (change === "identity") f.identity.account.email = "new@example.test";
		if (change === "routing") f.data.accountId = "other";
		const result = await redeemCodexAppReset(auth, target, undefined, (_, task) => task(f.respond));
		expect(result.ok).toBe(false);
		expect(f.requests).not.toContain(spend);
	});
	test("binds a manual redemption to the selected id, then refreshes limits", async () => {
		const f = fixture();
		const { target } = toResetUsageAccount((await load(f)).status);
		const result = await redeemCodexAppReset(auth, target, undefined, (_, task) => task(f.respond));
		expect(result).toMatchObject({ ok: true, code: "reset" });
		expect(f.requests.slice(2)).toEqual(["account/read", read, spend, read]);
		expect(f.params[4]).toMatchObject({ creditId: "soon", idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/) });
	});
	test("reports ambiguous transport failure without a retry", async () => {
		const f = fixture();
		const { target } = toResetUsageAccount((await load(f)).status);
		const result = await redeemCodexAppReset(auth, target, undefined, (_, task) =>
			task(async (method, args) => {
				const reply = await f.respond(method, args);
				if (method === spend) throw new Error("disconnected");
				return reply;
			}),
		);
		expect(result).toMatchObject({ ok: false, code: "reset_unconfirmed" });
		expect(f.requests.filter(method => method === spend)).toHaveLength(1);
	});
});
