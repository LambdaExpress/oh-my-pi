import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TreeSelector } from "../../../src/ui/overlays/pickers/tree-selector";
import { type LayerTerminal, mountLayer } from "../../helpers/layer-terminal";

const mounted: LayerTerminal[] = [];
afterEach(() => {
	for (const selector of mounted.splice(0)) selector.dispose();
});

function messageNode(id: string, parentId: string | null, content: string): SessionTreeNode {
	const message: AgentMessage = { role: "user", content, timestamp: 1 };
	const entry: SessionEntry = { type: "message", id, parentId, timestamp: "2024-01-01T00:00:00Z", message };
	return { entry, children: [] };
}

function mount() {
	const root = messageNode("root", null, "Root prompt");
	root.children.push(
		messageNode("child-one", "root", "First child prompt"),
		messageNode("child-two", "root", "Second child prompt"),
	);
	const selected: string[] = [];
	const labels: (string | undefined)[] = [];
	const selector = mountLayer(
		() =>
			TreeSelector({
				roots: [root],
				currentLeafId: "root",
				terminalHeight: 40,
				initialFilterMode: "default",
				onSelect: id => selected.push(id),
				onCancel: () => {},
				onLabelChange: (_id, label) => labels.push(label),
			}),
		{ columns: 120, rows: 40, fullscreen: true },
	);
	mounted.push(selector);
	return { selector, selected, labels };
}

function rowOf(selector: LayerTerminal, text: string): number {
	const row = selector.lines().findIndex(line => line.includes(text));
	if (row < 0) throw new Error(`Tree row not visible: ${text}`);
	return row;
}

function pointer(selector: LayerTerminal, row: number, button: number, column = 8): void {
	selector.handleInput(`\x1b[<${button};${column};${row + 1}M`);
}

describe("tree selector pointer surface", () => {
	it("paints the bounded tree inside the fullscreen-owned viewport", () => {
		const { selector } = mount();
		const rows = selector.lines();
		expect(rows).toHaveLength(40);
		expect(rows.join("\n")).toContain("First child prompt");
	});

	it("moves one tree item with the wheel and activates it with Enter", () => {
		const { selector, selected } = mount();
		pointer(selector, rowOf(selector, "Root prompt"), 65);
		selector.press("enter");
		expect(selected).toEqual(["child-one"]);
	});

	it("clamps wheel-up navigation at the first tree item", () => {
		const { selector, selected } = mount();
		pointer(selector, rowOf(selector, "Root prompt"), 64);
		selector.press("enter");
		expect(selected).toEqual(["root"]);
	});

	it("selects the clicked node and activates that same node through the newest picker protocol", () => {
		const { selector, selected } = mount();
		const row = rowOf(selector, "First child prompt");
		pointer(selector, row, 0);
		// A first click selects; a click on the selected row activates, as the native picker does.
		expect(selected).toEqual([]);
		pointer(selector, row, 0);
		expect(selected).toEqual(["child-one"]);
	});

	it("highlights a hovered item without changing the keyboard selection", () => {
		const { selector, selected } = mount();
		const row = rowOf(selector, "First child prompt");
		const before = selector.render()[row];
		pointer(selector, row, 35);
		expect(selector.render()[row]).not.toBe(before);
		expect(selected).toEqual([]);
		pointer(selector, 0, 35);
		expect(selector.render()[row]).toBe(before);
		selector.press("enter");
		expect(selected).toEqual(["root"]);
	});

	it("ignores a click on the selector frame and header", () => {
		const { selector, selected } = mount();
		pointer(selector, 0, 0, 1);
		expect(selected).toEqual([]);
		selector.press("enter");
		expect(selected).toEqual(["root"]);
	});

	it("ignores pointer navigation while the label input owns the picker", () => {
		const { selector, selected, labels } = mount();
		const row = rowOf(selector, "First child prompt");
		selector.handleInput("L");
		pointer(selector, row, 65);
		pointer(selector, row, 0);
		pointer(selector, row, 0);
		expect(selected).toEqual([]);
		selector.press("escape", "enter");
		expect(selected).toEqual(["root"]);
		expect(labels).toEqual([]);
	});
});
