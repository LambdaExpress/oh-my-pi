import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { CLAUDE_TRACE_DEBUG_CERT, CLAUDE_TRACE_DEBUG_KEY } from "@oh-my-pi/pi-coding-agent/cli/claude-trace-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { DownloadManager, responseFilename } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	removeUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { applyInsecure, resolveInitScriptSources } from "@oh-my-pi/pi-coding-agent/tools/browser/open-options";
import { acquireBrowser, holdBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { getTab, releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { Browser, Page } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { browserInvoker, browserValue, managedChromiumSession } from "../helpers/ucodingagen7";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];

async function tempDir(prefix = "omp-browser-download-test-"): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(directory);
	return directory;
}

function browserHost(settings: Record<string, unknown> = {}) {
	const session = managedChromiumSession(process.cwd(), {
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
	});
	const invoke = browserInvoker(session, "browser-open-options");
	const run = async (name: string, code: string) => browserValue(await invoke({ action: "run", name, code }));
	const call = async (name: string, method: string, ...args: unknown[]) =>
		browserValue(await invoke({ action: "call", name, chain: [{ method, args }] }));
	const open = async (parameters: Record<string, unknown>) => {
		const result = await invoke({ action: "open", ...parameters });
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};
	return { invoke, run, call, open };
}

