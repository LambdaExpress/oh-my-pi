import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type ContextInjectionItem,
	createContextInjectionMessage,
} from "../../../src/session/transcript/context-injection";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";

const contexts: InteractiveModeContext[] = [];
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(() => {
	for (const ctx of contexts.splice(0)) ctx.shell.transcript.clear();
	resetSettingsForTest();
});

const AGENTS_MD: ContextInjectionItem = {
	kind: "context-file",
	label: "AGENTS.md",
	detail: "1.2 KB · ~/project/AGENTS.md",
	preview: "# Project rules",
};
const SKILLS: ContextInjectionItem = { kind: "skill", label: "Skills", count: 3 };

/** Transcript order through the native nodes and presenter's message registry. */
function blockKinds(ctx: InteractiveModeContext): string[] {
	return ctx.shell.transcript.blocks().map(block => {
		const entry = ctx.transcriptEntry(block);
		if (entry?.kind === "message" && entry.message.role === "user") return "user";
		if (
			block.native().some(node => node.props().role === "omp.inject" || node.props().role === "omp.activity.summary")
		)
			return "inject";
		return entry?.kind ?? "notice";
	});
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], attribution: "user", timestamp: 1 };
}

function makeHarness() {
	const ctx = createInteractiveModeContext();
	contexts.push(ctx);
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.presentInjectNotice = helpers.presentInjectNotice.bind(helpers);
	ctx.flushDeferredInjectNotice = helpers.flushDeferredInjectNotice.bind(helpers);
	ctx.resetInjectNotices = helpers.resetInjectNotices.bind(helpers);
	return { ctx, helpers };
}

function context(messages: SessionContext["messages"]): SessionContext {
	return { messages, models: {}, injectedTtsrRules: [], mode: "none", thinkingLevel: "off", serviceTier: undefined };
}

