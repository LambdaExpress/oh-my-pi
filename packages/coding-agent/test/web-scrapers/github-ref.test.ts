import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { readUrl } from "../../src/web/read";

async function readGitHub(url: string, routes: Record<string, unknown>, missing: readonly string[] = []) {
	const requests: string[] = [];
	const unexpected: string[] = [];
	const fetchImpl: FetchImpl = async input => {
		const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		requests.push(target);
		if (missing.includes(target)) return new Response("not found", { status: 404 });
		if (!Object.hasOwn(routes, target)) {
			unexpected.push(target);
			throw new Error(`Unexpected GitHub fixture request: ${target}`);
		}
		const route = routes[target];
		return typeof route === "string" ? new Response(route) : Response.json(route);
	};
	const result = await readUrl(url, { fetch: fetchImpl, browser: false, remote: [] });
	if (unexpected.length > 0) throw new Error(`Unexpected GitHub fixture requests: ${unexpected.join(", ")}`);
	return { result, requests };
}

const API = "https://api.github.com/repos/owner/repository";
const RAW = "https://raw.githubusercontent.com/owner/repository";
const repo = { full_name: "owner/repository", default_branch: "main" };
const refs = [{ ref: "refs/heads/2022/full", object: { sha: "9fa89524cab15930c21a46fa4f6d28f5996c0e92" } }];

describe("GitHub slash-containing references", () => {
	it("reads the slash branch root and its README instead of inventing branch 2022", async () => {
		const { result, requests } = await readGitHub("https://github.com/owner/repository/tree/2022/full", {
			[API]: repo,
			[`${API}/git/matching-refs/heads/2022`]: refs,
			[`${API}/git/matching-refs/tags/2022`]: [],
			[`${API}/contents/?ref=2022%2Ffull`]: [
				{ name: "Assets", type: "dir", path: "Assets" },
				{ name: "README.md", type: "file", path: "README.md" },
			],
			[`${RAW}/2022%2Ffull/README.md`]: "# Full branch README",
		});
		expect(result.strategy).toBe("github-tree");
		expect(result.content).toContain("2022/full");
		expect(result.content).toContain("Assets");
		expect(result.content).toContain("Full branch README");
		expect(requests).toContain(`${API}/contents/?ref=2022%2Ffull`);
	});

	it("separates the directory from an authoritative slash branch", async () => {
		const { result, requests } = await readGitHub(
			"https://github.com/owner/repository/tree/2022/full/Assets/Scenes",
			{
				[API]: repo,
				[`${API}/git/matching-refs/heads/2022`]: refs,
				[`${API}/git/matching-refs/tags/2022`]: [],
				[`${API}/contents/Assets/Scenes?ref=2022%2Ffull`]: [
					{ name: "Scene.unity", type: "file", path: "Assets/Scenes/Scene.unity" },
				],
			},
		);
		expect(result.strategy).toBe("github-tree");
		expect(result.content).toContain("owner/repository/Assets/Scenes");
		expect(result.content).toContain("2022/full");
		expect(result.content).toContain("Scene.unity");
		expect(requests).toContain(`${API}/contents/Assets/Scenes?ref=2022%2Ffull`);
	});

	it("uses the same authoritative reference for blob reads and percent-encoded slashes", async () => {
		const { result, requests } = await readGitHub(
			"https://github.com/owner/repository/blob/2022%2Ffull/Assets/config.json",
			{
				[`${API}/git/matching-refs/heads/2022`]: refs,
				[`${API}/git/matching-refs/tags/2022`]: [],
				[`${RAW}/2022%2Ffull/Assets/config.json`]: '{"branch":"2022/full"}',
			},
		);
		expect(result.strategy).toBe("github-raw");
		expect(result.content).toBe('{"branch":"2022/full"}');
		expect(requests).toContain(`${RAW}/2022%2Ffull/Assets/config.json`);
	});

	it("does not claim a successful directory when the authoritative contents request fails", async () => {
		const url = "https://github.com/owner/repository/tree/2022/full/missing";
		const contents = `${API}/contents/missing?ref=2022%2Ffull`;
		const { result, requests } = await readGitHub(
			url,
			{
				[API]: repo,
				[`${API}/git/matching-refs/heads/2022`]: refs,
				[`${API}/git/matching-refs/tags/2022`]: [],
			},
			[contents, url],
		);
		expect(result.kind).toBe("failed");
		expect(requests).toContain(contents);
	});

	it("reports ambiguous repository refs instead of guessing a branch/path split", async () => {
		const { result, requests } = await readGitHub("https://github.com/owner/repository/tree/2022/full", {
			[`${API}/git/matching-refs/heads/2022`]: [{ ref: "refs/heads/2022" }],
			[`${API}/git/matching-refs/tags/2022`]: [{ ref: "refs/tags/2022/full" }],
		});
		expect(result.strategy).toBe("github-ref-ambiguous");
		expect(result.content).toContain("refs/heads/2022");
		expect(result.content).toContain("refs/tags/2022/full");
		expect(requests).toEqual([`${API}/git/matching-refs/heads/2022`, `${API}/git/matching-refs/tags/2022`]);
	});

	it("resolves a commit URL's tree without interpreting its file path as a branch", async () => {
		const sha = "9fa89524cab15930c21a46fa4f6d28f5996c0e92";
		const { result, requests } = await readGitHub("https://github.com/owner/repository/tree/9fa8952/Assets", {
			[API]: repo,
			[`${API}/git/matching-refs/heads/9fa8952`]: [],
			[`${API}/git/matching-refs/tags/9fa8952`]: [],
			[`${API}/commits/9fa8952`]: { sha },
			[`${API}/contents/Assets?ref=${sha}`]: [{ name: "Scene.unity", type: "file", path: "Assets/Scene.unity" }],
		});
		expect(result.strategy).toBe("github-tree");
		expect(result.content).toContain(sha);
		expect(result.content).toContain("Scene.unity");
		expect(requests).toContain(`${API}/commits/9fa8952`);
	});
});
