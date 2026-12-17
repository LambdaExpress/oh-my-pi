import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "../../coding-agent/src/session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../../coding-agent/src/session/compaction/types";
import "./transcript-dom-shim";
import { followTranscriptTail, Transcript, updateTranscriptTailLock } from "../src/components/transcript/Transcript";
import type { ActiveTool } from "../src/lib/client";
import { assistant, message, TIMESTAMP, userEntry } from "./helpers/Ucollabweb1";

function render(props: Partial<React.ComponentProps<typeof Transcript>> = {}): string {
	return renderToStaticMarkup(
		<Transcript entries={[]} stream={null} streamDone activeTools={new Map()} working={false} {...props} />,
	);
}

function countElements(html: string, selector: string): number {
	let count = 0;
	new HTMLRewriter()
		.on(selector, {
			element() {
				count++;
			},
		})
		.transform(html);
	return count;
}

it("uses active args for a single running card, replacing the working shimmer", () => {
	const call = { type: "toolCall", id: "call", name: "probe_tool", arguments: { target: "stale-target" } } as const;
	const active: ActiveTool = {
		toolCallId: call.id,
		toolName: call.name,
		args: { target: "effective-target" },
		startedAt: 1,
	};
	const entries = [message("reply", assistant([call]))];
	const html = render({ entries, activeTools: new Map([[call.id, active]]), working: true });
	expect(countElements(html, ".tv-card")).toBe(1);
	expect(countElements(html, '[aria-label="running"]')).toBe(1);
	expect(html).toContain("effective-target");
	expect(html).not.toContain("stale-target");
	expect(html).not.toContain("thinking…");
	expect(render({ working: true })).toContain("thinking…");
});

it("renders both host strings and guest text blocks as user Markdown", () => {
	const html = render({
		entries: [
			userEntry("host", "Use `code`"),
			{
				type: "custom_message",
				id: "guest",
				parentId: "host",
				timestamp: TIMESTAMP,
				customType: "collab-prompt",
				content: [{ type: "text", text: "Guest uses **Markdown**" }],
				details: { from: "guest" },
				display: true,
			},
		],
	});
	expect(countElements(html, ".tr-row--user .tr-md code")).toBe(1);
	expect(countElements(html, ".tr-row--user .tr-md strong")).toBe(1);
});

it("recomputes visible compaction titles from recorded metadata without displaying hidden custom messages", () => {
	const base = { parentId: null, timestamp: TIMESTAMP };
	const compact = {
		...base,
		type: "compaction" as const,
		firstKeptEntryId: "z",
		summary: "Earlier work",
		tokensBefore: 600,
	};
	const idle = {
		...base,
		type: "custom_message" as const,
		customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
		content: "Old idle marker",
		display: true,
		details: { method: "soft", trigger: "cold-resume", tokensBefore: 500, tokensAfter: 80 },
	};
	const handoff = {
		...base,
		type: "custom_message" as const,
		customType: "handoff",
		content: "Continue the earlier work",
		display: true,
	};
	const delta = { ...base, type: "custom" as const, customType: SHAKE_DELTA_TYPE };
	const html = render({
		entries: [
			{ ...compact, id: "c", method: "spotlight", tokensAfter: 50, warning: "Limited savings" },
			{ ...compact, id: "legacy" },
			{ ...idle, id: "i" },
			{ ...idle, id: "hidden-idle", display: false },
			{ ...handoff, id: "h" },
			{ ...handoff, id: "hidden-handoff", display: false, content: "Secret handoff" },
			{
				...delta,
				id: "s",
				data: { marker: { method: "shake", trigger: "shake", tokensBefore: 90, tokensAfter: 40 } },
			},
			{ ...delta, id: "old-delta", data: { edits: [] } },
		],
	});
	expect(html).toContain("🔦 Spotlit · 600 → 50 tokens · Limited savings");
	expect(html).toContain("📦 Compacted · 600 tokens");
	expect(html).toContain("🪶 Soft compacted ❄️ · 500 → 80 tokens");
	expect(html).toContain("🫨 Shaken · 90 → 40 tokens");
	expect(html).toContain("🤝 Handed off");
	expect(html).toContain("Continue the earlier work");
	expect(html).not.toContain("Old idle marker");
	expect(html).not.toContain("Secret handoff");
	expect(countElements(html, ".tr-divider")).toBe(4);
});

