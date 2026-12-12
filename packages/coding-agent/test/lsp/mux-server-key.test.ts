import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type LspServerParams, muxServerKey } from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";

const base: LspServerParams = {
	command: "typescript-language-server",
	args: ["--stdio"],
	cwd: "/workspace/project",
};

describe("muxServerKey", () => {
	it("reuses the same workspace identity across equivalent path spellings", () => {
		const cwd = process.cwd();
		const key = muxServerKey({ ...base, cwd });
		expect(muxServerKey({ ...base, cwd: `${cwd}${path.sep}.` })).toBe(key);
		if (process.platform === "win32") {
			expect(muxServerKey({ ...base, cwd: cwd.replaceAll("\\", "/") })).toBe(key);
			expect(muxServerKey({ ...base, cwd: cwd.toUpperCase() })).toBe(key);
		}
	});

	it.each<[string, Partial<LspServerParams>, Partial<LspServerParams>]>([
		["equal-by-value args", {}, { args: [...base.args] }],
		["env key order", { env: { A: "1", B: "2" } }, { env: { B: "2", A: "1" } }],
		["an absent env and an empty one", {}, { env: {} }],
		[
			"initialization option key order at every depth",
			{ initializationOptions: { a: 1, nested: { x: 1, y: 2 } } },
			{ initializationOptions: { nested: { y: 2, x: 1 }, a: 1 } },
		],
		["absent initialization options and the empty options the client sends", {}, { initializationOptions: {} }],
	])("ignores %s", (_label, a, b) => {
		expect(muxServerKey({ ...base, ...a })).toBe(muxServerKey({ ...base, ...b }));
	});

	// The registry reuses an idle server purely by key: a server started differently is a different process.
	it.each<[string, Partial<LspServerParams>, Partial<LspServerParams>]>([
		["command", {}, { command: "rust-analyzer" }],
		["cwd", {}, { cwd: "/workspace/other" }],
		["args only", {}, { args: ["--stdio", "--log-level", "4"] }],
		["split and joined arguments", { args: ["--log-level", "4"] }, { args: ["--log-level 4"] }],
		["env only", {}, { env: { NODE_OPTIONS: "--max-old-space-size=8192" } }],
	])("separates servers by %s", (_label, a, b) => {
		expect(muxServerKey({ ...base, ...a })).not.toBe(muxServerKey({ ...base, ...b }));
	});

	it("does not expose environment values in the externally visible key", () => {
		const secret = "secret-language-server-token";
		expect(muxServerKey({ ...base, env: { LANGUAGE_SERVER_TOKEN: secret } })).not.toContain(secret);
	});
});
