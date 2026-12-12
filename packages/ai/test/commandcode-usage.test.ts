import { describe, expect, it } from "bun:test";

import { type } from "@oh-my-pi/omptype";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import {
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageReport,
	type UsageStatus,
	usageReportSchema,
} from "@oh-my-pi/pi-ai/usage";
import { commandCodeRankingStrategy, commandCodeUsageProvider } from "@oh-my-pi/pi-ai/usage/commandcode";

type Route = { status?: number; body: unknown };
type SeenRequest = { url: string; headers?: Record<string, string> };

function makeCtx(routes: Record<string, Route>, seen: SeenRequest[] = []): UsageFetchContext {
	const fetch: FetchImpl = async (url, init) => {
		const key = String(url);
		seen.push({ url: key, headers: init?.headers as Record<string, string> | undefined });
		const route = routes[new URL(key).pathname];
		if (!route) return new Response("{}", { status: 404 });
		const body = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
		return new Response(body, { status: route.status ?? 200, headers: { "content-type": "application/json" } });
	};
	return { fetch };
}

const FIVE_HOUR_RESET = 1_800_000_000_000;
const WEEKLY_RESET = 1_800_500_000_000;

const WINDOWED_ROUTES: Record<string, Route> = {
	"/alpha/whoami": {
		body: {
			success: true,
			data: {
				user: { id: "user_1", userName: "ada", email: "ada@example.com" },
				org: { id: "org_1", login: "acme" },
			},
		},
	},
	"/alpha/billing/credits": {
		body: {
			credits: { monthlyCredits: 12.5, purchasedCredits: 3, freeCredits: 0.5, planId: "individual-pro-v1" },
			windowLimits: {
				fiveHour: { used: 4, cap: 10, resetAt: FIVE_HOUR_RESET },
				weekly: { used: 3, cap: 100, exceeded: true, resetAt: WEEKLY_RESET },
			},
		},
	},
};

function fetchUsage(
	routes = WINDOWED_ROUTES,
	{ seen, ...overrides }: Partial<UsageFetchParams> & { seen?: SeenRequest[] } = {},
) {
	return commandCodeUsageProvider.fetchUsage(
		{
			provider: "commandcode",
			credential: { type: "api_key", apiKey: "user_test" },
			...overrides,
		},
		makeCtx(routes, seen),
	);
}

function fetchFiveHour(fiveHour: { used: number; cap?: number; resetAt?: number }) {
	return fetchUsage({
		...WINDOWED_ROUTES,
		"/alpha/billing/credits": {
			body: { credits: { monthlyCredits: 1 }, windowLimits: { fiveHour } },
		},
	});
}

