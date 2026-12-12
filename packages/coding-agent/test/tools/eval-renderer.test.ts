import { describe, expect, it } from "bun:test";
import { toolCall, toolCallText } from "../helpers/tool-text";

function rendered(output: string): string {
	return toolCallText(
		toolCall({
			name: "eval",
			args: { language: "python", code: "print('value')" },
			partial: true,
			expanded: true,
			result: {
				content: [],
				details: {
					language: "python",
					cells: [{ index: 0, code: "print('value')", language: "python", output, status: "running" }],
				},
			},
		}),
		80,
	);
}
describe("eval output nodes", () => {
	it("omits terminal blank output rows and retains interior blanks", () => {
		expect(rendered("running 10\n")).toBe(rendered("running 10"));
		expect(rendered("a\n\nb\n")).toBe(rendered("a\n\nb"));
		expect(rendered("a\n\nb")).not.toBe(rendered("a\nb"));
	});
	it("retains a wrapped code preview and its abort output", () => {
		const code = 'const previewValue = "abcdefghijklmnopqrstuvwxyz0123456789";';
		const call = toolCall({
			name: "eval",
			args: { language: "js", code },
			expanded: true,
			result: {
				content: [{ type: "text", text: "aborted" }],
				isError: true,
				details: {
					language: "js",
					isError: true,
					cells: [{ index: 0, code, language: "js", output: "aborted", status: "error" }],
				},
			},
		});
		const text = toolCallText(call, 48);
		expect(text.replace(/\s+/g, "")).toContain("abcdefghijklmnopqrstuvwxyz0123456789");
		expect(text).toContain("aborted");
		expect(text.split("\n").every(line => Bun.stringWidth(line) <= 48)).toBe(true);
	});
});
