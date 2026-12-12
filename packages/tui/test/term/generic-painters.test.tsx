/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { DEFAULT_SPINNER_INTERVAL_MS, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { formatDuration } from "@oh-my-pi/pi-tui/term/painters/elapsed";
import { type JsonLimits, jsonRows } from "@oh-my-pi/pi-tui/term/painters/json";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");
const paint = (node: unknown, width: number, clock: { now?: number; spinnerInterval?: number } = {}): string[] =>
	renderBlock(node as UiNode, width, { env: staticEnvironment(theme, { now: 0, ...clock }) }).rows.map(stripEscapes);

const list = (
	<list selected="a" max={2}>
		<item key="a" label="alpha" detail="first" value="1" />
		<item key="b" label="beta" />
		<item key="c" label="gamma" />
	</list>
);
const tree = (
	<tree
		nodes={[
			{ id: "src", label: "src", open: true, children: [{ id: "a", label: "a.ts" }] },
			{ id: "test", label: "test", children: [{ id: "b", label: "b.ts" }] },
		]}
	/>
);
const json = (
	<json
		value={{
			libraries: [
				{ id: "/facebook/react", stars: 230000 },
				{ id: "/vercel/next.js", stars: 130000 },
			],
			ok: true,
		}}
		open={1}
	/>
);

const KINDS: Record<string, unknown> = {
	badge: <badge text="truncated" tone="warning" />,
	icon: <icon name="folder" />,
	kbd: <kbd keys={["ctrl", "o"]} />,
	kv: (
		<kv
			items={[
				{ k: "model", v: "a very long value that has to wrap across rows" },
				{ k: "cost", v: "$0.01" },
			]}
		/>
	),
	list,
	table: (
		<table
			cols={[
				{ id: "name", head: "Name", grow: 1 },
				{ id: "size", head: "Size", align: "end", priority: -1 },
			]}
			rows={[
				{ id: "1", cells: { name: "packages/tui/src/term/painters/table.ts", size: "4K" } },
				{ id: "2", cells: { name: "a", size: "12K" } },
			]}
		/>
	),
	tree,
	json,
	progress: <progress value={0.42} label="indexing" />,
	meter: <meter value={0.74} label="74%" total="200K" thresholds={{ warn: 0.7 }} />,
	rate: <rate value={42.34} unit="tok" />,
	elapsed: <elapsed age={4200} />,
	spinner: <spinner label="working" />,
	shimmer: <shimmer text="thinking" />,
};

test.each(Object.keys(KINDS))("%s fits every width", kind => {
	for (const width of [1, 8, 20, 80]) {
		for (const row of paint(KINDS[kind], width)) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	}
});

test("list marks the selection and clamps to max; tree folds closed nodes; json opens one level of wide containers", () => {
	expect(paint(list, 30)).toEqual(["❯ alpha  first               1", "… 2 more"]);
	expect(paint(tree, 30)).toEqual(["├─ ▾ src", "│  └─ a.ts", "└─ ▸ test"]);
	expect(paint(json, 60)).toEqual([
		"└ • libraries [2]",
		'    ├─ 0: {id: "/facebook/react", stars: 230000}',
		'    └─ 1: {id: "/vercel/next.js", stars: 130000}',
		"  • ok: true",
	]);
});

/** Sixty-nine flags, `true` at 0‥12 14‥27 29 36 49‥50 56‥58. */
const flags = Array.from({ length: 69 }, (_, i) =>
	[
		[0, 13],
		[14, 28],
		[29, 30],
		[36, 37],
		[49, 51],
		[56, 59],
	].some(([lo, hi]) => i >= lo! && i < hi!),
);

test("json packs long arrays: boolean strips and counts, aligned scalar rows, decimal index ranges", () => {
	expect(paint(<json value={flags} />, 80)).toEqual([
		"└ •  0  ■■■■■■■■■■ ■■■□■■■■■■ ■■■■■■■■□■ □□□□□□■□□□ □□□□□□□□□■",
		"  • 50  ■□□□□□■■■□ □□□□□□□□□",
	]);
	expect(paint(<json value={{ used: flags }} />, 80)).toEqual([
		"└ • used: (69) 34 true, 35 false · true at 0‥12 14‥27 29 36 49‥50 56‥58",
	]);
	expect(paint(<json value={Array.from({ length: 23 }, (_, i) => i * 7)} />, 80)).toEqual([
		"└ •  0    0   7  14  21  28  35  42  49  56  63",
		"  • 10   70  77  84  91  98 105 112 119 126 133",
		"  • 20  140 147 154",
	]);
	const ranges = paint(<json value={Array.from({ length: 345 }, (_, id) => ({ id }))} open={1} />, 200);
	expect(ranges).toHaveLength(4);
	expect(ranges[0]).toStartWith("└ •   0‥99   [{id: 0}, {id: 1}, ");
	expect(ranges[3]).toStartWith("  • 300‥344  [{id: 300}, {id: 301}, ");
});

test("json limits: deeper wide containers preview, multi-line strings continue under their quote, rows cut", () => {
	const rows = (value: unknown, limits: JsonLimits) => jsonRows(theme, value, limits).rows.map(stripEscapes);
	const span = { name: "highlight_batch", args: { stream: 0, start: 0, lines: 70, tag: "x".repeat(30) }, ts: 62.5 };
	expect(rows({ span, i: "hidden" }, { open: 0, hidden: ["i"] })).toEqual([
		'└ • span: {name: "highlight_batch", args: {…}, ts: 62.5}',
	]);
	expect(rows({ code: "a = 1\nb = 2\nc = 3", ok: true }, {})).toEqual([
		'└ • code: "a = 1',
		"           b = 2",
		'           c = 3"',
		"  • ok: true",
	]);
	const cut = jsonRows(theme, { code: "1\n2\n3\n4", ok: true }, { rows: 3 });
	expect(cut.rows.map(stripEscapes)).toEqual(['└ • code: "1', "           2", '           …(2 more lines)"']);
	expect(cut.cut).toBe(true);
});

test("spinner frames follow the clock at the spinner interval; a 0 interval holds the first", () => {
	const frames = theme.symbols.spinnerFrames;
	expect(paint(<spinner />, 10, { now: DEFAULT_SPINNER_INTERVAL_MS * 3 })).toEqual([frames[3]!]);
	expect(paint(<spinner />, 10, { now: 500, spinnerInterval: 250 })).toEqual([frames[2]!]);
	expect(paint(<spinner />, 10, { now: DEFAULT_SPINNER_INTERVAL_MS * 3, spinnerInterval: 0 })).toEqual([frames[0]!]);
});

test("elapsed counts on from the age it first painted", () => {
	expect(paint(<elapsed age={4200} />, 10, { now: 1000 })).toEqual(["4.2s"]);
	expect(paint(<elapsed age={0} stopped={65_000} format="clock" />, 10)).toEqual(["1:05"]);
	expect(formatDuration(3_725_000)).toBe("1h 2m");
});

test("locale changes repaint built-in controls without translating model or tool payloads", async () => {
	// A child process owns the locale host: this suite never changes another test's global catalog.
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
		import { computed, UiNode } from "@oh-my-pi/pi-tui";
		import { configureI18n, getLocale, setLocale } from "@oh-my-pi/pi-tui/i18n";
		import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
		import { rowValue } from "@oh-my-pi/pi-tui/term/painters/prefs-model";
		import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
		import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
		configureI18n({
			resolveLocale: () => "en",
			catalogFor: locale => locale === "zh-CN" ? {
				"No items": "无条目", "No matches": "无匹配", "Read": "读取", "SSH Transfer": "SSH 传输",
				"true": "开启", "false": "关闭", "default": "默认", "none": "无"
			} : undefined,
		});
		const env = staticEnvironment(PLAIN_THEME);
		const paint = node => renderBlock(node, 40, { env }).rows.map(row => Bun.stripANSI(row)).join("\\n");
		const locale = computed(getLocale);
		const picker = new UiNode("picker", { title: "No items", items: [], modal: false });
		const locales = [locale()];
		const english = paint(picker);
		setLocale("zh-CN");
		locales.push(locale());
		const chinese = paint(picker);
		const payload = [
			paint(new UiNode("md", { text: "No items\\n\\nNo matches" })),
			paint(new UiNode("tool", { title: "Read", status: "success", frame: "inline", target: "No items", children: new UiNode("md", { text: "No matches" }) })),
			paint(new UiNode("tool", { title: "SSH Transfer", status: "success", frame: "inline", target: "No matches" })),
		].join("\\n");
		const controlValue = (control, term) => rowValue({ id: "row", label: "Row", control }, term);
		const choice = { k: "choice", value: "read-id", options: [{ value: "read-id", label: "Read" }] };
		const controls = {
			choiceLabel: controlValue({ k: "choice", value: "mode-id", options: [{ value: "mode-id", label: "译好的选项" }] }),
			choiceRead: controlValue(choice),
			choiceFallback: controlValue({ ...choice, value: "unknown-id" }),
			switchOn: controlValue({ k: "switch", on: true }),
			switchOff: controlValue({ k: "switch", on: false }),
			multiEmpty: controlValue({ k: "multi", values: [], options: [] }),
			orderedEmpty: controlValue({ k: "multi", values: [], options: [], ordered: true }),
			textRaw: controlValue({ k: "text", value: "none" }),
			actionRaw: controlValue({ k: "action", label: "Read", act: "open" }),
			overrideRaw: controlValue(choice, { values: { row: "none" } }),
		};
		setLocale(null);
		locales.push(locale());
		console.log(JSON.stringify({ locales, english, chinese, payload, controls }));
	`,
		],
		{ cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(stderr || stdout);
	const result = JSON.parse(stdout) as {
		locales: string[];
		english: string;
		chinese: string;
		payload: string;
		controls: Record<string, string>;
	};
	expect(result.locales).toEqual(["en", "zh-CN", "en"]);
	expect(result.english).toContain("No items");
	expect(result.chinese).toContain("无条目");
	expect(result.chinese).toContain("No items");
	for (const text of ["No items", "No matches", "Read", "SSH Transfer"]) expect(result.payload).toContain(text);
	for (const text of ["无条目", "无匹配", "读取", "SSH 传输"]) expect(result.payload).not.toContain(text);
	expect(result.controls).toEqual({
		choiceLabel: "译好的选项",
		choiceRead: "Read",
		choiceFallback: "unknown-id",
		switchOn: "开启",
		switchOff: "关闭",
		multiEmpty: "无",
		orderedEmpty: "默认",
		textRaw: "none",
		actionRaw: "Read",
		overrideRaw: "none",
	});
});
