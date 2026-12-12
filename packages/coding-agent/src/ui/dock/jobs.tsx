/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The job lines (`jobs` slot): the main session's live background jobs (a
 * bash or eval call that went on in the background; a job that runs an agent
 * is that agent's), one line each under the working row — its name, its
 * newest output line (a live widget's figure or stage instead), and how long
 * it has run. At most {@link JOB_LINES_SHOWN} lines show, then a `+N more`
 * count ({@link jobLinesLayout}).
 *
 * - Natively (role `omp.hud.jobs`): an `omp.hud.job` row per job — an empty
 *   `omp.hud.job.hook` while a working row stands above (the host draws the
 *   tree's branch in it), an empty state dot (`omp.hud.job.dot`, or
 *   `omp.hud.job.dot.queued`; the host draws it), the name, the dim tail, an
 *   elapsed clock — then the `omp.hud.job.more` count, the tree's last row.
 * - In a text terminal (`src/ui/styles/dock/jobs.ts`): the same rows one cell
 *   in as a tree (`├─`, `└─`), the clock docked right.
 *
 * A click on a line sends `jobs.open=<id>`, on the count `jobs.open`: the jobs
 * sheet, on that job.
 */
import { type Accessor, type JSXNode, signal, untrack } from "@oh-my-pi/pi-tui";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import { type AsyncJob, holdsOwnerRun } from "../../async/job-manager";
import { jobDisplayLabel } from "../../async/job-label";
import type { JobWidgetView } from "../../tools/details/job-widget";
import { previewLine, shortenEmbeddedPaths, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { replaceTabs } from "../../utils/text-width";
import "../styles/dock";
import { jobWidgetGlance } from "../tools/jobs/widget";
import { trayKey } from "./tray";
import type { AsyncJobSnapshotItem } from "../../session/agent-session-types";
import { formatSshTransferSummary, isSshTransferToolDetails } from "../../tools/ssh-transfer-summary";

/** Lines shown before the rest are counted. */
export const JOB_LINES_SHOWN = 2;

/** One live background job as its line shows it. */
export interface JobLine {
	readonly id: string;
	/** What it is for: the intent of the call that started it, else its label. */
	readonly name: string;
	/** Its newest output line, or a live widget's figure or stage; empty before it prints anything. */
	readonly tail: string;
	/** Epoch ms its clock counts from. */
	readonly start: number;
	/** It waits for a slot instead of running. */
	readonly queued: boolean;
	/** The turn stays open for its result; an observed job's result is only noted. */
	readonly holds: boolean;
	/** A transfer stays visible after settlement until its result is consumed. */
	readonly transfer?: true;
	readonly status?: "success" | "error" | "aborted";
	readonly stoppedMs?: number;
}

/** What a job line reads from a job. */
export type JobLineSource = Pick<
	AsyncJob,
	"id" | "label" | "intent" | "startTime" | "queued" | "holdsRun" | "request" | "progressText"
> &
	Partial<Pick<AsyncJob, "type" | "status" | "progress" | "settledAt" | "endTime">>;

/** What stands right above the lines: a working row they hang off, another status row, or nothing. */
export type JobLinesAbove = "working" | "other" | "none";

const NO_LINES: readonly JobLine[] = [];

/** What the job lines show; the controller feeds it from the main session's jobs. */
export class JobLinesModel {
	/** Every live job, oldest first. */
	readonly lines = signal<readonly JobLine[]>([]);
	/** The main session is the one in view: its jobs hang under its own working row, not another agent's. */
	readonly inView = signal(true);
	/**
	 * The host can draw the lines: a text terminal always, a native host while it lists the `jobs`
	 * feature (one that predates them, or has such a window attached, would draw unstyled rows).
	 */
	readonly hosted = signal(true);
	/** The lines to draw: none while another agent's chat is in view or the host cannot draw them (reactive). */
	readonly visible: Accessor<readonly JobLine[]> = () => (this.inView() && this.hosted() ? this.lines() : NO_LINES);
	/** What the status slot draws right above the lines now (reactive). */
	readonly above: Accessor<JobLinesAbove>;
	/** A click on a line (its job's id) or on the count (none). */
	onOpen: ((id?: string) => void) | undefined;
	#scopeId: string | undefined;
	readonly #persistedTransfers = new Set<string>();

	constructor(above: Accessor<JobLinesAbove> = () => "none") {
		this.above = above;
	}

	#setScope(scopeId: string): void {
		if (this.#scopeId === scopeId) return;
		this.#scopeId = scopeId;
		this.#persistedTransfers.clear();
		this.lines.set([]);
	}

	/** A fresh manager snapshot owns the live rows and terminal transfers awaiting delivery. */
	setLines(lines: readonly JobLine[], scopeId: string): void {
		this.#setScope(scopeId);
		if (this.#persistedTransfers.size > 0) {
			const present = new Set(lines.map(line => line.id));
			for (const id of this.#persistedTransfers) if (!present.has(id)) this.#persistedTransfers.delete(id);
		}
		const shown =
			this.#persistedTransfers.size === 0
				? lines
				: lines.filter(
						line => !line.transfer || line.status === undefined || !this.#persistedTransfers.has(line.id),
					);
		if (!sameJobLines(this.lines.peek(), shown)) this.lines.set(shown);
	}

	/** Transfer progress updates the same row immediately, even before the manager's coalesced refresh. */
	updateTransfer(job: AsyncJobSnapshotItem, scopeId: string): void {
		if (job.type !== "ssh_transfer") return;
		this.#setScope(scopeId);
		const previous = this.lines.peek();
		const current = previous.find(line => line.id === job.id);
		const line = transferLine(job, job.status, current?.holds ?? false);
		if (line.status !== undefined && this.#persistedTransfers.has(job.id)) return;
		const next = [...previous.filter(entry => entry.id !== job.id), line].sort((a, b) => a.start - b.start);
		if (!sameJobLines(previous, next)) this.lines.set(next);
	}

	/** A wait/jobs response or an async-result delivery removes only settled transfers, never a live one. */
	markTransfersPersisted(ids: Iterable<string>): void {
		const previous = this.lines.peek();
		for (const id of ids) {
			const line = previous.find(entry => entry.id === id);
			if (line?.transfer && line.status !== undefined) this.#persistedTransfers.add(id);
		}
		const next = previous.filter(
			line => !line.transfer || line.status === undefined || !this.#persistedTransfers.has(line.id),
		);
		if (next.length !== previous.length) this.lines.set(next);
	}
}

/** One line of job text, sanitised and cut for a row. */
function rowText(value: string, width: number): string {
	return previewLine(shortenEmbeddedPaths(replaceTabs(sanitizeText(value))), width);
}

/** The last non-blank line of `text` as a terminal would leave it: what follows its last carriage return. */
function lastLine(text: string): string {
	let end = text.length;
	while (end > 0) {
		const start = text.lastIndexOf("\n", end - 1) + 1;
		const row = text.slice(start, end).trimEnd();
		if (row !== "") return row.slice(row.lastIndexOf("\r") + 1);
		end = start - 1;
	}
	return "";
}

/** What the job says it is doing now: a live widget's figure, else its stage, else its newest output line. */
function jobTail(job: JobLineSource, view: JobWidgetView | undefined): string {
	if (job.queued) return "queued";
	const glance = view && jobWidgetGlance(view);
	if (glance) return rowText(glance.label ? `${glance.label} ${glance.text}` : glance.text, TRUNCATE_LENGTHS.LINE);
	return rowText(view?.stage || lastLine(job.progressText ?? ""), TRUNCATE_LENGTHS.LINE);
}

function transferLine(
	job: Pick<
		AsyncJobSnapshotItem,
		"id" | "label" | "intent" | "startTime" | "queued" | "progress" | "settledAt" | "endTime"
	>,
	state: AsyncJobSnapshotItem["status"],
	holds: boolean,
): JobLine {
	const active = state === "running" || (state === "cancelled" && job.settledAt === undefined);
	const progress = job.progress?.details;
	const details = isSshTransferToolDetails(progress)
		? {
				...progress,
				status: state,
				async: {
					state: active
						? ("running" as const)
						: state === "completed"
							? ("completed" as const)
							: ("failed" as const),
					jobId: job.id,
					type: "ssh_transfer" as const,
				},
			}
		: undefined;
	const endedAt = job.endTime ?? job.settledAt;
	const stoppedMs = active
		? undefined
		: (details?.elapsedMs ?? (endedAt === undefined ? undefined : Math.max(0, endedAt - job.startTime)));
	return {
		id: job.id,
		name: rowText(job.intent || job.label, TRUNCATE_LENGTHS.TITLE),
		tail: rowText(
			details ? formatSshTransferSummary(details, { compact: true }) : lastLine(job.progress?.text ?? ""),
			TRUNCATE_LENGTHS.LINE,
		),
		start: job.startTime,
		queued: job.queued === true,
		holds,
		transfer: true,
		...(active
			? {}
			: {
					status:
						state === "completed"
							? ("success" as const)
							: state === "failed"
								? ("error" as const)
								: ("aborted" as const),
				}),
		...(stoppedMs === undefined ? {} : { stoppedMs }),
	};
}

/** The two current delivery schemas: async-result carries jobId; wait/jobs snapshots carry id. */
export function consumedJobIds(details: unknown): string[] {
	if (!isRecord(details)) return [];
	const records = Array.isArray(details.jobs) ? details.jobs : [details];
	const ids: string[] = [];
	for (const record of records) {
		if (!isRecord(record)) continue;
		const id =
			typeof record.jobId === "string" ? record.jobId : typeof record.id === "string" ? record.id : undefined;
		if (id !== undefined) ids.push(id);
	}
	return ids;
}

/** The lines of `jobs` (live ones the caller picked), oldest first; `widget` reads a job's live widget. */
export function jobLines<J extends JobLineSource>(
	jobs: readonly J[],
	widget: (job: J) => JobWidgetView | undefined,
): JobLine[] {
	return jobs
		.map(job =>
			job.type === "ssh_transfer" && job.status !== undefined
				? transferLine(job, job.status, holdsOwnerRun(job))
				: {
						id: job.id,
						name: rowText(jobDisplayLabel(job), TRUNCATE_LENGTHS.TITLE),
						tail: jobTail(job, widget(job)),
						start: job.startTime,
						queued: job.queued === true,
						holds: holdsOwnerRun(job),
					},
		)
		.sort((a, b) => a.start - b.start);
}

/** Whether two line lists show the same, compared field by field. */
export function sameJobLines(a: readonly JobLine[], b: readonly JobLine[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((line, index) => {
		const other = b[index]!;
		return (
			line.id === other.id &&
			line.name === other.name &&
			line.tail === other.tail &&
			line.start === other.start &&
			line.queued === other.queued &&
			line.holds === other.holds &&
			line.transfer === other.transfer &&
			line.status === other.status &&
			line.stoppedMs === other.stoppedMs
		);
	});
}

/**
 * Which lines show and how many are only counted. Over {@link JOB_LINES_SHOWN}
 * the jobs the turn waits on win, then the newest; what shows keeps its order.
 */
export function jobLinesLayout(lines: readonly JobLine[]): {
	readonly shown: readonly JobLine[];
	readonly more: number;
} {
	if (lines.length <= JOB_LINES_SHOWN) return { shown: lines, more: 0 };
	const kept = new Set(
		lines.toSorted((a, b) => Number(b.holds) - Number(a.holds) || b.start - a.start).slice(0, JOB_LINES_SHOWN),
	);
	return { shown: lines.filter(line => kept.has(line)), more: lines.length - kept.size };
}

/** See the module docs. */
export function JobLines(props: { readonly model: JobLinesModel; readonly now?: () => number }): JSXNode {
	const model = props.model;
	const clock = props.now ?? Date.now;
	const onAction = (act: string, value: string | undefined): void => {
		// Tern sends `act` and `value`; a terminal synthesizing the event sends `act=value`.
		const split = value === undefined ? act.indexOf("=") : -1;
		const name = split < 0 ? act : act.slice(0, split);
		const id = split < 0 ? value : act.slice(split + 1);
		if (name === "jobs.open") model.onOpen?.(id || undefined);
	};
	return () => {
		const lines = model.visible();
		if (lines.length === 0) return undefined;
		const { shown, more } = jobLinesLayout(lines);
		const hangs = model.above() === "working";
		const now = untrack(clock);
		return (
			<col role="omp.hud.jobs" term={{ jobs: model }} onAction={(act, event) => onAction(act, event.value)}>
				{shown.map(line => (
					<row
						key={trayKey(line.id)}
						role="omp.hud.job"
						propRef={line.id}
						status={
							line.status === "success"
								? "done"
								: line.status === "error"
									? "failed"
									: line.status === "aborted"
										? "stopped"
										: (line.status ?? (line.queued ? "queued" : "running"))
						}
						tone={
							line.status === "success"
								? "success"
								: line.status === "error"
									? "error"
									: line.status === "aborted"
										? "muted"
										: undefined
						}
						gap="xs"
						align="center"
						aria={[line.name, line.tail].filter(Boolean).join(", ")}
						actions={{ click: `jobs.open=${line.id}` }}
					>
						{/* The host draws both: the tree's branch to this line, and the job's state dot. */}
						{hangs && <text key="hook" role="omp.hud.job.hook" spans={[]} />}
						<text key="dot" role={line.queued ? "omp.hud.job.dot.queued" : "omp.hud.job.dot"} spans={[]} />
						<text key="name" role="omp.hud.job.name" text={line.name} wrap="none" truncate="end" shrink={1} />
						<text
							key="tail"
							role="omp.hud.job.tail"
							spans={line.tail === "" ? [] : [{ t: line.tail, s: "dim" }]}
							wrap="none"
							truncate="end"
							grow={1}
							shrink={1}
						/>
						<elapsed
							key="time"
							role="omp.hud.job.time"
							age={Math.max(0, now - line.start)}
							stopped={line.stoppedMs}
							format="short"
						/>
					</row>
				))}
				{more > 0 && (
					<row key="more" role="omp.hud.job.more" gap="xs" align="center" actions={{ click: "jobs.open" }}>
						{hangs && <text key="hook" role="omp.hud.job.hook" spans={[]} />}
						<text spans={[{ t: `+${more} more`, s: "dim" }]} wrap="none" />
					</row>
				)}
			</col>
		);
	};
}
