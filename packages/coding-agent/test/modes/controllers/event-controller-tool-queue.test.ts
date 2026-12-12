import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { assistant, useEventControllerEnv } from "../../helpers/t-coding-agen-1";
import { feed, messageUpdate, toolStart } from "../../helpers/tcodingagen17";

useEventControllerEnv();
describe("exclusive native tool calls before execution", () => {
	it("keeps the second MCP call pending after final arguments until that call's own start", async () => {
		const args = [
			{ action: "grep_all", pattern: "Broken", scope: "game.StarterPlayer" },
			{ action: "get_source", instancePath: "game.Workspace.Thumper" },
		];
		const names = ["mcp__ecoport_search", "mcp__ecoport_scripts"] as const;
		const tools: Record<string, AgentTool> = Object.fromEntries(
			names.map((name, i) => [
				name,
				{
					name,
					label: i === 0 ? "ecoport/search" : "ecoport/scripts",
					description: "Search the fixture project",
					parameters: type({}),
					execute: async () => ({ content: [{ type: "text" as const, text: "fixture result" }] }),
				},
			]),
		);
		const message = assistant(
			names.map((name, i) => ({ type: "toolCall", id: `call-${i}`, name, arguments: args[i]! })),
			{ stopReason: "toolUse" },
		);
		const ctx = createInteractiveModeContext({
			streamingMessage: message,
			session: { getToolByName: name => tools[name], hasBuiltInTool: () => false },
		});
		ctx.settings.set("display.smoothStreaming", false);
		ctx.streaming = ctx.presentAssistant();
		const controller = new EventController(ctx);
		try {
			await feed(controller, messageUpdate(message));
			const first = ctx.pendingTools.get("call-0")?.call;
			const second = ctx.pendingTools.get("call-1")?.call;
			if (!first || !second) throw new Error("Expected both native MCP cards");
			expect(first.status()).toBe("pending");
			expect(second.status()).toBe("pending");
			const pendingSecond = second.state();
			await feed(controller, { type: "message_end", message });
			expect(first.state().argsComplete).toBe(true);
			expect(second.state().argsComplete).toBe(true);
			expect(first.status()).toBe("pending");
			expect(second.status()).toBe("pending");
			await feed(controller, toolStart("call-0", names[0], args[0]));
			expect(first.status()).toBe("running");
			expect(second.status()).toBe("pending");
			expect(second.state().executionStarted).toBe(pendingSecond.executionStarted);
			const text = renderTranscript(ctx).join("\n");
			expect(text.match(/ecoport\/search/g)).toHaveLength(1);
			expect(text.match(/ecoport\/scripts/g)).toHaveLength(1);
			await feed(controller, toolStart("call-1", names[1], args[1]));
			expect(second.status()).toBe("running");
		} finally {
			controller.dispose();
			ctx.shell.transcript.clear();
			ctx.shell.overlays.closeAll();
			ctx.shell.surface.dispose();
			await ctx.sessionManager.close();
		}
	});
});
