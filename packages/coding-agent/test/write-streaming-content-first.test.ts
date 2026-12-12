import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { ToolCall } from "../src/ui/transcript/tool-block";
import { toolCallText } from "./helpers/tool-text";

const calls: ToolCall[] = [];
beforeAll(() => initTheme());
afterEach(() => {
	for (const call of calls) call.dispose();
	calls.length = 0;
});

describe("write streaming preview renders when content precedes path", () => {
	it("renders streamed content before the path arrives", () => {
		const call = new ToolCall({ id: "content-first", name: "write", args: { content: "line 1\nline 2" } });
		calls.push(call);
		const text = toolCallText(call, 120);
		expect(text).toContain("line 1");
		expect(text).toContain("line 2");
		expect(call.state().argsComplete).toBe(false);
		expect(call.view()?.term?.streaming).toBe(true);
	});

	it("updates the same live card when the path arrives without losing its content", () => {
		const call = new ToolCall({ id: "streamed-path", name: "write", args: { content: "line 1\nline 2" } });
		calls.push(call);
		expect(toolCallText(call, 120)).toContain("line 1");
		call.updateArgs({ content: "line 1\nline 2", path: "/tmp/content-first.ts" });
		const text = toolCallText(call, 120);
		expect(text).toContain("content-first.ts");
		expect(text).toContain("line 1");
		expect(text).toContain("line 2");
		expect(call.view()?.term?.streaming).toBe(true);
		call.setArgsComplete();
		expect(call.view()?.term?.streaming).toBe(false);
	});

	it("does not invent a file body before either field streams", () => {
		const call = new ToolCall({ id: "empty-write", name: "write", args: {} });
		calls.push(call);
		expect(call.view()).toBeUndefined();
	});

	it("does not turn a partial peer URL into a local file preview", () => {
		const call = new ToolCall({ id: "partial-peer", name: "write", args: { path: "agent://Par" } });
		calls.push(call);
		expect(call.view()?.body).toBeUndefined();
		expect(call.view()?.head?.href).toBeUndefined();
		expect(call.view()?.term?.look).not.toBe("write");
	});
});
