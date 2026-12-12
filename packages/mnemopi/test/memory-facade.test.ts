import { afterEach, describe, expect, it } from "bun:test";
import {
	forget,
	forgetFact,
	get,
	getContext,
	getDefaultInstance,
	getStats,
	Mnemopi,
	recall,
	recallEnhanced,
	remember,
	resetDefaultInstanceForTests,
	scratchpadClear,
	scratchpadRead,
	scratchpadWrite,
	setBank,
	sleep,
	sleepAllSessions,
	update,
} from "@oh-my-pi/pi-mnemopi/core/memory";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { environment, isolatedDataDir, owned } from "./helpers/Umnemopi1";

afterEach(resetDefaultInstanceForTests);
isolatedDataDir();

describe("Mnemopi facade", () => {
	it("sets recall identity from the instance and applies updates and deletion", async () => {
		using memory = owned(
			new Mnemopi({
				dbPath: ":memory:",
				sessionId: "session-a",
				authorId: "author",
				authorType: "human",
				channelId: "team-a",
			}),
		);
		const id = memory.remember("Dark mode preference", { importance: 0.9 });
		const [match] = await memory.recall("dark", 5, { authorId: "author" });
		expect(match).toMatchObject({ id, author_id: "author", author_type: "human", channel_id: "team-a" });
		expect(await memory.recall("dark", 5, { authorId: "other" })).toEqual([]);
		expect(memory.getContext(1)).toMatchObject([{ id, content: "Dark mode preference" }]);
		expect(memory.getStats()).toMatchObject({ total_memories: 1, mode: "beam" });
		expect(memory.update(id, "Dark mode preference updated", 0.95)).toBe(true);
		expect(memory.get(id)).toMatchObject({ content: "Dark mode preference updated", importance: 0.95 });
		expect(memory.forget(id)).toBe(true);
		expect(memory.get(id)).toBeNull();
	});

	it("writes memories, annotations and the graph without closing the caller-owned DB", () => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: "1" });
		using db = openDatabase(":memory:");
		let id: string;
		{
			using memory = owned(new Mnemopi({ db, sessionId: "external-db" }));
			id = memory.remember("Alice is a doctor at Acme", { source: "integration", extractEntities: true });
		}
		using memoryStatement = db.prepare("SELECT content FROM working_memory WHERE id = ?");
		expect(memoryStatement.get(id)).toEqual({ content: "Alice is a doctor at Acme" });
		using annotationsStatement = db.prepare("SELECT kind FROM annotations WHERE memory_id = ?");
		const annotations = annotationsStatement.all(id);
		expect(annotations).toContainEqual({ kind: "occurred_on" });
		expect(annotations).toContainEqual({ kind: "has_source" });
		using graphStatement = db.prepare("SELECT id FROM gists WHERE memory_id = ?");
		expect(graphStatement.get(id)).toEqual({ id: `gist_${id}` });
	});

	it.each(["instance", "module"] as const)("forgets visible facts through the %s facade", async surface => {
		using memory = owned(
			surface === "instance"
				? new Mnemopi({ dbPath: ":memory:", sessionId: "fact-facade-session", enhancedRecall: true })
				: getDefaultInstance(),
		);
		const id = `fact-${surface}`;
		memory.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence) VALUES (?, ?, ?, ?, ?, ?, ?)",
			[id, memory.sessionId, "service", "uses", "postgres facade database", "2026-05-30T00:00:00.000Z", 0.91],
		);
		const options = { includeFacts: true, queryEmbedding: null, useMmr: false };
		const before =
			surface === "instance"
				? await memory.recallEnhanced("postgres", 3, options)
				: await recallEnhanced("postgres", 3, options);
		expect(before.map(result => result.id)).toContain(id);
		expect(surface === "instance" ? memory.forgetFact(id) : forgetFact(id)).toBe(true);
		const after =
			surface === "instance"
				? await memory.recallEnhanced("postgres", 3, options)
				: await recallEnhanced("postgres", 3, options);
		expect(after.map(result => result.id)).not.toContain(id);
		expect(surface === "instance" ? memory.forgetFact(id) : forgetFact(id)).toBe(false);
	});

	it("persists duplicate batch content under distinct ids", () => {
		using memory = owned(new Mnemopi({ dbPath: ":memory:" }));
		const item = { content: "Same batch content" };
		const ids = memory.beam.rememberBatch([item, item]);
		expect(new Set(ids).size).toBe(2);
		for (const id of ids) expect(memory.get(id)).toMatchObject(item);
	});

	it("applies singleton operations to the active bank", async () => {
		const id = remember("Module-level memory");
		expect((await recall("module", 5)).map(row => row.id)).toEqual([id]);
		expect(getContext(1)).toMatchObject([{ id }]);
		expect(getStats()).toMatchObject({ total_memories: 1 });
		expect(update(id, "Module-level memory updated", 0.9)).toBe(true);
		expect(await recallEnhanced("updated", 5)).toMatchObject([{ id, content: "Module-level memory updated" }]);
		scratchpadWrite("module scratch");
		expect(scratchpadRead()).toMatchObject([{ content: "module scratch" }]);
		scratchpadClear();
		expect(scratchpadRead()).toEqual([]);
		expect(sleep(true).dry_run).toBe(true);
		expect(sleepAllSessions(true).dry_run).toBe(true);
		expect(forget(id)).toBe(true);
		expect(get(id)).toBeNull();
	});

	it("switches banks, supports per-call selection, and preserves isolated data across resets", async () => {
		setBank("work");
		const work = remember("Work bank memory");
		const personal = remember("Personal bank memory", { bank: "personal" });
		expect((await recall("personal", 5)).map(row => row.id)).toEqual([personal]);
		expect((await recall("work", 5, { bank: "work" })).map(row => row.id)).toEqual([work]);
		expect(get(work, "personal")).toBeNull();
		resetDefaultInstanceForTests();
		expect(getContext()).toEqual([]);
		expect(get(work, "work")).toMatchObject({ content: "Work bank memory" });
		expect(get(personal, "personal")).toMatchObject({ content: "Personal bank memory" });
	});
});
