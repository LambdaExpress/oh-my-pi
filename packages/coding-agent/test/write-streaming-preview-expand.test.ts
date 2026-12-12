import { describe, expect, it } from "bun:test";
import {
	decodeStreamedToolArgs,
	streamingStringKeysForTool,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/tool-args-reveal";
import "../src/ui/tools";
import "../src/ui/styles/tools";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { renderRows } from "./helpers/mode-terminal";

describe("streamed write args decode", () => {
	it("shows content grown past the last throttled parse when rebuilt mid-stream", () => {
		// Provider-parsed args lag the raw buffer during a transcript rebuild.
		const staleContent = "line before throttle";
		const seenByProvider = `{"path":"/tmp/foo.ts","content":"${staleContent}`;
		const partialJson = `${seenByProvider}\\nGROWN_TAIL_SENTINEL`;
		const staleProviderArgs = { path: "/tmp/foo.ts", content: staleContent };

		const renderArgs = decodeStreamedToolArgs(partialJson, {
			rawInput: false,
			fullArgs: staleProviderArgs,
			streamingStringKeys: streamingStringKeysForTool("write", false),
		});

		expect(renderArgs).toMatchObject({
			path: staleProviderArgs.path,
			content: `${staleContent}\nGROWN_TAIL_SENTINEL`,
			__partialJson: partialJson,
		});
	});
});

describe("write node preview disclosure", () => {
	it("budgets collapsed streaming write previews by wrapped visual rows", () => {
		const head = "HIDDEN_WRITE_HEAD";
		const tail = "VISIBLE_WRITE_TAIL";
		const content = `${head} ${"界".repeat(640)}\n${tail}`;
		const call = new ToolCall({ id: "streaming-write", name: "write", args: { path: "narrow.ts", content } });
		try {
			for (const columns of [60, 32]) {
				const collapsed = renderRows(() => ToolBlock({ call }), columns).filter(line => line.trim());
				expect(collapsed.length).toBeLessThanOrEqual(18);
				expect(collapsed.join("\n")).toContain(tail);
				expect(collapsed.join("\n")).not.toContain(head);
				expect(collapsed.join("\n")).toContain("earlier line");
				for (const line of collapsed) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
			}
			call.setExpanded(true);
			const expanded = renderRows(() => ToolBlock({ call }), 60).join("\n");
			expect(expanded).toContain(head);
			expect(expanded).toContain(tail);
			expect(expanded).not.toContain("earlier line");
		} finally {
			call.dispose();
		}
	});

	it("renders decoded raw partial content instead of stale provider-parsed content", () => {
		const stale = { path: "growing.ts", content: "const first = 1;" };
		const raw = '{"path":"growing.ts","content":"const first = 1;\\nconst second = 2;';
		const call = new ToolCall({ id: "raw-write", name: "write", args: stale });
		try {
			call.updateArgs(
				decodeStreamedToolArgs(raw, {
					rawInput: false,
					fullArgs: stale,
					streamingStringKeys: streamingStringKeysForTool("write", false),
				}),
			);
			expect(renderRows(() => ToolBlock({ call }), 100).join("\n")).toContain("const second = 2;");
			expect(stale.content).toBe("const first = 1;");
		} finally {
			call.dispose();
		}
	});

	it("marks hidden lines in a collapsed final write preview and reveals its last line when expanded", () => {
		const content = [...Array.from({ length: 14 }, (_, i) => `line ${i + 1}`), "FINAL_WRITE_TAIL"].join("\n");
		const call = new ToolCall({ id: "final-write", name: "write", args: { path: "complete.txt", content } });
		try {
			call.setArgsComplete();
			call.setExecutionStarted();
			call.updateResult({ content: [{ type: "text", text: "Written" }] }, false);
			const collapsed = renderRows(() => ToolBlock({ call }), 100).join("\n");
			expect(collapsed).toContain("9 more lines");
			expect(collapsed).not.toContain("FINAL_WRITE_TAIL");
			call.setExpanded(true);
			const expanded = renderRows(() => ToolBlock({ call }), 100).join("\n");
			expect(expanded).toContain("FINAL_WRITE_TAIL");
			expect(expanded).not.toContain("more lines");
		} finally {
			call.dispose();
		}
	});
});
