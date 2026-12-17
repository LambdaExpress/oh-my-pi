import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompletedRunCollapse } from "../src/session/transcript/transcript-render-helpers";
import { isSettled } from "@oh-my-pi/pi-tui";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { renderRows, transcriptText } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage,
		stopReason,
		timestamp,
	};
}

let restoreTheme = currentTheme();
beforeEach(() => {
	restoreTheme = currentTheme();
});
afterEach(() => setCurrentTheme(restoreTheme));

describe("InteractiveMode completed-run collapse", () => {
	const h = useModeHarness({
		startTerminal: true,
		agent: { getApiKey: () => "test-key" },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		session: () => ({
			sideStreamFn: createMockModel({ handler: { content: ["local side reply"] } }).stream,
			settings: Settings.isolated({
				"display.collapseCompletedRuns": true,
				"compaction.enabled": false,
				"retry.enabled": false,
			}),
		}),
	});
	let session: AgentSession;
	let mode: InteractiveMode;
	beforeEach(() => {
		session = h.session;
		mode = h.mode;
		mode.isInitialized = true;
	});

	it("toggles every recorded run from summary to full history and back", () => {
		const initial = { role: "user", content: "build it", timestamp: 1 } as const;
		const loop = assistant(
			[
				{ type: "text", text: "working through the request" },
				{ type: "toolCall", id: "tc", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "read",
			content: [{ type: "text", text: "tool data" }],
			isError: false,
			timestamp: 3,
		};
		const adjustment = { role: "user", content: "adjust the request", steering: true, timestamp: 4 } as const;
		const followUp = { role: "user", content: "one more adjustment", timestamp: 5 } as const;
		const final = assistant(
			[
				{ type: "thinking", thinking: "private final reasoning" },
				{ type: "text", text: "done" },
			],
			"stop",
			6,
		);
		const messages = [initial, loop, result, adjustment, followUp, final];
		const original = JSON.stringify(messages);
		for (const message of messages) session.sessionManager.appendMessage(message);
		mode.hideThinkingBlock = false;
		mode.recordCompletedRunCollapse({
			firstMessage: initial,
			initialUserMessage: initial,
			finalAssistantMessage: final,
			durationMs: 65_000,
		});
		const rebuild = vi.spyOn(mode, "rebuildChatFromMessages");
		mode.rebuildChatFromMessages();
		rebuild.mockClear();
		let rendered = transcriptText(mode.shell);
		expect(rendered.match(/※ collapsed:/g)).toHaveLength(1);
		expect(rendered).not.toContain("working through the request");
		expect(rendered).not.toContain("private final reasoning");
		expect(rendered).not.toContain("adjust the request");
		expect(rendered).not.toContain("one more adjustment");
		expect(rendered).toContain("done");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("working through the request");
		expect(rendered).toContain("adjust the request");
		expect(rendered).toContain("one more adjustment");
		expect(rendered).not.toContain("※ collapsed:");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered.match(/※ collapsed:/g)).toHaveLength(1);
		expect(rendered).not.toContain("working through the request");
		expect(rebuild).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(messages)).toBe(original);
		expect(final.content).toHaveLength(2);
	});

	it("collapses a just-finished run when Alt+O is pressed before the next submission", async () => {
		const initial = { role: "user", content: "build it", timestamp: 1 } as const;
		const loop = assistant(
			[
				{ type: "text", text: "working through the request" },
				{ type: "toolCall", id: "tc", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "read",
			content: [{ type: "text", text: "tool data" }],
			isError: false,
			timestamp: 3,
		};
		const final = assistant([{ type: "text", text: "done" }], "stop", 4);
		const messages = [initial, loop, result, final];
		for (const message of messages) session.sessionManager.appendMessage(message);
		await session.sessionManager.flush();
		const controller = mode.eventController;
		const record = vi.spyOn(mode, "recordCompletedRunCollapse");
		await controller.handleEvent({ type: "agent_start" });
		await controller.handleEvent({ type: "message_start", message: initial });
		for (const message of messages) await controller.handleEvent({ type: "message_end", message });
		await controller.handleEvent({ type: "agent_end", messages });
		expect(record).not.toHaveBeenCalled();
		const commit = vi.spyOn(controller, "commitCompletedRunCollapses");
		const rebuild = vi.spyOn(mode, "rebuildChatFromMessages");

		mode.toggleCompletedRunCollapse();
		const rendered = transcriptText(mode.shell);

		expect(commit).toHaveBeenCalledTimes(1);
		expect(record).toHaveBeenCalledTimes(1);
		expect(rendered.match(/※ collapsed:/g)).toHaveLength(1);
		expect(rendered).not.toContain("working through the request");
		expect(rendered).toContain("done");
		expect(rebuild).toHaveBeenCalledTimes(1);
	});

	it("automatically collapses the latest completed run when a session is resumed", async () => {
		const initial = { role: "user", content: "build it", timestamp: 1 } as const;
		const loop = assistant(
			[
				{ type: "text", text: "working through the request" },
				{ type: "toolCall", id: "tc", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const result = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "read",
			content: [{ type: "text", text: "tool data" }],
			timestamp: 3,
		} as ToolResultMessage;
		const final = assistant([{ type: "text", text: "done" }], "stop", 4);
		session.sessionManager.appendMessage(initial);
		session.sessionManager.appendMessage(loop);
		session.sessionManager.appendMessage(result);
		session.sessionManager.appendMessage(final);

		await mode.renderInitialMessages({ recoverCompletedRuns: true });

		let rendered = transcriptText(mode.shell);
		expect(rendered).toContain("※ collapsed: 1 agent text segment · 1 tool call");
		expect(rendered).not.toContain("working through the request");
		expect(rendered).toContain("done");

		mode.toggleCompletedRunCollapse();
		mode.shell.transcript.clear();
		mode.renderSessionContext(session.buildTranscriptSessionContext({ collapseCompactedHistory: false }));
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("working through the request");
		expect(rendered).not.toContain("※ collapsed:");

		mode.toggleCompletedRunCollapse();
		mode.shell.transcript.clear();
		mode.renderSessionContext(session.buildTranscriptSessionContext({ collapseCompactedHistory: false }));
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("※ collapsed: 1 agent text segment · 1 tool call");
	});

	it("recovers a completed run anchored by a user-invoked skill prompt", async () => {
		const skillPrompt: CustomMessage<{ name: string }> = {
			role: "custom",
			customType: "skill-prompt",
			content: "build the report",
			display: true,
			details: { name: "report" },
			attribution: "user",
			timestamp: 1,
		};
		const loop = assistant(
			[
				{ type: "text", text: "drafting the report" },
				{ type: "toolCall", id: "tc", name: "write", arguments: {} },
			],
			"toolUse",
			2,
		);
		const result = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "write",
			content: [{ type: "text", text: "written" }],
			timestamp: 3,
		} as ToolResultMessage;
		const final = assistant([{ type: "text", text: "report ready" }], "stop", 4);
		session.sessionManager.appendCustomMessageEntry(
			skillPrompt.customType,
			skillPrompt.content,
			skillPrompt.display,
			skillPrompt.details,
			skillPrompt.attribution,
			skillPrompt.timestamp,
		);
		session.sessionManager.appendMessage(loop);
		session.sessionManager.appendMessage(result);
		session.sessionManager.appendMessage(final);

		await mode.renderInitialMessages({ recoverCompletedRuns: true });

		const rendered = transcriptText(mode.shell);
		expect(rendered).toContain("※ collapsed: 1 agent text segment · 1 tool call");
		expect(rendered).not.toContain("drafting the report");
		expect(rendered).toContain("report ready");

		mode.toggleCompletedRunCollapse();
		mode.shell.transcript.clear();
		mode.renderSessionContext(session.buildTranscriptSessionContext({ collapseCompactedHistory: false }));
		const expanded = transcriptText(mode.shell);
		expect(expanded).toContain("drafting the report");
		expect(expanded).not.toContain("※ collapsed:");
	});

	it("recovers one completed collapse across a persisted advisor continuation", async () => {
		const initial = { role: "user", content: "build it with advisor review", timestamp: 1 } as const;
		const preAdvisorWork = assistant(
			[
				{ type: "text", text: "processing before advisor" },
				{ type: "toolCall", id: "advisor-pre", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const preAdvisorResult = {
			role: "toolResult",
			toolCallId: "advisor-pre",
			toolName: "read",
			content: [{ type: "text", text: "pre-advisor tool data" }],
			timestamp: 3,
		} as ToolResultMessage;
		const firstReply = assistant([{ type: "text", text: "first completed reply" }], "stop", 4);
		const advisor: CustomMessage<{
			notes: Array<{ note: string; severity: string; advisor: string }>;
		}> = {
			role: "custom",
			customType: "advisor",
			content: '<advisory severity="concern">advisor continuation note</advisory>',
			details: {
				notes: [{ note: "advisor continuation note", severity: "concern", advisor: "Architecture" }],
			},
			display: true,
			attribution: "agent",
			timestamp: 5,
		};
		const postAdvisorWork = assistant(
			[
				{ type: "text", text: "processing after advisor" },
				{ type: "toolCall", id: "advisor-post", name: "read", arguments: {} },
			],
			"toolUse",
			6,
		);
		const postAdvisorResult = {
			role: "toolResult",
			toolCallId: "advisor-post",
			toolName: "read",
			content: [{ type: "text", text: "post-advisor tool data" }],
			timestamp: 7,
		} as ToolResultMessage;
		const secondReply = assistant([{ type: "text", text: "second completed reply" }], "stop", 8);
		session.sessionManager.appendMessage(initial);
		session.sessionManager.appendMessage(preAdvisorWork);
		session.sessionManager.appendMessage(preAdvisorResult);
		session.sessionManager.appendMessage(firstReply);
		session.sessionManager.appendMessage(advisor);
		session.sessionManager.appendMessage(postAdvisorWork);
		session.sessionManager.appendMessage(postAdvisorResult);
		session.sessionManager.appendMessage(secondReply);

		await mode.renderInitialMessages({ recoverCompletedRuns: true });

		let rendered = transcriptText(mode.shell);
		expect(rendered).toContain("※ collapsed:");
		expect(rendered).not.toContain("processing before advisor");
		expect(rendered).not.toContain("processing after advisor");
		const firstReplyIndex = rendered.indexOf("first completed reply");
		const advisorIndex = rendered.indexOf("advisor continuation note");
		const secondReplyIndex = rendered.indexOf("second completed reply");
		expect(firstReplyIndex).toBeGreaterThan(-1);
		expect(advisorIndex).toBeGreaterThan(firstReplyIndex);
		expect(secondReplyIndex).toBeGreaterThan(advisorIndex);

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("processing before advisor");
		expect(rendered).toContain("processing after advisor");
		expect(rendered).not.toContain("※ collapsed:");
	});

	it("extends a folded provider error through the work and final answer after F5", async () => {
		const initial = { role: "user", content: "check both files", timestamp: 1 } as const;
		const read = (path: string, timestamp: number) => {
			session.sessionManager.appendMessage(
				assistant(
					[
						{ type: "text", text: `checking ${path}` },
						{ type: "toolCall", id: path, name: "read", arguments: { path } },
					],
					"toolUse",
					timestamp,
				),
			);
			session.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: path,
				toolName: "read",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
				timestamp: timestamp + 1,
			});
		};
		session.sessionManager.appendMessage(initial);
		read("first.txt", 2);
		const failure = assistant([], "error", 4);
		failure.errorMessage = "403 openai_error";
		session.sessionManager.appendMessage(failure);
		await mode.renderInitialMessages({ recoverCompletedRuns: true });
		expect(transcriptText(mode.shell)).toContain("※ collapsed: 1 agent text segment · 1 tool call");

		// F5 continues the same request without appending another user message.
		read("second.txt", 5);
		session.sessionManager.appendMessage(assistant([{ type: "text", text: "both checked" }], "stop", 7));
		mode.toggleCompletedRunCollapse();
		const folded = transcriptText(mode.shell);
		expect(folded.match(/※ collapsed:/g)).toHaveLength(1);
		expect(folded).toContain("2 agent text segments · 2 tool calls");
		expect(folded).toContain("check both files");
		expect(folded).toContain("both checked");
		expect(folded).not.toContain("403 openai_error");
		expect(folded).not.toContain("first.txt");
		expect(folded).not.toContain("second.txt");

		mode.toggleCompletedRunCollapse();
		const expanded = transcriptText(mode.shell);
		expect(expanded).toContain("checking first.txt");
		expect(expanded).toContain("403 openai_error");
		expect(expanded).toContain("checking second.txt");
	});

	it("recovers and toggles a completed run after a persisted upstream stream interruption", async () => {
		const initial = { role: "user", content: "original request", timestamp: 1 } as const;
		const loop = assistant(
			[
				{ type: "text", text: "work before upstream disconnect" },
				{ type: "toolCall", id: "tc", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const result = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "read",
			content: [{ type: "text", text: "tool data" }],
			timestamp: 3,
		} as ToolResultMessage;
		const interrupted = assistant([], "error", 4);
		interrupted.errorMessage = "stream_interrupted: Upstream stream interrupted after output began.";
		interrupted.errorId = 0;
		interrupted.stopDetails = {
			type: "stream_interrupted_after_content",
			category: null,
			explanation: interrupted.errorMessage,
		};
		const continuation = { role: "user", content: "continue", timestamp: 5 } as const;
		const final = assistant([{ type: "text", text: "done after continuation" }], "stop", 6);
		session.sessionManager.appendMessage(initial);
		session.sessionManager.appendMessage(loop);
		session.sessionManager.appendMessage(result);
		session.sessionManager.appendMessage(interrupted);
		session.sessionManager.appendMessage(continuation);
		session.sessionManager.appendMessage(final);

		await mode.renderInitialMessages({ recoverCompletedRuns: true });

		let rendered = transcriptText(mode.shell);
		expect(rendered).toContain("original request");
		expect(rendered).toContain("done after continuation");
		expect(rendered).toContain("※ collapsed: 1 agent text segment · 1 tool call");
		expect(rendered).not.toContain("work before upstream disconnect");
		expect(rendered).not.toContain("continue");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("work before upstream disconnect");
		expect(rendered).toContain("continue");
		expect(rendered).toContain("Upstream stream interrupted after output began");
		expect(rendered).not.toContain("※ collapsed:");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("※ collapsed: 1 agent text segment · 1 tool call");
		expect(rendered).not.toContain("work before upstream disconnect");
	});

	it("recovers a manually interrupted tool run with its later completed correction", async () => {
		const initialA = { role: "user", content: "open the pull request", timestamp: 1 } as const;
		const progressA = assistant(
			[
				{ type: "text", text: "merging the pull request" },
				{ type: "toolCall", id: "tc", name: "pwsh", arguments: {} },
			],
			"toolUse",
			2,
		);
		const resultA = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "pwsh",
			content: [{ type: "text", text: "merged" }],
			timestamp: 3,
		} as ToolResultMessage;
		const interruptedA = assistant([], "aborted", 4);
		interruptedA.errorMessage = USER_INTERRUPT_LABEL;
		const initialB = { role: "user", content: "I said open it, not merge it", timestamp: 5 } as const;
		const finalB = assistant([{ type: "text", text: "I will repair it" }], "stop", 6);
		for (const message of [initialA, progressA, resultA, interruptedA, initialB, finalB]) {
			session.sessionManager.appendMessage(message);
		}

		await mode.renderInitialMessages({ recoverCompletedRuns: true });

		let rendered = transcriptText(mode.shell);
		expect(rendered.match(/※ collapsed:/g)).toHaveLength(1);
		expect(rendered).toContain("open the pull request");
		expect(rendered).toContain("I will repair it");
		expect(rendered).not.toContain("merging the pull request");
		expect(rendered).not.toContain("I said open it, not merge it");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("merging the pull request");
		expect(rendered).toContain("I said open it, not merge it");
		expect(rendered).not.toContain("※ collapsed:");
	});

	it("keeps a pre-compaction completed run visible and expandable", async () => {
		session.settings.set("display.collapseCompacted", true);
		const initial = { role: "user", content: "old request before compaction", timestamp: 1 } as const;
		const loop = assistant([{ type: "text", text: "old intermediate work" }], "toolUse", 2);
		const final = assistant([{ type: "text", text: "old final answer" }], "stop", 3);
		const next = { role: "user", content: "new request after compaction", timestamp: 4 } as const;
		session.sessionManager.appendMessage(initial);
		session.sessionManager.appendMessage(loop);
		session.sessionManager.appendMessage(final);
		const firstKeptEntryId = session.sessionManager.appendMessage(next);
		session.sessionManager.appendCompaction("provider summary", undefined, firstKeptEntryId, 100);

		const compactedTail = session.buildTranscriptSessionContext({ collapseCompactedHistory: true });
		expect(compactedTail.messages).not.toContain(initial);
		await mode.renderInitialMessages({ recoverCompletedRuns: true });

		let rendered = transcriptText(mode.shell);
		expect(rendered).toContain("old request before compaction");
		expect(rendered).toContain("old final answer");
		expect(rendered).toContain("※ collapsed: 1 agent text segment");
		expect(rendered).not.toContain("old intermediate work");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("old intermediate work");
		expect(rendered).not.toContain("※ collapsed:");
	});

	it("shows a completed-run summary when compaction rebuilds during a queued follow-up", () => {
		session.settings.set("display.collapseCompacted", true);
		const initial = { role: "user", content: "original request", timestamp: 1 } as const;
		const loop = assistant(
			[
				{ type: "text", text: "old intermediate work" },
				{ type: "toolCall", id: "tc", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const result = {
			role: "toolResult",
			toolCallId: "tc",
			toolName: "read",
			content: [{ type: "text", text: "tool data" }],
			timestamp: 3,
		} as ToolResultMessage;
		const final = assistant([{ type: "text", text: "first answer" }], "stop", 4);
		const followUp = { role: "user", content: "queued follow-up", timestamp: 5 } as const;
		for (const message of [initial, loop, result, final, followUp]) {
			session.sessionManager.appendMessage(message);
		}

		mode.eventController.restoreCompletedRunAnchor([initial, loop, result]);

		mode.rebuildChatFromMessages();
		const live = mode.presentToolCall({
			name: "bash",
			id: "compaction-live",
			args: { command: "LIVE_COMPACTION_TAIL" },
			tool: undefined,
			cwd: process.cwd(),
		});
		mode.pendingTools.set("compaction-live", live);
		const lines = renderRows(() => mode.shell.transcript.nodes, 120);
		const summaryIndex = lines.findIndex(line => line.includes("※ collapsed: 1 agent text segment · 1 tool call"));

		expect(summaryIndex).toBeGreaterThanOrEqual(0);
		expect(lines.join("\n")).not.toContain("old intermediate work");
		expect(lines.join("\n")).toContain("first answer");
		expect(lines.join("\n")).toContain("queued follow-up");
		expect(isSettled(live.block.node)).toBe(false);
		expect(lines.findIndex(line => line.includes("LIVE_COMPACTION_TAIL"))).toBeGreaterThan(summaryIndex);
	});

	it.each([
		{ persisted: true, optimistic: false, reason: "already persisted" },
		{ persisted: false, optimistic: false, reason: "still awaiting persistence" },
		{ persisted: true, optimistic: true, reason: "already persisted with an optimistic row" },
	])(
		"renders a queued follow-up once when it is $reason during the completed-run rebuild",
		async ({ persisted, optimistic }) => {
			const initial = { role: "user", content: "first request", timestamp: 1 } as const;
			const final = assistant([{ type: "text", text: "first answer" }], "stop", 2);
			const image: ImageContent | undefined = optimistic
				? {
						type: "image",
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
						mimeType: "image/png",
					}
				: undefined;
			const followUp: AgentMessage = {
				role: "user",
				content: image ? [{ type: "text", text: "FOLLOWUP_MARKER" }, image] : "FOLLOWUP_MARKER",
				timestamp: 3,
			};
			session.sessionManager.appendMessage(initial);
			session.sessionManager.appendMessage(final);
			mode.isInitialized = true;

			const controller = mode.eventController;
			await controller.handleEvent({ type: "agent_start" });
			await controller.handleEvent({ type: "message_start", message: initial });
			await controller.handleEvent({ type: "message_end", message: initial });
			await controller.handleEvent({ type: "message_end", message: final });

			if (image) mode.startPendingSubmission({ text: "FOLLOWUP_MARKER", images: [image] });
			const task = mode.presentToolCall({
				name: "task",
				id: "task-call",
				args: { tasks: [{ task: "inspect the bug" }] },
				tool: undefined,
				cwd: process.cwd(),
			});
			mode.pendingTools.set("task-call", task);
			if (persisted) session.sessionManager.appendMessage(followUp);
			Object.defineProperty(session, "isRunActive", {
				configurable: true,
				get: () => session.agent.state.isStreaming,
			});
			session.agent.state.isStreaming = true;
			try {
				await controller.handleEvent({ type: "message_start", message: followUp });

				const lines = renderRows(() => mode.shell.transcript.nodes, 120);
				expect(lines.filter(line => line.includes("FOLLOWUP_MARKER"))).toHaveLength(1);
				expect(lines.join("\n")).toMatch(/task/i);
			} finally {
				session.agent.state.isStreaming = false;
			}
		},
	);

	it("toggles a force-flushed interrupted run and its continuation together", () => {
		const initialA = { role: "user", content: "build it", timestamp: 1 } as const;
		const loopA = assistant(
			[
				{ type: "text", text: "working through the request" },
				{ type: "toolCall", id: "tc-a", name: "read", arguments: {} },
			],
			"toolUse",
			2,
		);
		const resultA: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tc-a",
			toolName: "read",
			content: [{ type: "text", text: "tool data" }],
			isError: false,
			timestamp: 3,
		};
		const abortedA = assistant([], "aborted", 4);
		abortedA.errorMessage = "Interrupted by user";
		const initialB = { role: "user", content: "force-flushed follow-up", steering: true, timestamp: 5 } as const;
		const loopB = assistant(
			[
				{ type: "text", text: "editing the tests" },
				{ type: "toolCall", id: "tc-b", name: "edit", arguments: {} },
			],
			"toolUse",
			6,
		);
		const resultB: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tc-b",
			toolName: "edit",
			content: [{ type: "text", text: "edited" }],
			isError: false,
			timestamp: 7,
		};
		const finalB = assistant([{ type: "text", text: "done" }], "stop", 8);
		const messages = [initialA, loopA, resultA, abortedA, initialB, loopB, resultB, finalB];
		for (const message of messages) session.sessionManager.appendMessage(message);
		mode.recordCompletedRunCollapse({
			firstMessage: initialA,
			initialUserMessage: initialA,
			spanEndMessage: abortedA,
			durationMs: 60_000,
		});
		mode.recordCompletedRunCollapse({
			firstMessage: initialB,
			initialUserMessage: initialB,
			finalAssistantMessage: finalB,
			durationMs: 120_000,
		});
		const rebuild = vi.spyOn(mode, "rebuildChatFromMessages");
		mode.rebuildChatFromMessages();
		rebuild.mockClear();
		let rendered = transcriptText(mode.shell);
		expect(rendered.match(/※ collapsed:/g)).toHaveLength(2);
		expect(rendered).not.toContain("working through the request");
		expect(rendered).not.toContain("editing the tests");
		expect(rendered).toContain("done");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered).toContain("working through the request");
		expect(rendered).toContain("editing the tests");
		expect(rendered).not.toContain("※ collapsed:");

		mode.toggleCompletedRunCollapse();
		rendered = transcriptText(mode.shell);
		expect(rendered.match(/※ collapsed:/g)).toHaveLength(2);
		expect(rendered).not.toContain("working through the request");
		expect(rebuild).toHaveBeenCalledTimes(2);
		expect(messages).toHaveLength(8);
	});

	it("delivers an Enter force-flushed continuation once and folds both display spans without changing model context", async () => {
		const started = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				{ content: ["WORK_A_MARKER"], delayMs: 5000 },
				{ content: ["WORK_B_DONE"] },
				{ content: ["WORK_C_DONE"] },
			],
		});
		session.agent.streamFn = (model, context, options) => {
			const stream = mock.stream(model, context, options);
			started.resolve();
			return stream;
		};
		mode.eventController.subscribeToAgent();
		const record = vi.spyOn(mode, "recordCompletedRunCollapse");
		try {
			const first = session.prompt("FIRST_REQUEST_VISIBLE", { expandPromptTemplates: false });
			await started.promise;
			await session.prompt("SECOND_REQUEST_VISIBLE", { streamingBehavior: "steer", expandPromptTemplates: false });
			await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true, detachTools: true });
			await first.catch(() => {});
			await session.waitForRunEnd();
			await mode.eventController.runSerialized(async () => {});
			expect(record).not.toHaveBeenCalled();

			await session.prompt("THIRD_REQUEST_VISIBLE", { expandPromptTemplates: false });
			await session.waitForRunEnd();
			await mode.eventController.runSerialized(async () => {});
			expect(record).toHaveBeenCalledTimes(2);
			const [firstSpan, continuation] = record.mock.calls.map(([span]) => span as CompletedRunCollapse);
			expect(firstSpan.finalAssistantMessage).toBeUndefined();
			expect(firstSpan.spanEndMessage).toBeDefined();
			expect(continuation.finalAssistantMessage?.stopReason).toBe("stop");
			expect(mock.calls).toHaveLength(3);

			const source = JSON.stringify(session.agent.state.messages);
			mode.shell.transcript.clear();
			mode.renderSessionContext(session.buildTranscriptSessionContext({ collapseCompactedHistory: false }));
			const shown = transcriptText(mode.shell);
			expect(shown.match(/※ collapsed:/g)).toHaveLength(2);
			for (const marker of ["FIRST_REQUEST_VISIBLE", "SECOND_REQUEST_VISIBLE", "THIRD_REQUEST_VISIBLE"])
				expect(shown.match(new RegExp(marker, "g"))).toHaveLength(1);
			expect(shown).toContain("WORK_B_DONE");
			expect(shown).toContain("WORK_C_DONE");
			mode.toggleCompletedRunCollapse();
			expect(JSON.stringify(session.agent.state.messages)).toBe(source);
		} finally {
			session.agent.streamFn = mock.stream;
		}
	});
});
