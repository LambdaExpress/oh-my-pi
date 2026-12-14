import { describe, expect, it } from "bun:test";
import {
	CONTEXT_INJECTION_MESSAGE_TYPE,
	type ContextInjectionItem,
	contextInjectionSignature,
	mcpInjectionItems,
	mergeContextInjectionItems,
	normalizeContextInjectionItems,
	type ContextInjectionDetails,
} from "@oh-my-pi/pi-coding-agent/session/transcript/context-injection";
import type { CustomMessage } from "../../src/session/messages";
import { buildSessionContext } from "../../src/session/session-context";
import type { SessionEntry } from "../../src/session/session-entries";

const timestamp = "2026-09-16T00:00:00.000Z";

const userEntry = {
	type: "message",
	id: "m1",
	parentId: null,
	timestamp,
	message: { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
} satisfies SessionEntry;

function injectionEntry(items: ContextInjectionItem[]): SessionEntry {
	return {
		type: "custom",
		id: "c1",
		parentId: "m1",
		timestamp,
		customType: "context-injection",
		data: { items } satisfies ContextInjectionDetails,
	};
}

function injectionMessages(entries: SessionEntry[], transcript: boolean): CustomMessage<ContextInjectionDetails>[] {
	const context = buildSessionContext(entries, undefined, undefined, transcript ? { transcript: true } : undefined);
	return context.messages.filter(
		(message): message is CustomMessage<ContextInjectionDetails> =>
			message.role === "custom" && message.customType === CONTEXT_INJECTION_MESSAGE_TYPE,
	);
}

describe("context injection records", () => {
	it("replays a journaled record as a visible transcript notice", () => {
		const items: ContextInjectionItem[] = [
			{
				kind: "context-file",
				label: "AGENTS.md",
				detail: "1.2 KB · ~/project/AGENTS.md",
				preview: "# Rules\nRun bun check.",
			},
		];
		const messages = injectionMessages([userEntry, injectionEntry(items)], true);

		expect(messages).toHaveLength(1);
		expect(messages[0]!.display).toBe(true);
		expect(messages[0]!.details?.items).toEqual(items);
	});

	it("keeps injection records out of the model context", () => {
		const entries = [
			userEntry,
			injectionEntry([{ kind: "rulebook", label: "Rulebook", count: 3 }]),
		] satisfies SessionEntry[];

		expect(injectionMessages(entries, false)).toHaveLength(0);
	});

	it.each([false, true])(
		"retains one injection after compaction replay (collapsed=%s), never in model context",
		collapseCompactedHistory => {
			const items: ContextInjectionItem[] = [{ kind: "skill", label: "Skills", count: 3 }];
			const entries: SessionEntry[] = [
				userEntry,
				injectionEntry(items),
				{
					type: "compaction",
					id: "compact",
					parentId: "c1",
					timestamp,
					summary: "completed run",
					firstKeptEntryId: "m1",
					tokensBefore: 100,
				},
			];
			const replay = buildSessionContext(entries, undefined, undefined, {
				transcript: true,
				collapseCompactedHistory,
			});
			const notices = replay.messages.filter(
				message => message.role === "custom" && message.customType === CONTEXT_INJECTION_MESSAGE_TYPE,
			);

			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatchObject({ display: true, details: { items } });
			expect(injectionMessages(entries, false)).toEqual([]);
		},
	);

	it("drops empty records instead of rendering an empty notice", () => {
		const entries = [userEntry, injectionEntry([])] satisfies SessionEntry[];

		expect(injectionMessages(entries, true)).toHaveLength(0);
	});

	it("keeps same-named files apart and caps oversized previews", () => {
		const long = `${"x".repeat(2_000)}\nsecond line`;
		const normalized = normalizeContextInjectionItems([
			{ kind: "context-file", label: "AGENTS.md", detail: "root", preview: long },
			{ kind: "context-file", label: "AGENTS.md", detail: "packages/app" },
			{ kind: "context-file", label: "AGENTS.md", detail: "root", preview: "duplicate" },
			{ kind: "context-file", label: "  " },
		]);

		expect(normalized).toHaveLength(2);
		expect(normalized.map(item => item.detail)).toEqual(["root", "packages/app"]);
		expect(normalized[0]!.preview!.length).toBeLessThan(long.length);
		expect(normalized[0]!.preview!.endsWith("second line")).toBe(false);
	});

	it("treats a changed source set as a different injection", () => {
		const base: ContextInjectionItem[] = [{ kind: "skill", label: "Skills", count: 4 }];

		expect(contextInjectionSignature(base)).toBe(contextInjectionSignature([...base]));
		expect(contextInjectionSignature(base)).not.toBe(
			contextInjectionSignature([{ kind: "skill", label: "Skills", count: 5 }]),
		);
	});

	it("lists every connected MCP server, instructions or not", () => {
		const items = mcpInjectionItems(
			new Map([
				["atlassian", ["search", "get_page"]],
				["echo", ["ping"]],
			]),
			new Map([["atlassian", "Prefer JQL over free text."]]),
		);

		expect(items.map(item => item.label)).toEqual(["MCP atlassian", "MCP echo"]);
		// The instructions ride along with the tool count; a server without them
		// still reports the tools it put in context, which is what keeps a
		// mid-session `/mcp disable` visible in the notice.
		expect(items[0]!.detail).toContain("2 tools");
		expect(items[0]!.detail).toContain("server instructions");
		expect(items[0]!.preview).toBe("Prefer JQL over free text.");
		expect(items[1]!.detail).toBe("1 tool");
		expect(items[1]!.preview).toBe("ping");
	});

	it("drops a connected server from the set when it disconnects", () => {
		const connected = mcpInjectionItems(new Map([["atlassian", ["search"]]]));
		const disconnected = mcpInjectionItems(new Map());

		expect(connected.map(item => item.label)).toEqual(["MCP atlassian"]);
		expect(disconnected).toHaveLength(0);
		expect(contextInjectionSignature(disconnected)).not.toBe(contextInjectionSignature(connected));
	});
	it("treats reordered MCP and instruction-source sets as the same injection without mutating them", () => {
		const mcp = mcpInjectionItems(
			new Map([
				["second", ["query"]],
				["first", ["search"]],
			]),
		);
		const items: ContextInjectionItem[] = [
			{ kind: "context-file", label: "AGENTS.md", detail: "root", preview: "Keep tools read-only." },
			...mcp,
			{ kind: "skill", label: "Skills", count: 3 },
		];
		const reordered = [items[3]!, items[2]!, items[0]!, items[1]!];
		const before = structuredClone(items);
		const reorderedBefore = structuredClone(reordered);
		expect(contextInjectionSignature(items)).toBe(contextInjectionSignature(reordered));
		expect(items).toEqual(before);
		expect(reordered).toEqual(reorderedBefore);
	});

	it("replaces resized and recounted sources in place when merging snapshots", () => {
		const initial: ContextInjectionItem[] = [
			{ kind: "context-file", label: "AGENTS.md", detail: "1.2KB · ~/project/AGENTS.md", preview: "v1" },
			{ kind: "context-file", label: "AGENTS.md", detail: "500B · ~/project/app/AGENTS.md", preview: "app" },
			{ kind: "skill", label: "Skills", count: 38 },
			{ kind: "memory", label: "Memory", detail: "753B", preview: "old" },
		];
		const updated = mergeContextInjectionItems(initial, [
			{ kind: "context-file", label: "AGENTS.md", detail: "1.5KB · ~/project/AGENTS.md", preview: "v2" },
			{ kind: "skill", label: "Skills", count: 39 },
			{ kind: "memory", label: "Memory", detail: "707B", preview: "new" },
		]);

		expect(updated).toEqual([
			{ kind: "context-file", label: "AGENTS.md", detail: "1.5KB · ~/project/AGENTS.md", preview: "v2" },
			{ kind: "context-file", label: "AGENTS.md", detail: "500B · ~/project/app/AGENTS.md", preview: "app" },
			{ kind: "skill", label: "Skills", count: 39 },
			{ kind: "memory", label: "Memory", detail: "707B", preview: "new" },
		]);
	});
});
