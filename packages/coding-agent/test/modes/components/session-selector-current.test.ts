import { describe, expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";

function titleRow(rendered: string, title: string): string {
	const row = rendered.split("\n").find(line => line.includes(title));
	expect(row).toBeDefined();
	return row!;
}

describe("session selector current session", () => {
	const newer = sessionEntry("newer", "Newer session", "2024-01-03T00:00:00Z");
	const older = sessionEntry("older", "Older session", "2024-01-02T00:00:00Z");

	it.each([
		["interrupted", "Interrupted", "warning"],
		["error", "Error", "error"],
		["aborted", "Aborted", "muted"],
	] as const)("sends a semantic %s badge and keeps it visible in the terminal", (status, label, tone) => {
		const picker = mountSessionSelector({ sessions: [{ ...newer, status }] });
		try {
			const node = picker.term.surface.focused();
			if (node?.kind !== "picker") throw new Error("Expected the real session picker node");
			// The fixture constructed SessionSelector, whose focus is its TSP picker.
			const props = node.props() as TspPickerProps;
			if (!props.items) throw new Error("Expected the session picker items");
			expect(props.items[0]?.badges).toContainEqual({ text: label, tone });
			expect(titleRow(picker.screen(), "Newer session").toLowerCase()).toContain(label.toLowerCase());
		} finally {
			picker.term.dispose();
		}
	});

	it("omits status metadata for unknown and unset states without dropping their sessions", () => {
		const picker = mountSessionSelector({ sessions: [{ ...newer, status: "unknown" }, older] });
		try {
			const node = picker.term.surface.focused();
			if (node?.kind !== "picker") throw new Error("Expected the real session picker node");
			const props = node.props() as TspPickerProps;
			if (!props.items) throw new Error("Expected the session picker items");
			expect(props.items.every(item => item.badges === undefined || item.badges.length === 0)).toBe(true);
			expect(picker.screen()).toContain("Newer session");
			expect(picker.screen()).toContain("Older session");
		} finally {
			picker.term.dispose();
		}
	});

	it("keeps ages and meaningful status badges on the title rather than adding metadata rows", () => {
		const picker = mountSessionSelector({
			sessions: [
				{ ...newer, status: "complete" },
				{ ...older, status: "interrupted" },
			],
			now: () => Date.parse("2024-01-04T00:00:00Z"),
			currentSessionPath: older.path,
		});
		try {
			const rendered = picker.screen();
			const first = titleRow(rendered, "Newer session");
			const live = titleRow(rendered, "Older session");
			expect(first).toContain("1d");
			expect(first).not.toMatch(/current|done/);
			expect(live).toMatch(/current.*interrupted.*2d/);
			expect(rendered).toContain(`${first}\n${live}`);
		} finally {
			picker.term.dispose();
		}
	});

	it("focuses the live session even when it is not the most recent row", () => {
		const picker = mountSessionSelector({ sessions: [newer, older], currentSessionPath: older.path });
		try {
			expect(picker.enter()?.id).toBe("older");
		} finally {
			picker.term.dispose();
		}
	});

	it("resets focus to the top search match when the live session is excluded", () => {
		const work = sessionEntry("work", "Alpha work", "2024-01-03T00:00:00Z");
		const live = sessionEntry("live", "Beta live", "2024-01-02T00:00:00Z");
		const other = sessionEntry("other", "Alpha other", "2024-01-01T00:00:00Z");
		const picker = mountSessionSelector({ sessions: [work, live, other], currentSessionPath: live.path });
		try {
			picker.term.type("alpha");
			expect(picker.enter()?.id).toBe("work");
		} finally {
			picker.term.dispose();
		}
	});

	it("keeps the neighboring row focused after deleting with an empty query", async () => {
		const alpha = sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z");
		const bravo = sessionEntry("bravo", "Bravo", "2024-01-02T00:00:00Z");
		const live = sessionEntry("live", "Charlie live", "2024-01-01T00:00:00Z");
		const deleted = Promise.withResolvers<void>();
		const picker = mountSessionSelector({
			sessions: [alpha, bravo, live],
			currentSessionPath: live.path,
			onDelete: async () => {
				deleted.resolve();
				return true;
			},
		});
		try {
			picker.press("up", "up", "delete", "enter");
			await deleted.promise;
			await Promise.resolve();
			expect(picker.screen()).not.toContain("Alpha");
			expect(picker.enter()?.id).toBe("bravo");
		} finally {
			picker.term.dispose();
		}
	});

	it("keeps the neighboring row focused after deleting a filtered result", async () => {
		const alpha = sessionEntry("alpha", "Alpha work", "2024-01-03T00:00:00Z");
		const bravo = sessionEntry("bravo", "Alpha bravo", "2024-01-02T00:00:00Z");
		const charlie = sessionEntry("charlie", "Alpha charlie", "2024-01-01T00:00:00Z");
		const live = sessionEntry("live", "Beta live", "2023-12-31T00:00:00Z");
		const deleted = Promise.withResolvers<void>();
		const picker = mountSessionSelector({
			sessions: [alpha, bravo, charlie, live],
			currentSessionPath: live.path,
			onDelete: async () => {
				deleted.resolve();
				return true;
			},
		});
		try {
			picker.term.type("alpha");
			picker.press("down", "delete", "enter");
			await deleted.promise;
			await Promise.resolve();
			expect(picker.screen()).not.toContain("Alpha bravo");
			expect(picker.enter()?.id).toBe("charlie");
		} finally {
			picker.term.dispose();
		}
	});

	it("restores live-session focus when the search query is cleared", () => {
		const picker = mountSessionSelector({ sessions: [newer, older], currentSessionPath: older.path });
		try {
			picker.term.type("x");
			picker.press("backspace");
			expect(picker.enter()?.id).toBe("older");
		} finally {
			picker.term.dispose();
		}
	});

	it("drops a deleted live session from the all-projects listing", async () => {
		const alpha = sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z");
		const live = sessionEntry("live", "Charlie live", "2024-01-02T00:00:00Z");
		const other = sessionEntry("other", "Other project", "2024-01-01T00:00:00Z", { cwd: "/elsewhere" });
		const deleted = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		const picker = mountSessionSelector({
			sessions: [alpha, live],
			currentSessionPath: live.path,
			loadAllSessions: async () => {
				loaded.resolve();
				return { sessions: [alpha, live, other] };
			},
			onDelete: async () => {
				deleted.resolve();
				return true;
			},
		});
		try {
			picker.press("delete", "enter");
			await deleted.promise;
			await Promise.resolve();
			picker.press("tab");
			await loaded.promise;
			await Promise.resolve();
			const rendered = picker.screen();
			expect(rendered).toContain("(all projects)");
			expect(rendered).toContain("Other project");
			expect(rendered).not.toContain("Charlie live");
		} finally {
			picker.term.dispose();
		}
	});
});
