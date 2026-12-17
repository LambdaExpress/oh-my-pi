/** @jsxImportSource @oh-my-pi/pi-tui */
/** Sources injected by the harness: a display-only inventory, never a model message. */
import { computed, type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { t } from "../../../i18n";
import {
	type ContextInjectionItem,
	normalizeContextInjectionItems,
} from "../../../session/transcript/context-injection";
import { cardExpansion } from "../expansion";
import { FoldedActivity } from "./notices";

export function InjectNotice(props: {
	items: Reactive<readonly ContextInjectionItem[]>;
	expanded: Reactive<boolean>;
	rowsFolded: Reactive<boolean>;
	visible: Reactive<boolean>;
}): JSXNode {
	const items = computed(() => normalizeContextInjectionItems(read(props.items)));
	const { expanded, toggle } = cardExpansion(props.expanded);
	const label = (item: ContextInjectionItem): string =>
		sanitizeDisplaySingleLine(
			(item.kind === "rulebook" && item.label === "Rulebook") ||
				(item.kind === "skill" && item.label === "Skills") ||
				(item.kind === "notes" && item.label === "Context notes")
				? t(item.label)
				: item.label,
		);
	const summary = () => {
		if (items().length === 0) return t("None");
		const counts = new Map<string, number>();
		for (const item of items()) {
			const name = label(item);
			counts.set(name, (counts.get(name) ?? 0) + (item.count !== undefined && item.count > 1 ? item.count : 1));
		}
		return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(" · ");
	};
	return () =>
		read(props.rowsFolded) && !expanded() ? (
			<FoldedActivity label="Inject" detail={summary} visible={props.visible} />
		) : (
			<section
				role="omp.inject"
				head={() => [
					{ t: "Inject: ", s: "toolTitle" },
					{ t: summary(), s: "accent" },
				]}
				collapsible={() => items().length > 0}
				collapsed={() => !expanded()}
				hidden={() => (read(props.visible) ? undefined : true)}
				onToggle={toggle}
			>
				{() =>
					items().map((item, index) => (
						<col key={`${item.kind}:${index}`} gap="sm">
							<text
								spans={[
									{ t: label(item), s: "accent" },
									...(item.detail ? [{ t: ` · ${sanitizeDisplaySingleLine(item.detail)}`, s: "muted" }] : []),
								]}
								truncate="end"
							/>
							{item.preview && <md text={sanitizeText(item.preview)} />}
						</col>
					))
				}
			</section>
		);
}
