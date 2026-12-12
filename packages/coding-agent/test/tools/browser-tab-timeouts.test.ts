import { describe, expect, it, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as os from "node:os";
import { runInNewContext } from "node:vm";
import {
	BROWSER_PAGE_PROTOCOL_TIMEOUT_MS,
	BROWSER_PROTOCOL_TIMEOUT_MS,
	loadPuppeteerInWorker,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Transport, WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { dispatchScroll, normalizeSelector, WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { ConnectionTransport, ElementHandle, Logger } from "puppeteer-core";
import { Connection } from "puppeteer-core/lib/puppeteer/cdp/Connection.js";

class HandleWorkerTransport implements Transport {
	#handler?: (message: WorkerInbound | WorkerOutbound) => void;
	readonly ready = Promise.withResolvers<void>();
	readonly closed = Promise.withResolvers<void>();
	readonly result = Promise.withResolvers<Extract<WorkerOutbound, { type: "result" }>>();

	send(message: WorkerInbound | WorkerOutbound): void {
		if (message.type === "ready") this.ready.resolve();
		if (message.type === "init-failed") this.ready.reject(new Error(message.error.message));
		if (message.type === "closed") this.closed.resolve();
		if (message.type === "result") this.result.resolve(message);
	}

	onMessage(handler: (message: WorkerInbound | WorkerOutbound) => void): () => void {
		this.#handler = handler;
		return () => {
			if (this.#handler === handler) this.#handler = undefined;
		};
	}

	close(): void {}

	deliver(message: WorkerInbound): void {
		this.#handler?.(message);
	}
}

async function createHandleWorker(createHandle: () => ElementHandle): Promise<HandleWorkerTransport> {
	// Worker initialization uses the real device and network descriptor registries,
	// even when its connection is provided by this in-process fixture.
	await loadPuppeteerInWorker(os.tmpdir());
	const observedHandle = createHandle();
	const page = observedHandle.frame.page();
	const frame = Object.assign(observedHandle.frame, {
		_loaderId: "loader-handle-timeout",
		client: new EventEmitter(),
		mainRealm: () => ({ evaluate: async () => undefined }),
		page: () => page,
	});
	const target = {
		_targetId: "target-handle-timeout",
		page: async () => page,
	};
	const locator = {
		setTimeout: () => locator,
		waitHandle: async () => createHandle(),
	};
	const pageEvents = new EventEmitter();
	Object.assign(page, {
		target: () => target,
		browserContext: () => ({ id: "context-handle-timeout" }),
		url: () => "data:text/html,handle-timeout",
		title: async () => "Handle timeout fixture",
		viewport: () => ({ width: 390, height: 844, deviceScaleFactor: 1 }),
		isClosed: () => false,
		on: pageEvents.on.bind(pageEvents),
		once: pageEvents.once.bind(pageEvents),
		off: pageEvents.off.bind(pageEvents),
		removeAllListeners: pageEvents.removeAllListeners.bind(pageEvents),
		mainFrame: () => frame,
		frames: () => [frame],
		evaluate: async () => "Handle timeout fixture user agent",
		evaluateOnNewDocument: async () => ({ identifier: "handle-timeout-preload" }),
		removeScriptToEvaluateOnNewDocument: async () => {},
		createCDPSession: async () => {
			throw new Error("Fixture uses page event capture, not CDP");
		},
		setRequestInterception: async () => {},
		setDefaultTimeout: () => {},
		setDefaultNavigationTimeout: () => {},
		evaluateHandle: async (_fn: unknown, ref: string) => {
			if (ref !== "e5") throw new Error(`Unknown fixture ARIA ref ${ref}`);
			return { asElement: () => createHandle(), dispose: async () => {} };
		},
		locator: () => locator,
	});
	const browser = {
		targets: () => [target],
		wsEndpoint: () => "ws://127.0.0.1/devtools/browser/test",
		connected: true,
		disconnect() {},
	};
	const transport = new HandleWorkerTransport();
	const core = new WorkerCore(transport, false, async () => ({ connect: async () => browser }) as never);
	transport.deliver({
		type: "init",
		payload: {
			mode: "attach",
			browserWSEndpoint: "ws://127.0.0.1/devtools/browser/test",
			safeDir: os.tmpdir(),
			uploadDir: os.tmpdir(),
			page: { kind: "borrowed", targetId: "target-handle-timeout" },
		},
	});
	try {
		await transport.ready.promise;
	} catch (error) {
		transport.deliver({ type: "close" });
		await transport.closed.promise;
		throw error;
	}
	core.observeElement({ frame, backendNodeId: 82, loaderId: frame._loaderId }, observedHandle);
	return transport;
}

async function runHandleCode(
	createHandle: () => ElementHandle,
	code: string,
	timeoutMs: number,
): Promise<Extract<WorkerOutbound, { type: "result" }>> {
	const transport = await createHandleWorker(createHandle);
	transport.deliver({
		type: "run",
		id: "run-handle-timeout",
		name: "handle-timeout",
		code,
		timeoutMs,
		session: { cwd: process.cwd() },
	});
	try {
		return await transport.result.promise;
	} finally {
		transport.deliver({ type: "close" });
		await transport.closed.promise;
	}
}

function createActionNode() {
	const attributes = new Map<string, string>();
	const root: { activeElement?: object } = {};
	const node = new EventTarget();
	return Object.assign(node, {
		isConnected: true,
		namespaceURI: "http://www.w3.org/1999/xhtml",
		localName: "input",
		type: "text",
		parentElement: null,
		parentNode: null,
		value: "old",
		selectionStart: 0,
		selectionEnd: 0,
		validity: { badInput: false },
		focused: false,
		scrolled: false,
		getAttribute: (name: string) => attributes.get(name) ?? null,
		matches(selector: string) {
			if (selector !== ":disabled") throw new Error(`Unsupported fixture selector ${selector}`);
			return attributes.has("disabled");
		},
		closest(selector: string) {
			if (selector !== "[inert]" && selector !== "dialog:modal") {
				throw new Error(`Unsupported fixture ancestor selector ${selector}`);
			}
			return null;
		},
		contains(other: unknown): boolean {
			return other === this;
		},
		focus() {
			this.focused = true;
			root.activeElement = this;
			node.dispatchEvent(new Event("focus"));
		},
		scrollIntoView() {
			this.scrolled = true;
		},
		getBoundingClientRect: () => ({ left: 0, right: 10, top: 0, bottom: 10, width: 10, height: 10 }),
		getClientRects() {
			return [this.getBoundingClientRect()];
		},
		getRootNode: () => root,
	});
}

// Execute page callbacks in an isolated realm rather than patching Bun's global DOM state.
function createHandleEvaluator(node: object) {
	const pageEvents = new EventTarget();
	const evaluate = async (fn: (element: never) => unknown, ...args: unknown[]) =>
		runInNewContext(`(${fn.toString()})(node, ...args)`, {
			node,
			args,
			innerWidth: 390,
			innerHeight: 844,
			document: { elementFromPoint: () => node },
			getComputedStyle: () => ({ display: "block", visibility: "visible", pointerEvents: "auto", opacity: "1" }),
			addEventListener: pageEvents.addEventListener.bind(pageEvents),
			removeEventListener: pageEvents.removeEventListener.bind(pageEvents),
		});
	return {
		evaluate,
		async evaluateHandle(fn: (element: never) => unknown, ...args: unknown[]) {
			const value = await evaluate(fn, ...args);
			let disposed = false;
			return {
				async evaluate(callback: (value: never) => unknown) {
					if (disposed) throw new Error("Fixture JSHandle is disposed");
					return runInNewContext(`(${callback.toString()})(value)`, { value });
				},
				async dispose() {
					disposed = true;
				},
			};
		},
	};
}

const silentLogger: Logger = () => undefined;

// Regression coverage for the "weird timeouts" failure mode: interactive `tab.*` helpers
// used to run with the full cell budget as their internal puppeteer timeout, so a stalled
// click/fill/waitForUrl raced (and lost to) the cell budget and died with the opaque
// "Browser code execution timed out … stalled on …" instead of a fast, named, recoverable
// error. The contracts below pin the fail-fast bounds.

/** A puppeteer CDP connection over `transport` whose requests time out after `timeoutMs`. */
function connect(timeoutMs: number, transport: ConnectionTransport = { send: () => {}, close: () => {} }): Connection {
	return new Connection("", transport, 0, timeoutMs, undefined, undefined, silentLogger);
}

/** Runs `run` under fake timers. */
async function withFakeTimers(run: () => Promise<void>): Promise<void> {
	vi.useFakeTimers();
	try {
		await run();
	} finally {
		vi.useRealTimers();
	}
}

describe("browser per-op fail-fast ceilings", () => {
	it("bounds unanswered browser management requests independently of long page evaluations", async () => {
		await withFakeTimers(async () => {
			const connection = connect(BROWSER_PROTOCOL_TIMEOUT_MS);
			try {
				const outcome = connection.send("Browser.getVersion").catch(error => error);
				vi.advanceTimersByTime(60_000);
				expect(String(await outcome)).toContain("timed out");
			} finally {
				connection.dispose();
			}
		});
	});

	it("keeps an evaluation's CDP request pending beyond 60 seconds within the inherited budget", async () => {
		await withFakeTimers(async () => {
			const sent: string[] = [];
			const transport: ConnectionTransport = { send: message => void sent.push(message), close: () => {} };
			const connection = connect(BROWSER_PAGE_PROTOCOL_TIMEOUT_MS, transport);
			try {
				const outcome = connection.send("Runtime.evaluate", { expression: "42", awaitPromise: true }).then(
					value => ({ value }),
					error => ({ error }),
				);
				vi.advanceTimersByTime(90_000);
				const { id } = JSON.parse(sent[0]!);
				const result = { result: { type: "number" as const, value: 42 } };
				transport.onmessage?.(JSON.stringify({ id, result }));
				expect(await outcome).toEqual({ value: result });
			} finally {
				connection.dispose();
			}
		});
	});
});

describe("browser direct handle action deadlines", () => {
	it.each([
		{ lookup: "tab.id(1)", action: "click()" },
		{ lookup: 'tab.ref("e5")', action: 'type("text")' },
		{ lookup: 'tab.waitFor("#button")', action: 'fill("text")' },
	])("ends a stalled $lookup.$action before the cell and without replaying input", async ({ lookup, action }) => {
		const stalled = Promise.withResolvers<void>();
		const node = createActionNode();
		const sent: string[] = [];
		const createHandle = (): ElementHandle => {
			const keyboard = {
				type: () => {
					sent.push("type");
					return stalled.promise;
				},
			};
			const mouse = {
				move: async () => {
					sent.push("move");
				},
				down: () => {
					sent.push("click");
					return stalled.promise;
				},
				up: async () => {
					sent.push("release");
				},
			};
			const evaluator = createHandleEvaluator(node);
			return {
				...evaluator,
				// Text replacement is a DOM operation, independent of keyboard
				// dispatch. Let focus/geometry probes finish while its write stalls.
				evaluate: (fn: (element: never) => unknown, ...args: unknown[]) => {
					if (typeof args[0] === "string") {
						sent.push("fill");
						return stalled.promise;
					}
					return evaluator.evaluate(fn, ...args);
				},
				boundingBox: async () => ({ x: 0, y: 0, width: 10, height: 10 }),
				frame: { page: () => ({ keyboard, mouse }) },
				dispose: async () => {},
			} as unknown as ElementHandle;
		};
		const cellTimeoutMs = 1_100;
		const result = await runHandleCode(
			createHandle,
			`try { await (await ${lookup}).${action}; }
			catch (error) { return {name:error.name,message:error.message}; }
			throw new Error("The stalled action unexpectedly finished");`,
			cellTimeoutMs,
		);

		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error.message);
		const failure = result.payload.returnValue as { name: string; message: string };
		expect(failure.name).toBe("ToolError");
		expect(failure.message).toMatch(/timed out/i);
		const method = action.slice(0, action.indexOf("("));
		expect(sent.filter(operation => operation === method)).toEqual([method]);
		if (method !== "click") expect(node.focused).toBe(true);
	});

	it("removes a caught handle action from active in-flight diagnostics", async () => {
		const stalled = Promise.withResolvers<void>();
		const node = createActionNode();
		let presses = 0;
		let releases = 0;
		const createHandle = (): ElementHandle =>
			({
				...createHandleEvaluator(node),
				boundingBox: async () => ({ x: 0, y: 0, width: 10, height: 10 }),
				frame: {
					page: () => ({
						mouse: {
							move: async () => {
								node.scrolled = true;
							},
							down: () => {
								presses++;
								return stalled.promise;
							},
							up: async () => {
								releases++;
							},
						},
					}),
				},
				dispose: async () => {},
			}) as unknown as ElementHandle;
		const result = await runHandleCode(
			createHandle,
			`const handle = await tab.id(1);
			try { await handle.click(); } catch {}
			try { await handle.click(); } catch {}
			await wait(10_000);`,
			1_100,
		);

		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("Expected the cell wait to time out");
		expect(result.error.message).toContain("wait(10000ms)");
		expect(result.error.message).not.toContain("handle.click()");
		expect(presses).toBe(1);
		expect(releases).toBe(1);
	});
});

describe("browser scroll acknowledgement", () => {
	it("returns after the acknowledgement deadline while the renderer remains stalled", async () => {
		// Fake timers, not a real 1ms deadline: under the Bun test runner a real short-deadline timer wedges the timer
		// queue while the never-settling dispatch stays pending (Bun 1.3.14). The fake clock fires it deterministically.
		await withFakeTimers(async () => {
			const pending = dispatchScroll(() => Promise.withResolvers<void>().promise, 1);
			vi.advanceTimersByTime(1);
			await expect(pending).resolves.toBeUndefined();
		});
	});

	it("preserves wheel dispatch failures received before the acknowledgement deadline", async () => {
		await expect(dispatchScroll(() => Promise.reject(new Error("target closed")), 100)).rejects.toThrow(
			"target closed",
		);
	});

	it("cancels the acknowledgement deadline after a prompt dispatch", async () => {
		await withFakeTimers(async () => {
			const timerCount = vi.getTimerCount();
			await dispatchScroll(() => Promise.resolve());
			expect(vi.getTimerCount()).toBe(timerCount);
		});
	});
});

describe("browser selector guard", () => {
	it.each([
		'button:has-text("Allow all")',
		"div:visible",
		':text("Login")',
		"p-foo/bar",
		// Text a role/ selector would otherwise ignore is refused before any op waits on it.
		'role/region[name="billing-worker" exact] >> role/combobox[name="REGION" exact]',
		"role/button[pressed=true]",
		"role/region>>role/combobox",
		"role/button.foo",
	])("rejects %p", selector => {
		expect(() => normalizeSelector(selector)).toThrow(ToolError);
	});

	it("rejects non-string selectors (handle/number) instead of crashing on .startsWith", () => {
		// Regression: passing the ElementHandle from tab.id()/tab.ref() reached
		// `selector.startsWith(...)` and threw the opaque `A.trim is not a function`.
		const handle = {
			click: async () => {},
			asElement() {
				return this;
			},
		};
		expect(() => normalizeSelector(handle as never)).toThrow(ToolError);
		expect(() => normalizeSelector(23 as never)).toThrow(ToolError);
	});
});
