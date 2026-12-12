import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { createSessionRuntime } from "../src/autoresearch/state";
import { setLocale } from "../src/i18n";
import "../src/ui/styles/apps/autoresearch/look";
import { AutoresearchWidget } from "../src/ui/apps/autoresearch/dashboard";
import { printRows } from "../src/ui/print-rows";

afterEach(() => {
	setLocale(null);
});

describe("autoresearch dashboard localization", () => {
	it("renders the baseline-pending node in Simplified Chinese without translating runtime payload", () => {
		setLocale("zh-CN");
		const runtime = createSessionRuntime();
		runtime.autoresearchMode = true;
		runtime.dashboardExpanded = true;
		runtime.state.name = "UNCHANGED_EXPERIMENT_NAME";

		const rows = printRows(() => AutoresearchWidget({ runtime, columns: 120 }), 120).map(row =>
			Bun.stripANSI(row).trimEnd(),
		);
		for (const text of ["当前分段：0 次运行", "基准：待运行", "下一步：运行并记录基准实验。"])
			expect(rows).toContain(text);
		expect(rows.join("\n")).toContain(runtime.state.name);
		expect(runtime.state.results).toEqual([]);
		expect(runtime.state.name).toBe("UNCHANGED_EXPERIMENT_NAME");
		createRoot(dispose => {
			try {
				const [node] = resolveChildren(() => AutoresearchWidget({ runtime }))();
				if (!node) throw new Error("Expected the native autoresearch widget");
				const summary = (root: UiNode): UiNode | undefined =>
					root.kind === "kv" ? root : root.children().map(summary).find(Boolean);
				expect(summary(node)?.props()).toMatchObject({
					items: [
						{ k: "当前分段", v: "0 次运行" },
						{ k: "基准", v: "待运行" },
						{ k: "下一步", v: "运行并记录基准实验。" },
					],
				});
			} finally {
				dispose();
			}
		});
	});
});
