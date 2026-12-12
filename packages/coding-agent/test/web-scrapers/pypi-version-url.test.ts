import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { readUrl } from "../../src/web/read";

const API = "https://pypi.org/pypi/example-package";
const STATS = "https://pypistats.org/api/packages/example-package/recent";
const RELEASES: Record<string, string> = {
	[`${API}/json`]: "2.0.1",
	[`${API}/1.9.0/json`]: "1.9.0",
	[`${API}/1.0%2Blocal/json`]: "1.0+local",
};

async function readPackage(url: string, missingRelease?: string) {
	const requests: string[] = [];
	const unexpected: string[] = [];
	const fetchImpl: FetchImpl = async input => {
		const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		requests.push(target);
		if (target === STATS) return Response.json({ data: { last_week: 14 } });
		if (missingRelease && (target === `${API}/${missingRelease}/json` || target === url)) {
			return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
		}
		const version = RELEASES[target];
		if (version === undefined) {
			unexpected.push(target);
			throw new Error(`Unexpected PyPI fixture request: ${target}`);
		}
		return Response.json({
			info: {
				name: "example-package",
				version,
				summary: `Summary for ${version}`,
				description: `Documentation for ${version}`,
			},
		});
	};
	const result = await readUrl(url, { fetch: fetchImpl, browser: false, remote: [] });
	if (unexpected.length > 0) throw new Error(`Unexpected PyPI fixture requests: ${unexpected.join(", ")}`);
	return { result, requests };
}

describe("PyPI release-qualified URLs", () => {
	it("uses the requested release for the API and rendered package content", async () => {
		const { result, requests } = await readPackage("https://pypi.org/project/example-package/1.9.0/");

		expect(requests).toContain(`${API}/1.9.0/json`);
		expect(requests).not.toContain(`${API}/json`);
		expect(result.strategy).toBe("pypi");
		expect(result.content).toContain("example-package 1.9.0");
		expect(result.content).toContain("Summary for 1.9.0");
		expect(result.content).toContain("Documentation for 1.9.0");
		expect(result.content).not.toContain("2.0.1");
	});

	it("uses latest metadata only when the URL does not specify a release", async () => {
		const { result, requests } = await readPackage("https://www.pypi.org/project/example-package/");

		expect(requests).toContain(`${API}/json`);
		expect(result.strategy).toBe("pypi");
		expect(result.content).toContain("Documentation for 2.0.1");
	});

	it("preserves an encoded version as a single API path segment", async () => {
		const { result, requests } = await readPackage("https://pypi.org/project/example-package/1.0%2Blocal/");

		expect(requests).toContain(`${API}/1.0%2Blocal/json`);
		expect(result.strategy).toBe("pypi");
		expect(result.content).toContain("1.0+local");
		expect(result.content).toContain("Documentation for 1.0+local");
	});

	it("does not replace an unavailable requested release with latest", async () => {
		const { result, requests } = await readPackage("https://pypi.org/project/example-package/0.0.0/", "0.0.0");

		expect(result.kind).toBe("failed");
		expect(requests).toContain(`${API}/0.0.0/json`);
		expect(requests).not.toContain(`${API}/json`);
	});
});
