import { afterAll, describe, expect, it } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgThemeDark } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { setLocale } from "../../../src/i18n";
import { settingsScreen, setupSettingsWindow } from "../../helpers/settings-window";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** More themes than the menu shows at once, so it scrolls and offers type-to-search. */
const THEMES = [
	"alpine",
	"amber",
	"aurora",
	"basalt",
	"cobalt",
	"dusk",
	"ember",
	"fjord",
	"glacier",
	"harbor",
	"ocean-deep",
	"titanium",
	"tundra",
];

/** The menu option the cursor is on. */
function highlighted(term: TestTerminal): string {
	const row = settingsScreen(term)
		.split("\n")
		.find(line => line.includes("❯"));
	return row?.replace(/^[│\s]*❯\s*/, "").replace(/[\s│▐█▌]*$/, "") ?? "";
}

describe("settings menu search", () => {
	const mountSettingsWindow = setupSettingsWindow();

	function openDarkTheme(previews: string[] = []): TestTerminal {
		const term = mountSettingsWindow({
			context: { availableThemes: THEMES },
			callbacks: { onThemePreview: name => void previews.push(name) },
		});
		term.press("enter");
		expect(settingsScreen(term)).toContain("Theme used when the terminal has a dark background");
		return term;
	}

	it("filters the theme menu by the typed text and picks the match", () => {
		const previews: string[] = [];
		const term = openDarkTheme(previews);
		term.type("ocea");
		const screen = settingsScreen(term);
		expect(screen).toContain("ocea");
		expect(screen).not.toContain("alpine");
		expect(highlighted(term)).toBe("ocean-deep");
		// The theme previews as the filter moves the highlight onto it.
		expect(previews.at(-1)).toBe("ocean-deep");
		term.press("enter");
		expect(cfgThemeDark.get(settings)).toBe("ocean-deep");
	});

	it("keeps the highlight while it matches and shows every option again once the filter is erased", () => {
		const term = openDarkTheme();
		term.press("home");
		term.press("down");
		term.press("down");
		expect(highlighted(term)).toBe("aurora");
		term.type("a");
		expect(highlighted(term)).toBe("aurora");
		term.press("backspace");
		expect(settingsScreen(term)).toContain("alpine");
		expect(highlighted(term)).toBe("aurora");
	});

	it("picks nothing while no option matches", () => {
		const term = openDarkTheme();
		term.type("zzz");
		expect(settingsScreen(term)).toContain("No matches");
		term.press("enter");
		expect(cfgThemeDark.get(settings)).toBe("titanium");
		expect(settingsScreen(term)).toContain("zzz");
	});

	it.each([
		{ path: "statusLine.separator", label: "实心块", english: "Solid Block", value: "block" },
		{ path: "statusLine.separator", label: "竖线", english: "Vertical Bar", value: "pipe" },
		{ path: "providers.cacheWarmingStrategy", label: "压缩上下文", english: "Compact Context", value: "compact" },
		{ path: "providers.fetch", label: "Parallel.ai", english: "Parallel.ai", value: "parallel" },
		{ path: "collab.autoStart", label: "只读共享", english: "View Only", value: "view" },
	])(
		"finds the translated $path choice and stores its original identifier across locale changes",
		({ path, label, english, value }) => {
			setLocale("zh-CN");
			try {
				const term = mountSettingsWindow();
				term.type(path);
				term.press("enter");
				term.type(label);
				term.press("enter");
				expect(settings.get(path)).toBe(value);
				expect(settingsScreen(term)).toContain(label);
				setLocale("en");
				const englishScreen = settingsScreen(term);
				expect(englishScreen).toContain(english);
				if (label !== english) expect(englishScreen).not.toContain(label);
				expect(settings.get(path)).toBe(value);
			} finally {
				setLocale(null);
			}
		},
	);

	it("shows subagent generations as a depth and relocalizes them without changing the numeric value", () => {
		cfgTaskMaxRecursionDepth.set(settings, 2);
		setLocale("zh-CN");
		try {
			const term = mountSettingsWindow();
			term.type("task.maxRecursionDepth");
			expect(settingsScreen(term)).toContain("两代");
			setLocale("en");
			const english = settingsScreen(term);
			expect(english).toContain("Two generations");
			expect(english).not.toContain("两代");
			expect(cfgTaskMaxRecursionDepth.get(settings)).toBe(2);
		} finally {
			setLocale(null);
		}
	});
});
