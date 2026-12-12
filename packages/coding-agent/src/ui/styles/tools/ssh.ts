/** Safe SSH cards deliberately never ask the generic renderer to serialize call arguments. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { displayLines } from "@oh-my-pi/pi-tui/text/sanitize";
import type { SshSafeTerm } from "../../tools/ssh-transfer";
import { frameRows, statusIcon, statusLine } from "./frame";
import { defineToolLook, toolProps } from "./look";

function paintSsh(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as SshSafeTerm | undefined;
	if (!term) return { rows: [] };
	return {
		rows: frameRows(cx.theme, cx.width, {
			head: statusLine(cx.theme, {
				title: term.title,
				glyph: statusIcon(cx, props.status === "running" ? "running" : term.failed ? "error" : "success"),
				...(term.target ? { description: term.target } : {}),
			}),
			sections:
				term.lines.length > 0
					? [
							{
								lines: term.lines
									.flatMap(displayLines)
									.map(line => cx.theme.fg(term.failed ? "error" : "toolOutput", line)),
							},
						]
					: [],
			border: term.failed ? "error" : "dim",
		}),
	};
}

defineToolLook("ssh-transfer", { paint: paintSsh, margin: true });
defineToolLook("ssh-session", { paint: paintSsh, margin: true });
