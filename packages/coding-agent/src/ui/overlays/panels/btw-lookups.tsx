/** @jsxImportSource @oh-my-pi/pi-tui */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import type { BtwInjectState } from "../../../modes/view-model/overlays/btw-inject";
import type { BtwLookupProgress } from "../../../session/btw-turn";
import { shortenPath, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { BtwAnswerBody } from "./btw-answer";

export interface BtwLookupRow extends BtwLookupProgress {
	/** Position in the untrimmed, concatenated text deltas for this turn. */
	readonly offset: number;
}

/** Keep each lookup between the text that preceded it and the next model response. */
export function BtwLiveAnswer(props: {
	readonly answer: string;
	readonly rows: readonly BtwLookupRow[];
	readonly inject: BtwInjectState | undefined;
}): JSXNode {
	const children: JSXNode[] = [];
	let offset = 0;
	for (const row of props.rows) {
		const before = props.answer.slice(offset, row.offset);
		if (before.trim()) children.push(<BtwAnswerBody answer={before} inject={props.inject} stream={false} />);
		children.push(<Lookup row={row} />);
		offset = row.offset;
	}
	const tail = props.answer.slice(offset);
	if (tail.trim()) children.push(<BtwAnswerBody answer={tail} inject={props.inject} stream />);
	return <col gap="none">{children}</col>;
}

function Lookup({ row }: { row: BtwLookupRow }): JSXNode {
	const running = row.durationMs === undefined;
	const spans: TspSpan[] = [];
	if (!running) spans.push(row.error === undefined ? { s: "success", t: "✓ " } : { s: "error", t: "✗ " });
	spans.push({ s: "accent", t: sanitizeErrorLine(row.name, TRUNCATE_LENGTHS.SHORT) });
	if (row.target)
		spans.push({ s: "muted", t: `  ${sanitizeErrorLine(shortenPath(row.target), TRUNCATE_LENGTHS.TITLE)}` });
	if (row.error !== undefined)
		spans.push({ s: "error", t: ` · ${sanitizeErrorLine(row.error, TRUNCATE_LENGTHS.TITLE)}` });
	return (
		<row align="center" gap="sm">
			{running && <spinner tone="accent" />}
			<text grow={1} min={{ w: 0 }} lines={1} truncate="end" spans={spans} />
			{row.durationMs === undefined ? (
				<elapsed format="short" age={Math.max(0, Date.now() - row.startedAt)} />
			) : (
				<text spans={[{ s: "dim", t: formatDuration(row.durationMs) }]} />
			)}
		</row>
	);
}
