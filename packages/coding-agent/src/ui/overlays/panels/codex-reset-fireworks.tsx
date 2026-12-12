/** @jsxImportSource @oh-my-pi/pi-tui */
/** The Codex quota celebration (early weekly reset, banked resets): a centered card; the terminal draws fireworks. */
import { computed, type JSXNode } from "@oh-my-pi/pi-tui";
import { t } from "../../../i18n";
import type { CodexResetFireworksEvent } from "../../../modes/view-model/overlays/codex-reset-fireworks";
import "../../styles/panels/codex-reset-fireworks";
import { ActionButton } from "./common";
import { rowsRole, type SheetAttributes } from "../sheet";

/** Tern's sheet: glass at the pane's top edge (it bursts confetti for this role). */
export const FIREWORKS_SHEET: SheetAttributes = { role: "omp.overlay.fireworks", anchor: "top", size: "md" };

export interface CodexResetFireworksProps {
	readonly event: CodexResetFireworksEvent;
	/** When the show started (the terminal animation's clock origin, ms). */
	readonly startedAt: number;
	onClose(): void;
}

function fireworksText(event: CodexResetFireworksEvent): { title: string; line: string } {
	if (event.kind === "unscheduled-weekly-reset")
		return { title: t("OpenAI reset"), line: t("Weekly usage cleared early") };
	const banked = event.added === 1 ? t("New reset banked") : t("{count} resets banked", { count: event.added });
	return { title: t("Saved reset"), line: `${banked} · ${t("{count} available", { count: event.available })}` };
}

export function CodexResetFireworks(props: CodexResetFireworksProps): JSXNode {
	const display = computed(() => fireworksText(props.event));
	return (
		<col
			role={rowsRole("omp.fireworks")}
			align="center"
			gap="sm"
			term={() => ({ ...display(), startedAt: props.startedAt })}
			onKey={key => {
				if (key.id !== "escape") return false;
				props.onClose();
				return true;
			}}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
		>
			<text
				spans={[
					{ s: "accent", t: "✦ ", fx: "pulse" },
					{ s: "mdLink", t: "✧ ", fx: "pulse" },
					{ s: "warning", t: "✦", fx: "pulse" },
				]}
			/>
			<shimmer text={() => display().title} palette={{ low: "thinkingXhigh", mid: "warning", high: "text" }} />
			<text spans={() => [{ s: "mdLink", t: display().line }]} />
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton id="close" label={() => t("Close")} title={() => `${t("Close")}  esc`} keys={["escape"]} />
			</row>
		</col>
	);
}
