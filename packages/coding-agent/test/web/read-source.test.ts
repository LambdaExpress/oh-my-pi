import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { readUrl } from "../../src/web/read";

const servers: Server<undefined>[] = [];
const article = `\uFEFF<!doctype html><html><head><title>Original article</title></head><body><article><h1>Original article</h1><p>${"Original content retained from the requested article. ".repeat(20)}</p></article></body></html>`;
const rejected = "<!doctype html><html><body>Rejected alternate HTML response</body></html>";
const markdown = `# Negotiated article\n\n${"Accepted Markdown representation owns its source bytes. ".repeat(20)}`;

afterEach(async () => {
	await Promise.all(servers.splice(0).map(server => server.stop(true)));
});

function serve(negotiated: string, contentType: string): string {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname !== "/article") return new Response("Missing probe", { status: 404 });
			const alternate = request.headers.get("accept")?.startsWith("text/markdown") === true;
			return new Response(alternate ? negotiated : article, {
				headers: {
					"content-type": alternate ? contentType : "text/html; charset=utf-8",
					"x-response-source": alternate ? "negotiated" : "original",
				},
			});
		},
	});
	servers.push(server);
	return `${server.url.origin}/article`;
}

describe("native web reader selected response", () => {
	test("keeps original headers and exact bytes when same-URL negotiation is rejected", async () => {
		const url = serve(rejected, "text/html; charset=utf-8");
		const result = await readUrl(url, { browser: false, remote: [] });
		expect(result.kind).toBe("page");
		expect(result.content).toContain("Original content retained from the requested article.");
		expect(result.url).toBe(url);
		expect(result.status).toBe(200);
		expect(result.responseHeaders.find(header => header.name.toLowerCase() === "x-response-source")?.value).toBe(
			"original",
		);
		expect(result.bytes).toEqual(Buffer.from(article));
	});

	test("uses the accepted same-URL Markdown response headers and bytes", async () => {
		const url = serve(markdown, "text/markdown; charset=utf-8");
		const result = await readUrl(url, { browser: false, remote: [] });
		expect(result.kind).toBe("page");
		expect(result.content).toContain("Accepted Markdown representation owns its source bytes.");
		expect(result.url).toBe(url);
		expect(result.responseHeaders.find(header => header.name.toLowerCase() === "x-response-source")?.value).toBe(
			"negotiated",
		);
		expect(result.bytes).toEqual(Buffer.from(markdown));
	});
});
