import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Markit } from "@oh-my-pi/pi-coding-agent/markit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as pdfRead from "@oh-my-pi/pi-coding-agent/tools/read-pdf";
import * as markit from "@oh-my-pi/pi-coding-agent/utils/markit";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, Snowflake, setAgentDir } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "../helpers/ucodingagen7";

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}

function makeSession(testDir: string): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	const artifactsDir = sessionFile.slice(0, -6);
	let nextArtifactId = 0;
	return toolSession(testDir, {
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => {
			const id = String(nextArtifactId++);
			return { id, path: path.join(artifactsDir, `${id}.log`) };
		},
	});
}

describe("read PDF with a line-range selector", () => {
	let testDir: string;
	let pdfPath: string;
	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `read-pdf-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		pdfPath = path.join(testDir, "doc.pdf");
		fs.writeFileSync(pdfPath, "%PDF-stub");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		removeSyncWithRetries(testDir);
	});

	it.each([
		["120-122", [120, 121, 122], [1, 5]],
		["50-52,160-162", [50, 51, 52, 160, 161, 162], [1, 100]],
	] as const)("slices converted markdown at :%s instead of returning its head", async (range, expected, outside) => {
		const converted = Array.from({ length: 162 }, (_, i) => `pdf line ${i + 1}`).join("\n");
		vi.spyOn(markit, "convertFileWithMarkit").mockResolvedValue({ ok: true, content: converted });
		const read = new ReadTool(makeSession(testDir));
		const result = await read.execute("pdf-lines", { path: `${pdfPath}:${range}` });
		const shown = Array.from(resultText(result).matchAll(/pdf line (\d+)/g), match => Number(match[1]));
		for (const line of expected) expect(shown).toContain(line);
		for (const line of outside) expect(shown).not.toContain(line);
	});

	it("routes former PDF image-member spelling to the requested page image", async () => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			"base64",
		);
		const dest = path.join(testDir, "page.png");
		await Bun.write(dest, png);
		const render = vi
			.spyOn(pdfRead, "renderPdfPageScreenshot")
			.mockResolvedValue({ dest, mimeType: "image/png", bytes: png.length, width: 1, height: 1 });
		const tool = new ReadTool(makeSession(testDir));
		for (const [selector, page] of [
			["", 1],
			["p2-img0.png", 2],
		] as const) {
			const result = await tool.execute("page", { path: `${pdfPath}:${selector}` });
			const image = result.content.find(block => block.type === "image");
			expect(image).toBeDefined();
			const metadata = await new Bun.Image(Buffer.from(image!.data, "base64")).metadata();
			expect(metadata.width).toBeGreaterThan(0);
			expect(metadata.height).toBeGreaterThan(0);
			expect(result.details?.resolvedPath).toBe(pdfPath);
			expect(render.mock.calls.at(-1)?.slice(1, 3)).toEqual([pdfPath, page]);
		}
		expect(tool.approval({ path: `${pdfPath}:p1-img0.png` })).toBe("exec");
	});
	it.skipIf(process.platform === "win32")("prefers a literal colon filename over a PDF page selector", async () => {
		await Bun.write(`${pdfPath}:`, "literal colon path wins\n");
		const result = await new ReadTool(makeSession(testDir)).execute("literal", { path: `${pdfPath}:` });
		expect(resultText(result)).toContain("literal colon path wins");
		expect(result.content.some(block => block.type === "image")).toBe(false);
	});

	it("reuses cached converted markdown across full and selector reads of an unchanged PDF", async () => {
		const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
		const originalOmpProfile = process.env.OMP_PROFILE;
		const originalPiProfile = process.env.PI_PROFILE;
		setAgentDir(path.join(testDir, "agent"));
		try {
			const convert = vi
				.spyOn(Markit.prototype, "convert")
				.mockResolvedValue({ markdown: "pdf line 1\npdf line 2\npdf line 3\n" });

			const tool = new ReadTool(makeSession(testDir));

			const full = await tool.execute("full", { path: pdfPath });
			const fullText = resultText(full);
			expect(fullText).toContain("pdf line 1");
			expect(fullText).toContain("pdf line 3");

			const selector = await tool.execute("selector", { path: `${pdfPath}:2-3` });
			const selectorText = resultText(selector);
			expect(selectorText).toContain("pdf line 2");
			expect(selectorText).toContain("pdf line 3");

			expect(convert).toHaveBeenCalledTimes(1);
		} finally {
			restoreEnv("PI_CODING_AGENT_DIR", originalPiCodingAgentDir);
			restoreEnv("OMP_PROFILE", originalOmpProfile);
			restoreEnv("PI_PROFILE", originalPiProfile);
			__resetDirsFromEnvForTests();
		}
	});
});
