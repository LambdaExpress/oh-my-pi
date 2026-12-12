/** Cursor's synthesized exec calls must replay with the results that the session actually persisted. */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { useSessionHarness } from "./helpers/agent-session-8";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const harness = useSessionHarness();

function cursorTurn(): Message[] {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "text", text: "Reading and listing:" },
			{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/foo.ts" } },
			{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "ls -1" } },
		],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: 1,
	};
	return [
		assistant,
		{
			role: "toolResult",
			toolCallId: "tc-read",
			toolName: "read",
			content: [{ type: "text", text: "READ_RESULT_MARKER content of foo.ts" }],
			isError: false,
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "tc-bash",
			toolName: "bash",
			content: [{ type: "text", text: "BASH_RESULT_MARKER file1\nfile2" }],
			isError: false,
			timestamp: 3,
		},
	];
}

describe("Cursor exec-channel transcript replay", () => {
	it("pairs synthesized bash and read calls with the real persisted results", async () => {
		const manager = SessionManager.create(harness.cwd, harness.tempDir.join("cursor-sessions"));
		try {
			const messages = cursorTurn();
			const readResult = messages[1];
			if (readResult?.role !== "toolResult") throw new Error("Expected the persisted Cursor read result");
			for (const message of messages) manager.appendMessage(message);
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected the persisted Cursor transcript");
			const disk = await Bun.file(file).text();
			expect(disk).toContain("READ_RESULT_MARKER");
			expect(disk).toContain("BASH_RESULT_MARKER");
			const { session, settings } = harness.create({
				sessionManager: manager,
				messages,
				settings: { "memory.backend": "off", "read.toolResultPreview": false },
			});
			const ctx = createInteractiveModeContext({ session, sessionManager: manager, settings });
			const helpers = new UiHelpers(ctx);
			Object.assign(ctx, {
				addMessageToChat: helpers.addMessageToChat.bind(helpers),
				renderSessionContext: helpers.renderSessionContext.bind(helpers),
				renderSessionContextIncrementally: helpers.renderSessionContextIncrementally.bind(helpers),
				updatePendingMessagesDisplay: helpers.updatePendingMessagesDisplay.bind(helpers),
			});
			try {
				await helpers.renderInitialMessages();
				const rendered = renderTranscript(ctx, 120).join("\n");
				expect(rendered).toContain("Reading and listing:");
				expect(rendered).toContain("ls -1");
				expect(rendered).toContain("BASH_RESULT_MARKER");
				expect(rendered).toContain("Read src/foo.ts");
				const read = ctx.shell.transcript
					.blocks()
					.flatMap(block => {
						const entry = ctx.transcriptEntry(block);
						return entry?.kind === "tool" ? (entry.tool.group?.entries() ?? []) : [];
					})
					.find(entry => entry.id === "tc-read");
				expect(read?.status).toBe("success");
				expect(read?.result?.content).toEqual(readResult.content);
			} finally {
				ctx.shell.transcript.clear();
				ctx.shell.overlays.closeAll();
				ctx.shell.surface.dispose();
				await session.dispose();
			}
		} finally {
			await manager.close();
		}
	});
});
