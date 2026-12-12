import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MCPToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import { jsx } from "@oh-my-pi/pi-tui";
import type { InteractiveModeContext } from "../../../src/modes/types";
import type { LegacyToolRenderer } from "../../../src/ui/tools/legacy";
import { ToolCall, type ToolCallResult } from "../../../src/ui/transcript/tool-block";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { toolCallText } from "../../helpers/tool-text";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

/** A context whose session owns no built-in tools (every call is an extension's). */
function extensionContext(): InteractiveModeContext {
	return createInteractiveModeContext({ session: { hasBuiltInTool: () => false } });
}

/** Present an extension call through the host's real renderer bridge. */
function presentExtensionCall(tool: AgentTool, args: unknown, result?: string | ToolCallResult): string {
	const ctx = extensionContext();
	try {
		const pending = ctx.presentToolCall({ name: tool.name, args, tool, id: "call-1", cwd: process.cwd() });
		pending.setArgsComplete("call-1");
		pending.setExecutionStarted("call-1");
		if (result !== undefined)
			pending.updateResult(
				typeof result === "string" ? { content: [{ type: "text", text: result }] } : result,
				false,
				"call-1",
			);
		return renderTranscript(ctx, 120).join("\n");
	} finally {
		ctx.shell.transcript.clear();
		ctx.shell.overlays.closeAll();
		ctx.shell.surface.dispose();
	}
}

/** Paint a built-in call's final card through ToolBlock, then retire its reactive scope. */
function presentBuiltIn(name: string, args: unknown, result: ToolCallResult): string {
	const call = new ToolCall({ id: "call-1", name, args, shellVisualization: false });
	try {
		call.setArgsComplete();
		call.setExecutionStarted();
		call.updateResult(result, false);
		return toolCallText(call);
	} finally {
		call.dispose();
	}
}

/** A rows object whose painting throws (a renderer that broke at draw time). */
const throwingRows = {
	render(): readonly string[] {
		throw new TypeError("th.bold is not a function");
	},
};

describe("extension tool cards", () => {
	it.each(["renderCall", "renderResult"])(
		"keeps the card drawable when a %s rows object throws while painting",
		hook => {
			const tool = {
				name: "crashy_renderer",
				label: "Crashy Renderer",
				description: "renders",
				parameters: { type: "object", additionalProperties: true },
				[hook]: () => throwingRows,
				async execute() {
					return { content: [{ type: "text", text: "raw" }] };
				},
			} as unknown as AgentTool;
			expect(presentExtensionCall(tool, {}, "raw result")).toContain("th.bold is not a function");
		},
	);

	it("renders a same-named extension tool result with the generic card, not the built-in's", () => {
		const resultText = "recalled postgres memory";
		const tool = {
			name: "recall",
			label: "Extension Recall",
			description: "recalls external memory",
			parameters: { type: "object", additionalProperties: true },
			async execute() {
				return { content: [{ type: "text", text: resultText }] };
			},
		} as unknown as AgentTool;
		const rendered = presentExtensionCall(tool, { query: "project context" }, resultText);
		expect(rendered).toContain("Extension Recall");
		expect(rendered).toContain(resultText);
		expect(rendered).not.toContain("no matches");
	});
});

