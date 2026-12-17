import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runPrelude } from "./run-prelude";

import { PythonKernel } from "../../../src/eval/py/kernel";
import type { EvalDisplayOutput } from "../../../src/eval/types";
import { resolveTestPythonPath } from "../../helpers/codingagen-18";

interface BridgeRequest {
	session: string;
	run: string;
	name: string;
	args: { path?: string } & Record<string, unknown>;
}

/** Runs `code` against a loopback tool bridge whose calls `respond` answers; returns output and bridge requests. */
async function withBridge(
	code: string,
	respond: (request: BridgeRequest) => unknown,
	env: Record<string, string> = {},
): Promise<{ output: string; requests: BridgeRequest[] }> {
	const requests: BridgeRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const body = (await request.json()) as BridgeRequest;
			requests.push(body);
			return Response.json({ ok: true, value: respond(body) });
		},
	});
	try {
		// No inherited local:// root (an Eval cell running these tests has one); tests that want one pass it.
		const output = await runPrelude(code, {
			PI_EVAL_LOCAL_ROOTS: "{}",
			...env,
			PI_TOOL_BRIDGE_URL: server.url.toString(),
			PI_TOOL_BRIDGE_TOKEN: "test-token",
			PI_TOOL_BRIDGE_SESSION: "test-session",
		});
		return { output, requests };
	} finally {
		server.stop(true);
	}
}

const optionalInt = { anyOf: [{ type: "integer" }, { type: "null" }], default: null };

