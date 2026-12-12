import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnManagedChild } from "@oh-my-pi/pi-coding-agent/daemon/children";
import type { ManagedChild } from "@oh-my-pi/pi-coding-agent/daemon/module";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import type { McpStdioSpec } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { resolveStdioSpawnCommand, StdioUpstream } from "@oh-my-pi/pi-coding-agent/mcp/host/stdio-upstream";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { rejectionOf, trackUnhandled } from "../helpers/rejection";
import { FIXTURES, isAlive, realDeps, stdioSpec } from "./upstream-support";

type Frame = Record<string, unknown>;

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await removeWithRetries(dir);
});

/** The lines of npm's cmd-shim `.cmd` wrapper that pick the interpreter `prog` and run `target` with it. */
function npmShim(prog: string, target: string): string {
	return `@ECHO off\r\nSET "_prog=%dp0%\\${prog}.exe"\r\nSET "_prog=${prog}"\r\n"%_prog%" "%dp0%\\${target}" %*\r\n`;
}

const CMD = "@echo off\r\n";

describe("resolveStdioSpawnCommand", () => {
	/** A project dir and a PATH dir holding `files`; `resolve` runs a Windows lookup with `.cmd` as the only PATHEXT. */
	async function windows(files: Files = {}) {
		const cwd = await tempDir("omp-mcp-stdio-cwd-");
		const bin = await tempDir("omp-mcp-stdio-path-");
		for (const [dir, entries] of [
			[cwd, files.cwd],
			[bin, files.bin],
		] as const) {
			for (const [name, text] of Object.entries(entries ?? {})) await Bun.write(path.join(dir, name), text);
		}
		const resolve = (command: string, args: string[], signal?: AbortSignal) =>
			resolveStdioSpawnCommand(command, args, {
				cwd,
				env: { PATH: bin, PATHEXT: ".cmd" },
				platform: "win32",
				signal,
			});
		return { cwd, bin, resolve };
	}

	type Dirs = { cwd: string; bin: string };
	type Files = Partial<Record<keyof Dirs, Record<string, string>>>;
	it.each<[string, Files, (d: Dirs) => string, (d: Dirs) => string[], boolean]>([
		// CreateProcess only ever appends `.exe`, so a bare `codegraph` would not find `codegraph.cmd`.
		[
			"a bare command through PATH and PATHEXT to the full path of its .cmd shim",
			{ bin: { "codegraph.cmd": CMD } },
			() => "codegraph",
			d => [path.join(d.bin, "codegraph.cmd")],
			true,
		],
		[
			"a project-local .cmd shim over a same-named one on PATH",
			{ cwd: { "server.cmd": CMD }, bin: { "server.cmd": CMD } },
			() => "server.cmd",
			d => [path.join(d.cwd, "server.cmd")],
			true,
		],
		// npm's layout: a shebang script `codegraph` next to `codegraph.cmd`; only the latter can be launched.
		[
			"an extension-less absolute path to its sibling .cmd shim",
			{ cwd: { codegraph: "#!/bin/sh\n", "codegraph.cmd": CMD } },
			d => path.join(d.cwd, "codegraph"),
			d => [path.join(d.cwd, "codegraph.cmd")],
			true,
		],
		// Through the shim, cmd.exe would own the pipes instead of the server process.
		[
			"an npm shim whose interpreter is node to the node invocation it wraps",
			{ cwd: { "codegraph.cmd": npmShim("node", "node_modules\\@colbymchenry\\codegraph\\npm-shim.js") } },
			() => "codegraph.cmd",
			d => ["node", path.join(d.cwd, "node_modules", "@colbymchenry", "codegraph", "npm-shim.js")],
			false,
		],
		// npm relies on the shim's environment for `npx`; unwrapping it breaks package resolution.
		[
			"npx.cmd to a batch launch even though its shim wraps node",
			{ bin: { "npx.cmd": npmShim("node", "node_modules\\npm\\bin\\npx-cli.js") } },
			() => "npx",
			d => [path.join(d.bin, "npx.cmd")],
			true,
		],
		[
			"a shim whose interpreter is not node to a batch launch",
			{ cwd: { "pyserver.cmd": npmShim("python", "node_modules\\pyserver\\cli.py") } },
			() => "pyserver.cmd",
			d => [path.join(d.cwd, "pyserver.cmd")],
			true,
		],
		// The spawn then reports it missing.
		[
			"a missing absolute path as given",
			{},
			d => path.join(d.cwd, "missing-server"),
			d => [path.join(d.cwd, "missing-server")],
			false,
		],
		["a missing bare command through cmd.exe's own lookup", {}, () => "npx", () => ["npx"], true],
	])("resolves %s on Windows", async (_label, files, command, expected, batch) => {
		const lookup = await windows(files);
		const argv = await lookup.resolve(command(lookup), ["serve", "--mcp"]);
		if (batch) {
			expect(argv.slice(0, 5)).toEqual(["cmd.exe", "/d", "/e:ON", "/v:OFF", "/c"]);
			expect(argv).toHaveLength(6);
			expect(argv[5]).toContain(`"${expected(lookup)[0]}"`);
			expect(argv[5]).toContain("serve --mcp");
		} else {
			expect(argv).toEqual([...expected(lookup), "serve", "--mcp"]);
		}
	});

	it("rejects a Windows batch launch whose command or arguments would truncate the cmd.exe command line", async () => {
		const { resolve } = await windows();
		for (const { command, args } of [
			...["a\0b", "a\rb", "a\nb"].map(bad => ({ command: "server.cmd", args: [bad] })),
			{ command: "C:\\work\\ser\rver.cmd", args: ["serve"] },
		]) {
			const error = await rejectionOf(resolve(command, args));
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("NUL, CR, or LF");
		}
	});

	it("stops the Windows lookup with the abort reason when the caller gives up", async () => {
		const { resolve } = await windows({ bin: { "server.cmd": CMD } });
		const reason = new Error("nobody is waiting");

		expect(await rejectionOf(resolve("server", [], AbortSignal.abort(reason)))).toBe(reason);
	});

	it("leaves the command alone on other platforms, where the OS resolves it", async () => {
		const dir = await tempDir("omp-mcp-stdio-posix-");
		await Bun.write(path.join(dir, "codegraph.cmd"), CMD);

		const argv = await resolveStdioSpawnCommand("codegraph", ["serve"], {
			cwd: dir,
			env: { PATH: dir, PATHEXT: ".cmd" },
			platform: "linux",
		});

		expect(argv).toEqual(["codegraph", "serve"]);
	});

	it.skipIf(process.platform !== "win32")("executes the escaped cmd wrapper with exact native arguments", async () => {
		const cwd = await tempDir("omp-mcp-cmd-雪-");
		const wrapper = path.join(cwd, "npx.cmd");
		const recorder = path.join(cwd, "record.ts");
		await Bun.write(recorder, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
		// Keep the batch source ASCII: cmd's code page must not decide how Unicode paths or argv are decoded.
		await Bun.write(wrapper, '@echo off\r\n"%MCP_TEST_RUNTIME%" "%~dp0record.ts" %*\r\n');
		const args = ["", "two words", "Ω 雪", 'a"b', "trailing\\", "%PATH% & | ^ < >", "  spaced  "];
		const spec: McpStdioSpec = {
			...stdioSpec(wrapper, args, { MCP_TEST_RUNTIME: process.execPath }),
			command: wrapper,
			args,
			cwd,
		};
		const upstream = new StdioUpstream(spec);
		const output: string[] = [];
		const errors: string[] = [];
		const stdoutDecoder = new TextDecoder();
		const stderrDecoder = new TextDecoder();
		let child: ManagedChild | undefined;
		try {
			await upstream.connect(spawn => {
				expect(spawn.windowsVerbatimArguments).toBe(true);
				child = spawnManagedChild(spawn);
				const onStdout = child.onStdout.bind(child);
				child.onStdout = sink =>
					onStdout(chunk => {
						output.push(stdoutDecoder.decode(chunk, { stream: true }));
						sink(chunk);
					});
				const onStderr = child.onStderr.bind(child);
				child.onStderr = sink =>
					onStderr(chunk => {
						errors.push(stderrDecoder.decode(chunk, { stream: true }));
						sink(chunk);
					});
				return child;
			});
			if (!child) throw new Error("stdio child did not spawn");
			const exit = await child.exited;
			output.push(stdoutDecoder.decode());
			errors.push(stderrDecoder.decode());
			const stdout = output.join("");
			if (exit.exitCode !== 0 || stdout === "")
				throw new Error(`Native cmd wrapper failed: ${JSON.stringify(exit)}\nStderr:\n${errors.join("")}`);
			expect(JSON.parse(stdout)).toEqual(args);
		} finally {
			await upstream.close();
			await upstream.exited;
		}
	});
});

describe("StdioUpstream", () => {
	const upstreams: StdioUpstream[] = [];

	afterEach(async () => {
		for (const upstream of upstreams.splice(0)) await upstream.close();
	});

	function upstreamOf(spec: McpStdioSpec): StdioUpstream {
		const upstream = new StdioUpstream(spec);
		upstreams.push(upstream);
		return upstream;
	}

	/** A connected server that is `code` run by bun. */
	async function inline(code: string, deps = realDeps()): Promise<StdioUpstream> {
		const upstream = upstreamOf(stdioSpec("-e", [code]));
		await upstream.connect(deps.spawn);
		return upstream;
	}

	/** Runs `reaction` once the first request line arrived, with the parsed request as `request`. */
	function onFirstRequest(reaction: string): string {
		return `process.stdin.once('data', data => { const request = JSON.parse(String(data).split('\\n')[0]); ${reaction} }); process.stdin.resume();`;
	}

	/** Watches for unhandled rejections while `run` executes, then expects none. */
	async function noUnhandled(run: () => Promise<void>): Promise<void> {
		const tracker = trackUnhandled();
		try {
			await run();
			// One macrotask for a rejection nobody observed to be reported.
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(tracker.capture()).toEqual([]);
		} finally {
			tracker.release();
		}
	}

	it("continues the id sequence of an adopted child, so request ids and progress tokens stay unique", async () => {
		// Answers every request with the id and progress token it carried.
		const spec = stdioSpec("-e", [
			"require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const request = JSON.parse(line); console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { id: request.id, token: request.params._meta?.progressToken ?? null } })); }).on('close', () => process.exit(0));",
		]);
		const upstream = upstreamOf(spec);
		const child = spawnManagedChild({
			application: spec.command,
			args: spec.args,
			env: spec.spawnEnv,
			cwd: spec.cwd,
		});

		upstream.adopt(child, { remainder: "", lastId: 41 });

		expect(await upstream.request<unknown>("tools/call", { name: "any" }, { onProgress: () => {} })).toEqual({
			id: 42,
			token: 42,
		});
		expect(await upstream.request<unknown>("tools/call", { name: "any" })).toEqual({ id: 43, token: null });
		expect(upstream.snapshot()?.state.lastId).toBe(43);
	});

	it.each(["number", "string"] as const)("sends %s request ids to a real server", async requestIdFormat => {
		const upstream = upstreamOf({
			...stdioSpec("-e", [
				"require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const request = JSON.parse(line); console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { id: request.id, type: typeof request.id } })); }).on('close', () => process.exit(0));",
			]),
			requestIdFormat,
		});
		await upstream.connect(realDeps().spawn);
		const first = await upstream.request<{ id: number | string; type: string }>("first");
		const second = await upstream.request<{ id: number | string; type: string }>("second");
		expect([first.type, second.type]).toEqual([requestIdFormat, requestIdFormat]);
		if (requestIdFormat === "number") expect([first.id, second.id]).toEqual([1, 2]);
		else expect(first.id).not.toBe(second.id);
	});

	it("refuses to send before a child exists and after it was closed, as nothing was written", async () => {
		const upstream = upstreamOf(
			stdioSpec("-e", ["process.stdin.on('end', () => process.exit(0)); process.stdin.resume();"]),
		);
		const unsent = { transport: "stdio", failure: "closed", retryable: true, message: "Transport not connected" };
		const expectRefused = async () => {
			expect(await rejectionOf(upstream.notify("noop"))).toMatchObject(unsent);
			expect(await rejectionOf(upstream.request("tools/list"))).toMatchObject(unsent);
		};

		await expectRefused();
		await upstream.connect(realDeps().spawn);
		await upstream.close();
		await expectRefused();
	});

	it("survives a child that exits while a notification is being written", async () => {
		// A broken pipe once escaped as an unhandled rejection and took the whole process down.
		await noUnhandled(async () => {
			const closed = Promise.withResolvers<void>();
			const upstream = upstreamOf(stdioSpec("-e", ["process.exit(0)"]));
			upstream.onClose = closed.resolve;
			await upstream.connect(realDeps().spawn);
			await upstream.notify("notifications/initialized").catch(() => {});
			await closed.promise;
			expect(upstream.connected).toBe(false);
		});
	});

	const SIGKILL = os.constants.signals.SIGKILL;
	it.each([
		["exit code", "process.exit(23);", 23, "MCP subprocess exited with code 23 before responding"],
		// Windows has no signal to report.
		...(process.platform === "win32"
			? []
			: [
					[
						"signal",
						"process.kill(process.pid, 'SIGKILL');",
						SIGKILL,
						`MCP subprocess was killed by signal ${SIGKILL} before responding`,
					] as const,
				]),
	])("names the %s in the failure of a request the subprocess died on", async (_label, reaction, code, message) => {
		const upstream = await inline(onFirstRequest(reaction));

		const error = await rejectionOf(upstream.request("tools/list"));

		expect(error).toBeInstanceOf(MCPTransportError);
		expect(error).toMatchObject({
			transport: "stdio",
			stage: "receive",
			failure: "eof",
			retryable: false,
			code,
			message,
		});
	});

	it("skips stdout lines that are not JSON and still delivers the response behind them", async () => {
		// Servers print banners and stray logs on stdout; they are not messages.
		const upstream = await inline(
			onFirstRequest(
				"console.log('Server ready {not-json'); console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [] } }));",
			),
		);

		expect(await upstream.request<unknown>("tools/list")).toEqual({ tools: [] });
	});

	it("times out a parked write without orphaning a rejection", async () => {
		const deps = realDeps();
		const upstream = upstreamOf(stdioSpec("-e", ["process.stdin.pause(); setInterval(() => {}, 60_000);"]));
		await upstream.connect(deps.spawn);
		await noUnhandled(async () => {
			// The caller owns request deadlines; the spec only bounds startup and handshake.
			const caller = new AbortController();
			const reason = new MCPTransportError({
				transport: "stdio",
				stage: "receive",
				failure: "timeout",
				message: "Call deadline exceeded",
				retryable: false,
			});
			vi.useFakeTimers();
			const deadline = setTimeout(() => caller.abort(reason), 100);
			try {
				const result = rejectionOf(
					upstream.request(
						"tools/call",
						{ name: "noop", arguments: { blob: "x".repeat(2 * 1024 * 1024) } },
						{ signal: caller.signal },
					),
				);
				await Promise.resolve();
				vi.advanceTimersByTime(100);
				expect(await result).toBe(reason);
				expect(upstream.connected).toBe(true);
			} finally {
				clearTimeout(deadline);
				vi.useRealTimers();
				caller.abort(reason);
				await upstream.close();
				await upstream.exited;
			}
		});
	});

	it("rejects protocol EOF while the real child stays alive, then reaps it without replay", async () => {
		const directory = await tempDir("omp-mcp-stdout-eof-");
		const log = path.join(directory, "requests.jsonl");
		const deps = realDeps();
		const upstream = await inline(
			`const fs = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
	fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
	fs.writeSync(2, 'diagnostic \\x1b[31mprotocol stopped\\x1b[0m\\n');
	if (process.platform === 'win32') {
		const { dlopen, FFIType } = require('bun:ffi');
		const kernel = dlopen('kernel32.dll', {
			GetStdHandle: { args: [FFIType.u32], returns: FFIType.ptr },
			GetFileType: { args: [FFIType.ptr], returns: FFIType.u32 },
			GetLastError: { args: [], returns: FFIType.u32 },
			CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
		});
		try {
			const handle = kernel.symbols.GetStdHandle(0xfffffff5);
			if (kernel.symbols.GetFileType(handle) !== 3) throw new Error('stdout is not the inherited pipe');
			fs.closeSync(1);
			// The runtime fd can close a duplicate while the inherited standard HANDLE still owns the pipe.
			const kind = kernel.symbols.GetFileType(handle);
			if (kind === 3) {
				if (!kernel.symbols.CloseHandle(handle)) throw new Error('failed to close inherited stdout pipe');
			} else if (kind !== 0 || kernel.symbols.GetLastError() !== 6) {
				throw new Error('inherited stdout pipe was neither retained nor closed');
			}
		} finally {
			kernel.close();
		}
	} else {
		fs.closeSync(1);
	}
	setInterval(() => {}, 60_000);
});`,
			deps,
		);
		const started = performance.now();
		const failure = await rejectionOf(upstream.request("resources/read", { uri: "test://doc" }));
		expect(failure).toBeInstanceOf(MCPTransportError);
		expect(failure).toMatchObject({ transport: "stdio", stage: "receive", failure: "eof", retryable: false });
		const message = failure instanceof Error ? failure.message : "";
		expect(message).toContain("closed stdout");
		expect(message).toContain("protocol stopped");
		expect(message).not.toContain("\x1b");
		expect(performance.now() - started).toBeLessThan(1_500);
		expect(isAlive(deps.pids[0])).toBe(true);
		await upstream.close();
		await upstream.exited;
		expect(isAlive(deps.pids[0])).toBe(false);
		const requests = (await Bun.file(log).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(requests.map(request => request.method)).toEqual(["resources/read"]);
	}, 8_000);

	it("rejects a response whose error member is not a JSON-RPC error as malformed", async () => {
		const upstream = await inline(
			onFirstRequest("console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: 'boom' }));"),
		);

		expect(await rejectionOf(upstream.request("tools/list"))).toMatchObject({
			transport: "stdio",
			stage: "decode",
			failure: "malformed_response",
			retryable: false,
		});
	});

	it("fires onClose once when the child exits by itself, and not again when closed afterwards", async () => {
		const upstream = upstreamOf(stdioSpec("-e", ["process.exit(0)"]));
		const closed = Promise.withResolvers<void>();
		let closes = 0;
		upstream.onClose = () => {
			closes++;
			closed.resolve();
		};

		await upstream.connect(realDeps().spawn);
		await closed.promise;
		expect(upstream.connected).toBe(false);
		await upstream.close();
		await upstream.close();

		expect(closes).toBe(1);
		expect(await upstream.exited).toEqual({ code: 0, signal: undefined, stderr: "" });
	});

	it("shuts a server down by closing its stdin, and repeated close() calls fire onClose once", async () => {
		const deps = realDeps();
		const upstream = await inline("process.stdin.on('end', () => process.exit(7)); process.stdin.resume();", deps);
		let closes = 0;
		upstream.onClose = () => closes++;

		await Promise.all([upstream.close(), upstream.close()]);
		await upstream.close();

		// The server's own exit code: no signal was needed.
		expect(await upstream.exited).toEqual({ code: 7, signal: undefined, stderr: "" });
		expect(closes).toBe(1);
		expect(upstream.connected).toBe(false);
		expect(isAlive(deps.pids[0])).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"reaps a descendant even after its leader exits cooperatively",
		async () => {
			const ready = Promise.withResolvers<number>();
			const upstream = upstreamOf(
				stdioSpec("-e", [
					`const child = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('armed'); setInterval(() => {}, 60_000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.once('data', () => console.log(JSON.stringify({ jsonrpc: '2.0', method: 'descendant/ready', params: { pid: child.pid } })));
process.stdin.on('end', () => process.exit(0)); process.stdin.resume();`,
				]),
			);
			upstream.onNotification = (method, params) => {
				if (
					method === "descendant/ready" &&
					params &&
					typeof params === "object" &&
					"pid" in params &&
					typeof params.pid === "number"
				)
					ready.resolve(params.pid);
			};
			let descendant: Process | null = null;
			try {
				await upstream.connect(realDeps().spawn);
				descendant = Process.fromPid(await ready.promise);
				expect(descendant?.status()).toBe(ProcessStatus.Running);
				await upstream.close();
				expect((await upstream.exited).code).toBe(0);
				expect(await descendant?.waitForExit({ timeoutMs: 3_000 })).toBe(true);
				expect(descendant?.status()).not.toBe(ProcessStatus.Running);
			} finally {
				if (descendant?.status() === ProcessStatus.Running) descendant.killTree();
				await upstream.close();
			}
		},
		8_000,
	);

	// POSIX only: Windows terminates on the first signal whatever the handler says.
	it.skipIf(process.platform === "win32")(
		"escalates to SIGKILL when the child ignores both end-of-input and SIGTERM",
		async () => {
			const ready = path.join(await tempDir("omp-mcp-stdio-escalate-"), "ready");
			const deps = realDeps();
			const upstream = await inline(
				`process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(ready)}, '1'); setInterval(() => {}, 60_000);`,
				deps,
			);
			// Closing before the handler is registered would let the default action end the child.
			while (!(await Bun.file(ready).exists())) await Bun.sleep(10);

			await upstream.close();

			expect(await upstream.exited).toMatchObject({ signal: SIGKILL });
			expect(isAlive(deps.pids[0])).toBe(false);
		},
		8_000,
	);

	describe("cancellation", () => {
		const CANCELLABLE = path.join(FIXTURES, "cancellable-mcp.ts");
		const CANCELLED = "Request cancelled by the client";
		let logPath: string;

		beforeEach(async () => {
			logPath = path.join(await tempDir("omp-mcp-stdio-cancel-"), "frames.jsonl");
			await Bun.write(logPath, "");
		});

		/** The fixture, which logs every frame it reads and never answers a `hang` call. */
		async function start(mode = "normal", overrides: Partial<McpStdioSpec> = {}): Promise<StdioUpstream> {
			const upstream = upstreamOf({ ...stdioSpec(CANCELLABLE, [logPath, mode]), ...overrides });
			await upstream.connect(realDeps().spawn);
			return upstream;
		}

		/** Every complete frame the server has read so far. */
		async function frames(): Promise<Frame[]> {
			const text = await Bun.file(logPath).text();
			return text
				.slice(0, text.lastIndexOf("\n") + 1)
				.split("\n")
				.filter(line => line.length > 0)
				.map((line): Frame => JSON.parse(line));
		}

		const cancellations = async () => (await frames()).filter(frame => frame.method === "notifications/cancelled");
		const hangCalls = async () =>
			(await frames()).filter(
				frame => frame.method === "tools/call" && JSON.stringify(frame.params).includes('"hang"'),
			);

		/** Answered only after the server read everything written before it, so the frame log is complete up to it. */
		async function barrier(upstream: StdioUpstream): Promise<void> {
			expect(
				await upstream.request<unknown>("tools/call", { name: "echo", arguments: { text: "serving" } }),
			).toEqual({
				content: [{ type: "text", text: "serving" }],
			});
		}

		/** Starts a `method` call on `upstream` the server never answers, behind a barrier. */
		async function hang(upstream: StdioUpstream, method = "tools/call") {
			const caller = new AbortController();
			const outcome = rejectionOf(upstream.request(method, { name: "hang" }, { signal: caller.signal }));
			await barrier(upstream);
			return { caller, outcome };
		}

		it("does not spawn a child when the caller aborts while the command is being resolved", async () => {
			const deps = realDeps();
			const upstream = upstreamOf(stdioSpec(CANCELLABLE, [logPath]));
			const caller = new AbortController();
			const reason = new Error("cancelled");

			const connecting = upstream.connect(deps.spawn, caller.signal);
			caller.abort(reason);

			expect(await rejectionOf(connecting)).toBe(reason);
			expect(deps.pids).toEqual([]);
			expect(upstream.connected).toBe(false);
		});

		it.each([
			["numeric", {}, new Error("private caller details must not reach the server"), "number" as const],
			// A non-Error abort reason is reported as Aborted.
			["string", { requestIdFormat: "string" as const }, "private non-Error reason", "string" as const],
		])(
			"rejects with the abort reason and tells the server once, by the request's %s id",
			async (_l, spec, reason, idType) => {
				const upstream = await start("normal", spec);
				const { caller, outcome } = await hang(upstream);

				caller.abort(reason);

				expect(await outcome).toEqual(reason instanceof Error ? reason : new Error("Aborted"));
				await barrier(upstream);
				const [sent] = await hangCalls();
				expect(typeof sent?.id).toBe(idType);
				expect(await cancellations()).toEqual([
					{
						jsonrpc: "2.0",
						method: "notifications/cancelled",
						params: { requestId: sent?.id, reason: CANCELLED },
					},
				]);
				expect(upstream.connected).toBe(true);
			},
		);

		it("writes neither the request nor a cancellation when the signal is already aborted", async () => {
			const upstream = await start();
			const reason = new Error("already cancelled");

			const refused = upstream.request("tools/call", { name: "hang" }, { signal: AbortSignal.abort(reason) });

			expect(await rejectionOf(refused)).toBe(reason);
			await barrier(upstream);
			expect(await hangCalls()).toEqual([]);
			expect(await cancellations()).toEqual([]);
		});

		it("does not cancel a request the server already answered or rejected", async () => {
			const upstream = await start();
			const caller = new AbortController();
			const signal = caller.signal;
			await upstream.request("tools/call", { name: "echo", arguments: { text: "answered" } }, { signal });
			expect(await rejectionOf(upstream.request("unknown/method", undefined, { signal }))).toMatchObject({
				failure: "json_rpc",
				code: -32601,
			});

			caller.abort(new Error("after both settled"));

			await barrier(upstream);
			expect(await cancellations()).toEqual([]);
		});

		it("fails a pending request as closed and not replayable; aborting it afterwards is harmless", async () => {
			const upstream = await start();
			const { caller, outcome } = await hang(upstream);

			await upstream.close();
			const error = await outcome;
			// A listener still attached here would write to a child that is gone.
			caller.abort(new Error("after close"));

			expect(error).toMatchObject({ transport: "stdio", failure: "closed", retryable: false });
			expect(upstream.connected).toBe(false);
		});

		it("never sends a cancellation for initialize, which the handshake era forbids cancelling", async () => {
			const upstream = await start("hang-initialize");
			const { caller, outcome } = await hang(upstream, "initialize");
			const reason = new Error("cancel initialization locally");

			caller.abort(reason);

			expect(await outcome).toBe(reason);
			await barrier(upstream);
			expect(await cancellations()).toEqual([]);
		});

		it("rejects an aborted request at once while the server is not reading, without tearing the upstream down", async () => {
			const upstream = await start("no-read");
			while (!(await Bun.file(`${logPath}.ready`).exists())) await Bun.sleep(5);
			let closes = 0;
			upstream.onClose = () => closes++;
			await noUnhandled(async () => {
				const caller = new AbortController();
				const reason = new Error("abort a parked write");
				// Far more than a pipe holds: most of the request is still queued when the abort lands.
				const parked = upstream.request(
					"tools/call",
					{ name: "hang", arguments: { text: "x".repeat(2 * 1024 * 1024) } },
					{ signal: caller.signal },
				);

				caller.abort(reason);

				expect(await rejectionOf(parked)).toBe(reason);
				expect(closes).toBe(0);
				expect(upstream.connected).toBe(true);
				await upstream.close();
			});
		});
	});
});
