import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	applyStealthPatches,
	applyViewport,
	closeLaunchedBrowser,
	type LaunchHeadlessResult,
	launchHeadlessBrowser,
	type StealthState,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Server } from "bun";
import type { Page } from "puppeteer-core";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

/** What a worker reports back about its navigator. */
type WorkerReport = { ua: string; brands: string; cores: number; language: string; languages: string };

// What an anti-bot script compares between a page and its workers.
const REPORT = `const report = () => ({
	ua: navigator.userAgent,
	brands: navigator.userAgentData.brands.map(b => b.brand + " " + b.version).join(","),
	cores: navigator.hardwareConcurrency,
	language: navigator.language,
	languages: navigator.languages.join(","),
});`;

let server: Server<undefined> | undefined;
let launched: LaunchHeadlessResult | undefined;
let page: Page | undefined;
const stealth: StealthState = { browserSession: null, override: null };

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const js = { headers: { "content-type": "text/javascript" } };
			switch (new URL(request.url).pathname) {
				case "/dedicated.js":
				case "/workers/dedicated.js":
					return new Response(`${REPORT} postMessage(report());`, js);
				case "/workers/nested.js":
					return new Response(
						`const nested = new Worker("dedicated.js");
						nested.onmessage = e => { nested.terminate(); postMessage(e.data); };
						nested.onerror = e => { throw new Error(e.message); };`,
						js,
					);
				case "/worker-url.js":
					return new Response("postMessage(self.location.href);", js);
				case "/shared.js":
					return new Response(`${REPORT} onconnect = e => e.ports[0].postMessage(report());`, js);
				case "/service.js":
					return new Response(`${REPORT} onmessage = e => e.source.postMessage(report());`, js);
				default:
					return new Response("<!doctype html><title>stealth</title>", {
						headers: { "content-type": "text/html", "content-security-policy": "worker-src 'self'" },
					});
			}
		},
	});
	launched = await launchHeadlessBrowser({ headless: true });
	page = await launched.browser.newPage();
	await page.evaluateOnNewDocument("globalThis.nativeWorkerConstructors = { Worker, SharedWorker };");
	await applyStealthPatches(launched.browser, page, stealth);
	await applyViewport(page);
	await page.goto(server.url.href);
}, 60_000);

afterAll(async () => {
	if (launched) await closeLaunchedBrowser(launched);
	server?.stop(true);
});

/** Runs an async function body in the page's main world, where page scripts and any patch live. */
async function inMainWorld(body: string): Promise<unknown> {
	if (!page) throw new Error("page not ready");
	return await page.evaluate(`//!world=main
(async () => {
${body}
})()`);
}

describe.skipIf(!CHROMIUM_AVAILABLE)("managed headless Chromium fingerprint", () => {
	it("reports the page's user agent, brands, cores and languages from every kind of worker", async () => {
		const constructors = await inMainWorld(`
			return {
				worker: Worker === globalThis.nativeWorkerConstructors.Worker,
				shared: SharedWorker === globalThis.nativeWorkerConstructors.SharedWorker,
			};
		`);
		expect(constructors).toEqual({ worker: true, shared: true });
		const pageReport = await inMainWorld(`${REPORT} return report();`);
		expect(pageReport).toMatchObject({
			ua: expect.not.stringContaining("HeadlessChrome"),
			language: "en-US",
			languages: "en-US,en",
		});
		const reports = await inMainWorld(`
			const fromDedicated = url => {
				const { promise, resolve, reject } = Promise.withResolvers();
				const worker = new Worker(url);
				worker.onmessage = e => { worker.terminate(); resolve(e.data); };
				worker.onerror = e => { worker.terminate(); reject(new Error(e.message)); };
				return promise;
			};
			const dedicated = await fromDedicated("/dedicated.js");
			const nested = await fromDedicated("/workers/nested.js");
			const scriptUrl = await fromDedicated("/worker-url.js");
			const sharedResult = Promise.withResolvers();
			const sharedWorker = new SharedWorker("/shared.js");
			sharedWorker.port.onmessage = e => { sharedWorker.port.close(); sharedResult.resolve(e.data); };
			sharedWorker.onerror = e => { sharedWorker.port.close(); sharedResult.reject(new Error(e.message)); };
			const shared = await sharedResult.promise;
			const registration = await navigator.serviceWorker.register("/service.js");
			await navigator.serviceWorker.ready;
			const serviceResult = Promise.withResolvers();
			navigator.serviceWorker.onmessage = e => serviceResult.resolve(e.data);
			registration.active.postMessage("report");
			const service = await serviceResult.promise;
			await registration.unregister();
			return { dedicated, nested, shared, service, scriptUrl, expectedScriptUrl: new URL("/worker-url.js", location.href).href };
		`);
		const reported = reports as Record<"dedicated" | "nested" | "shared" | "service", WorkerReport> & {
			scriptUrl: string;
			expectedScriptUrl: string;
		};
		// A dedicated worker is a target of its page, so it inherits the whole identity. Client hints on
		// shared and service workers come from the browser, not the per-target override: those two are
		// held to what every target can share.
		expect(reported.dedicated).toEqual(pageReport as WorkerReport);
		expect(reported.nested).toEqual(pageReport as WorkerReport);
		expect(reported.scriptUrl).toBe(reported.expectedScriptUrl);
		const shared = ({ ua, cores, language, languages }: WorkerReport) => ({ ua, cores, language, languages });
		expect({ shared: shared(reported.shared), service: shared(reported.service) }).toEqual({
			shared: shared(pageReport as WorkerReport),
			service: shared(pageReport as WorkerReport),
		});
	}, 30_000);

	it("sits in a window taller than its viewport on a screen that holds the window", async () => {
		const geometry = await inMainWorld(`
			return {
				windowHoldsViewport: outerWidth >= innerWidth && outerHeight > innerHeight,
				screenHoldsWindow: screen.width >= outerWidth && screen.availHeight >= outerHeight,
			};
		`);
		expect(geometry).toEqual({ windowHoldsViewport: true, screenHoldsWindow: true });
	});

	it("patches no native unless the real WebGL renderer would give the browser away", async () => {
		// A pristine realm prints a Proxy-wrapped or replaced function without its native name.
		const sources = await inMainWorld(`
			const frame = document.body.appendChild(document.createElement("iframe"));
			const pristine = frame.contentWindow.Function.prototype.toString;
			const gl = document.createElement("canvas").getContext("webgl");
			const sources = {
				toString: pristine.call(Function.prototype.toString),
				screenWidth: pristine.call(Object.getOwnPropertyDescriptor(Screen.prototype, "width").get),
				getParameter: gl ? pristine.call(gl.getParameter) : "function getParameter() { [native code] }",
			};
			frame.remove();
			return sources;
		`);
		expect(sources).toMatchObject({ screenWidth: "function get width() { [native code] }" });
		// No patch needed means no bootstrap at all: the mask that hides patched natives never
		// installs, so `Function.prototype.toString` itself stays the pristine native.
		if (stealth.stealthScripts?.length === 0) {
			expect(sources).toEqual({
				toString: "function toString() { [native code] }",
				screenWidth: "function get width() { [native code] }",
				getParameter: "function getParameter() { [native code] }",
			});
		}
	});
});