describe("command code usage provider", () => {
	it("maps a windowed plan to 5-hour, weekly, and balance limits", async () => {
		const seen: SeenRequest[] = [];
		const report = await fetchUsage(WINDOWED_ROUTES, { seen });

		expect(seen.map(request => request.url)).toEqual([
			"https://api.commandcode.ai/alpha/whoami",
			"https://api.commandcode.ai/alpha/billing/credits?orgId=org_1",
		]);
		for (const request of seen) {
			expect(request.headers?.Authorization).toBe("Bearer user_test");
			expect(request.headers?.Accept).toBe("application/json");
		}

		expect(report).not.toBeNull();
		expect(report!.limits.map(limit => limit.id)).toEqual([
			"commandcode:5h",
			"commandcode:7d",
			"commandcode:balance",
		]);

		const [fiveHour, weekly, balance] = report!.limits;
		expect(fiveHour).toMatchObject({
			label: "5-hour limit",
			scope: { provider: "commandcode", accountId: "user_1", orgId: "org_1", windowId: "5h", shared: true },
			window: { id: "5h", label: "5-hour", durationMs: 18_000_000, resetsAt: FIVE_HOUR_RESET },
			amount: { used: 4, limit: 10, usedFraction: 0.4, unit: "credits" },
			status: "ok",
		});
		expect(weekly).toMatchObject({
			label: "Weekly limit",
			scope: { orgId: "org_1", windowId: "7d" },
			window: { id: "7d", label: "Weekly", durationMs: 604_800_000, resetsAt: WEEKLY_RESET },
			amount: { used: 3, limit: 100, usedFraction: 0.03, unit: "credits" },
			status: "exhausted",
		});
		expect(balance).toMatchObject({
			label: "Credit balance",
			scope: { provider: "commandcode", accountId: "user_1", orgId: "org_1", windowId: "balance", shared: true },
			amount: { remaining: 16, unit: "credits" },
		});
		expect(balance!.window).toBeUndefined();
		expect(report!.metadata).toMatchObject({
			accountId: "user_1",
			email: "ada@example.com",
			orgId: "org_1",
			orgName: "acme",
			planType: "individual-pro-v1",
		});
	});

	it.each<[number, UsageStatus]>([
		[8.9, "ok"],
		[9, "warning"],
		[10, "exhausted"],
	])("grades %d credits out of 10 as %s when the API does not flag exceedance", async (used, expected) => {
		const report = await fetchFiveHour({ used, cap: 10 });
		expect(report!.limits[0]!.status).toBe(expected);
	});

	it("normalizes a seconds-precision reset timestamp to milliseconds", async () => {
		const report = await fetchFiveHour({ used: 1, cap: 10, resetAt: 1_790_000_000 });
		expect(report!.limits[0]!.window?.resetsAt).toBe(1_790_000_000_000);
	});

	it("emits a report the usage wire schema accepts when a window has no cap or reset time", async () => {
		const report = await fetchFiveHour({ used: 1 });
		expect(report!.limits.map(limit => limit.id)).toEqual(["commandcode:5h", "commandcode:balance"]);
		const validated = usageReportSchema(report);
		expect(validated instanceof type.errors ? validated.summary : "valid").toBe("valid");
	});

	it("reports only the balance for a pay-as-you-go account", async () => {
		const seen: SeenRequest[] = [];
		const report = await fetchUsage(
			{
				"/alpha/whoami": { body: { user: { id: "user_2" } } },
				"/alpha/billing/credits": { body: { credits: { purchasedCredits: 5 } } },
			},
			{ seen },
		);

		expect(seen[1]!.url).toBe("https://api.commandcode.ai/alpha/billing/credits");
		expect(report!.limits).toHaveLength(1);
		expect(report!.limits[0]).toMatchObject({
			id: "commandcode:balance",
			amount: { remaining: 5, unit: "credits" },
		});
		expect(report!.metadata).toMatchObject({ accountId: "user_2" });
		expect(report!.limits[0]!.scope).not.toHaveProperty("orgId");
	});

	it("throws on a revoked key so the cached report is purged", async () => {
		await expect(
			fetchUsage({
				"/alpha/whoami": { status: 401, body: { success: false, error: { code: "UNAUTHORIZED" } } },
			}),
		).rejects.toMatchObject({ status: 401 });
	});

	it.each<[string, Record<string, Route>]>([
		["unauthorized usage access", { "/alpha/billing/credits": { status: 403, body: { success: false } } }],
		["a transient upstream error", { "/alpha/billing/credits": { status: 500, body: "{}" } }],
		["missing credit balance", { "/alpha/billing/credits": { body: { credits: {} } } }],
	])("returns null after %s", async (_name, routes) => {
		expect(await fetchUsage({ ...WINDOWED_ROUTES, ...routes })).toBeNull();
	});

	it("purges a revoked bearer when the credits probe, not whoami, returns 401", async () => {
		await expect(
			fetchUsage({ ...WINDOWED_ROUTES, "/alpha/billing/credits": { status: 401, body: {} } }),
		).rejects.toMatchObject({ status: 401 });
	});

	it("keeps the credit report visible when user identity is missing", async () => {
		const report = await fetchUsage({ ...WINDOWED_ROUTES, "/alpha/whoami": { body: { user: {} } } });
		expect(report?.limits.find(limit => limit.id === "commandcode:balance")?.amount.remaining).toBe(16);
		expect(report?.limits[0]?.scope).not.toHaveProperty("accountId");
	});

	it("parses the direct OAuth capture, normalized bearer and rolling subscription fractions", async () => {
		const seen: SeenRequest[] = [];
		const report = await fetchUsage(
			{
				"/alpha/whoami": {
					body: { success: true, user: { name: "LambdaExpress", email: "owner@example.com" }, org: null },
				},
				"/alpha/billing/credits": {
					body: {
						credits: { monthlyCredits: 69.09, purchasedCredits: 0, freeCredits: 0 },
						windowLimits: {
							limited: true,
							fiveHour: { used: 0.79, cap: 14, exceeded: false, resetAt: 1789065302472 },
							weekly: { used: 0.79, cap: 35, exceeded: false, resetAt: 1789652102472 },
						},
					},
				},
			},
			{
				baseUrl: "https://api.commandcode.ai/provider/v1/",
				credential: { type: "oauth", accessToken: " user_test_token " },
				seen,
			},
		);
		expect(seen.map(request => request.url)).toEqual([
			"https://api.commandcode.ai/alpha/whoami",
			"https://api.commandcode.ai/alpha/billing/credits",
		]);
		expect(seen[1]?.headers?.Authorization).toBe("Bearer user_test_token");
		const [fiveHour, weekly, balance] = report!.limits;
		expect(fiveHour?.amount.usedFraction).toBeCloseTo(0.79 / 14, 10);
		expect(fiveHour?.amount.remainingFraction).toBeCloseTo(1 - 0.79 / 14, 10);
		expect(fiveHour?.window?.resetsAt).toBe(1789065302472);
		expect(weekly?.amount.usedFraction).toBeCloseTo(0.79 / 35, 10);
		expect(weekly?.window?.resetsAt).toBe(1789652102472);
		expect(balance?.amount.remaining).toBe(69.09);
		expect(fiveHour?.scope).not.toHaveProperty("accountId");
		expect(report?.metadata).toMatchObject({ email: "owner@example.com", user: "LambdaExpress" });
	});

	it.each([403, 500])("keeps credits and credential organization visible through whoami HTTP %s", async status => {
		const seen: SeenRequest[] = [];
		const report = await fetchUsage(
			{ ...WINDOWED_ROUTES, "/alpha/whoami": { status, body: {} } },
			{ credential: { type: "oauth", accessToken: "user_test", orgId: " org/team " }, seen },
		);
		expect(seen[1]?.url).toBe("https://api.commandcode.ai/alpha/billing/credits?orgId=org%2Fteam");
		expect(report?.limits[0]?.scope.orgId).toBe("org/team");
		expect(report?.limits[0]?.amount.usedFraction).toBe(0.4);
	});

	it.each([
		{ used: 0, cap: 0, exceeded: true },
		{ used: 1, cap: -10 },
		{ used: 1, cap: "10" },
		{ used: 1, cap: null },
		{ used: -1, cap: 10 },
		{ used: "1", cap: 10 },
		{ cap: 10 },
	])("drops an unmetered or malformed window without losing balance: %j", async fiveHour => {
		const report = await fetchUsage({
			...WINDOWED_ROUTES,
			"/alpha/billing/credits": { body: { credits: { monthlyCredits: 2 }, windowLimits: { fiveHour } } },
		});
		expect(report?.limits).toMatchObject([{ id: "commandcode:balance", amount: { remaining: 2 } }]);
		expect(report?.limits.some(limit => limit.window)).toBe(false);
	});

	it.each([{ windowLimits: null }, { windowLimits: [] }, { windowLimits: "invalid" }])(
		"rejects a malformed window container rather than losing cached quota: %j",
		async ({ windowLimits }) => {
			expect(
				await fetchUsage({
					...WINDOWED_ROUTES,
					"/alpha/billing/credits": { body: { credits: { monthlyCredits: 2 }, windowLimits } },
				}),
			).toBeNull();
		},
	);

	it("bounds utilization, retains raw spend and omits an invalid reset timestamp", async () => {
		const report = await fetchUsage({
			...WINDOWED_ROUTES,
			"/alpha/billing/credits": { body: { windowLimits: { fiveHour: { used: 15, cap: 10, resetAt: null } } } },
		});
		expect(report?.limits[0]?.amount).toMatchObject({ used: 15, limit: 10, usedFraction: 1, remainingFraction: 0 });
		expect(report?.limits[0]?.status).toBe("exhausted");
		expect(report?.limits[0]?.window).not.toHaveProperty("resetsAt");
		const validated = usageReportSchema(report);
		expect(validated instanceof type.errors ? validated.summary : "valid").toBe("valid");
	});

	it("does not invent subscription windows for an explicitly unmetered account", async () => {
		expect(
			(
				await fetchUsage({
					...WINDOWED_ROUTES,
					"/alpha/billing/credits": { body: { windowLimits: { limited: false } } },
				})
			)?.limits,
		).toEqual([]);
	});

	it("sends both probes to the configured origin instead of the canonical host", async () => {
		const seen: SeenRequest[] = [];
		await fetchUsage(WINDOWED_ROUTES, { baseUrl: "https://proxy.example/provider/v1", seen });
		expect(seen.map(request => request.url)).toEqual([
			"https://proxy.example/alpha/whoami",
			"https://proxy.example/alpha/billing/credits?orgId=org_1",
		]);
	});

	it.each<UsageFetchParams["credential"]>([{ type: "oauth" } as UsageFetchParams["credential"], { type: "api_key" }])(
		"skips both HTTP probes for a %j credential with no bearer key",
		async credential => {
			const seen: SeenRequest[] = [];
			expect(await fetchUsage(WINDOWED_ROUTES, { credential, seen })).toBeNull();
			expect(seen).toHaveLength(0);
		},
	);
});

describe("command code credential ranking", () => {
	it("picks the 5-hour and weekly limits by window id, not by position", () => {
		const limit = (windowId: string): UsageLimit => ({
			id: `commandcode:${windowId}`,
			label: windowId,
			scope: { provider: "commandcode", windowId },
			window: { id: windowId, label: windowId },
			amount: { unit: "credits" },
		});
		const report: UsageReport = {
			provider: "commandcode",
			fetchedAt: 0,
			limits: [limit("balance"), limit("7d"), limit("5h")],
		};
		const windows = commandCodeRankingStrategy.findWindowLimits(report);
		expect(windows.primary?.id).toBe("commandcode:5h");
		expect(windows.secondary?.id).toBe("commandcode:7d");
	});
});
