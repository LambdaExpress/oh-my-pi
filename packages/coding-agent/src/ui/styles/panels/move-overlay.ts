/** The move dialog: a `Move to directory` box with the path field, the suggestions and the key hints. */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { inputLine } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspCardProps, TspInputProps, TspItemProps, TspListProps } from "@oh-my-pi/pi-wire";
import { t } from "../../../i18n";
import { keyLabel } from "../../keys/hints";
import { bindingGlyph, boxRows, plainText, propsOf, selectNavGlyphs } from "./common";
import { findNode } from "../../node-tree";

defineRolePainter("card", "omp.dialog.move", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 6) return EMPTY_BLOCK;
	const inner = cx.width - 4;
	const input = findNode(node, child => child.kind === "input");
	const field = input ? propsOf<TspInputProps>(input) : {};
	const text = field.text ?? "";
	const prompt = theme.fg("dim", `${t("Path:")} `);
	const content = [
		`${prompt}${inputLine(text, field.cursor ?? text.length, Math.max(1, inner - visibleWidth(prompt)), "").trimEnd()}`,
		"",
	];
	const list = findNode(node, child => child.kind === "list");
	const listProps = list ? propsOf<TspListProps>(list) : {};
	const items = list?.children() ?? [];
	if (items.length === 0) {
		if (listProps.empty) content.push(truncate(styledText(theme, listProps.empty), inner, "…"));
	}
	for (const item of items) {
		const label = plainText(propsOf<TspItemProps>(item).label);
		content.push(
			item.key() === listProps.selected
				? `${theme.fg("accent", "▶ ")}${theme.fg("accent", truncate(label, inner - 2, "…"))}`
				: `  ${theme.fg("text", truncate(label, inner - 2, "…"))}`,
		);
	}
	content.push(
		"",
		truncate(
			theme.fg(
				"dim",
				t("Type to filter · {navigate} navigate · {accept} accept · {confirm} confirm · {cancel} cancel", {
					navigate: selectNavGlyphs(theme),
					accept: keyLabel(theme, "tab"),
					confirm: bindingGlyph("tui.select.confirm", "enter", theme),
					cancel: bindingGlyph("tui.select.cancel", "escape", theme),
				}),
			),
			inner,
			"…",
		),
	);
	return { rows: boxRows(theme, plainText(propsOf<TspCardProps>(node).head), content, cx.width) };
});