async function expectBrowserError(request: Promise<unknown>, message: string): Promise<void> {
	// Await worker I/O normally: Bun's .rejects matcher can synchronously re-enter
	// the event loop and starve the worker result until the supervisor times out.
	let failure: unknown;
	try {
		await request;
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(Error);
	expect(failure).toMatchObject({ message: expect.stringContaining(message) });
}

function failOnce(method: "rename" | "copyFile" | "unlink", code: string) {
	spyOn(nodeFs.promises, method).mockImplementationOnce(async () => {
		throw Object.assign(new Error(code), { code });
	});
}

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("browser open options CDP helpers", () => {
	it("keeps the invalid-certificate override session alive until its owner releases it", async () => {
		const calls: Array<{ method: string; params: unknown }> = [];
		let detached = false;
		const page = {
			createCDPSession: async () => ({
				send: async (method: string, params: unknown) => {
					calls.push({ method, params });
				},
				detach: async () => {
					detached = true;
				},
			}),
		} as unknown as Page;

		const override = await applyInsecure(page);

		expect(calls).toEqual([{ method: "Security.setIgnoreCertificateErrors", params: { ignore: true } }]);
		expect(detached).toBe(false);
		await override.detach();
		expect(detached).toBe(true);
	});

	const platform = process.platform;
	afterEach(() => {
		mock.restore();
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
	});

	it("rejects insecure and a downloads folder on the relay before opening a tab", async () => {
		// No relay listens here, so an option refused only after connecting fails differently, and no test reaches a real one.
		const port = await findFreeCdpPort();
		const { invoke } = browserHost({ "browser.relayUrl": `http://127.0.0.1:${port}` });
		for (const option of [{ insecure: true }, { downloads: "relay-downloads" }]) {
			const name = `relay-option-${crypto.randomUUID()}`;
			const error = await rejectionOf(invoke({ action: "open", name, app: "relay", ...option }));
			expect(error).toBeInstanceOf(ToolError);
			expect(error).toMatchObject({
				message: expect.stringContaining(
					"downloads" in option ? "cannot point a tab's downloads at a folder" : "Security domain",
				),
			});
			expect(getTab(name)).toBeUndefined();
		}
	});

	it("loads existing init-script files and preserves inline source", async () => {
		const directory = await tempDir("omp-browser-init-test-");
		await Bun.write(path.join(directory, "init.js"), "globalThis.fromFile = true;");
		expect(await resolveInitScriptSources(["init.js", "globalThis.inline = true;"], directory)).toEqual([
			"globalThis.fromFile = true;",
			"globalThis.inline = true;",
		]);
	});

	async function fakeDownloads(
		send: (method: string, params: unknown) => Promise<unknown> = async () => undefined,
		perTab = true,
	) {
		const directory = await tempDir();
		const elsewhere = await tempDir();
		const listeners = new Map<string, (event: unknown) => void>();
		const connection = {
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: (event: string) => listeners.delete(event),
			send,
		};
		const endpoint = `ws://127.0.0.1/devtools/browser/${crypto.randomUUID()}`;
		const browser = { wsEndpoint: () => endpoint } as unknown as Browser;
		const pageEvents = new EventEmitter();
		const page = {
			frames: () => [{ _id: "frame" }],
			browserContext: () => ({}),
			on: pageEvents.on.bind(pageEvents),
			off: pageEvents.off.bind(pageEvents),
			createCDPSession: async () => ({ connection: () => connection, detach: async () => undefined }),
		} as unknown as Page;
		const downloads = new DownloadManager(browser, page, "tab", { perTab, relay: false, notice: () => true });
		const complete = async (
			guid: unknown,
			filePath: string | undefined,
			suggestedFilename: unknown = "../../report.txt",
		) => {
			await downloads.enable(directory);
			const waiting = downloads.wait();
			await downloads.arming;
			const started = { guid, url: "https://example.com/", suggestedFilename, frameId: "frame" };
			listeners.get("Browser.downloadWillBegin")!(started);
			listeners.get("Browser.downloadProgress")!({ guid, state: "completed", receivedBytes: 5, filePath });
			return (await waiting).path;
		};
		/** A file Chromium saved under a UUID download GUID. */
		const guidFile = async (content = "bytes") => {
			const guid = crypto.randomUUID();
			const saved = path.join(elsewhere, guid);
			await Bun.write(saved, content);
			return { guid, saved };
		};
		return { directory, elsewhere, downloads, complete, guidFile, report: path.join(directory, "report.txt") };
	}

	it("names a fetched file after its Content-Disposition, else its URL, as a plain file name", () => {
		expect(responseFilename(`attachment; filename*=UTF-8''hesap%20hareketleri.xls; filename="x.xls"`, "")).toBe(
			"hesap hareketleri.xls",
		);
		expect(responseFilename('inline; filename="ekstre \\"mart\\".pdf"', "")).toBe('ekstre "mart".pdf');
		expect(responseFilename("attachment; filename=../../etc/passwd", "")).toBe("passwd");
		expect(responseFilename(null, "https://bank.example/files/statement%201.pdf?id=3")).toBe("statement 1.pdf");
		expect(responseFilename("attachment", "https://bank.example/")).toBe("download");
	});

	it("moves only a file saved under its download GUID, under the last segment of the suggested name", async () => {
		const { elsewhere, complete, guidFile, report } = await fakeDownloads();
		const unrelated = path.join(elsewhere, "notes.txt");
		await Bun.write(unrelated, "notes");
		expect(await complete(crypto.randomUUID(), unrelated)).toBe(unrelated);
		expect(await Bun.file(unrelated).text()).toBe("notes");

		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it("leaves a non-UUID-named file and a UUID-named symlink in place", async () => {
		const { elsewhere, complete, report } = await fakeDownloads();
		const key = path.join(elsewhere, "id_ed25519");
		await Bun.write(key, "private key");
		expect(await complete("id_ed25519", key)).toBe(key);
		expect(await Bun.file(key).text()).toBe("private key");

		const guid = crypto.randomUUID();
		const link = path.join(elsewhere, guid);
		await fs.symlink(key, link);
		expect(await complete(guid, link)).toBe(link);
		expect(await fs.readlink(link)).toBe(key);
		expect(await Bun.file(report).exists()).toBe(false);
	});

	it("leaves a directory named by a UUID GUID in place and fails the wait, since no file was saved", async () => {
		const { elsewhere, complete, report } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const folder = path.join(elsewhere, guid);
		await Bun.write(path.join(folder, "notes.txt"), "notes");

		const error = await rejectionOf(complete(guid, folder));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(`no file is at ${folder} on this machine`);
		expect(await Bun.file(path.join(folder, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(report).exists()).toBe(false);
	});

	// The wait gives Chromium's rename into place about a second before it fails.
	it("fails the wait on a completed download whose file is not on this machine, as a remote browser's is", async () => {
		const { directory, elsewhere, downloads, complete } = await fakeDownloads(async () => undefined, false);
		const remote = path.join(elsewhere, "report.txt");
		const error = await rejectionOf(complete(crypto.randomUUID(), remote));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(`no file is at ${remote} on this machine`);
		expect(await rejectionOf(downloads.list())).toBeInstanceOf(ToolError);
		expect(await fs.readdir(directory)).toEqual([]);
	});

	it("keeps a directory named like the download when the rename takes the Windows replacement path", async () => {
		const { complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		await Bun.write(path.join(report, "notes.txt"), "notes");
		failOnce("rename", "EPERM");
		expect(await complete(guid, saved)).toBe(saved);
		expect(await Bun.file(path.join(report, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("publishes under the suggested name after a transient Windows share lock", async () => {
		const { complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile("download bytes");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		failOnce("rename", "EBUSY");
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("download bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it.each([
		{ failing: "copyFile", code: "EIO", published: false, content: "earlier report" },
		{ failing: "unlink", code: "EACCES", published: true, content: "bytes" },
	] as const)("cross-device move whose $failing fails", async ({ failing, code, published, content }) => {
		const { directory, complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		await Bun.write(report, "earlier report");
		failOnce("rename", "EXDEV");
		failOnce(failing, code);
		expect(await complete(guid, saved)).toBe(published ? report : saved);
		expect(await Bun.file(report).text()).toBe(content);
		expect(await fs.readdir(directory)).toEqual(["report.txt"]);
	});

	it("keeps real file names and leaves files in place in a browser the user drives", async () => {
		const behaviors: unknown[] = [];
		const { elsewhere, complete } = await fakeDownloads(async (method, params) => {
			if (method === "Browser.setDownloadBehavior") behaviors.push(params);
		}, false);
		const saved = path.join(elsewhere, "report.txt");
		await Bun.write(saved, "bytes");

		expect(await complete(crypto.randomUUID(), saved)).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("bytes");
		expect(behaviors.length).toBeGreaterThan(0);
		for (const params of behaviors) expect(params).toMatchObject({ behavior: "allow" });
	});

	it("reports a download whose suggested name is not a string where Chromium saved it", async () => {
		const { complete, guidFile } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved, null)).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("rejects the wait when a completed download cannot be read", async () => {
		const { complete } = await fakeDownloads();
		const error = await rejectionOf(complete(42, undefined));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toStartWith("Download failed: https://example.com/");
	});

	it("rejects a wait whose signal is already aborted without leaving the enable failure unhandled", async () => {
		const { downloads } = await fakeDownloads(async () => {
			throw new Error("setDownloadBehavior failed");
		});
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		expect(await rejectionOf(downloads.wait({ signal: controller.signal }))).toBe(controller.signal.reason);
		// A second enable runs the same steps, so an enable the wait started has failed by now, inside this test, where
		// Bun fails it if nothing handled the rejection.
		expect(await rejectionOf(downloads.enable())).toBeInstanceOf(Error);
	});

	it("rejects a wait aborted while downloads are being enabled with the caller's reason", async () => {
		const enabling = Promise.withResolvers<void>();
		const { downloads } = await fakeDownloads(() => enabling.promise);
		const controller = new AbortController();
		const waiting = rejectionOf(downloads.wait({ signal: controller.signal }));
		const reason = new Error("cancelled");
		controller.abort(reason);
		expect(await waiting).toBe(reason);
		enabling.resolve();
	});

	/**
	 * A relay tab's downloads: the relay's root-session `OMP.*` events for tab `PAGEx.1`, and its answer to each
	 * `OMP.*` command from `answer`.
	 */
	function fakeRelayDownloads(answer: (method: string, params: Record<string, unknown>) => unknown = () => ({})) {
		const listeners = new Map<string, (event: unknown) => void>();
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const notices: string[] = [];
		const connection = {
			send: async (method: string, params: Record<string, unknown>) => {
				sent.push({ method, params });
				return answer(method, params);
			},
			createSession: () => undefined,
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: (event: string) => listeners.delete(event),
		};
		const page = {
			frames: () => [{ url: () => "https://bank.example/statements" }],
			mainFrame: () => undefined,
			on: () => undefined,
			off: () => undefined,
		} as unknown as Page;
		const browser = { _connection: connection } as unknown as Browser;
		const downloads = new DownloadManager(browser, page, "PAGEx.1", {
			perTab: false,
			relay: true,
			notice: text => {
				notices.push(text);
				return true;
			},
		});
		const item = (overrides: Record<string, unknown>) => ({
			id: 7,
			url: "https://bank.example/export?id=1",
			finalUrl: "https://bank.example/export?id=1",
			referrer: "https://bank.example/statements",
			filename: "",
			mime: "text/csv",
			totalBytes: 8,
			fileSize: -1,
			bytesReceived: 0,
			state: "in_progress",
			danger: "safe",
			startTime: "2026-12-03T10:00:00.000Z",
			...overrides,
		});
		const emit = (download: Record<string, unknown>, targetId = "PAGEx.1") =>
			listeners.get("OMP.download")!({ targetId, download });
		return { downloads, sent, notices, listeners, item, emit };
	}

	it("resolves a relay wait with Chrome's download item and lists it, from the relay's events alone", async () => {
		const saved = path.join(await tempDir("omp-relay-item-"), "statement.csv");
		await Bun.write(saved, "a,b\n1,2\n");
		const { downloads, sent, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait();
		await downloads.arming;
		// Listening from the start, the tab first asks for what came while no worker drove it; the wait then arms it.
		expect(sent[0]).toMatchObject({ method: "OMP.armDownloads", params: { targetId: "PAGEx.1", armed: false } });
		expect(sent[1]).toMatchObject({
			method: "OMP.armDownloads",
			params: { targetId: "PAGEx.1", armed: true, wait: true, frames: ["https://bank.example/statements"] },
		});
		emit(item({}));
		emit(
			item({
				filename: saved,
				suggestedFilename: "statement.csv",
				state: "complete",
				bytesReceived: 8,
				fileSize: 8,
			}),
		);
		const expected = {
			path: saved,
			suggestedFilename: "statement.csv",
			filename: "statement.csv",
			url: "https://bank.example/export?id=1",
			finalUrl: "https://bank.example/export?id=1",
			mimeType: "text/csv",
			bytes: 8,
			state: "complete" as const,
		};
		expect(await waiting).toEqual(expected);
		expect(await downloads.list()).toEqual([expected]);
	});

	it("moves a relay download where the wait asked, after asking Chrome for its name", async () => {
		const chromeFolder = await tempDir("omp-relay-chrome-");
		const wanted = await tempDir("omp-relay-wanted-");
		const saved = path.join(chromeFolder, "march.csv");
		await Bun.write(saved, "data");
		const { downloads, sent, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait({ dir: wanted, filename: "march.csv" });
		await downloads.arming;
		expect(sent.at(-1)?.params).toMatchObject({ wait: true, filename: "march.csv" });
		emit(item({ filename: saved, state: "complete", fileSize: 4 }));
		const download = await waiting;
		expect(download.path).toBe(path.join(wanted, "march.csv"));
		expect(await Bun.file(download.path).text()).toBe("data");
		expect((await downloads.list())[0]?.path).toBe(download.path);
	});

	it("resolves a relay wait with an interrupted download and Chrome's reason, and lists it", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait();
		await downloads.arming;
		emit(item({ state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 3 }));
		const download = await waiting;
		expect(download).toMatchObject({ path: "", state: "interrupted", error: "NETWORK_FAILED", bytes: 3 });
		expect(await downloads.list()).toEqual([download]);
	});

	it("reports a download Chrome refused as blocked", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		emit(item({ state: "interrupted", error: "FILE_BLOCKED" }));
		expect(await downloads.wait()).toMatchObject({ state: "blocked", error: "FILE_BLOCKED" });
	});

	it("fails a relay wait at once when Chrome's multiple-downloads setting blocks the site", async () => {
		const { downloads, sent } = fakeRelayDownloads(method =>
			method === "OMP.armDownloads"
				? { setting: { origin: "https://bank.example", setting: "block", changed: false } }
				: {},
		);
		await downloads.start();
		const error = await rejectionOf(downloads.wait());
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(
			"blocked by the multiple-downloads setting for https://bank.example",
		);
		expect(sent.map(command => [command.method, command.params.wait])).toEqual([
			["OMP.armDownloads", undefined],
			["OMP.armDownloads", true],
		]);
	});

	it("tells the user once when a wait lets the site download without Chrome's prompt", async () => {
		const { downloads, notices } = fakeRelayDownloads(() => ({
			setting: { origin: "https://bank.example", setting: "allow", changed: true },
		}));
		await downloads.start();
		const controller = new AbortController();
		const first = rejectionOf(downloads.wait({ signal: controller.signal }));
		await downloads.arming;
		controller.abort(new Error("done"));
		await first;
		const again = new AbortController();
		const second = rejectionOf(downloads.wait({ signal: again.signal }));
		await downloads.arming;
		again.abort(new Error("done"));
		await second;
		expect(notices.filter(text => text.includes("https://bank.example"))).toHaveLength(1);
	});

	it("takes no other tab's relay downloads, and names what it saw when its wait times out", async () => {
		const { downloads, listeners, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const since = Date.now();
		emit(item({ state: "complete", filename: "/elsewhere/other.csv" }), "PAGEx.2");
		listeners.get("OMP.downloadSeen")!({
			targetId: "PAGEx.1",
			url: "https://other.example/report.pdf",
			reason: "it started in another tab omp drives",
		});
		expect(await downloads.list()).toEqual([]);
		expect(downloads.timeoutNote(since)).toBe(
			"a download of https://other.example/report.pdf started but is not this tab's: it started in another tab omp drives",
		);
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser open options", () => {
	it("measures borrowed viewports, preserves them on reconnect, and applies explicit overrides", async () => {
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
		holdBrowser(launched);
		let ownerPage: Page | undefined;
		const { invoke } = browserHost();
		const original = { width: 1111, height: 777, deviceScaleFactor: 1.5 };
		const url = `data:text/html,<title>borrowed-${crypto.randomUUID()}</title><button>Borrowed button</button>`;
		const endpoint = new URL(launched.wsEndpoint);
		const app = `http://${endpoint.host}`;
		try {
			ownerPage = await launched.browser.newPage();
			await ownerPage.setViewport(original);
			await ownerPage.goto(url);
			for (const requested of [
				undefined,
				undefined,
				{ width: 1440, height: 1000, deviceScaleFactor: 1.25 },
				{ width: 1500, height: 980, deviceScaleFactor: 1.25 },
			]) {
				const name = `borrowed-viewport-${crypto.randomUUID()}`;
				try {
					await invoke({ action: "open", name, app, target: url, ...(requested ? { viewport: requested } : {}) });
					const value = browserValue(
						await invoke({
							action: "run",
							name,
							code: `return {
								observed: (await tab.observe()).viewport,
								actual: await page.evaluate(() => ({
									width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio,
								})),
								emulated: page.viewport(),
							};`,
						}),
					) as { observed: unknown; actual: typeof original; emulated: unknown };
					const expected = requested ?? original;
					expect(value.actual).toMatchObject({ width: expected.width, height: expected.height });
					expect(value.actual.deviceScaleFactor).toBeCloseTo(expected.deviceScaleFactor, 6);
					expect(value.observed).toEqual(value.actual);
					expect(getTab(name)?.info.viewport).toMatchObject({ width: expected.width, height: expected.height });
					expect(getTab(name)?.info.viewport.deviceScaleFactor).toBeCloseTo(value.actual.deviceScaleFactor, 6);
					if (!requested) expect(value.emulated).toBeNull();
				} finally {
					await invoke({ action: "close", name });
				}
				expect(ownerPage.isClosed()).toBe(false);
			}
		} finally {
			try {
				await ownerPage?.close();
			} finally {
				await releaseBrowser(launched, { kill: true });
			}
		}
	}, 60_000);

	it("does not restore untouched request interception after reconnecting to a read-only CDP tab", async () => {
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
		holdBrowser(launched);
		let ownerPage: Page | undefined;
		const { invoke } = browserHost();
		const url = `data:text/html,<title>read-only-${crypto.randomUUID()}</title><button>Read only</button>`;
		const endpoint = new URL(launched.wsEndpoint);
		const app = `http://${endpoint.host}`;
		try {
			ownerPage = await launched.browser.newPage();
			await ownerPage.goto(url);
			for (let attempt = 0; attempt < 2; attempt++) {
				const name = `read-only-reconnect-${crypto.randomUUID()}`;
				try {
					await invoke({ action: "open", name, app, target: url, persist: true });
					// Model a relay which supports DOM reads but rejects interception
					// mutation. The transport is tab-local and dies with this worker.
					const first = browserValue(
						await invoke({
							action: "run",
							name,
							code: `const client = page._client();
								const send = client.send.bind(client);
								client.send = (method, ...args) => {
									if (method === "Fetch.disable" || method === "Fetch.enable") {
										throw new Error("Interception unavailable on read-only relay");
									}
									return send(method, ...args);
								};
								return await page.$eval("button", element => element.textContent);`,
						}),
					);
					expect(first).toBe("Read only");
					const observation = browserValue(
						await invoke({ action: "call", name, chain: [{ method: "observe", args: [{ compact: true }] }] }),
					) as { elements: Array<{ name?: string }> };
					expect(observation.elements.some(element => element.name === "Read only")).toBe(true);
					expect(
						browserValue(
							await invoke({
								action: "run",
								name,
								code: 'return await page.$eval("button", element => element.textContent);',
							}),
						),
					).toBe("Read only");
				} finally {
					await invoke({ action: "close", name });
				}
			}
		} finally {
			try {
				await ownerPage?.close();
			} finally {
				await releaseBrowser(launched, { kill: true });
			}
		}
	}, 60_000);

	it("refreshes a detached cached main frame before input without losing tab state or replaying input", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: await findFreeCdpPort(),
			fetch(request) {
				if (new URL(request.url).pathname === "/api") return Response.json({ source: "origin" });
				return new Response(
					`<title>frame fixture</title><button id="increment" onclick="document.querySelector('output').textContent++">Increment</button><output>0</output>`,
					{ headers: { "content-type": "text/html" } },
				);
			},
		});
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
		holdBrowser(launched);
		let ownerPage: Page | undefined;
		const { invoke } = browserHost();
		const name = `detached-frame-${crypto.randomUUID()}`;
		const endpoint = new URL(launched.wsEndpoint);
		try {
			ownerPage = await launched.browser.newPage();
			await ownerPage.goto(server.url.href);
			await invoke({
				action: "open",
				name,
				app: `http://${endpoint.host}`,
				target: server.url.href,
				allowed_domains: ["127.0.0.1"],
			});
			const saved = browserValue(
				await invoke({
					action: "run",
					name,
					code: `await tab.goto(${JSON.stringify(`${server.url.href}?navigated`)});
						await tab.route("**/api", { body: { source: "retained route" } });
						await tab.setDialogs("dismiss");
						const script = await tab.addInitScript("globalThis.__retainedInit = 41");
						const button = (await tab.observe()).elements.find(element => element.name === "Increment");
						return { id: button.id, scriptId: script.id };`,
				}),
			) as { id: number; scriptId: string };
			expect(
				browserValue(
					await invoke({
						action: "run",
						name,
						// This invalidates only Puppeteer's cached frame; Chromium's target
						// and DOM remain alive, as in the Electron lifecycle report.
						code: `const frame = page.mainFrame();
							page._client().emit("Page.frameDetached", { frameId: frame._id, reason: "remove" });
							await wait(0);
							return frame.detached;`,
					}),
				),
			).toBe(true);
			expect(
				browserValue(
					await invoke({
						action: "run",
						name,
						code: `let staleIdRejected = false;
							try { await tab.id(${saved.id}); } catch { staleIdRejected = true; }
							await tab.click("#increment");
							const count = await page.$eval("output", element => element.textContent);
							const body = await page.evaluate(async () => await (await fetch("/api")).json());
							const dismissed = await page.evaluate(() => confirm("retained dialog policy"));
							return {
								staleIdRejected, count, body, dismissed,
								requests: (await tab.requests({ filter: "/api" })).map(request => request.status),
								scriptRetained: (await tab.initScripts()).some(script => script.id === ${JSON.stringify(saved.scriptId)}),
							};`,
					}),
				),
			).toEqual({
				staleIdRejected: true,
				count: "1",
				body: { source: "retained route" },
				dismissed: false,
				requests: [200],
				scriptRetained: true,
			});
			await expectBrowserError(
				invoke({
					action: "run",
					name,
					code: `await tab.click("#increment");
						throw new Error("Attempted to use detached Frame after completed input");`,
				}),
				"Attempted to use detached Frame after completed input",
			);
			expect(await ownerPage.$eval("output", element => element.textContent)).toBe("2");
			expect(
				browserValue(
					await invoke({
						action: "run",
						name,
						code: "await tab.reload(); return await tab.evaluate(() => globalThis.__retainedInit);",
					}),
				),
			).toBe(41);
			await invoke({
				action: "run",
				name,
				code: `const frame = page.mainFrame();
					const client = page._client();
					const send = client.send.bind(client);
					client.send = (method, ...args) => {
						if (method === "Page.getFrameTree") throw new Error("Frame refresh rejected");
						return send(method, ...args);
					};
					client.emit("Page.frameDetached", { frameId: frame._id, reason: "remove" });
					await wait(0);`,
			});
			await expectBrowserError(
				invoke({ action: "run", name, code: 'await tab.click("#increment");' }),
				"Frame refresh rejected",
			);
			expect(await ownerPage.$eval("output", element => element.textContent)).toBe("0");
		} finally {
			server.stop(true);
			try {
				await invoke({ action: "close", name });
			} finally {
				try {
					await ownerPage?.close();
				} finally {
					await releaseBrowser(launched, { kill: true });
				}
			}
		}
	}, 60_000);

	it("cleans up changed raw interception and reports restoration failures", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: await findFreeCdpPort(),
			fetch(request) {
				return new URL(request.url).pathname === "/api"
					? Response.json({ source: "origin" })
					: new Response("<title>interception fixture</title>", {
							headers: { "content-type": "text/html" },
						});
			},
		});
		const { invoke } = browserHost();
		const name = `interception-cleanup-${crypto.randomUUID()}`;
		const fetchCode = 'return await page.evaluate(async () => await (await fetch("/api")).json());';
		try {
			await invoke({ action: "open", name, url: server.url.href });
			expect(
				browserValue(
					await invoke({
						action: "run",
						name,
						code: `await page.setRequestInterception(true);
							page.on("request", request => request.respond({
								contentType: "application/json", body: JSON.stringify({ source: "temporary" }),
							}));
							${fetchCode}`,
					}),
				),
			).toEqual({ source: "temporary" });
			expect(browserValue(await invoke({ action: "run", name, code: fetchCode }))).toEqual({ source: "origin" });
			// A cleanup failure must be explicit without discarding this tab's worker or page state.
			const tab = getTab(name);
			await expectBrowserError(
				invoke({
					action: "run",
					name,
					code: `await page.setRequestInterception(true);
						const client = page._client();
						const send = client.send.bind(client);
						client.send = (method, ...args) => {
							if (method === "Fetch.disable") throw new Error("Restoration rejected");
							return send(method, ...args);
						};
						throw new Error("Run failed before cleanup");`,
				}),
				"Failed to restore browser request interception",
			);
			expect(getTab(name)).toBe(tab);
			await expectBrowserError(
				invoke({ action: "run", name, code: fetchCode }),
				"interception cleanup failed; close and reopen",
			);
		} finally {
			await invoke({ action: "close", name });
			server.stop(true);
		}
	}, 60_000);

	const servers: Array<{ stop(force?: boolean): void }> = [];
	afterEach(() => {
		mock.restore();
		for (const server of servers.splice(0)) server.stop(true);
	});

	function serve(fetch: (url: URL, request: Request) => Response | Promise<Response>) {
		const server = Bun.serve({ port: 0, fetch: request => fetch(new URL(request.url), request) });
		servers.push(server);
		return server;
	}
	const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
	const payload = new TextEncoder().encode("download payload\n");
	const attachment = (body: string | Uint8Array = payload) =>
		new Response(body, {
			headers: {
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="fixture.bin"',
			},
		});
	const LINK = '<a id="download" href="/file">download</a>';
	/** Run code that clicks `#download` (in `doc`) while waiting for the download, returning the download. */
	const clickDownload = (timeout: number, beforeClick = "", doc = "document") =>
		[
			`const pending = tab.waitForDownload({ timeout: ${timeout} });`,
			beforeClick,
			`await tab.evaluate(() => ${doc}.querySelector('#download').click());`,
			"return await pending;",
		].join("\n");

	it("applies open and runtime init scripts across navigations", async () => {
		const { run, call, open } = browserHost();
		const name = `init-${crypto.randomUUID()}`;
		await open({
			name,
			url: "data:text/html,<title>first</title>",
			init_scripts: ["globalThis.__omp_init = (globalThis.__omp_init || 0) + 1"],
		});
		const after = (title: string, global: string) =>
			run(
				name,
				`await tab.goto('data:text/html,<title>${title}</title>'); return await tab.evaluate(() => globalThis.${global});`,
			);
		expect(await run(name, "return await tab.evaluate(() => globalThis.__omp_init);")).toBe(1);
		expect(await after("second", "__omp_init")).toBe(1);
		const added = (await call(name, "addInitScript", "globalThis.__omp_runtime = 42")) as { id: string };
		expect(typeof added.id).toBe("string");
		expect(await after("third", "__omp_runtime")).toBe(42);
		expect(await call(name, "initScripts")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: added.id, source: expect.stringContaining("__omp_runtime") }),
			]),
		);
		await call(name, "removeInitScript", added.id);
		expect(await after("fourth", "__omp_runtime")).toBeUndefined();
	});

	it("overrides navigator and request user agents", async () => {
		const seen = Promise.withResolvers<string>();
		const server = serve((_url, request) => {
			seen.resolve(request.headers.get("user-agent") ?? "");
			return html("<title>ua</title>");
		});
		const { run, open } = browserHost();
		const name = `ua-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, user_agent: "omp-open-options/1.0" });
		expect(await run(name, "return await tab.evaluate(() => navigator.userAgent);")).toBe("omp-open-options/1.0");
		expect(await seen.promise).toBe("omp-open-options/1.0");
	});

	it("accepts an untrusted certificate for the tab's lifetime, across a worker recycle, and checks it again once the tab closes", async () => {
		const serveUntrusted = () => {
			const server = Bun.serve({
				port: 0,
				tls: { cert: CLAUDE_TRACE_DEBUG_CERT, key: CLAUDE_TRACE_DEBUG_KEY },
				fetch: () => html("<title>untrusted</title>"),
			});
			servers.push(server);
			return server;
		};
		const server = serveUntrusted();
		// Fresh origins after the recycle and after close: Chromium reuses an accepted connection to an origin.
		const recycled = serveUntrusted();
		const later = serveUntrusted();
		// Launched without --ignore-certificate-errors and attached over an app CDP URL, as the shared
		// browser is: only the tab's CDP override can accept the certificate.
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
		try {
			const [page] = await browser.pages();
			if (!page) throw new Error("Expected the launched browser to expose a page");
			const { invoke, run, open } = browserHost();
			const name = `tls-${crypto.randomUUID()}`;
			await open({ name, url: server.url.href, app: `http://${new URL(wsEndpoint).host}`, insecure: true });
			expect(await run(name, "await tab.reload(); return await tab.title();")).toBe("untrusted");
			const opened = getTab(name);
			const worker = opened?.backend === "worker" ? opened.worker : undefined;
			// A worker that exits on its own is recycled: the tab is reattached to a new worker on the same page. The
			// rejection's stack never touches the run's source, so the run guard leaves it to end the worker.
			const endWorker = `const err = new Error("library-internal");
err.stack = "Error: library-internal\\n    at #onFileChooser (puppeteer/Page.js:1:1)";
Promise.reject(err);
await Promise.withResolvers().promise;`;
			expect(await rejectionOf(run(name, endWorker))).toMatchObject({
				message: expect.stringContaining("the tab is being reattached"),
			});
			const tab = getTab(name);
			if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
			expect(await tab.workerRecovery).toBe(true);
			expect(tab.worker).not.toBe(worker);
			expect(
				await run(name, `await tab.goto(${JSON.stringify(recycled.url.href)}); return await tab.title();`),
			).toBe("untrusted");
			await invoke({ action: "close", name });
			// The borrowed page outlives the tab; its certificate checks come back with the override released.
			expect(await rejectionOf(page.goto(later.url.href))).toMatchObject({
				message: expect.stringContaining("net::ERR_CERT_AUTHORITY_INVALID"),
			});
		} finally {
			await closeLaunchedBrowser({ browser, userDataDir });
			if (userDataDir) await removeUserDataDir(userDataDir);
		}
	}, 30_000);

	it("redacts sensitive URL components in open reports without changing navigation or reuse", async () => {
		const server = serve((url, request) => {
			if (url.pathname === "/moved") {
				return Response.redirect(new URL("/landed?token=s3cret#frag", request.url).href, 302);
			}
			return html(`<title>${url.pathname === "/landed" ? "Landed" : "Requested page"}</title>`);
		});
		const { open, run } = browserHost();
		const name = `one-line-${crypto.randomUUID()}`;

		await open({ name, url: server.url.origin });
		const tab = getTab(name);
		expect(await run(name, "return await tab.title();")).toBe("Requested page");

		const landed = new URL("/landed?token=s3cret#frag", server.url).href;
		const reused = await open({ name, url: new URL("/moved", server.url).href });
		expect(reused).not.toContain("s3cret");
		expect(await run(name, "return await tab.url();")).toBe(landed);
		expect(await run(name, "return await tab.title();")).toBe("Landed");
		expect(getTab(name)).toBe(tab);
		expect(await open({ name })).not.toContain("s3cret");
	});

	it("closes the tab its open created when the navigation fails outright, but keeps a reused one", async () => {
		const refused = Bun.serve({ port: 0, fetch: () => new Response("") });
		const url = refused.url.href;
		refused.stop(true);
		const { invoke, open } = browserHost();
		const tabNames = async () =>
			(browserValue(await invoke({ action: "tabs" })) as Array<{ name: string }>).map(tab => tab.name);
		const name = `refused-${crypto.randomUUID()}`;
		const keptNote = `browser.tab(${JSON.stringify(name)})`;

		const fresh = await rejectionOf(open({ name, url }));
		expect(fresh).toMatchObject({ message: expect.stringContaining("net::ERR_CONNECTION_REFUSED") });
		expect(fresh).not.toMatchObject({ message: expect.stringContaining(keptNote) });
		expect(getTab(name)).toBeUndefined();
		expect(await tabNames()).not.toContain(name);

		await open({ name, url: "data:text/html,<title>kept</title>" });
		expect(await rejectionOf(open({ name, url }))).toMatchObject({ message: expect.stringContaining(keptNote) });
		expect(getTab(name)?.state).toBe("alive");
		expect(await tabNames()).toContain(name);
	});

	it("closes the tab its open created when the open is cancelled during navigation", async () => {
		const requested = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const server = serve(async () => {
			requested.resolve();
			// Held until after the cancel, so the navigation is still pending then.
			await answer.promise;
			return html("<title>late</title>");
		});
		const { invoke, open, run } = browserHost();
		const name = `cancelled-${crypto.randomUUID()}`;
		const controller = new AbortController();
		const opening = rejectionOf(invoke({ action: "open", name, url: server.url.href }, controller.signal));
		await requested.promise;
		const cancelled = getTab(name);
		expect(cancelled?.state).toBe("alive");
		controller.abort();
		expect(await opening).toBeInstanceOf(ToolAbortError);
		// A cancelled run may only unwind once the pending document answers.
		answer.resolve();
		// Opens of one name run in order, so this one starts after the
		// cancelled open finished unwinding, and finds no tab to reuse.
		await open({ name });
		expect(await run(name, "return await tab.url();")).toBe("about:blank");
		expect(getTab(name)).not.toBe(cancelled);
	}, 20_000);

	it("saves each tab's downloads into its own downloads directory, also after another tab closes", async () => {
		let served = 0;
		const gateReached = Promise.withResolvers<void>();
		const gateOpened = Promise.withResolvers<void>();
		const server = serve(async url => {
			const tab = url.searchParams.get("tab");
			if (url.pathname === "/gate") {
				gateReached.resolve();
				await gateOpened.promise;
				return new Response("open");
			}
			if (url.pathname === "/file") return attachment(`tab ${tab}, download ${++served}\n`);
			return html(`<a id="download" href="/file?tab=${tab}">download</a>`);
		});
		const first = await tempDir();
		const second = await tempDir();
		const unrelated = path.join(first, `${crypto.randomUUID()}.crdownload`);
		await Bun.write(unrelated, "unrelated file\n");
		try {
			const { invoke, run, open } = browserHost();
			const download = async (name: string, beforeClick = "") =>
				(await run(name, clickDownload(5000, beforeClick))) as { path: string };
			const expectSaved = async (name: string, dir: string, content: string, beforeClick?: string) => {
				expect((await download(name, beforeClick)).path).toBe(path.join(dir, "fixture.bin"));
				expect(await Bun.file(path.join(dir, "fixture.bin")).text()).toBe(content);
			};
			const firstTab = `download-${crypto.randomUUID()}`;
			const secondTab = `download-${crypto.randomUUID()}`;
			await open({ name: firstTab, url: `${server.url.href}?tab=first`, downloads: first });

			// `tab.title()` waits until the first tab's wait has pointed the browser's download folder at its own; the
			// second tab then opens and points it at its own before the first tab's download starts.
			const gate = JSON.stringify(`${server.url.href}gate`);
			const firstDownload = expectSaved(
				firstTab,
				first,
				"tab first, download 1\n",
				`await tab.title(); await fetch(${gate});`,
			);
			await gateReached.promise;
			await open({ name: secondTab, url: `${server.url.href}?tab=second`, downloads: second });
			gateOpened.resolve();
			await firstDownload;
			expect(await fs.readdir(second)).toEqual([]);

			await expectSaved(secondTab, second, "tab second, download 2\n");
			await invoke({ action: "close", name: secondTab });
			await expectSaved(firstTab, first, "tab first, download 3\n");
			expect(await Bun.file(unrelated).text()).toBe("unrelated file\n");
			await open({ name: secondTab, url: `${server.url.href}?tab=second`, downloads: second });
			await invoke({ action: "close", name: firstTab });
			await expectSaved(secondTab, second, "tab second, download 4\n");
			expect(await fs.readdir(second)).toEqual(["fixture.bin"]);
			expect(await Bun.file(unrelated).text()).toBe("unrelated file\n");
		} finally {
			gateOpened.resolve();
		}
	}, 20_000);

	it("saves a download started inside the tab's iframe into the tab's downloads directory", async () => {
		const server = serve(url => {
			if (url.pathname === "/file") return attachment();
			return html(url.pathname === "/frame" ? LINK : '<iframe src="/frame"></iframe>');
		});
		const directory = await tempDir();
		const { run, open } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, wait_until: "load", downloads: directory });
		const download = (await run(
			name,
			clickDownload(3000, "", "document.querySelector('iframe').contentDocument"),
		)) as { path: string };
		expect(download.path).toBe(path.join(directory, "fixture.bin"));
		expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
	});

	it("waits for a completed download and records it, with or without a downloads directory", async () => {
		const server = serve(url => (url.pathname === "/file" ? attachment() : html(LINK)));
		const directory = await tempDir();
		const { run, call, open } = browserHost();
		type Download = { path: string; suggestedFilename: string; url: string; bytes: number };

		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, downloads: directory });
		const download = (await run(name, clickDownload(5000))) as Download;
		expect(download).toEqual({
			...download,
			path: path.join(directory, "fixture.bin"),
			suggestedFilename: "fixture.bin",
			url: `${server.url.href}file`,
			bytes: payload.byteLength,
		});
		expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
		expect(await call(name, "downloads")).toEqual([download]);

		// A download started right after waitForDownload on a tab opened without a downloads directory.
		const bare = `download-${crypto.randomUUID()}`;
		await open({ name: bare, url: server.url.href });
		const tracked = (await run(bare, clickDownload(3000))) as Download;
		tempDirs.push(path.dirname(tracked.path));
		expect(path.dirname(tracked.path)).toStartWith(path.join(os.tmpdir(), "omp-downloads-"));
		expect(tracked.bytes).toBe(payload.byteLength);
		expect(new Uint8Array(await Bun.file(tracked.path).arrayBuffer())).toEqual(payload);
	});

	it("names and moves a download where the wait asks, and saves a PDF the tab opens as its download", async () => {
		const pdf =
			"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
		const server = serve(url => {
			if (url.pathname === "/file") return attachment();
			if (url.pathname === "/statement.pdf")
				return new Response(pdf, { headers: { "content-type": "application/pdf" } });
			return html(`${LINK}<a id="pdf" href="/statement.pdf">statement</a>`);
		});
		const { run, open } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href });
		const wanted = await tempDir();
		const placed = (await run(
			name,
			`const pending = tab.waitForDownload({ dir: ${JSON.stringify(wanted)}, filename: "renamed.bin", timeout: 5000 }); await tab.click('#download'); return await pending;`,
		)) as { path: string; filename: string; state: string };
		expect(placed).toMatchObject({
			path: path.join(wanted, "renamed.bin"),
			filename: "renamed.bin",
			state: "complete",
		});
		expect(new Uint8Array(await Bun.file(placed.path).arrayBuffer())).toEqual(payload);

		const saved = (await run(
			name,
			"const pending = tab.waitForDownload({ timeout: 8000 }); await tab.click('#pdf'); return await pending;",
		)) as { path: string; mimeType: string; state: string };
		tempDirs.push(path.dirname(saved.path));
		expect(saved).toMatchObject({ state: "complete" });
		expect(await Bun.file(saved.path).text()).toBe(pdf);
	});

	it("answers a click beside a direct waitForDownload with a run that downloads the file", async () => {
		const { invoke, run, call, open } = browserHost();
		const name = `download-busy-${crypto.randomUUID()}`;
		const link = '<a id="export" href="data:text/plain,export payload" download="export.txt">export</a>';
		await open({ name, url: `data:text/html,${encodeURIComponent(link)}` });
		const tab = getTab(name);
		if (!tab) throw new Error("Expected the opened tab");
		// The wait holds the tab a few host awaits after its call starts.
		const holding = Promise.withResolvers<void>();
		const register = tab.pending.set.bind(tab.pending);
		const registered = spyOn(tab.pending, "set").mockImplementation((id, pending) => {
			holding.resolve();
			return register(id, pending);
		});
		const stopWaiting = new AbortController();
		const waiting = invoke(
			{ action: "call", name, chain: [{ method: "waitForDownload", args: [] }] },
			stopWaiting.signal,
		).catch(() => undefined);
		await holding.promise;
		registered.mockRestore();
		const refused = await rejectionOf(call(name, "click", "#export"));
		stopWaiting.abort();
		await waiting;
		// The refusal's own run, as an agent would paste it.
		const code = /tab\.run\("(.+)"\)$/.exec(refused instanceof Error ? refused.message : "")?.[1];
		if (!code) throw new Error(`Expected a tab.run to paste in: ${String(refused)}`);
		const download = (await run(name, code)) as { path: string };
		tempDirs.push(path.dirname(download.path));
		expect(await Bun.file(download.path).text()).toBe("export payload");
	});
});
