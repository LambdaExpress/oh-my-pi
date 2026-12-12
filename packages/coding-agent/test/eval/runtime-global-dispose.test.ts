import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { collectHooks } from "../helpers/codingagen-11";

const HOST_GLOBAL_KEYS = ["__omp_import__", "__omp_bun__", "Bun", "read"] as const;

type GlobalKey = (typeof HOST_GLOBAL_KEYS)[number];

type GlobalSnapshot = PropertyDescriptor | undefined;

function snapshotGlobals(): Record<GlobalKey, GlobalSnapshot> {
	return Object.fromEntries(
		HOST_GLOBAL_KEYS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	) as Record<GlobalKey, GlobalSnapshot>;
}

function restoreGlobals(snapshot: Record<GlobalKey, GlobalSnapshot>): void {
	for (const key of HOST_GLOBAL_KEYS) {
		const state = snapshot[key];
		if (state) Object.defineProperty(globalThis, key, state);
		else delete (globalThis as Record<string, unknown>)[key];
	}
}

function expectGlobalsRestored(snapshot: Record<GlobalKey, GlobalSnapshot>): void {
	for (const key of HOST_GLOBAL_KEYS) {
		expect(Object.getOwnPropertyDescriptor(globalThis, key)).toEqual(snapshot[key]);
	}
}

const GLOBAL_KEYS = ["__omp_import__", "read", "reactivatedProbe", "gate"] as const;
const globals = globalThis as Record<string, unknown>;
const hooks = collectHooks().hooks;

