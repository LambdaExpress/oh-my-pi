import { describe, expect, it } from "bun:test";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "../../src/modes/controllers/tool-args-reveal";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { findChild } from "../../src/ui/styles/tools/bash";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { toolCallText } from "../helpers/tool-text";

describe("code preview nodes prefer streamed JSON", () => {
	it.each([
		{ name: "pwsh", field: "script", stale: "Write-Output 'stale'", streamed: "Write-Output 'streamed" },
		{ name: "eval", field: "code", stale: "return 'stale';", streamed: "return 'streamed';" },
	])("uses the live argument stream for $name instead of stale decoded args", ({ name, field, stale, streamed }) => {
		const fullArgs: Record<string, unknown> = { ...(name === "eval" ? { language: "js" } : {}), [field]: stale };
		const partialJson = `{${name === "eval" ? '"language":"js",' : ""}"${field}":${JSON.stringify(streamed).slice(0, -1)}`;
		const call = new ToolCall({ id: "partial", name, args: fullArgs });
		try {
			call.updateArgs(
				decodeStreamedToolArgs(partialJson, {
					rawInput: false,
					fullArgs,
					streamingStringKeys: streamingStringKeysForTool(name, false),
				}),
			);
			const rendered = toolCallText(call, 120);
			expect(rendered).toContain("streamed");
			expect(rendered).not.toContain("stale");
			if (name === "pwsh") expect(call.view()?.head?.command).toContain(streamed);
			expect(fullArgs[field]).toBe(stale);
		} finally {
			call.dispose();
		}
	});

	it("keeps the PowerShell source, environment and cwd in one language-correct run across completion", () => {
		const script = "$value = 'SOURCE_SENTINEL'\nWrite-Output $value";
		const call = new ToolCall({
			id: "pwsh-run",
			name: "pwsh",
			args: { script, env: { NAME: "O'Brien" }, cwd: "folder with space" },
		});
		createRoot(dispose => {
			try {
				const node = ToolBlock({ call });
				if (!isUiNode(node)) throw new Error("Expected a tool node");
				expect(findChild(node, "input")?.props()).toMatchObject({ lang: "powershell" });
				const pending = toolCallText(call, 120);
				expect(pending).toContain("$env:NAME='O''Brien';");
				expect(pending).toContain("Set-Location -LiteralPath '");
				expect(pending).toContain("folder with space';");
				call.setExecutionStarted();
				call.updateResult(
					{ content: [{ type: "text", text: "OUTPUT_SENTINEL" }], details: { exitCode: 0 } },
					false,
				);
				const completed = toolCallText(call, 120);
				expect(completed.match(/SOURCE_SENTINEL/g)).toHaveLength(1);
				expect(completed.match(/OUTPUT_SENTINEL/g)).toHaveLength(1);
				expect(findChild(node, "input")?.props()).toMatchObject({ lang: "powershell" });
			} finally {
				dispose();
				call.dispose();
			}
		});
	});
});