describe("ToolCall merged abort rendering", () => {
	it("keeps identifying call arguments above generic signal-abort output", () => {
		const fixtures = [
			{ name: "glob", args: { path: "src/audit-*.ts" }, expected: ["src/audit-*.ts"] },
			{
				name: "grep",
				args: { pattern: "renderer-audit-token", path: "src", case: true, gitignore: true },
				expected: ["renderer-audit-token", "src"],
			},
			{
				name: "todo",
				args: { op: "append", phase: "Audit", items: ["renderer audit item"] },
				expected: ["append", "Audit"],
			},
			{
				name: "goal",
				args: { op: "create", objective: "Audit merged rendering", token_budget: 2048 },
				expected: ["Audit merged rendering"],
			},
			{
				name: "ask",
				args: {
					html: '<form><fieldset><legend>Which renderer?</legend><label><input type="radio" name="renderer" value="merged"> Merged</label><label><input type="radio" name="renderer" value="separate"> Separate</label></fieldset></form>',
				},
				expected: ["Which renderer?"],
			},
			{
				name: "web_search",
				args: { query: "renderer abort behavior" },
				expected: ["renderer abort behavior"],
			},
		] as const;
		const missing: string[] = [];

		for (const fixture of fixtures) {
			const original = structuredClone(fixture.args);
			const rendered = presentBuiltIn(fixture.name, fixture.args, {
				content: [{ type: "text", text: "aborted" }],
				details: {},
				isError: true,
			});
			expect(fixture.args).toEqual(original);
			for (const expected of [...fixture.expected, "aborted"]) {
				if (!rendered.includes(expected)) missing.push(`${fixture.name}: ${expected}`);
			}
		}

		expect(missing).toEqual([]);
	});

	it("renders an abandoned PowerShell call as one frame with abort in its output", () => {
		const script = "Write-Output 'abort-card-sentinel'";
		const rendered = presentBuiltIn(
			"pwsh",
			{ script },
			{
				content: [{ type: "text", text: "aborted" }],
				details: {},
				isError: true,
			},
		);
		expect(rendered.match(/abort-card-sentinel/g)).toHaveLength(1);
		expect(rendered.match(/aborted/g)).toHaveLength(1);
	});

	it("preserves generic signal-abort arguments for a custom merged renderer", () => {
		const tool: AgentTool & LegacyToolRenderer = {
			name: "custom_lookup",
			label: "Custom Lookup",
			description: "looks up a custom target",
			parameters: { type: "object", additionalProperties: true },
			mergeCallAndResult: true,
			renderCall(args: unknown) {
				const target =
					args && typeof args === "object" && "target" in args && typeof args.target === "string"
						? args.target
						: "";
				return jsx("text", { text: `Custom Lookup ${target}` });
			},
			renderResult(result: ToolCallResult) {
				return jsx("text", { text: result.content.find(block => block.type === "text")?.text ?? "" });
			},
			async execute() {
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const rendered = presentExtensionCall(
			tool,
			{ target: "renderer-target" },
			{
				content: [{ type: "text", text: "aborted" }],
				details: {},
				isError: true,
			},
		);
		expect(rendered).toContain("Custom Lookup renderer-target");
		expect(rendered).toContain("aborted");
	});

	it("leaves normal merged success and direct errors result-only", () => {
		const successRendered = presentBuiltIn(
			"glob",
			{ path: "src/audit-*.ts" },
			{
				content: [{ type: "text", text: "src/audit-result.ts" }],
				details: { fileCount: 1, files: ["src/audit-result.ts"] },
			},
		);
		expect(successRendered.match(/src\/audit-\*\.ts/g)).toHaveLength(1);
		expect(successRendered).toContain("src/audit-result.ts");

		for (const fixture of [
			{ name: "glob", args: { path: "src/direct-error-*.ts" } },
			{ name: "grep", args: { pattern: "direct-error-token", path: "src" } },
		]) {
			const rendered = presentBuiltIn(fixture.name, fixture.args, {
				content: [{ type: "text", text: "ordinary direct failure: Aborted: Signal" }],
				details: {},
				isError: true,
			});
			expect(rendered).toContain("ordinary direct failure: Aborted: Signal");
		}
	});

	it("keeps a mounted abort's bound arguments and raw output in its delegated renderer", () => {
		const result: ToolCallResult = {
			content: [{ type: "text", text: "Aborted: Cancelled" }],
			details: {
				exitCode: 130,
				toolCommands: [
					{
						tool: "glob",
						mode: "execute",
						exitCode: 130,
						aborted: true,
						args: { path: "src/mounted-*.ts" },
						inner: {},
					},
				],
			},
			isError: true,
		};
		const original = structuredClone(result);
		const rendered = presentBuiltIn("bash", { command: 'glob --path "$TARGET"' }, result);

		expect(rendered).toContain("src/mounted-*.ts");
		expect(rendered.match(/Aborted: Cancelled/g)).toHaveLength(1);
		expect(result).toEqual(original);
	});
});

describe("MCP result Markdown rendering", () => {
	const details: MCPToolDetails = {
		serverName: "context-mode",
		mcpToolName: "ctx_search",
	};

	/** The expanded card of an MCP call returning `text`; `markdown`: `mcp.renderMarkdownResults`. */
	function mcpText(text: string, markdown = true): string {
		const call = new ToolCall({
			id: "call-1",
			name: "mcp__context-mode_ctx_search",
			args: {},
			mcpMarkdown: markdown,
		});
		call.setArgsComplete();
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text }], details }, false);
		call.setExpanded(true);
		try {
			return toolCallText(call, 80);
		} finally {
			call.dispose();
		}
	}

	it("renders inline Markdown when the setting is on", () => {
		const rendered = mcpText("**bold result** and `code`");
		expect(rendered).toContain("bold result and code");
		expect(rendered).not.toContain("**bold result**");
		expect(rendered).not.toContain("`code`");
	});

	it("keeps Markdown syntax literal when the setting is disabled", () => {
		expect(mcpText("**bold result**", false)).toContain("**bold result**");
	});

	it("preserves structured JSON rendering when Markdown is enabled", () => {
		const rendered = mcpText('{"status":"**ok**"}');
		expect(rendered).toContain("status");
		expect(rendered).toContain("**ok**");
	});
});
