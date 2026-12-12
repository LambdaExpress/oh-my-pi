import { afterAll, afterEach, describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import {
	disposePyToolBridge,
	ensurePyToolBridge,
	registerPyToolBridge,
} from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { collectHooks, PYTHON_INTEGRATION, sharedJsRuntime } from "../helpers/codingagen-11";
import { resolveTestPythonPath } from "../helpers/codingagen-18";

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

describe("bridged tool image display", () => {
	const rt = sharedJsRuntime("tool-bridge-image-test");

	// A bridged `tool.read()` on an image must reach the model as a real image block, not a base64 blob in the value.
	it.each<[unknown, EvalDisplayOutput[], unknown]>([
		[
			{ text: "1024x768 png", images: [{ mimeType: "image/png", data: PNG_BASE64 }] },
			[{ type: "image", data: PNG_BASE64, mimeType: "image/png" }],
			{ text: "1024x768 png", images: "(1 image displayed)" },
		],
		[{ text: "plain", details: { lines: 3 } }, [], { text: "plain", details: { lines: 3 } }],
	])("displays bridged images and strips their payload from %j", async (reply, displayed, value) => {
		const { hooks, displays } = collectHooks(async () => reply);
		expect(await rt().run("await tool.read({ path: 'x' })", undefined, hooks)).toEqual(value);
		expect(displays).toEqual(displayed);
	});
});

describe("functions.<name> in JS cells", () => {
	const rt = sharedJsRuntime("tool-bridge-functions-alias-test");

	it("runs the same host tool call as tool.<name>", async () => {
		const calls: [string, unknown][] = [];
		const { hooks } = collectHooks(async (name, args) => {
			calls.push([name, args]);
			return "contents";
		});
		expect(await rt().run("await functions.read({ path: 'a.ts' })", undefined, hooks)).toBe("contents");
		expect(calls).toEqual([["read", { path: "a.ts" }]]);
	});
});
function createPatchSession(cwd: string): {
	owner: AgentSession;
	session: ToolSession;
	setPermission: (permission: "allow_once" | "reject_once") => void;
} {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"edit.mode": "apply_patch",
		"edit.enforceSeenLines": false,
		"edit.fuzzyMatch": false,
	});
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		enableLsp: false,
		settings,
		getToolByName: name => owner.getToolByName(name),
		getToolForEvalBridge: name => owner.getToolForEvalBridge(name),
		getEvalBridgeToolNames: () => owner.getEvalBridgeToolNames(),
	};
	const edit = new EditTool(session, "apply_patch") as unknown as AgentTool;
	const { session: owner } = createTestSession({
		tools: [edit],
		settings,
		sessionManager: SessionManager.inMemory(cwd),
		config: {
			memoryEnabled: false,
			toolRegistry: new Map([[edit.name, edit]]),
			builtInToolNames: [edit.name],
			rebuildSystemPrompt: async () => ({ systemPrompt: [] }),
		},
	});
	let permission: "allow_once" | "reject_once" = "allow_once";
	owner.setClientBridge({
		capabilities: { requestPermission: true },
		async requestPermission() {
			return { outcome: "selected", optionId: permission, kind: permission };
		},
	});
	return {
		owner,
		session,
		setPermission: value => {
			permission = value;
		},
	};
}

type PatchInvocation = { ok: true; value: unknown } | { ok: false; error: string };

interface PatchRuntime {
	invoke(args: Record<string, unknown>): Promise<PatchInvocation>;
	dispose(): Promise<void>;
}

