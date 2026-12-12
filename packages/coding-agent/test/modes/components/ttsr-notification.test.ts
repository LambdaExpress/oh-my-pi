import { afterEach, describe, expect, it } from "bun:test";
import { BUILTIN_DEFAULTS_PROVIDER_ID, type Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { setLocale } from "../../../src/i18n";
import { TtsrNotice } from "../../../src/ui/transcript/messages/notices";
import "../../../src/ui/styles/messages";

const RULE_DESCRIPTION = "Prefer Record<K, V> for small static literals; use Set/Map for anything dynamic";
const RULE_CONTENT = "Small, static string-keyed lookup tables: `Record<K, V>` / `Record<K, true>`.";
const terminals: TestTerminal[] = [];
afterEach(() => {
	for (const term of terminals.splice(0)) term.dispose();
});

function builtinRule(name: string, description = RULE_DESCRIPTION): Rule {
	return {
		name,
		path: `/builtin-defaults/${name}.md`,
		content: RULE_CONTENT,
		description,
		_source: {
			provider: BUILTIN_DEFAULTS_PROVIDER_ID,
			providerName: "Built-in Defaults",
			path: `/builtin-defaults/${name}.md`,
			level: "native",
		},
	};
}

function mount(rules: readonly Rule[]) {
	const model = { rules: signal(rules), expanded: signal(false), rowsFolded: signal(false), visible: signal(true) };
	const term = createTestTerminal(() => ({ main: TtsrNotice(model) }), {
		columns: 200,
		rows: 100,
		theme: loadThemeSync("dark"),
	});
	terminals.push(term);
	const rows = () => {
		term.render();
		return term.screen().filter(row => row.trim());
	};
	return { ...model, rows, text: () => rows().join("\n") };
}

describe("TTSR notice metadata and folding", () => {
	it("localizes the title and built-in description without mutating the rule sent to the model", () => {
		setLocale("zh-CN");
		try {
			const rule = builtinRule("ts-set-map");
			const notice = mount([rule]);
			expect(notice.text()).toContain("规则");
			expect(notice.text()).toContain("ts-set-map");
			expect(notice.text()).toContain("小型静态字面量优先使用 Record<K, V>；动态场景使用 Set/Map");
			expect(notice.text()).not.toContain("Injecting rule");
			expect(notice.text()).not.toContain(RULE_DESCRIPTION);
			expect(rule.description).toBe(RULE_DESCRIPTION);
			expect(rule.content).toBe(RULE_CONTENT);
		} finally {
			setLocale(null);
		}
	});

	it("keeps localized copy when later matches merge and the notice expands", () => {
		setLocale("zh-CN");
		try {
			const first = builtinRule("ts-set-map");
			const added = builtinRule("ts-no-any", "Avoid any in TypeScript");
			const notice = mount([first]);
			notice.rules.set([first, added]);
			notice.expanded.set(true);
			expect(notice.text()).toContain("2");
			expect(notice.text()).toContain("规则");
			expect(notice.text()).toContain("小型静态字面量优先使用 Record<K, V>；动态场景使用 Set/Map");
			expect(notice.text()).toContain("Avoid any in TypeScript");
			expect(added.description).toBe("Avoid any in TypeScript");
			notice.rowsFolded.set(true);
			notice.expanded.set(false);
			expect(notice.rows()).toHaveLength(1);
			expect(notice.text()).toStartWith("TTSR:");
		} finally {
			setLocale(null);
		}
	});

	it("keeps a folded rule's identity and reveals its complete description when expanded", () => {
		const detail = "Complete rule detail.";
		const description = `Inline tiny wrappers.\n${"More context. ".repeat(24)}\n${detail}`;
		const notice = mount([builtinRule("ts-no-tiny-functions", description)]);
		notice.rowsFolded.set(true);
		expect(notice.rows()).toHaveLength(1);
		expect(notice.text()).toContain("ts-no-tiny-functions");
		expect(notice.text()).toContain("Inline tiny wrappers.");
		expect(notice.text()).not.toContain(detail);
		notice.expanded.set(true);
		expect(notice.text()).toContain(detail);
	});

	it("summarizes later matching rules on one counted row and hides with tool activity", () => {
		const first = builtinRule("ts-set-map", "Prefer records.");
		const second = builtinRule("ts-no-any", "Keep types.");
		const third = builtinRule("ts-no-tiny-functions", "Inline wrappers.");
		const notice = mount([first, second]);
		notice.rules.set([first, second, third]);
		notice.rowsFolded.set(true);
		expect(notice.rows()).toHaveLength(1);
		expect(notice.text()).toMatch(/\b3\b/);
		for (const rule of [first, second, third]) {
			expect(notice.text()).toContain(rule.name);
			expect(notice.text()).not.toContain(rule.description!);
		}
		notice.expanded.set(true);
		for (const rule of [first, second, third]) expect(notice.text()).toContain(rule.description!);
		notice.visible.set(false);
		expect(notice.rows()).toEqual([]);
	});
});
