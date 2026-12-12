import { afterEach, describe, expect, it } from "bun:test";
import type { SessionSelectorEntry } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import type { SessionSelectorProps } from "../../../src/ui/overlays/pickers/session-selector";
import { setLocale } from "../../../src/i18n";
import { type MountedSessionSelector, mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

const mounted: MountedSessionSelector[] = [];
afterEach(() => {
	for (const picker of mounted.splice(0)) picker.term.dispose();
});

function entry(id: string, title: string, cwd: string, day = 2): SessionSelectorEntry {
	return sessionEntry(id, title, new Date(Date.UTC(2024, 0, day)).toISOString(), { path: `${cwd}/${id}.jsonl`, cwd });
}
function alpha(): SessionSelectorEntry[] {
	return Array.from({ length: 5 }, (_, i) => entry(`a${i + 1}`, `Alpha ${i + 1}`, "/work/alpha", 6 - i));
}
function mount(global: SessionSelectorEntry[], options: Pick<SessionSelectorProps, "onDelete"> = {}) {
	let loads = 0;
	const picker = mountSessionSelector(
		{
			sessions: [entry("local", "Local", "/work/current")],
			loadAllSessions: async () => {
				loads++;
				return { sessions: global };
			},
			...options,
		},
		{ columns: 120, rows: 100 },
	);
	mounted.push(picker);
	return { picker, loads: () => loads };
}
async function grouped(picker: MountedSessionSelector): Promise<void> {
	picker.press("tab");
	for (let i = 0; i < 8; i++) await Promise.resolve();
	picker.press("tab");
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("session selector parent-folder groups", () => {
	it("cycles folder, flat and grouped scopes while loading the all-project listing only once", async () => {
		const { picker, loads } = mount([
			entry("local", "Local", "/work/current"),
			entry("remote", "Remote", "/work/other"),
		]);
		expect(picker.screen()).toContain("(current folder)");
		picker.press("tab");
		for (let i = 0; i < 8; i++) await Promise.resolve();
		expect(picker.screen()).toContain("(all projects)");
		picker.press("tab");
		expect(picker.screen()).toContain("(by parent)");
		expect(loads()).toBe(1);
		picker.press("tab");
		expect(picker.screen()).toContain("(current folder)");
		expect(loads()).toBe(1);
	});

	it("shows full group counts, a three-session preview and a selectable remainder", async () => {
		const { picker } = mount([...alpha(), entry("b", "Beta 1", "/work/beta")]);
		await grouped(picker);
		const text = picker.screen();
		expect(text).toContain("/work/alpha (5)");
		expect(text).toContain("/work/beta (1)");
		for (const title of ["Alpha 1", "Alpha 2", "Alpha 3"]) expect(text).toContain(title);
		for (const title of ["Alpha 4", "Alpha 5"]) expect(text).not.toContain(title);
		expect(text).toContain("2 more sessions");
	});

	it("toggles a group on Enter and expands its remainder without resuming a session", async () => {
		const { picker } = mount([...alpha(), entry("b", "Beta 1", "/work/beta")]);
		await grouped(picker);
		picker.press("home", "enter");
		expect(picker.screen()).not.toContain("Alpha 1");
		picker.press("enter");
		expect(picker.screen()).toContain("Alpha 1");
		picker.press("down", "down", "down", "down", "enter");
		expect(picker.screen()).toContain("Alpha 4");
		expect(picker.screen()).toContain("Alpha 5");
		expect(picker.screen()).not.toContain("more sessions");
		expect(picker.picked).toEqual([]);
	});

	it("selects a parent header with the pointer before activating it", async () => {
		const { picker } = mount([...alpha(), entry("b", "Beta 1", "/work/beta")]);
		await grouped(picker);
		const row = picker.term.screen().findIndex(line => line.includes("/work/alpha (5)"));
		expect(row).toBeGreaterThanOrEqual(0);
		picker.term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
		expect(picker.screen()).toContain("Alpha 1");
		expect(picker.picked).toEqual([]);
		picker.term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
		expect(picker.screen()).not.toContain("Alpha 1");
		picker.term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
		expect(picker.screen()).toContain("Alpha 1");
		expect(picker.picked).toEqual([]);
	});

	it("reveals matching members of a collapsed group and restores collapse after clearing the query", async () => {
		const { picker } = mount([...alpha(), entry("b", "Beta 1", "/work/beta")]);
		await grouped(picker);
		picker.press("home", "enter");
		expect(picker.screen()).not.toContain("Alpha 1");
		picker.term.type("Alpha 4");
		expect(picker.screen()).toContain("Alpha 4");
		expect(picker.screen()).toContain("/work/alpha");
		picker.press(...Array.from({ length: 7 }, () => "backspace"));
		expect(picker.screen()).not.toContain("Alpha 4");
		expect(picker.screen()).not.toContain("Alpha 1");
	});

	it("removes a parent header when its final session is deleted", async () => {
		const deleted: string[] = [];
		const { picker } = mount([entry("only", "Only", "/work/alpha"), entry("solo", "Solo", "/work/beta")], {
			onDelete: async session => {
				deleted.push(session.id);
				return true;
			},
		});
		await grouped(picker);
		picker.press("home", "delete");
		expect(deleted).toEqual([]);
		expect(picker.screen()).not.toContain("Delete session?");
		picker.press("down", "delete", "enter");
		for (let i = 0; i < 8; i++) await Promise.resolve();
		expect(deleted).toEqual(["only"]);
		expect(picker.screen()).not.toContain("/work/alpha");
		expect(picker.screen()).toContain("/work/beta (1)");
		expect(picker.screen()).toContain("Solo");
	});

	it("keeps group expansion state through a scope round trip", async () => {
		const { picker } = mount([...alpha(), entry("b", "Beta 1", "/work/beta")]);
		await grouped(picker);
		picker.press("home", "enter", "tab", "tab", "tab");
		for (let i = 0; i < 8; i++) await Promise.resolve();
		expect(picker.screen()).toContain("(by parent)");
		expect(picker.screen()).not.toContain("Alpha 1");
	});

	it("keeps the selected session when switching from the flat listing into its parent group", async () => {
		const local = entry("local", "Local", "/work/current");
		const { picker } = mount([...alpha(), local]);
		await grouped(picker);
		expect(picker.enter()?.id).toBe(local.id);
		expect(picker.picked.map(session => session.path)).toEqual([local.path]);
	});

	it("labels an unknown parent in the current UI language without mutating session metadata", async () => {
		const missing = entry("nowhere", "Nowhere", "");
		const { picker } = mount([missing, entry("home", "Home", "/work/home")]);
		await grouped(picker);
		expect(picker.screen()).toContain("unknown folder (1)");
		setLocale("zh-CN");
		try {
			expect(picker.screen()).toContain("未知文件夹 (1)");
			expect(missing.cwd).toBe("");
		} finally {
			setLocale(null);
		}
	});

	it("orders a parent's members newest first", async () => {
		const { picker } = mount([
			entry("old", "Oldest", "/work/alpha", 1),
			entry("mid", "Middle", "/work/alpha", 3),
			entry("new", "Newest", "/work/alpha", 5),
		]);
		await grouped(picker);
		const lines = picker.screen().split("\n");
		const first = lines.findIndex(line => line.includes("Newest"));
		const middle = lines.findIndex(line => line.includes("Middle"));
		const last = lines.findIndex(line => line.includes("Oldest"));
		expect(first).toBeGreaterThanOrEqual(0);
		expect(middle).toBeGreaterThan(first);
		expect(last).toBeGreaterThan(middle);
	});
});