describe("injection notices around the first user message", () => {
	it("holds startup context until the first user message and publishes after the request", () => {
		const { ctx, helpers } = makeHarness();
		helpers.addMessageToChat(createContextInjectionMessage([AGENTS_MD], 0));
		expect(blockKinds(ctx)).toEqual([]);
		helpers.addMessageToChat(userMessage("hello"));
		helpers.flushDeferredInjectNotice();
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		expect(renderTranscript(ctx).join("\n")).toContain("AGENTS.md");
	});

	it("renders a later notice in place after the user submitted", () => {
		const { ctx, helpers } = makeHarness();
		helpers.addMessageToChat(userMessage("hello"));
		helpers.flushDeferredInjectNotice();
		helpers.addMessageToChat(createContextInjectionMessage([AGENTS_MD], 2));
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
	});

	it("publishes context for a user command without waiting for a model prompt", () => {
		const { ctx, helpers } = makeHarness();
		helpers.flushDeferredInjectNotice();
		helpers.presentInjectNotice([AGENTS_MD]);
		expect(blockKinds(ctx)).toEqual(["inject"]);
	});

	it("shows the full latest startup inventory without reviving a removed source", () => {
		const { ctx, helpers } = makeHarness();
		helpers.presentInjectNotice([AGENTS_MD, { kind: "memory", label: "Memory" }]);
		const servers = Array.from({ length: 10 }, (_, i) => ({ kind: "guidance" as const, label: `MCP server-${i}` }));
		helpers.presentInjectNotice([AGENTS_MD, ...servers, SKILLS]);
		helpers.addMessageToChat(userMessage("hello"));
		helpers.flushDeferredInjectNotice();
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		ctx.toolOutputExpanded = true;
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("AGENTS.md");
		for (const server of servers) expect(text).toContain(server.label);
		expect(text).toContain("Skills");
		expect(text).not.toContain("Memory");
	});

	it("replaces the tail inventory on removal, including removal of the final source", () => {
		const { ctx, helpers } = makeHarness();
		helpers.addMessageToChat(userMessage("hello"));
		helpers.flushDeferredInjectNotice();
		helpers.presentInjectNotice([AGENTS_MD]);
		const notice = ctx.shell.transcript.blocks().at(-1);
		helpers.presentInjectNotice([SKILLS]);
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		expect(ctx.shell.transcript.blocks().at(-1)).toBe(notice);
		expect(renderTranscript(ctx).join("\n")).toContain("Skills");
		expect(renderTranscript(ctx).join("\n")).not.toContain("AGENTS.md");
		helpers.presentInjectNotice([]);
		expect(renderTranscript(ctx).join("\n")).toContain("Inject: None");
		expect(renderTranscript(ctx).join("\n")).not.toContain("Skills");
	});

	it("merges sources that arrive while the optimistic request awaits publication", () => {
		const { ctx, helpers } = makeHarness();
		helpers.addMessageToChat(createContextInjectionMessage([AGENTS_MD], 0));
		helpers.addMessageToChat(userMessage("hello"));
		helpers.presentInjectNotice([SKILLS]);
		helpers.flushDeferredInjectNotice();
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		expect(renderTranscript(ctx).join("\n")).toContain("Skills");
	});

	it("drops held notices when their transcript is discarded", () => {
		const { ctx, helpers } = makeHarness();
		helpers.presentInjectNotice([AGENTS_MD]);
		helpers.resetInjectNotices();
		helpers.addMessageToChat(userMessage("new session"));
		helpers.flushDeferredInjectNotice();
		expect(blockKinds(ctx)).toEqual(["user"]);
		expect(renderTranscript(ctx).join("\n")).not.toContain("AGENTS.md");
	});

	it("replays the startup journal behind its first request, without changing model messages", () => {
		const { ctx, helpers } = makeHarness();
		const injection = createContextInjectionMessage([AGENTS_MD], 0);
		const request = userMessage("hello");
		const reply = createAssistantMessage("ORDER_RESPONSE");
		const messages = [injection, request, reply];
		helpers.renderSessionContext(context(messages));
		expect(blockKinds(ctx)).toEqual(["user", "inject", "assistant"]);
		const text = renderTranscript(ctx).join("\n");
		expect(text.indexOf("AGENTS.md")).toBeLessThan(text.indexOf("ORDER_RESPONSE"));
		expect(ctx.viewSession.messages).toEqual([]);
		expect(messages).toEqual([injection, request, reply]);
	});

	it("omits startup context when replay has no user request", () => {
		const { ctx, helpers } = makeHarness();
		helpers.renderSessionContext(context([createContextInjectionMessage([AGENTS_MD], 0)]));
		expect(blockKinds(ctx)).toEqual([]);
	});

	it("keeps a journal notice recorded after a request in place", () => {
		const { ctx, helpers } = makeHarness();
		helpers.renderSessionContext(context([userMessage("hello"), createContextInjectionMessage([AGENTS_MD], 2)]));
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		helpers.presentInjectNotice([SKILLS]);
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		expect(renderTranscript(ctx).join("\n")).not.toContain("Skills");
		helpers.addMessageToChat(userMessage("second"));
		helpers.flushDeferredInjectNotice();
		expect(blockKinds(ctx)).toEqual(["user", "inject", "user", "inject"]);
		expect(renderTranscript(ctx).join("\n")).toContain("Skills");
	});

	it("merges consecutive replayed journal notices in their existing tail", () => {
		const { ctx, helpers } = makeHarness();
		helpers.renderSessionContext(
			context([
				userMessage("hello"),
				createContextInjectionMessage([AGENTS_MD], 2),
				createContextInjectionMessage([AGENTS_MD, SKILLS], 3),
			]),
		);
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		const notice = ctx.shell.transcript.blocks().at(-1)!;
		const section = notice.native().find(node => node.props().role === "omp.inject");
		if (!section) throw new Error("Expected the merged injection notice");
		expect(section.props()).toMatchObject({ collapsed: true });
		expect(
			section.children().map(item => {
				const props = item
					.children()
					.find(node => node.kind === "text")
					?.props();
				return props && "spans" in props ? props.spans?.[0]?.t : undefined;
			}),
		).toEqual(["AGENTS.md", "Skills"]);
		const text = renderTranscript(ctx).join("\n");
		expect(text).toContain("Skills");
		expect(text).not.toContain("Project rules");
		ctx.toolOutputExpanded = true;
		expect(
			renderTranscript(ctx)
				.join("\n")
				.match(/Project rules/g),
		).toHaveLength(1);
		expect(ctx.shell.transcript.blocks().at(-1)).toBe(notice);
	});

	it("does not reopen injection details belonging to a collapsed request", () => {
		const { ctx, helpers } = makeHarness();
		const request = userMessage("hello");
		helpers.renderSessionContext(
			context([createContextInjectionMessage([AGENTS_MD], 0), request, createContextInjectionMessage([SKILLS], 2)]),
			{ isCollapsedRequest: message => message === request },
		);
		expect(blockKinds(ctx)).toEqual(["user"]);
	});

	it("holds the resumed process context until a new submission instead of merging it into history", () => {
		const { ctx, helpers } = makeHarness();
		helpers.renderSessionContext(context([createContextInjectionMessage([AGENTS_MD], 0), userMessage("hello")]));
		helpers.addMessageToChat(createContextInjectionMessage([SKILLS], 3));
		helpers.presentInjectNotice([SKILLS]);
		expect(blockKinds(ctx)).toEqual(["user", "inject"]);
		helpers.addMessageToChat(userMessage("second"));
		helpers.flushDeferredInjectNotice();
		expect(blockKinds(ctx)).toEqual(["user", "inject", "user", "inject"]);
	});

	it("folds notices added after the flag changed and restores their unchanged previews", () => {
		const { ctx, helpers } = makeHarness();
		ctx.foldToolRows = true;
		helpers.addMessageToChat(userMessage("hello"));
		helpers.flushDeferredInjectNotice();
		helpers.presentInjectNotice([AGENTS_MD]);
		const folded = renderTranscript(ctx, 48);
		expect(folded.filter(row => row.includes("Inject:"))).toHaveLength(1);
		expect(folded.join("\n")).not.toContain("Project rules");
		ctx.toolOutputExpanded = true;
		expect(renderTranscript(ctx).join("\n")).toContain("Project rules");
		ctx.toolActivity = "hidden";
		expect(renderTranscript(ctx).join("\n")).not.toContain("AGENTS.md");
	});

	it("merges resumed notices across an empty interrupted reply without multiplying resized memory items", () => {
		const { ctx, helpers } = makeHarness();
		ctx.foldToolRows = true;
		const interrupted = createAssistantMessage("");
		interrupted.content = [];
		interrupted.stopReason = "aborted";
		interrupted.errorMessage = "Interrupted by user";
		helpers.renderSessionContext(
			context([
				createContextInjectionMessage(
					[
						AGENTS_MD,
						{ kind: "skill", label: "Skills", count: 38 },
						{ kind: "memory", label: "Memory", detail: "753B" },
					],
					0,
				),
				userMessage("hello"),
				interrupted,
				createContextInjectionMessage(
					[
						AGENTS_MD,
						{ kind: "skill", label: "Skills", count: 38 },
						{ kind: "memory", label: "Memory", detail: "738B" },
					],
					2,
				),
				createContextInjectionMessage(
					[
						AGENTS_MD,
						{ kind: "skill", label: "Skills", count: 39 },
						{ kind: "memory", label: "Memory", detail: "707B" },
					],
					3,
				),
			]),
		);
		const rows = renderTranscript(ctx, 120).filter(row => row.includes("Inject:"));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("Skills ×39");
		expect(rows[0]).toContain("Memory");
		expect(rows[0]).not.toContain("Memory ×");
	});
});
