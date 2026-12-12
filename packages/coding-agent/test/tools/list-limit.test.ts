import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { GlobTool } from "../../src/tools/glob";

const manyItems = Array.from({ length: 6000 }, (_, i) => `item-${i}`);

describe("glob limit plumbing", () => {
	function createSession(cwd: string): ToolSession {
		return {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
	}

	function createTool(
		session: ToolSession,
		glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]>,
	): GlobTool {
		return new GlobTool(session, {
			operations: {
				exists: async () => true,
				stat: async () => ({ isFile: () => false, isDirectory: () => true }),
				glob,
			},
		});
	}

	function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
		return result.content
			.filter(c => c.type === "text")
			.map(c => c.text ?? "")
			.join("\n");
	}

	it("accepts limit=5000 without clamping it to 200", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "glob-limit-"));
		try {
			let requestedLimit: number | undefined;
			const files = Array.from({ length: 300 }, (_, i) => `file-${i}.txt`);
			const tool = createTool(createSession(tmpDir), async (_pattern, _cwd, options) => {
				requestedLimit = options.limit;
				return files;
			});

			const result = await tool.execute("glob-large-limit", { path: tmpDir, limit: 5000 });

			expect(requestedLimit).toBe(5000);
			expect(result.details?.fileCount).toBe(300);
			expect(result.details?.resultLimitReached).toBeUndefined();
			expect(resultText(result)).toContain("file-299.txt");
		} finally {
			await removeWithRetries(tmpDir);
		}
	});

	it("truncates at the hard cap without offering an unusable larger limit", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "glob-hint-"));
		try {
			const files = Array.from({ length: 6000 }, (_, i) => `file-${i}.txt`);
			const tool = createTool(createSession(tmpDir), async () => files);

			const result = await tool.execute("glob-capped-hint", { path: tmpDir, limit: 5000 });

			expect(result.details?.fileCount).toBe(5000);
			expect(result.details?.resultLimitReached).toBe(5000);
			expect(result.details?.meta?.limits?.resultLimit).toEqual({ reached: 5000 });
		} finally {
			await removeWithRetries(tmpDir);
		}
	});
});
