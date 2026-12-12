import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import type { ScreenshotResult } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { browserHarness, browserSession, resultText, browserValue, htmlUrl } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";

import { acquireBrowser, holdBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	captureScreenshotBuffer,
	decodePng,
	type ScreenshotOptions,
	whileDrawing,
} from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import type { RgbaPixels } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { Page } from "puppeteer-core";
import { CdpFrame } from "puppeteer-core/lib/puppeteer/cdp/Frame.js";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

async function withScreenshotPage(run: (page: Page, frame: CdpFrame) => Promise<void>): Promise<void> {
	const handle = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in handle)) throw new Error("Expected a Puppeteer browser");
	holdBrowser(handle);
	try {
		const page = await handle.browser.newPage();
		try {
			const frame = page.mainFrame();
			if (!(frame instanceof CdpFrame)) throw new Error("Expected a CDP frame");
			await run(page, frame);
		} finally {
			await page.close();
		}
	} finally {
		await releaseBrowser(handle, { kill: true });
	}
}

function pixelAt(image: RgbaPixels, x: number, y: number): number[] {
	const offset = (y * image.width + x) * 4;
	return [...image.pixels.subarray(offset, offset + 4)];
}

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser screenshot parity", () => {
	test("captures viewport, offscreen selector, and full page without animation or visibility callbacks", async () => {
		await withScreenshotPage(async (page, frame) => {
			await page.setViewport({ width: 400, height: 300, deviceScaleFactor: 1 });
			await page.setContent(`<!doctype html><style>
body { margin: 0; width: 800px; height: 1800px; background: white; }
#target { position: absolute; left: 520px; top: 1150px; width: 180px; height: 420px; background: #1473e6; }
#marker { position: absolute; right: 0; bottom: 0; width: 20px; height: 20px; background: #e62929; }
</style><div id="target"><div id="marker"></div></div>`);
			// Model a background relay tab in both worlds, including Puppeteer's
			// visibility-observer path used by ElementHandle.screenshot().
			for (const realm of [frame.mainRealm(), frame.isolatedRealm()]) {
				await realm.evaluate(`{
					globalThis.requestAnimationFrame = () => 1;
					globalThis.IntersectionObserver = class {
						observe() {}
						unobserve() {}
						disconnect() {}
						takeRecords() { return []; }
					};
				}`);
			}
			const capture = (options: ScreenshotOptions) => {
				const signal = AbortSignal.timeout(5_000);
				return whileDrawing(page, signal, () =>
					captureScreenshotBuffer(page, options, signal, selector => page.$(selector)),
				);
			};
			const viewport = await decodePng(await capture({}));
			expect([viewport.width, viewport.height]).toEqual([400, 300]);
			expect(pixelAt(viewport, 100, 100)).toEqual([255, 255, 255, 255]);

			const selected = await decodePng(await capture({ selector: "#target" }));
			expect([selected.width, selected.height]).toEqual([180, 420]);
			expect(pixelAt(selected, 0, 0)).toEqual([20, 115, 230, 255]);
			expect(pixelAt(selected, 179, 399)).toEqual([20, 115, 230, 255]);
			expect(pixelAt(selected, 179, 419)).toEqual([230, 41, 41, 255]);
			const scroll = (await page.evaluate("({ x: scrollX, y: scrollY })")) as { x: number; y: number };
			expect(scroll.x).toBeGreaterThan(0);
			expect(scroll.y).toBeGreaterThan(0);

			const fullPage = await decodePng(await capture({ fullPage: true }));
			expect([fullPage.width, fullPage.height]).toEqual([800, 1800]);
			expect(pixelAt(fullPage, 520, 1150)).toEqual([20, 115, 230, 255]);
			expect(pixelAt(fullPage, 699, 1569)).toEqual([230, 41, 41, 255]);
		});
	}, 30_000);

	test("aborts a selector capture while page-side scrolling is paused", async () => {
		await withScreenshotPage(async (page, frame) => {
			await page.setContent('<div id="target" style="width:80px;height:40px;background:blue"></div>');
			for (const realm of [frame.mainRealm(), frame.isolatedRealm()]) {
				await realm.evaluate("document.querySelector('#target').scrollIntoView = () => { debugger; }");
			}
			const client = await page.createCDPSession();
			const paused = Promise.withResolvers<void>();
			client.once("Debugger.paused", () => paused.resolve());
			await client.send("Debugger.enable");
			const controller = new AbortController();
			const reason = new Error("Screenshot cancelled");
			const capture = captureScreenshotBuffer(page, { selector: "#target" }, controller.signal, selector =>
				page.$(selector),
			).then(
				buffer => ({ buffer }),
				error => ({ error }),
			);
			try {
				await untilAborted(AbortSignal.timeout(5_000), () => paused.promise);
				controller.abort(reason);
				expect(await untilAborted(AbortSignal.timeout(1_000), () => capture)).toEqual({
					error: expect.objectContaining({ name: "AbortError", cause: reason }),
				});
			} finally {
				controller.abort();
				await client.send("Debugger.resume").catch(() => undefined);
				await capture;
				await client.detach();
			}
		});
	}, 15_000);

	test("propagates selector scrolling and invisible-element failures", async () => {
		await withScreenshotPage(async (page, frame) => {
			await page.setContent('<div id="target" style="width:80px;height:40px"></div>');
			for (const realm of [frame.mainRealm(), frame.isolatedRealm()]) {
				await realm.evaluate(
					"document.querySelector('#target').scrollIntoView = () => { throw new Error('Scrolling blocked by page'); }",
				);
			}
			await expect(
				captureScreenshotBuffer(page, { selector: "#target" }, AbortSignal.timeout(5_000), selector =>
					page.$(selector),
				),
			).rejects.toThrow("Scrolling blocked by page");
			for (const realm of [frame.mainRealm(), frame.isolatedRealm()]) {
				await realm.evaluate(`{
					const target = document.querySelector('#target');
					delete target.scrollIntoView;
					target.style.display = 'none';
				}`);
			}
			await expect(
				captureScreenshotBuffer(page, { selector: "#target" }, AbortSignal.timeout(5_000), selector =>
					page.$(selector),
				),
			).rejects.toMatchObject({ name: "Error" });
		});
	}, 15_000);

	test("annotates observed ids, detects pixel changes, writes JPEG screenshots, and prints PDF", async () => {
		const { invoke, tab: forTab } = browserHarness();
		const name = `screenshot-plus-${crypto.randomUUID()}`;
		const tab = forTab(name);
		const html = `<!doctype html><html><head><style>
body { margin: 0; width: 800px; height: 600px; background: white; }
button { margin: 80px; width: 180px; height: 60px; }
#change { position: absolute; left: 350px; top: 250px; width: 200px; height: 160px; background: #1473e6; }
</style></head><body>
<button onclick="document.title='clicked'">Submit</button><div id="change"></div>
</body></html>`;
		await tab.open(htmlUrl(html), { width: 800, height: 600 });
		try {
			const observed = browserValue<{ elements: Array<{ id: number; role: string; name?: string }> }>(
				await tab.call("observe"),
			);
			const button = observed.elements.find(element => element.role === "button" && element.name === "Submit");
			if (!button) throw new Error("Submit button was not observed");

			// Regression: puppeteer returns a Uint8Array; encoding it with
			// `toString("base64")` produced decimal text that decoded to garbage
			// (0x0 dimensions, "image decoder failed", corrupt file on disk).
			const plain = await tab.call("screenshot");
			const [plainInfo] = screenshots(plain);
			if (!plainInfo) throw new Error("Expected one screenshot result");
			const plainBytes = await Bun.file(plainInfo.dest).bytes();
			const plainMeta = await new Bun.Image(plainBytes).metadata();
			expect([plainMeta.width, plainMeta.height]).toEqual([plainInfo.width, plainInfo.height]);
			expect(plainBytes.byteLength).toBe(plainInfo.bytes);
			const shown = plain.content.find(block => block.type === "image");
			if (shown?.type !== "image") throw new Error("The screenshot did not show an image");
			const shownMeta = await new Bun.Image(Buffer.from(shown.data, "base64")).metadata();
			expect([shownMeta.width, shownMeta.height]).toEqual([plainInfo.width, plainInfo.height]);

			const annotated = await tab.call("screenshot", { annotate: true });
			const legendText = resultText(annotated);
			expect(legendText).toContain(`[${button.id}] button "Submit"`);
			await invoke({
				action: "call",
				name,
				chain: [
					{ method: "id", args: [button.id] },
					{ method: "click", args: [] },
				],
			});
			expect(browserValue<string>(await tab.call("title"))).toBe("clicked");

			type ChangeResult = { path?: string; changed: boolean; revision: number; pixelChangeRatio: number };
			const first = browserValue<ChangeResult>(await tab.call("screenshot", { ifChanged: true, silent: true }));
			const staticCapture = browserValue<ChangeResult>(
				await tab.call("screenshot", { ifChanged: true, silent: true }),
			);
			expect(first).toMatchObject({ changed: true, revision: 1 });
			expect(staticCapture).toEqual({ changed: false, revision: 1, pixelChangeRatio: 0 });
			const baselinePath = browserValue<string>(await tab.call("screenshot", { format: "png", silent: true }));

			await tab.call("evaluate", "document.querySelector('#change').style.background = '#e62929'");
			const changed = browserValue<ChangeResult>(await tab.call("screenshot", { ifChanged: true, silent: true }));
			expect(changed.changed).toBe(true);
			expect(changed.revision).toBe(2);
			expect(changed.pixelChangeRatio).toBeGreaterThan(0);
			const diff = browserValue<{ pixelChangeRatio: number; changed: boolean; diffPath: string }>(
				await tab.call("diffScreenshot", baselinePath),
			);
			expect(diff.changed).toBe(true);
			expect(diff.pixelChangeRatio).toBeGreaterThan(0);
			expect((await fs.readFile(diff.diffPath)).subarray(0, 8)).toEqual(
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			);

			await invoke({
				action: "call",
				name,
				chain: [
					{
						method: "evaluate",
						args: [
							"document.body.insertAdjacentHTML('beforeend', '<i style=position:absolute;left:1px;top:1px>!</i>')",
						],
					},
				],
			});
			const suppressed = browserValue<ChangeResult>(await tab.call("screenshot", { threshold: 0.1, silent: true }));
			expect(suppressed.changed).toBe(false);
			expect(suppressed.pixelChangeRatio).toBeGreaterThan(0);
			expect(suppressed.pixelChangeRatio).toBeLessThan(0.1);

			const jpegPath = browserValue<string>(
				await tab.call("screenshot", { format: "jpeg", quality: 75, silent: true }),
			);
			expect(jpegPath.endsWith(".jpg")).toBe(true);
			const jpeg = await fs.readFile(jpegPath);
			expect([...jpeg.subarray(0, 2)]).toEqual([0xff, 0xd8]);

			const pdfPath = browserValue<string>(await tab.call("pdf", { printBackground: true }));
			const pdf = await fs.readFile(pdfPath);
			expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
		} finally {
			await tab.close();
		}
	}, 30_000);

	/** A page whose 40px button at (`left`, `top`) titles the document "hit"; a click anywhere else titles it "miss x,y". */
	function targetPage(left: number, top: number): string {
		const html = `<!doctype html><html><head><style>
body { margin: 0; }
#target { position: absolute; left: ${left}px; top: ${top}px; width: 40px; height: 40px; }
</style></head><body>
<button id="target" onclick="event.stopPropagation(); document.title = 'hit'">Go</button>
<script>document.addEventListener("click", event => { document.title = "miss " + event.clientX + "," + event.clientY; });</script>
</body></html>`;
		return htmlUrl(html);
	}

	function screenshots(shot: { details?: unknown }): ScreenshotResult[] {
		return shot.details && typeof shot.details === "object" && "screenshots" in shot.details
			? (shot.details.screenshots as ScreenshotResult[])
			: [];
	}

	function shownSize(shot: { details?: unknown }): [number, number] {
		const [image] = screenshots(shot);
		return [image?.width ?? 0, image?.height ?? 0];
	}

	/** Run `body` with opens going to headless Chromium: backend overrides would send them to a relay or cmux surface. */
	async function withoutBackendOverrides(body: () => Promise<void>): Promise<void> {
		const savedEnv = { ...process.env };
		for (const key of ["PI_BROWSER_RELAY", "PI_BROWSER_CMUX", "PI_BROWSER_TERN"]) delete process.env[key];
		try {
			await body();
		} finally {
			Object.assign(process.env, savedEnv);
		}
	}

	function coordinateTest(
		viewport: { width: number; height: number; scale: number },
		center: readonly [number, number],
		size: readonly [number, number],
		model?: Model,
		extra?: (fixture: {
			click: (coords: readonly number[], options?: { css: boolean }) => Promise<void>;
			call: (method: string, ...args: unknown[]) => Promise<unknown>;
			position: number[];
		}) => Promise<void>,
	) {
		return withoutBackendOverrides(async () => {
			const { tab: forTab } = browserHarness(browserSession({}, { getActiveModel: () => model }));
			const tab = forTab(`screenshot-click-${crypto.randomUUID()}`);
			try {
				await tab.open(targetPage(center[0] - 20, center[1] - 20), viewport);
				const shot = await tab.call("screenshot");
				expect(shownSize(shot)).toEqual([...size]);
				const position = [
					Math.round((center[0] * size[0]) / viewport.width),
					Math.round((center[1] * size[1]) / viewport.height),
				];
				const click = async (coords: readonly number[], options?: { css: boolean }) => {
					await tab.call("clickAt", ...coords, ...(options ? [options] : []));
					expect(browserValue(await tab.call("title"))).toBe("hit");
				};
				await click(position);
				await extra?.({ click, call: tab.call, position });
			} finally {
				await tab.close();
			}
		});
	}

	// Scale 0 keeps the browser's own device scale (1 in headless Chromium).
	test.each([1.25, 0])(
		"at device scale %p the screenshot uses CSS pixels",
		scale => coordinateTest({ width: 1200, height: 700, scale }, [720, 520], [1200, 700]),
		30_000,
	);

	test("sizes the screenshot to Claude's image patch budget before reporting a position", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-6");
		await coordinateTest({ width: 1440, height: 900, scale: 1 }, [1400, 860], [1389, 868], model);
	}, 30_000);

	test("a 1920x1080 screenshot passes through an Eval cell at full size, with no second resize", async () => {
		await withoutBackendOverrides(async () => {
			const session = browserSession(
				{},
				{
					getSessionSpawns: () => null,
					getEvalSessionId: () => "browser-screenshot-eval",
					getEvalPreludes: () => [prelude],
				},
			);
			const prelude = createBrowserPrelude(session);
			const name = `screenshot-eval-${crypto.randomUUID()}`;
			// Eval shrinks any other cell image past 1568px and says so in a note of its own.
			const result = await new EvalTool(session).execute("browser-screenshot-eval", {
				language: "js",
				timeout: 30,
				code: `const tab = await browser.open({ name: ${JSON.stringify(name)}, url: ${JSON.stringify(targetPage(700, 500))}, viewport: { width: 1920, height: 1080, scale: 1 } });
await tab.screenshot();
await tab.close();`,
			});
			const images = result.content.filter(block => block.type === "image");
			expect(images).toHaveLength(1);
			const [image] = images;
			if (image?.type !== "image") throw new Error("The cell showed no screenshot");
			const shown = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
			expect([shown.width, shown.height]).toEqual([1920, 1080]);
		});
	}, 30_000);

	test(
		"keeps scaled and explicit CSS clicks distinct and rejects stale image coordinates",
		() =>
			coordinateTest(
				{ width: 2500, height: 1500, scale: 1 },
				[1720, 1120],
				[2000, 1200],
				undefined,
				async ({ click, call, position }) => {
					await call("evaluate", "document.title = ''");
					await click([1720, 1120], { css: true });
					await call("emulate", { viewport: { width: 1000, height: 600 } });
					const failure: unknown = await call("clickAt", ...position).catch(error => error);
					if (!(failure instanceof Error)) throw new Error("clickAt accepted coordinates from a stale screenshot");
					expect(failure.message).toContain("new screenshot");
				},
			),
		60_000,
	);
});
