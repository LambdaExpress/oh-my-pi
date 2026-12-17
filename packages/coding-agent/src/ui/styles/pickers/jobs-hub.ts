/** Fullscreen terminal inspector. The dock and native host keep the compact jobs sheet. */
import { signal } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { scrollbar, scrollWindow } from "@oh-my-pi/pi-tui/term/painters/picker";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { selectKeyId } from "../../../config/keybindings/matchers";
import { sanitizeDisplaySingleLine, sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import { t } from "../../../i18n";
import { jobTreeGuide, type JobTreeRow } from "../../../modes/view-model/overlays/job-tree";
import { formatSshTransferSummary, isSshTransferToolDetails } from "../../../tools/ssh-transfer-summary";
import type { JobsPanelJob } from "../../overlays/pickers/jobs-panel";
import { bindingGlyph, selectNavGlyphs, termOf } from "../panels/common";
import { jobWidgetRows } from "../tools/jobs/widget";
import type { JobsTermDetail } from "./jobs";

export type JobsHubTerm = {
	readonly role: "omp.jobs.hub";
	readonly rows: readonly JobTreeRow<JobsPanelJob>[];
	readonly running: number;
	readonly count: number;
	readonly job?: JobsPanelJob;
	readonly age?: string;
	readonly detail?: JobsTermDetail;
	readonly outputLabel?: string;
	readonly cancellable: boolean;
	readonly viewport: JobsHubViewport;
	move(delta: number): void;
	select(id: string): void;
};

/** One cache per pane: a clock tick must not rewrap an unchanged command or log. */
class WrappedText {
	#text?: string;
	#width = 0;
	#lines: string[] = [];

	lines(text: string, width: number): string[] {
		if (text !== this.#text || width !== this.#width) {
			this.#text = text;
			this.#width = width;
			this.#lines = wrap(sanitizeDisplayText(text), width);
		}
		return this.#lines;
	}
}

/** Painted measurements stay local to this open inspector. Infinity follows the output tail. */
export class JobsHubViewport {
	readonly details = signal(false);
	readonly offset = signal(0);
	readonly input = new WrappedText();
	readonly output = new WrappedText();
	start = 0;
	page = 1;
	max = 0;
	split = false;

	scroll(delta: number): void {
		const next = Math.min(this.max, this.offset.peek()) + delta;
		this.offset.set(delta > 0 && next >= this.max ? Infinity : Math.max(0, next));
	}
}

const STATUS = {
	running: ["Running", "accent"],
	completed: ["Done", "success"],
	failed: ["Failed", "error"],
	cancelled: ["Cancelled", "muted"],
} as const;

defineRolePainter("col", "omp.jobs.hub", (node, cx): Block => {
	const hub = termOf<JobsHubTerm>(node);
	const { viewport, job, detail, rows: entries } = hub;
	const { width, theme } = cx;
	const height = cx.height ?? 24;
	if (!viewport || !entries || width < 1 || height < 1) return { rows: [] };
	const title = theme.style("strong", theme.fg("accent", t("Background Jobs Hub")));
	const close = `${bindingGlyph("tui.select.cancel", "escape")} ${t("close")}`;
	const rows = [
		truncate(
			` ${title}  ${t("{running} running · {recent} recent", {
				running: hub.running ?? 0,
				recent: (hub.count ?? 0) - (hub.running ?? 0),
			})}`,
			width,
		),
	];
	if (!job || !detail) {
		rows.push(truncate(` ${t("No background jobs")}`, width));
		while (rows.length < height - 1) rows.push("");
		rows.push(truncate(` ${theme.fg("muted", close)}`, width));
		return { rows: rows.slice(0, height) };
	}
	const split = (viewport.split = width >= 76);
	const details = viewport.details();
	const page = (viewport.page = Math.max(1, height - 3));
	const left = split ? Math.min(54, Math.floor(width * 0.38)) : width;
	const right = split ? width - left - 1 : width;
	const inner = Math.max(1, right - 3);
	const hits: Hit[] = [];
	const selected = entries.findIndex(entry => entry.kind === "job" && entry.job === job);
	const { start } = scrollWindow(entries.length, selected, page, viewport.start);
	viewport.start = start;
	const listBar = entries.length > page ? scrollbar(theme, entries.length, start, page) : [];
	const info: string[] = [];
	const input = job.input ?? job.command ?? detail.command ?? job.label;
	const output = detail.output;
	const transfer = job.progress?.details;
	const [state, tone] = STATUS[job.status];
	info.push(
		...wrap(`${theme.fg(tone, t(state))} · ${job.type} · ${hub.age} · ${sanitizeDisplaySingleLine(job.id)}`, inner),
	);
	if (job.ownerId) info.push(...wrap(`${t("Owner")}: ${sanitizeDisplaySingleLine(job.ownerId)}`, inner));
	if (job.intent && job.intent !== input) info.push(...wrap(sanitizeDisplayText(job.intent), inner));
	if (job.caption) info.push(...wrap(sanitizeDisplayText(job.caption), inner));
	if (detail.facts) info.push(...wrap(sanitizeDisplayText(detail.facts), inner));
	if (isSshTransferToolDetails(transfer)) info.push(...wrap(formatSshTransferSummary(transfer), inner));
	if (detail.widget) info.push(...jobWidgetRows(theme, detail.widget, Math.min(80, inner)));
	info.push(theme.fg("accent", t("Input")));
	const command = viewport.input.lines(input, inner);
	const label = theme.fg("accent", sanitizeDisplaySingleLine(hub.outputLabel ?? t("Output")));
	const log = viewport.output.lines(output || t(job.status === "running" ? "No output yet" : "No output"), inner);
	const total = info.length + command.length + 1 + log.length;
	viewport.max = Math.max(0, total - page);
	const offset = Math.min(viewport.offset(), viewport.max);
	const bar = total > page ? scrollbar(theme, total, offset, page) : [];
	const divider = theme.fg("border", theme.symbols.box.vertical);
	const line = (a: string, b: string): string =>
		split ? `${padTo(truncate(a, left), left)}${divider}${truncate(b, right)}` : truncate(details ? b : a, width);
	rows.push(
		line(
			theme.fg(details ? "muted" : "accent", ` ${t("Jobs")} · ${hub.count}`),
			theme.fg(
				details ? "accent" : "muted",
				` ${t("Details")} · ${offset + 1}–${Math.min(total, offset + page)}/${total}`,
			),
		),
	);
	for (let i = 0; i < page; i++) {
		const entry = entries[start + i];
		let item = "";
		if (split || !details) {
			const id = entry?.kind === "job" ? entry.job.id : undefined;
			hits.push({ node, row: i + 2, col: 0, height: 1, width: left, item: id });
			if (entry) {
				const guide = jobTreeGuide(entry, theme.symbols);
				if (entry.kind === "agent")
					item = theme.fg("muted", `  ${guide}${sanitizeDisplaySingleLine(entry.agent.id)}`);
				else {
					const [status, color] = STATUS[entry.job.status];
					const name = sanitizeDisplaySingleLine(entry.job.intent ?? entry.job.label);
					item = `${id === job.id ? "> " : "  "}${guide}${theme.fg(color, t(status))}  ${name}`;
				}
			}
			const cells = Math.max(0, left - 1);
			item = padTo(truncate(item, cells), cells);
			if (start + i === selected) item = theme.bg("selectedBg", item);
			item += listBar[i] ?? " ";
		}
		const at = offset + i;
		const body = at - info.length;
		const text = info[at] ?? command[body] ?? (body === command.length ? label : log[body - command.length - 1]);
		rows.push(line(item, ` ${padTo(truncate(text ?? "", inner), inner)} ${bar[i] ?? " "}`));
	}
	if (split || details) hits.push({ node, row: 2, col: width - right, height: page, width: right, act: "detail" });
	const hints = [close, `Tab ${t("switch pane")}`];
	if (hub.cancellable) hints.push(`x ${t("Cancel job")}`);
	hints.push(`${selectNavGlyphs()} ${t(details ? "scroll" : "select")}`, `PgUp/PgDn ${t("scroll")}`);
	rows.push(truncate(` ${theme.fg("muted", hints.join(" · "))}`, width));
	return { rows: rows.slice(0, height), hits };
});

defineRoleWidget("col", "omp.jobs.hub", {
	key(node, key) {
		const { viewport, move } = termOf<JobsHubTerm>(node);
		if (!viewport || !move) return false;
		const id = selectKeyId(key);
		switch (id) {
			case "tab":
			case "enter":
				viewport.details.update(value => !value);
				break;
			case "left":
			case "right":
				viewport.details.set(id === "right");
				break;
			case "pageUp":
			case "pageDown":
				if (!viewport.split) viewport.details.set(true);
				viewport.scroll((id === "pageUp" ? -1 : 1) * viewport.page);
				break;
			case "home":
			case "end":
			case "up":
			case "down": {
				const delta = id === "home" ? -Infinity : id === "end" ? Infinity : id === "up" ? -1 : 1;
				if (viewport.details()) viewport.scroll(delta);
				else move(delta);
				break;
			}
			default:
				return false;
		}
		return true;
	},
	mouse(node, mouse, _at, _cx, hit) {
		const { viewport, select, move } = termOf<JobsHubTerm>(node);
		if (!viewport || !select || !move || mouse.action !== "press") return false;
		const detail = hit.act === "detail";
		if (mouse.button === "left") {
			viewport.details.set(detail);
			if (!detail && hit.item) select(hit.item);
		} else if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			const delta = mouse.button === "wheel-up" ? -1 : 1;
			if (detail) viewport.scroll(delta * 3);
			else move(delta);
		} else return false;
		return true;
	},
});