describe("JsRuntime global disposal", () => {
	it("executes plugin cells without replacing immutable host Bun bindings or native APIs", async () => {
		const before = snapshotGlobals();
		const nativeBun = Bun;
		const nativePlugin = Object.getOwnPropertyDescriptor(nativeBun, "plugin");
		const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId: "immutable-bun" });
		try {
			await runtime.run(
				`Bun.plugin({ name: "cell-plugin", setup(build) {
					build.module("cell-plugin:value", () => ({ loader: "object", exports: { answer: 42 } }));
				}});`,
				undefined,
				hooks,
			);
			expect(await runtime.run('require("cell-plugin:value").answer', undefined, hooks)).toBe(42);
			expect(await runtime.run('(await import("cell-plugin:value")).answer', undefined, hooks)).toBe(42);
			expect(
				await runtime.run(
					`[Bun.hash("native"), new TextDecoder().decode(Bun.gunzipSync(Bun.gzipSync("native")))];`,
					undefined,
					hooks,
				),
			).toEqual([nativeBun.hash("native"), "native"]);
			expect(
				await runtime.run('"use strict"; (function () { return this === undefined; })();', undefined, hooks),
			).toBe(true);
			expect(await runtime.run('"use strict"; const Bun = { answer: 19 }; Bun.answer;', undefined, hooks)).toBe(19);
			expect(await runtime.run("((Bun) => Bun.answer)({ answer: 17 });", undefined, hooks)).toBe(17);
			await runtime.run("var persistedBunCellValue = 8;", undefined, hooks);
			expect(await runtime.run("persistedBunCellValue + 1;", undefined, hooks)).toBe(9);
			expect(Object.getOwnPropertyDescriptor(globalThis, "Bun")).toEqual(before.Bun);
			expect(Object.getOwnPropertyDescriptor(nativeBun, "plugin")).toEqual(nativePlugin);
			runtime.dispose();
			expectGlobalsRestored(before);
			expect(Object.getOwnPropertyDescriptor(nativeBun, "plugin")).toEqual(nativePlugin);
		} finally {
			delete (globalThis as Record<string, unknown>).persistedBunCellValue;
			runtime.dispose();
			restoreGlobals(before);
		}
	});

	it("restores configurable host accessors after switching and disposing runtime owners", async () => {
		const key = "__omp_descriptor_probe__";
		const before = Object.getOwnPropertyDescriptor(globalThis, key);
		const host = { get: () => "host", enumerable: false, configurable: true };
		Object.defineProperty(globalThis, key, host);
		let first: JsRuntime | undefined;
		let second: JsRuntime | undefined;
		try {
			first = new JsRuntime({
				initialCwd: process.cwd(),
				sessionId: "descriptor-first",
				extraGlobals: { [key]: "first" },
			});
			second = new JsRuntime({
				initialCwd: process.cwd(),
				sessionId: "descriptor-second",
				extraGlobals: { [key]: "second" },
			});
			expect(await first.run(key, undefined, hooks)).toBe("first");
			expect(await second.run(key, undefined, hooks)).toBe("second");
			second.dispose();
			expect(await first.run(key, undefined, hooks)).toBe("first");
			first.dispose();
			expect(Object.getOwnPropertyDescriptor(globalThis, key)).toEqual({ ...host, set: undefined });
		} finally {
			second?.dispose();
			first?.dispose();
			if (before) Object.defineProperty(globalThis, key, before);
			else delete (globalThis as Record<string, unknown>)[key];
		}
	});

	it("rolls back failed initialization without stranding an owner or breaking an existing runtime", async () => {
		const before = snapshotGlobals();
		const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId: "surviving-initialization" });
		const installed = snapshotGlobals();
		const failure = new Error("extra global initialization failed");
		const extraGlobals = {
			get __omp_failed_install__(): unknown {
				throw failure;
			},
		};
		try {
			expect(
				() => new JsRuntime({ initialCwd: process.cwd(), sessionId: "failed-initialization", extraGlobals }),
			).toThrow(failure);
			expectGlobalsRestored(installed);
			expect(Object.hasOwn(globalThis, "__omp_failed_install__")).toBe(false);
			expect(
				() =>
					new JsRuntime({
						initialCwd: process.cwd(),
						sessionId: "readonly-initialization",
						extraGlobals: { Infinity: 0 },
					}),
			).toThrow();
			expectGlobalsRestored(installed);
			expect(await runtime.run("6 * 7;", undefined, hooks)).toBe(42);
			runtime.dispose();
			expectGlobalsRestored(before);
		} finally {
			runtime.dispose();
			restoreGlobals(before);
		}
	});

	let before: Map<string, { exists: boolean; value: unknown }>;
	const runtimes: JsRuntime[] = [];
	const create = (sessionId: string) => {
		const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId });
		runtimes.push(runtime);
		return runtime;
	};

	beforeEach(() => {
		before = new Map(GLOBAL_KEYS.map(key => [key, { exists: key in globals, value: globals[key] }]));
	});

	afterEach(() => {
		for (const runtime of runtimes.splice(0)) runtime.dispose();
		for (const [key, state] of before) {
			if (state.exists) globals[key] = state.value;
			else delete globals[key];
		}
	});

	it("keeps newer same-realm runtime globals after disposing an older runtime, then restores the originals", () => {
		const first = create("first");
		const firstImport = globals.__omp_import__;
		expect(typeof firstImport).toBe("function");
		expect(typeof globals.read).toBe("function");
		const second = create("second");
		const secondImport = globals.__omp_import__;
		expect(secondImport).not.toBe(firstImport);

		first.dispose();
		expect(globals.__omp_import__).toBe(secondImport);
		expect(globals.__omp_helpers__).toBe(second.helpers);
		expect(typeof globals.read).toBe("function");

		second.dispose();
		for (const key of ["__omp_import__", "read"]) {
			const state = before.get(key)!;
			if (state.exists) expect(globals[key]).toBe(state.value);
			else expect(key in globals).toBe(false);
		}
	});

	it("reactivates older same-realm runtime globals when no other run is active", async () => {
		const first = create("first-reactivated");
		const second = create("second-reactivated");
		expect(globals.__omp_helpers__).toBe(second.helpers);
		first.setCwd(process.cwd());
		expect(globals.__omp_helpers__).toBe(first.helpers);
		first.setRunScope({ reactivatedProbe: 7 });
		expect(globals.reactivatedProbe).toBe(7);
		expect(await first.run("1 + 6;", undefined, hooks)).toBe(7);
		second.setCwd(process.cwd());
		expect(globals.__omp_helpers__).toBe(second.helpers);
	});

	it("defers cross-runtime setCwd while another same-realm runtime is running", async () => {
		const first = create("first-overlap");
		const second = create("second-overlap");
		const gate = Promise.withResolvers<void>();
		const pendingCwd = `${process.cwd()}/pending-same-realm-cwd`;

		second.setRunScope({ gate: gate.promise });
		const activeSecond = second.run("await gate;", undefined, hooks);
		try {
			// Local cwd may be stamped without stealing the active realm.
			first.setCwd(pendingCwd);
			expect(first.cwd).toBe(pendingCwd);
			expect(globals.__omp_helpers__).toBe(second.helpers);
			await expect(first.run("1", undefined, hooks)).rejects.toThrow(
				"Cannot run code while another same-realm JS runtime is running",
			);
		} finally {
			gate.resolve();
			await activeSecond;
		}
		// The deferred cwd must reach this runtime's next run WITHOUT a second
		// setCwd: the saved __omp_session__ stack entry carries the new value.
		expect(await first.run("__omp_session__.cwd", undefined, hooks)).toBe(pendingCwd);
		expect(first.cwd).toBe(pendingCwd);
		expect(globals.__omp_helpers__).toBe(first.helpers);
		expect(globals.__omp_session__).toMatchObject({ cwd: pendingCwd });
	});

	it("setCwd on a disposed runtime still throws", () => {
		const runtime = create("disposed-setcwd");
		runtime.dispose();
		expect(() => runtime.setCwd(process.cwd())).toThrow("Cannot set cwd on a disposed JS runtime");
	});
});
