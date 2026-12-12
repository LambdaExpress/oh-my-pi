/** @jsxImportSource @oh-my-pi/pi-tui */
/** The web role's preferred provider and its credential readiness, without making a search request. */
import { type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import { listKeyId } from "../../../config/keybindings/matchers";
import { t } from "../../../i18n";
import { SEARCH_PROVIDER_OPTIONS, type SearchProviderId } from "../../../web/search/provider-types";
import type { SetupScene } from "../types";
import { listPointer } from "./choice";
import "../../styles/setup";

type SearchChoice = SearchProviderId | "auto";

export const webSearchScene: SetupScene = {
	id: "web-search",
	title: t("Web search"),
	subtitle: t("Choose the provider the web_search tool should prefer."),
	step: t("Web search"),
	minVersion: 3,
	mount(context) {
		const selected = signal<SearchChoice>(context.host.webSearchOrder[0] ?? "auto");
		const availability = signal<ReadonlyMap<SearchProviderId, boolean | "checking">>(new Map());
		const error = signal<string | undefined>(undefined);
		let disposed = false;
		let saving = false;
		const check = (id: SearchChoice): void => {
			if (id === "auto" || availability.peek().has(id)) return;
			availability.set(new Map(availability.peek()).set(id, "checking"));
			void context.host.isSearchProviderAvailable(id).then(
				ready => {
					if (!disposed) availability.set(new Map(availability.peek()).set(id, ready));
				},
				() => {
					if (!disposed) availability.set(new Map(availability.peek()).set(id, false));
				},
			);
		};
		const highlight = (value: string): void => {
			const option = SEARCH_PROVIDER_OPTIONS.find(option => option.value === value);
			if (!option || disposed || saving) return;
			selected.set(option.value);
			error.set(undefined);
			check(option.value);
		};
		const move = (delta: number, wrap = true): void => {
			const count = SEARCH_PROVIDER_OPTIONS.length;
			const index = SEARCH_PROVIDER_OPTIONS.findIndex(option => option.value === selected.peek());
			const next = wrap ? (index + delta + count) % count : Math.max(0, Math.min(count - 1, index + delta));
			highlight(SEARCH_PROVIDER_OPTIONS[next]!.value);
		};
		const commit = async (): Promise<void> => {
			if (saving || disposed) return;
			saving = true;
			try {
				await context.host.saveSearchProvider(selected.peek());
				if (!disposed) context.finish("done");
			} catch (failure) {
				if (!disposed)
					error.set(
						t("Error: {message}", { message: failure instanceof Error ? failure.message : String(failure) }),
					);
			} finally {
				saving = false;
			}
		};
		const key = (event: KeyEvent): boolean => {
			if (event.id === "ctrl+c") return false;
			switch (listKeyId(event)) {
				case "up":
					move(-1);
					return true;
				case "down":
					move(1);
					return true;
				case "enter":
					void commit();
					return true;
				case "escape":
					context.finish("skipped");
					return true;
			}
			return false;
		};
		const readiness = (): string => {
			const id = selected();
			if (id === "auto") return t("Automatically uses the first configured provider.");
			const state = availability().get(id);
			return state === true
				? t("Ready to use")
				: state === false
					? t("Needs credentials")
					: `${t("Checking availability")}…`;
		};
		return {
			body: (
				<col role="omp.setup.web-search" gap="sm" term={() => ({ maxLines: context.maxLines() })} onKey={key}>
					<text text={t("Choose the provider the web_search tool should prefer.")} wrap="word" tone="muted" />
					<col role="omp.select" term={{ pointer: listPointer() }}>
						<list
							empty={t("No items")}
							max={{ lines: 8 }}
							selected={selected}
							onSelect={highlight}
							onActivate={value => {
								highlight(value);
								void commit();
							}}
						>
							{SEARCH_PROVIDER_OPTIONS.map(option => (
								<item
									key={option.value}
									label={[{ t: t(option.label) }]}
									detail={[{ t: t(option.description), s: "muted" }]}
								/>
							))}
						</list>
					</col>
					<text text={readiness} wrap="word" tone="muted" />
					<text text={error} hidden={() => error() === undefined} wrap="word" tone="error" />
				</col>
			),
			wheel: delta => move(delta, false),
			onMount: () => {
				availability.set(new Map());
				check(untrack(selected));
			},
			dispose: () => {
				disposed = true;
			},
		};
	},
};
