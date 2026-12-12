import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter, sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { splitAddressableFileLines } from "@oh-my-pi/pi-coding-agent/tools/hashline-format";
import { getToolConversationState } from "@oh-my-pi/pi-coding-agent/tools/tool-state";

function createSession(): ToolSession {
	const session: ToolSession = {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	};
	const evalTool = new EvalTool(session);
	session.getToolByName = name => (name === "eval" ? (evalTool as unknown as AgentTool) : undefined);
	return session;
}

describe("help documentation read selectors", () => {
	it("selects lines from the same eval helpers topic instead of including the selector in its name", async () => {
		const session = createSession();
		const resource = await InternalUrlRouter.instance().resolve(
			"help://eval/helpers",
			sessionResolveContext(session),
		);
		const lines = splitAddressableFileLines(resource.content.toString());
		const result = await new ReadTool(session).execute("read-eval-helpers-range", {
			path: "help://eval/helpers:1-140",
		});

		const display = result.details?.displayContent;
		if (!display?.lineNumbers) throw new Error("The documentation range lost its line provenance");
		expect(display.text).toStartWith(lines.slice(0, 140).join("\n"));
		expect(display.startLine).toBe(1);
		expect(display.lineNumbers).toEqual(
			Array.from({ length: display.text.split("\n").length }, (_, index) => index + 1),
		);
		expect(result.details?.totalLines).toBe(lines.length);
		expect(getToolConversationState(session).editStore).toBeUndefined();
	});

	it("honors both raw selector orders for a bounded topic slice", async () => {
		const session = createSession();
		const resource = await InternalUrlRouter.instance().resolve(
			"help://eval/helpers",
			sessionResolveContext(session),
		);
		const expected = `${resource.content.toString().split("\n").slice(2, 7).join("\n")}\n`;
		const tool = new ReadTool(session);
		const leadingRaw = await tool.execute("read-eval-leading-raw", { path: "help://eval/helpers:raw:3-7" });
		const trailingRaw = await tool.execute("read-eval-trailing-raw", { path: "help://eval/helpers:3-7:raw" });

		expect(leadingRaw.details?.displayContent).toEqual({
			text: expected,
			startLine: 3,
			lineNumbers: [3, 4, 5, 6, 7],
		});
		expect(leadingRaw.content).toEqual(trailingRaw.content);
		expect(leadingRaw.content[0]).toEqual({ type: "text", text: expect.stringContaining(expected) });
	});

	it("returns the raw tail of the topic without line prefixes", async () => {
		const session = createSession();
		const resource = await InternalUrlRouter.instance().resolve(
			"help://eval/helpers",
			sessionResolveContext(session),
		);
		const source = resource.content.toString();
		const lines = splitAddressableFileLines(source);
		const expected = lines.slice(-2).join("\n") + (source.endsWith("\n") ? "\n" : "");
		const result = await new ReadTool(session).execute("read-eval-raw-tail", { path: "help://eval/helpers:raw:-2" });

		expect(result.content).toEqual([{ type: "text", text: expected }]);
		expect(result.details?.displayContent?.startLine).toBe(lines.length - 1);
	});
});