async function createPatchRuntime(language: "js" | "py", session: ToolSession): Promise<PatchRuntime> {
	const sessionId = crypto.randomUUID();
	if (language === "js") {
		const runtime = new JsRuntime({ initialCwd: session.cwd, sessionId });
		const { hooks } = collectHooks((name, args) => callSessionTool(name, args, { session }));
		return {
			invoke: args =>
				runtime.run(
					`await (async () => {
						try {
							return { ok: true, value: await tool.apply_patch(${JSON.stringify(args)}) };
						} catch (error) {
							return { ok: false, error: String(error) };
						}
					})()`,
					undefined,
					hooks,
				) as Promise<PatchInvocation>,
			async dispose() {
				runtime.dispose();
			},
		};
	}
	const bridge = await ensurePyToolBridge();
	const kernel = await PythonKernel.start({
		cwd: session.cwd,
		interpreter: resolveTestPythonPath(),
		env: {
			PI_TOOL_BRIDGE_URL: bridge.url,
			PI_TOOL_BRIDGE_TOKEN: bridge.token,
			PI_TOOL_BRIDGE_SESSION: sessionId,
		},
	});
	return {
		async invoke(args) {
			const runId = crypto.randomUUID();
			const unregister = registerPyToolBridge(sessionId, runId, { toolSession: session });
			let output = "";
			try {
				const result = await kernel.execute(
					[
						"import json",
						"try:",
						`    value = await tool.apply_patch(json.loads(${JSON.stringify(JSON.stringify(args))}))`,
						"except Exception as error:",
						"    result = {'ok': False, 'error': str(error)}",
						"else:",
						"    result = {'ok': True, 'value': value}",
						"print(json.dumps(result))",
					].join("\n"),
					{
						id: runId,
						timeoutMs: 10_000,
						onChunk: chunk => {
							output += chunk;
						},
					},
				);
				if (result.cancelled || result.timedOut || result.kernelKilled) {
					throw new Error("Python 补丁场景被取消或内核终止");
				}
				if (result.status === "error") {
					throw new Error(result.error?.value ?? output);
				}
				return JSON.parse(output) as PatchInvocation;
			} finally {
				unregister();
			}
		},
		async dispose() {
			await kernel.shutdown();
		},
	};
}

describe("Eval apply_patch 真实文件分派", () => {
	afterAll(async () => {
		await disposePyToolBridge();
	});

	// Match the real-kernel integration budget; cell deadlines stay 10s.
	afterEach(disposeTestSessions);

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language} 按公开名称执行补丁并保留校验、错误和启用状态约束`,
			async () => {
				using dir = TempDir.createSync("@omp-eval-patch-");
				const target = dir.join("衣服 » 文件.txt");
				await Bun.write(target, "alpha\nbeta\n");
				const fixture = createPatchSession(dir.absolute());
				let runtime: PatchRuntime | undefined;
				try {
					runtime = await createPatchRuntime(language, fixture.session);
					const patch = [
						"*** Begin Patch",
						"*** Update File: 衣服 » 文件.txt",
						"@@",
						"-alpha",
						"+changed",
						" beta",
						"*** End Patch",
						"",
					].join("\n");
					expect(await runtime.invoke({ input: patch })).toMatchObject({ ok: true });
					expect(await Bun.file(target).text()).toBe("changed\nbeta\n");

					expect(await runtime.invoke({})).toMatchObject({ ok: false });
					expect(await runtime.invoke({ input: null })).toMatchObject({ ok: false });
					expect(await runtime.invoke({ input: "not a patch" })).toMatchObject({
						ok: true,
						value: { hasError: true },
					});
					const mismatch = patch.replace("-alpha", "-missing-content-that-is-not-in-this-file");
					expect(await runtime.invoke({ input: mismatch })).toMatchObject({ ok: true, value: { hasError: true } });
					expect(await Bun.file(target).text()).toBe("changed\nbeta\n");

					await fixture.owner.setActiveToolsByName([]);
					expect(await runtime.invoke({ input: patch })).toMatchObject({ ok: false });
					expect(await Bun.file(target).text()).toBe("changed\nbeta\n");
				} finally {
					await runtime?.dispose();
					await fixture.owner.dispose();
				}
			},
			30_000,
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language} 的补丁删除遵守正常 ACP 拒绝与批准流程`,
			async () => {
				using dir = TempDir.createSync("@omp-eval-patch-permission-");
				const target = dir.join("protected.txt");
				await Bun.write(target, "protected\n");
				const fixture = createPatchSession(dir.absolute());
				let runtime: PatchRuntime | undefined;
				try {
					runtime = await createPatchRuntime(language, fixture.session);
					const patch = "*** Begin Patch\n*** Delete File: protected.txt\n*** End Patch\n";
					fixture.setPermission("reject_once");
					expect(await runtime.invoke({ input: patch })).toMatchObject({ ok: false });
					expect(await Bun.file(target).text()).toBe("protected\n");

					fixture.setPermission("allow_once");
					expect(await runtime.invoke({ input: patch })).toMatchObject({ ok: true });
					expect(await Bun.file(target).exists()).toBe(false);
				} finally {
					await runtime?.dispose();
					await fixture.owner.dispose();
				}
			},
			30_000,
		);
	}
});