describe("python prelude", () => {
	it("preserves unsafe integer identities in structured display without changing Python values", async () => {
		using dir = TempDir.createSync("@omp-py-display-");
		const kernel = await PythonKernel.start({ cwd: dir.absolute(), interpreter: resolveTestPythonPath() });
		const outputs: EvalDisplayOutput[] = [];
		let text = "";
		try {
			const result = await kernel.execute(
				[
					"file_id = 137193637465486999",
					"payload = {'fileID': file_id, 'negative': -file_id, 'nested': {'values': [(True, False, 0, 1.5, None)], 'safe': [2**53 - 1, -(2**53 - 1)], 'boundaries': [2**53, 2**53 + 1, -2**53, -(2**53 + 1)]}}",
					"nested = payload['nested']",
					"values = nested['values']",
					"flags = values[0]",
					"print('Exact Python integer:', file_id)",
					"display(payload)",
					"assert payload['nested'] is nested and nested['values'] is values and values[0] is flags",
					"assert type(payload['fileID']) is int and payload['fileID'] == file_id",
					"assert type(payload['negative']) is int and payload['negative'] == -file_id",
					"assert nested['safe'] == [2**53 - 1, -(2**53 - 1)]",
					"assert all(type(value) is int for value in nested['boundaries'])",
					"assert nested['boundaries'] == [2**53, 2**53 + 1, -2**53, -(2**53 + 1)]",
					"assert type(flags) is tuple and flags[0] is True and flags[1] is False",
				].join("\n"),
				{
					timeoutMs: 10_000,
					onChunk: chunk => {
						text += chunk;
					},
					onDisplay: output => {
						outputs.push(output);
					},
				},
			);

			expect(result.status).toBe("ok");
			expect(text).toBe(
				"Exact Python integer: 137193637465486999\n" +
					"{'fileID': 137193637465486999, 'negative': -137193637465486999, 'nested': {'values': [(True, False, 0, 1.5, None)], 'safe': [9007199254740991, -9007199254740991], 'boundaries': [9007199254740992, 9007199254740993, -9007199254740992, -9007199254740993]}}\n",
			);
			expect(outputs.flatMap(output => (output.type === "view" ? [output.view] : []))).toEqual([
				{
					kind: "json",
					value: {
						fileID: "137193637465486999",
						negative: "-137193637465486999",
						nested: {
							values: [[true, false, 0, 1.5, null]],
							safe: [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER],
							boundaries: ["9007199254740992", "9007199254740993", "-9007199254740992", "-9007199254740993"],
						},
					},
				},
			]);
		} finally {
			await kernel.shutdown();
		}
	});

	it.each([
		{ name: "LF", content: "alpha\n中文\n", local: false },
		{ name: "CRLF", content: "alpha\r\n中文\r\n", local: true },
		{ name: "混合换行", content: "alpha\n中文\r\nbeta\rgamma\n", local: true },
	])("逐字节保留 $name 文本并创建父目录", async ({ content, local }) => {
		using dir = TempDir.createSync("@omp-py-write-");
		const root = dir.join("local");
		const expectedPath = local ? dir.join("local", "nested", "contents.txt") : dir.join("nested", "contents.txt");
		const helperPath = local ? "local://nested/contents.txt" : expectedPath;
		await runPrelude(`write(${JSON.stringify(helperPath)}, ${JSON.stringify(content)})`, {
			PI_EVAL_LOCAL_ROOTS: JSON.stringify({ local: root }),
		});

		expect(Buffer.from(await Bun.file(expectedPath).arrayBuffer())).toEqual(Buffer.from(content, "utf8"));
	});

	it("writefile 将解析后的 LF 正文按 UTF-8 原样写入", async () => {
		using dir = TempDir.createSync("@omp-py-writefile-");
		const kernel = await PythonKernel.start({ cwd: dir.absolute(), interpreter: resolveTestPythonPath() });
		try {
			const result = await kernel.execute("%%writefile nested/contents.txt\nalpha\n中文", { timeoutMs: 10_000 });
			expect(result.status).toBe("ok");
			expect(Buffer.from(await Bun.file(dir.join("nested", "contents.txt")).arrayBuffer())).toEqual(
				Buffer.from("alpha\n中文", "utf8"),
			);
		} finally {
			await kernel.shutdown();
		}
	});

	it("infers eval tool schemas and replaces definitions by name", async () => {
		const result = await runPrelude(
			[
				"from typing import Annotated, Literal, Optional",
				"@tool",
				"def word_count(text: Annotated[str, 'Text to split'], sep: Literal[' ', ','] = ' ', limit: Optional[int] = None) -> dict:",
				'    """Count words in text."""',
				"    return {'count': len(text.split(sep))}",
				"first = __omp_tools__['word_count'].describe()",
				"@tool(name='word_count', description='Replacement')",
				"def replacement(text: str) -> dict:",
				"    return {'count': 1}",
				"print(json.dumps({'first': first, 'current': __omp_tools__['word_count'].describe(), 'defined': tool.defined()}, sort_keys=True))",
				"print(tool.undefine('word_count'), tool.defined())",
			].join("\n"),
			{},
		);
		const [json, undefined_] = result.trim().split("\n");
		const value = JSON.parse(json!);
		expect(value.first).toEqual({
			name: "word_count",
			description: "Count words in text.",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string", description: "Text to split" },
					sep: { enum: [" ", ","], default: " " },
					limit: optionalInt,
				},
				required: ["text"],
				additionalProperties: false,
			},
		});
		expect(value.current.description).toBe("Replacement");
		expect(value.defined).toEqual(["word_count"]);
		expect(undefined_).toBe("True []");
	});

	it("infers tool schemas on Pythons without types.UnionType", async () => {
		// Python 3.9 has no types.UnionType. Hide it from the prelude's own `types` name (typing itself still
		// needs it on 3.10+), so any interpreter runs this case.
		const result = await runPrelude(
			[
				"from types import SimpleNamespace",
				"types = SimpleNamespace(**{k: v for k, v in vars(types).items() if k != 'UnionType'})",
				"from typing import Optional",
				"@tool",
				"def lookup(name: str, limit: Optional[int] = None) -> dict:",
				"    return {}",
				"print(json.dumps(__omp_tools__['lookup'].describe()['parameters'], sort_keys=True))",
			].join("\n"),
			{},
		);
		expect(JSON.parse(result)).toEqual({
			type: "object",
			properties: { name: { type: "string" }, limit: optionalInt },
			required: ["name"],
			additionalProperties: false,
		});
	});

	it("raises when a delegated write reports a failed delivery", async () => {
		const failed = "Failed: Lemmas is not running.";
		const { output } = await withBridge(
			["try:", '    write("agent://Lemmas", "resume")', "except RuntimeError as exc:", "    print(exc)"].join("\n"),
			() => ({ text: failed, details: {}, hasError: true }),
		);
		expect(output).toBe(`write() to agent://Lemmas failed: ${failed}\n`);
	});

	it("appends line selectors to delegated URI paths", async () => {
		const { output, requests } = await withBridge(`print(await read("mcp://server/resource", 10, 5))`, () => ({
			text: "resource contents",
			details: { resolvedPath: "/tmp/resource.txt" },
		}));
		expect(output).toBe("resource contents\n");
		expect(requests).toEqual([
			{ session: "test-session", run: "run", name: "read", args: { path: "mcp://server/resource:raw:10-14" } },
		]);
	});

	it("reads a large spill local://<N>.log from the injected root without the read tool", async () => {
		// Over the 50 KB a bare `:raw` read inlines, with a line wider than any column cap and a trailing newline.
		const largeArtifact = [
			"head",
			"w".repeat(60_000),
			...Array.from({ length: 3000 }, (_, i) => `row ${i}`),
			"",
		].join("\n");
		using tmp = TempDir.createSync("omp-py-prelude-spill-");
		await Bun.write(tmp.join("local", "7.log"), largeArtifact);
		const out = tmp.join("out.txt");
		const { output, requests } = await withBridge(
			[
				`open(${JSON.stringify(out)}, "w", newline="").write(read("local://7.log"))`,
				`print(repr(read("local://7.log", offset=3, limit=2)))`,
			].join("\n"),
			() => ({ text: "from the read tool" }),
			{ PI_EVAL_LOCAL_ROOTS: JSON.stringify({ local: tmp.join("local") }) },
		);
		expect(await Bun.file(out).text()).toBe(largeArtifact);
		expect(output).toBe("'row 0\\nrow 1\\n'\n");
		expect(requests).toEqual([]);
	});

	it("bypasses discovered proxies for loopback bridge calls", async () => {
		let proxyRequests = 0;
		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				proxyRequests++;
				return new Response("proxy intercepted", { status: 502 });
			},
		});
		try {
			const proxyUrl = proxy.url.toString();
			// urllib also reads macOS SystemConfiguration; environment injection is the hermetic equivalent.
			const { output } = await withBridge(
				[
					"async def main():",
					"    results = []",
					'    for path in ["one.ts", "two.ts", "three.ts"]:',
					'        results.append(await tool.read({"path": path}))',
					"    print(results)",
					"await main()",
				].join("\n"),
				request => request.args.path,
				{
					HTTP_PROXY: proxyUrl,
					http_proxy: proxyUrl,
					ALL_PROXY: proxyUrl,
					all_proxy: proxyUrl,
					NO_PROXY: "",
					no_proxy: "",
				},
			);
			expect(output).toBe("['one.ts', 'two.ts', 'three.ts']\n");
			expect(proxyRequests).toBe(0);
		} finally {
			proxy.stop(true);
		}
	});

	it("reads a bridged tool result's fields as attributes and names the fields a missing one could be", async () => {
		const { output } = await withBridge(
			[
				"r = await tool.grep({'pattern': 'x'})",
				"print(r.text, r['text'], r.details['matchCount'], json.dumps(r, sort_keys=True))",
				"try:",
				"    r.hasErrors",
				"except AttributeError as e:",
				"    print(e)",
			].join("\n"),
			() => ({ text: "a.ts:1:x", details: { matchCount: 1 } }),
		);
		expect(output).toBe(
			[
				'a.ts:1:x a.ts:1:x 1 {"details": {"matchCount": 1}, "text": "a.ts:1:x"}',
				"tool result has no 'hasErrors'; it has: text, details",
				"",
			].join("\n"),
		);
	});

	it("runs functions.<name> as the same host tool call as tool.<name>", async () => {
		const { output, requests } = await withBridge(
			"print(await functions.read({'path': 'a.ts'}))",
			request => `read ${request.args.path}`,
		);
		expect(output).toBe("read a.ts\n");
		expect(requests).toEqual([{ session: "test-session", run: "run", name: "read", args: { path: "a.ts" } }]);
	});

	it("forwards an exact workpool model selector and preserves omission through the real Python bridge", async () => {
		const { output, requests } = await withBridge(
			'_ = workpool("scout", model="p/chosen:high")\n_ = workpool("scout")',
			() => ({ name: "chosen", agent: "scout", limit: 2 }),
		);
		expect(output).toBe("");
		expect(requests.map(request => request.args)).toEqual([
			{ op: "create", agent: "scout", model: "p/chosen:high" },
			{ op: "create", agent: "scout" },
		]);
		expect(requests.every(request => request.name === "__workpool__")).toBe(true);
	});
});