it("follows the tail when live, but preserves manual scroll until the next reconnect", () => {
	const element = { scrollTop: 0, scrollHeight: 1_000, clientHeight: 200 };
	const lock = { current: false };
	followTranscriptTail(element, lock, true);
	expect(lock.current).toBe(true);
	expect(element.scrollTop).toBe(1_000);

	element.scrollTop = 600;
	updateTranscriptTailLock(element, lock);
	expect(lock.current).toBe(false);
	element.scrollHeight = 1_200;
	followTranscriptTail(element, lock);
	expect(element.scrollTop).toBe(600);
	followTranscriptTail(element, lock, true);
	expect(lock.current).toBe(true);
	expect(element.scrollTop).toBe(1_200);
});

it("mounts only the newest 100 entries and offers the rest", () => {
	const html = render({ entries: Array.from({ length: 102 }, (_, i) => userEntry(`message-${i}-end`)) });
	expect(countElements(html, ".tr-row--user")).toBe(100);
	expect(html).toContain("message-101-end");
	expect(html).toContain("message-2-end");
	expect(html).not.toContain("message-1-end");
	expect(html).toContain("show 2 earlier");
});

it("folds completed process while rendering the final answer exactly once", () => {
	const entries = [
		userEntry("request", "Please finish"),
		message("update", assistant([{ type: "text", text: "checking-process" }])),
		message("final", assistant([
			{ type: "thinking", thinking: "final-process" },
			{ type: "text", text: "final-answer-marker" },
		])),
	];
	const html = render({ entries });
	expect(countElements(html, ".tr-run-toggle")).toBe(1);
	expect(countElements(html, '.tr-run-process[data-expanded="false"][aria-hidden="true"]')).toBe(1);
	expect(countElements(html, ".tr-run-process .tr-row--assistant")).toBe(2);
	expect(html.split("final-answer-marker")).toHaveLength(2);
	expect(html).toContain("Show process");
	expect(html).toContain("1 update");
});

it("does not collapse the pending run while its model loop is paused", () => {
	const html = render({
		entries: [
			userEntry("request"),
			message("update", assistant([{ type: "text", text: "checking" }])),
			message("paused", assistant([{ type: "text", text: "waiting for a peer" }])),
		],
		working: false,
		runActive: true,
	});
	expect(countElements(html, ".tr-run-toggle")).toBe(0);
	expect(html).toContain("waiting for a peer");
});

it("folds the settled queued-follow-up prefix but leaves the active tail open", () => {
	const html = render({
		entries: [
			userEntry("first"),
			message("first-update", assistant([{ type: "text", text: "first process" }])),
			message("first-answer", assistant([{ type: "text", text: "first answer" }])),
			userEntry("follow-up"),
			message("next-update", assistant([{ type: "text", text: "active process" }])),
			message("next-answer", assistant([{ type: "text", text: "active answer" }])),
		],
		working: true,
		runActive: true,
	});
	expect(countElements(html, ".tr-run-toggle")).toBe(1);
	expect(html).toContain("first answer");
	expect(html).toContain("active process");
});

it.each(["error", "aborted"] as const)("keeps %s runs expanded", stopReason => {
	const html = render({
		entries: [
			userEntry("request"),
			message("update", assistant([{ type: "text", text: "process" }])),
			message("final", { ...assistant([{ type: "text", text: "unfinished" }]), stopReason }),
		],
	});
	expect(countElements(html, ".tr-run-toggle")).toBe(0);
	expect(html).toContain(stopReason);
});

it("retains displayed context injections inside the completed process", () => {
	const html = render({
		entries: [
			userEntry("request"),
			{
				type: "custom_message",
				id: "inject",
				parentId: "request",
				timestamp: TIMESTAMP,
				customType: "context-injected",
				content: "retained-skill-context",
				display: true,
			},
			message("final", assistant([{ type: "text", text: "complete" }])),
		],
	});
	expect(countElements(html, ".tr-run-process .tr-row--custom")).toBe(1);
	expect(html).toContain("retained-skill-context");
});
