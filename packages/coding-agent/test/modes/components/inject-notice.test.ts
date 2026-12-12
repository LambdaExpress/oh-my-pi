import { afterEach, describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { setLocale } from "../../../src/i18n";
import type { ContextInjectionItem } from "../../../src/session/transcript/context-injection";
import { InjectNotice } from "../../../src/ui/transcript/messages/inject-notice";
import "../../../src/ui/styles/messages";

const AGENTS_MD: ContextInjectionItem = {
	kind: "context-file",
	label: "AGENTS.md",
	detail: "1.2 KB · ~/project/AGENTS.md",
	preview: "# Project rules\nRun bun check before yielding.\nThird line.",
};
const terminals: TestTerminal[] = [];
afterEach(() => {
	for (const term of terminals.splice(0)) term.dispose();
});

function mount(items: readonly ContextInjectionItem[], folded = false) {
	const model = { items: signal(items), expanded: signal(false), rowsFolded: signal(folded), visible: signal(true) };
	const term = createTestTerminal(() => ({ main: InjectNotice(model) }), {
		columns: 120,
		rows: 100,
		theme: loadThemeSync("dark"),
	});
	terminals.push(term);
	const rows = () => {
		term.render();
		return term.screen().filter(row => row.trim());
	};
	return { ...model, term, rows, text: () => rows().join("\n") };
}

describe("Inject notice nodes", () => {
	it("discloses sources and their previews without changing the injected text", () => {
		const notice = mount([AGENTS_MD, { kind: "skill", label: "Skills", count: 12 }]);
		expect(notice.text()).toContain("AGENTS.md");
		expect(notice.text()).not.toContain("Third line.");
		notice.expanded.set(true);
		const expanded = notice.text();
		expect(expanded).toContain("~/project/AGENTS.md");
		expect(expanded).toContain("Skills");
		for (const line of ["Project rules", "Run bun check before yielding.", "Third line."])
			expect(expanded).toContain(line);
		notice.expanded.set(false);
		expect(notice.text()).not.toContain("Third line.");
		expect(notice.items.peek()[0]).toBe(AGENTS_MD);
	});

	it("folds source identity and counts distinct origins with a repeated file label", () => {
		const single = mount([AGENTS_MD], true);
		expect(single.rows()).toHaveLength(1);
		expect(single.text()).toContain("AGENTS.md");
		single.expanded.set(true);
		expect(single.text()).toContain("~/project/AGENTS.md");
		const repeated = mount(
			[
				{ kind: "context-file", label: "AGENTS.md" },
				{ kind: "context-file", label: "AGENTS.md", detail: "packages/app" },
				{ kind: "skill", label: "Skills", count: 2 },
			],
			true,
		);
		expect(repeated.rows()).toHaveLength(1);
		expect(repeated.text()).toContain("Inject: AGENTS.md ×2 · Skills");
		repeated.expanded.set(true);
		expect(repeated.text()).toContain("packages/app");
		expect(repeated.items.peek()).toHaveLength(3);
	});

	it("keeps a long inventory in one width-bounded row and reveals every origin", () => {
		const notice = mount(
			[
				AGENTS_MD,
				{ kind: "rulebook", label: "Rulebook", count: 3 },
				{ kind: "skill", label: "Skills", count: 12 },
				{ kind: "memory", label: "Memory", detail: "800 B" },
			],
			true,
		);
		notice.term.resize(32, 100);
		expect(notice.rows()).toHaveLength(1);
		expect(Bun.stringWidth(notice.rows()[0]!)).toBeLessThanOrEqual(32);
		notice.term.resize(120, 100);
		notice.expanded.set(true);
		for (const label of ["AGENTS.md", "Rulebook", "Skills", "Memory"]) expect(notice.text()).toContain(label);
	});

	it("merges later sources into the same mounted node without mutating the input", () => {
		const original = [AGENTS_MD];
		const notice = mount(original);
		const node = notice.term.surface.main()[0];
		notice.items.set([...original, { kind: "skill", label: "Skills", count: 2 }]);
		expect(notice.text()).toContain("Skills");
		expect(notice.term.surface.main()[0]).toBe(node);
		expect(original).toEqual([AGENTS_MD]);
	});

	it("hides with tool activity and stays hidden for an empty inventory", () => {
		const notice = mount([AGENTS_MD], true);
		notice.visible.set(false);
		expect(notice.rows()).toEqual([]);
		notice.visible.set(true);
		expect(notice.rows()).toHaveLength(1);
		notice.items.set([]);
		expect(notice.rows()).toEqual([]);
		expect(mount([], true).rows()).toEqual([]);
		expect(mount([]).rows()).toEqual([]);
	});

	it("sanitizes model-controlled metadata into one width-bounded folded row", () => {
		const notice = mount(
			[{ kind: "context-file", label: "AGENTS.md\u0007\u001b[2J\nunsafe", detail: `path\t${"界".repeat(100)}` }],
			true,
		);
		notice.term.resize(48, 100);
		expect(notice.rows()).toHaveLength(1);
		expect(Bun.stringWidth(notice.rows()[0]!)).toBeLessThanOrEqual(48);
		expect(notice.term.rows().join("\n")).not.toMatch(/\u0007|\u001b\[2J|\t/);
	});

	it("localizes only UI metadata for Chinese, never the model's injected preview", () => {
		setLocale("zh-CN");
		try {
			const rules: ContextInjectionItem = { kind: "rulebook", label: "Rulebook", count: 3 };
			const notice = mount([AGENTS_MD, rules]);
			expect(notice.text()).toContain("规则库");
			notice.expanded.set(true);
			expect(notice.text()).toContain("Run bun check before yielding.");
			notice.expanded.set(false);
			notice.rowsFolded.set(true);
			expect(notice.text()).toContain("AGENTS.md");
			expect(notice.text()).toContain("规则库");
			expect(rules.label).toBe("Rulebook");
			expect(AGENTS_MD.preview).toContain("# Project rules");
		} finally {
			setLocale(null);
		}
	});

	it("does not translate a model-controlled label that happens to be a UI key", () => {
		setLocale("zh-CN");
		try {
			const notice = mount([{ kind: "skill", label: "Warning", preview: "Warning: model text" }]);
			expect(notice.text()).toContain("Warning");
			notice.expanded.set(true);
			expect(notice.text()).toContain("Warning: model text");
		} finally {
			setLocale(null);
		}
	});
});
