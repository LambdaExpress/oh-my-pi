import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import type { EvalCellResult } from "@oh-my-pi/pi-coding-agent/eval/executor-base";
import { isEvalTimeoutControlEvent } from "@oh-my-pi/pi-coding-agent/eval/bridge-timeout";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { EVAL_BROWSER_ACTIVITY_OP, type EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { stripOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { toolText } from "../helpers/tool-text";

import { cfgToolsOutputMaxColumns } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { evalResult, toolSession } from "../helpers/ucodingagen7";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function makeSession(settings = Settings.isolated()): ToolSession {
	return toolSession("/tmp/eval-test", { settings });
}

describe("EvalTool live stdout streaming", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("classifies a browser attempt before it settles and preserves the classification on abort and failure", async () => {
		const session = makeSession();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const firstUpdate = Promise.withResolvers<EvalToolDetails>();
		const prelude: EvalPreludeDefinition = {
			name: "browser",
			documentation: "",
			javascript: "",
			python: "",
			exports: ["browser"],
			async invoke() {
				entered.resolve();
				await gate.promise;
				throw new Error("Browser connection failed");
			},
		};
		session.getEvalPreludes = () => [prelude];
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			const displayOutputs: EvalCellResult["displayOutputs"] = [];
			let output = "";
			let exitCode = 0;
			try {
				await callSessionTool(
					"__prelude__",
					{ name: "browser", parameters: { action: "open" } },
					{
						session,
						signal: options.signal,
						emitStatus: event => {
							options.onStatus?.(event);
							if (!isEvalTimeoutControlEvent(event)) displayOutputs.push({ type: "status", event });
						},
					},
				);
			} catch (error) {
				output = error instanceof Error ? error.message : String(error);
				exitCode = 1;
			}
			return evalResult(output, { exitCode, displayOutputs });
		});

		const tool = new EvalTool(session);
		const args = { language: "js" as const, code: "await browser.open(); print(1 + 2)", title: "Inspect page" };
		const controller = new AbortController();
		const execution = tool.execute("browser-entry", args, controller.signal, update => {
			if (update.details) firstUpdate.resolve(update.details);
		});
		try {
			await Promise.race([
				entered.promise,
				execution.then(result => {
					throw new Error(`Browser call settled before handler entry: ${JSON.stringify(result.content)}`);
				}),
			]);
			const liveDetails = await firstUpdate.promise;
			expect(liveDetails.hasBrowserActivity).toBe(true);
			expect(liveDetails.cells?.[0]?.status).toBe("running");
			expect(JSON.stringify(liveDetails.cells?.[0]?.output ?? "")).not.toContain(EVAL_BROWSER_ACTIVITY_OP);

			controller.abort();
			const aborted = tool.createAbortedResult("browser-entry", args, controller.signal);
			expect(aborted.isError).toBe(true);
			expect(aborted.details?.hasBrowserActivity).toBe(true);
			expect(aborted.details?.cells?.[0]?.status).toBe("error");
			expect(JSON.parse(JSON.stringify(aborted)).details.hasBrowserActivity).toBe(true);
		} finally {
			gate.resolve();
		}
		const result = await execution;
		expect(result.isError).toBe(true);
		expect(result.details?.hasBrowserActivity).toBe(true);
		expect(result.details?.cells?.[0]?.statusEvents).toContainEqual({
			op: "browser",
			error: "Browser connection failed",
		});
		expect(result.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).not.toContain(
			EVAL_BROWSER_ACTIVITY_OP,
		);
		expect(toolText({ name: "eval", args, result, expanded: true })).not.toContain(EVAL_BROWSER_ACTIVITY_OP);
	});

	it("populates the running cell's output with streamed chunks before the cell returns", async () => {
		const updates: EvalToolDetails[] = [];
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			options.onChunk?.("tick 1\n");
			return evalResult("tick 1\ntick 2\n");
		});

		const tool = new EvalTool(makeSession());
		const result = await tool.execute(
			"call-stream",
			{ language: "js", code: "for (let i = 0; i < 2; i++) print('tick ' + i)" },
			undefined,
			update => {
				if (update.details) updates.push(update.details as EvalToolDetails);
			},
		);

		const liveRunning = updates.find(
			d => d.cells?.[0]?.status === "running" && (d.cells?.[0]?.output ?? "").includes("tick 1"),
		);
		expect(liveRunning).toBeDefined();
		expect(liveRunning?.cells?.[0]?.output).not.toContain("tick 2");

		const text = result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("tick 1");
		expect(text).toContain("tick 2");
		expect(result.details?.cells?.[0]?.status).toBe("complete");
		expect(result.details?.cells?.[0]?.output).toContain("tick 2");
	});

	it("preserves the column-cap notice after rebuilding the final eval summary", async () => {
		const settings = Settings.isolated();
		cfgToolsOutputMaxColumns.set(settings, 8);
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			const output = "x".repeat(50);
			options.onChunk?.(output);
			return evalResult(output);
		});

		const result = await new EvalTool(makeSession(settings)).execute(
			"call-column-cap",
			{ language: "js", code: "print('x'.repeat(50))" },
			undefined,
			undefined,
		);

		expect(result.details?.meta?.truncation).toBeUndefined();
		expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to 8 bytes");
	});

	it.each([
		{ scenario: "without window truncation", bytes: 50, respilled: false, cancelled: false },
		{ scenario: "when the wrapper caps the preview", bytes: 2 * 1024, respilled: true, cancelled: false },
		{ scenario: "when the cell was cancelled", bytes: 50, respilled: false, cancelled: true },
	])(
		"reports capture failure $scenario without changing the cell outcome",
		async ({ bytes, respilled, cancelled }) => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-failure-"));
			const sessionManager = SessionManager.inMemory(dir);
			try {
				const settings = Settings.isolated({
					"tools.outputMaxColumns": 8,
					"tools.artifactSpillThreshold": 1,
					"tools.artifactTailBytes": 1,
					"tools.artifactHeadBytes": 0,
				});
				const session = makeSession(settings);
				session.allocateOutputArtifact = async () => ({ path: dir, id: "failed-stream" });
				const saveArtifact = vi.spyOn(sessionManager, "saveArtifact");
				const output = "x".repeat(bytes);
				vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
					options.onChunk(output);
					return evalResult(output, { exitCode: cancelled ? undefined : 0, cancelled });
				});
				const tool = wrapToolWithMetaNotice(new EvalTool(session));
				const context = { sessionManager, settings } as unknown as AgentToolContext;
				const result = await tool.execute(
					"capture-failure",
					{ language: "js", code: "print('output')" },
					undefined,
					undefined,
					context,
				);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				const body = stripOutputNotice(text, result.details?.meta);

				expect(Boolean(result.isError)).toBe(cancelled);
				expect(result.details?.cells?.[0]?.status).toBe(cancelled ? "error" : "complete");
				expect(result.details?.cells?.[0]?.exitCode).toBe(cancelled ? undefined : 0);
				expect(text).toContain("not saved completely");
				expect(text).not.toMatch(/local:\/\/\d+\.log/);
				expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024);
				expect(Boolean(result.details?.meta?.truncation)).toBe(respilled);
				expect(saveArtifact).not.toHaveBeenCalled();

				const rendered = toolText({
					name: "eval",
					args: { language: "js", code: "print('output')" },
					result,
					width: 160,
				});
				expect(rendered).toContain("not saved completely");
				expect(rendered).not.toMatch(/local:\/\/\d+\.log/);
			} finally {
				await sessionManager.close();
				await removeWithRetries(dir);
			}
		},
	);
});
