/**
 * One-shot standalone prompts for `omp cleanse`: resolved on select/submit/
 * cancel so the command keeps writing plain stdout afterwards.
 */
import { t } from "../i18n";
import type { CleanseTargetChoice } from "../modes/view-model/apps/cleanse-picker";
import { promptStandaloneText, type StandaloneItem, selectStandaloneItem } from "../ui/apps/standalone-picker";

/** Checker metadata presented by the target picker. */
export interface CleanseCheckerChoice {
	id: string;
	label: string;
	language: string;
	command: string;
}

/** Pick between running every discovered checker, one specific checker, or a free-form request. */
export async function pickCleanseTarget(checkers: readonly CleanseCheckerChoice[]): Promise<CleanseTargetChoice> {
	const items: StandaloneItem[] = [
		{
			value: "all",
			label:
				checkers.length === 1
					? t("Run all 1 discovered checker")
					: t("Run all {count} discovered checkers", { count: checkers.length }),
		},
		...checkers.map(checker => ({
			value: `checker:${checker.id}`,
			label: checker.label,
			description: `${checker.language} — ${checker.command}`,
		})),
		{
			value: "request",
			label: t("Describe what to fix…"),
			description: t("A discovery agent figures out the command to run"),
		},
	];
	const selection = await selectStandaloneItem(t("Select what to cleanse:"), items, {
		maxVisible: 12,
		noun: t("checkers"),
	});
	if (selection === null) return { kind: "cancel" };
	if (selection === "all") return { kind: "all" };
	if (selection === "request") {
		const request = await promptCleanseRequest();
		return request === null ? { kind: "cancel" } : { kind: "request", request };
	}
	return { kind: "checker", id: selection.slice("checker:".length) };
}

/** One-shot text prompt for a free-form cleanse request; `null` when cancelled or left empty. */
export function promptCleanseRequest(): Promise<string | null> {
	return promptStandaloneText(t('Describe what to detect and fix (e.g. "ts errors"):'));
}
