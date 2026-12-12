/** @jsxImportSource @oh-my-pi/pi-tui */
/** A settled, display-only run summary; its following live tail owns a separate transcript block. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { t } from "../../../i18n";
import type { CompletedRunSummary } from "../../../session/transcript/transcript-render-helpers";

export function CompletedRunSummaryBlock(props: { summary: CompletedRunSummary; toggleKey?: string }): JSXNode {
	const { summary, toggleKey } = props;
	const text = t("※ collapsed: {segments}{sep}{calls}{sep}{duration}{hint}", {
		segments: t("{count} agent text segment{s}", {
			count: summary.agentTextSegments,
			s: summary.agentTextSegments === 1 ? "" : "s",
		}),
		calls: t("{count} tool call{s}", { count: summary.toolCalls, s: summary.toolCalls === 1 ? "" : "s" }),
		sep: " · ",
		duration: t("{time} elapsed", { time: formatDuration(summary.durationMs) }),
		hint: toggleKey ? ` · ${t("{key} to expand", { key: toggleKey })}` : "",
	});
	return <text role="omp.completed-run.summary" spans={[{ t: text, s: "dim em" }]} truncate="end" />;
}
