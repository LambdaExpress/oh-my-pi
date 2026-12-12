/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The account picker for `/usage reset`: provider accounts with their saved
 * rate-limit resets. A reset is a scarce, irreversible credit, so spending
 * takes two activations: the first turns the selected row into a confirm
 * strip (what the reset covers reads in the subtitle), the second spends it.
 * Moving to another account, ⎋, or the strip's `cancel` drops the pending
 * confirmation; ⎋ with nothing pending (or `close`) cancels the picker.
 */
import { batch, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspPickerAction, TspPickerItem, TspPickerProps, TspSpan } from "@oh-my-pi/pi-wire";
import { t } from "../../../i18n";
import type { ResetUsageAccount } from "../../../modes/view-model/overlays/reset-usage-selector";
import { formatUsageResetWindow } from "../../../session/usage-display";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { bindingGlyph, selectNavGlyphs } from "../../styles/panels/common";

export interface ResetUsageSelectorProps {
	readonly accounts: readonly ResetUsageAccount[];
	onSelect(account: ResetUsageAccount): void;
	onCancel(): void;
	/** The clock expiries are measured against (default `Date.now`). */
	now?(): number;
}

const SUBTITLE = "Spend a saved reset to refresh an account's rate limit now";
const actions = (): TspPickerAction[] => [
	pickerAction("confirm", t("Spend reset"), confirmKbd(), { primary: true }),
	closeAction(),
];
/** The key hint, in the user's bindings. */
const hintText = (): string =>
	t("{select} select · {confirm} spend a reset · {cancel} cancel", {
		select: selectNavGlyphs(),
		confirm: bindingGlyph("tui.select.confirm", "enter"),
		cancel: bindingGlyph("tui.select.cancel", "escape"),
	});

const oneLine = (value: string): string => sanitizeText(value.replace(/[\r\n\t]+/g, " "));

/** The account's picker id: provider, credential and credit. */
export function resetAccountKey(account: ResetUsageAccount): string {
	return `${account.provider}:${account.target.credentialId}:${account.target.creditId ?? ""}`;
}

/** Reset count, usability, expiry and unavailability of an account row, or its error. */
function countLabel(account: ResetUsageAccount, now: number): string {
	if (account.error) return oneLine(account.error);
	let label = t("{count} saved reset{s}", {
		count: account.availableCount,
		s: account.availableCount === 1 ? "" : "s",
	});
	if (account.redeemableCount !== account.availableCount)
		label += ` · ${t("{count} usable now", { count: account.redeemableCount })}`;
	const expiry = account.expiresAt ? Date.parse(account.expiresAt) : Number.NaN;
	if (!Number.isNaN(expiry))
		label +=
			expiry > now ? ` · ${t("expires in {time}", { time: formatDuration(expiry - now) })}` : ` · ${t("expired")}`;
	if (account.redeemableCount <= 0 && account.unavailableReason) label += ` · ${oneLine(account.unavailableReason)}`;
	return label;
}

/** The picker row of an account: provider mark, identity, its resets as a fact, unusable ones disabled with the reason. */
function pickerItem(account: ResetUsageAccount, now: number): TspPickerItem {
	const redeemable = account.redeemableCount > 0;
	const detail: TspSpan[] = [{ t: `${oneLine(account.providerLabel)} · #${account.target.credentialId}` }];
	const reason = account.error ?? (redeemable ? undefined : (account.unavailableReason ?? t("no resets usable now")));
	if (reason) detail.push({ t: ` · ${oneLine(reason)}`, s: account.error ? "error" : "warning" });
	let resets: TspSpan;
	if (account.error) resets = { t: t("unavailable"), s: "error" };
	else if (!redeemable) resets = { t: t("{count} saved", { count: account.availableCount }), s: "dim" };
	else if (account.redeemableCount === account.availableCount)
		resets = { t: t("{count} usable", { count: account.redeemableCount }), s: "success" };
	else
		resets = {
			t: t("{usable} of {total} usable", { usable: account.redeemableCount, total: account.availableCount }),
			s: "success",
		};
	const facts: Record<string, TspSpan[]> = { resets: [resets] };
	const expiry = account.expiresAt ? Date.parse(account.expiresAt) : Number.NaN;
	if (!Number.isNaN(expiry)) {
		facts.expires = [
			expiry > now
				? { t: t("expires in {time}", { time: formatDuration(expiry - now) }), s: "dim" }
				: { t: t("expired"), s: "warning" },
		];
	}
	return {
		id: resetAccountKey(account),
		label: oneLine(account.label),
		detail,
		mark: { text: account.providerLabel, seed: account.provider },
		facts,
		...(reason ? { disabled: oneLine(reason) } : {}),
	};
}

/** The terminal row of an account: `[Provider · #id] label (active)  counts`. */
function terminalRow(account: ResetUsageAccount, now: number): TspSpan[] {
	const redeemable = account.redeemableCount > 0;
	const spans: TspSpan[] = [
		{ t: `[${oneLine(account.providerLabel)} · #${account.target.credentialId}] `, s: "muted" },
		// Unusable accounts stay dim even when selected; the selection colors the rest.
		redeemable ? { t: oneLine(account.label) } : { t: oneLine(account.label), s: "dim" },
	];
	if (account.active) spans.push({ t: ` (${t("active")})`, s: "muted" });
	spans.push({ t: "  ", s: "text" });
	spans.push({ t: countLabel(account, now), s: account.error ? "error" : redeemable ? "success" : "dim" });
	return spans;
}

/** What a reset of `account` spends and covers, without key instructions. */
function confirmationNotes(account: ResetUsageAccount): { subject: string; notes: string[] } {
	const subject = account.credit?.title ? `“${account.credit.title}”` : t("1 saved reset");
	const notes: string[] = [];
	if (account.credit?.program === "juniper_tide") {
		notes.push(t("This resets Claude's 5h session limit only; weekly limits stay unchanged."));
	} else if (account.credit?.clears?.length) {
		notes.push(t("Covers {windows}.", { windows: account.credit.clears.map(formatUsageResetWindow).join(", ") }));
	}
	if (account.credit?.requiresLimit === false) {
		notes.push(t("Optional early use: this can be spent before the covered limit is reached."));
	}
	return { subject, notes };
}

export function ResetUsageSelector(props: ResetUsageSelectorProps): JSXNode {
	const now = props.now?.() ?? Date.now();
	const accounts = props.accounts;
	const byKey = new Map(accounts.map(account => [resetAccountKey(account), account]));
	const keys = accounts.map(resetAccountKey);
	const first = accounts.find(account => account.redeemableCount > 0);
	const selected = signal<string | null>(first ? resetAccountKey(first) : null);
	/** The account awaiting its second activation. */
	const pending = signal<string | null>(null);
	/** Why the last activation could not spend. */
	const status = signal<string | null>(null);
	const items = () => accounts.map(account => pickerItem(account, now));

	const moveTo = (key: string): void =>
		batch(() => {
			pending.set(null);
			status.set(null);
			selected.set(key);
		});
	const activate = (): void => {
		const account = byKey.get(selected() ?? "");
		if (!account) return;
		if (account.error) {
			status.set(`That account's saved resets could not be loaded: ${account.error}`);
			return;
		}
		if (account.redeemableCount <= 0) {
			status.set(
				account.unavailableReason
					? `That account's saved resets are unavailable: ${account.unavailableReason}`
					: "That account has no saved resets usable right now.",
			);
			return;
		}
		const key = resetAccountKey(account);
		if (pending() !== key) {
			batch(() => {
				pending.set(key);
				status.set(null);
			});
			return;
		}
		// Spent: the sheet closes; what it shows meanwhile stays as it was.
		props.onSelect(account);
	};
	const pick = (key: string, spend: boolean): void => {
		if (!byKey.has(key)) return;
		if (selected() !== key) moveTo(key);
		if (spend) activate();
	};
	const step = (delta: number, wrap: boolean): void => {
		if (keys.length === 0) return;
		const at = keys.indexOf(selected() ?? "");
		let next = at + delta;
		if (next < 0 || next >= keys.length)
			next = wrap ? (delta < 0 ? keys.length - 1 : 0) : Math.max(0, Math.min(keys.length - 1, next));
		moveTo(keys[next]!);
	};
	const onKey = (key: KeyEvent): boolean => {
		if (matchesSelectCancel(key)) {
			if (pending() !== null) {
				pending.set(null);
				status.set(null);
			} else props.onCancel();
			return true;
		}
		switch (selectKeyId(key)) {
			// Moving always drops a pending confirmation, even when the selection stays.
			case "up":
				step(-1, true);
				return true;
			case "down":
				step(1, true);
				return true;
			case "pageUp":
				step(-10, false);
				return true;
			case "pageDown":
				step(10, false);
				return true;
			default:
				return false;
		}
	};

	const confirm = (): TspPickerProps["confirm"] => {
		const account = byKey.get(pending() ?? "");
		if (!account) return null;
		const { subject } = confirmationNotes(account);
		return {
			text: t("Spend {subject} on {account}?", { subject, account: oneLine(account.label) }),
			act: "confirm",
			label: t("Spend"),
		};
	};
	const subtitle = (): TspPickerProps["subtitle"] => {
		const message = status();
		if (message) return [{ t: oneLine(message), s: "warning" }];
		const account = byKey.get(pending() ?? "");
		const notes = account ? confirmationNotes(account).notes : [];
		return notes.length > 0 ? oneLine(notes.join(" ")) : t(SUBTITLE);
	};
	const term = () => {
		const account = byKey.get(pending() ?? "");
		let hint: string | TspSpan[] = hintText();
		if (account) {
			const { subject, notes } = confirmationNotes(account);
			const message = [
				t("Press {confirm} again to spend {subject} for {account} ({provider}).", {
					confirm: bindingGlyph("tui.select.confirm", "enter"),
					subject,
					account: account.label,
					provider: account.providerLabel,
				}),
				...notes,
				t("{cancel} cancels.", { cancel: bindingGlyph("tui.select.cancel", "escape") }),
			].join(" ");
			hint = [{ t: oneLine(message), s: "warning" }];
		}
		const message = status();
		return {
			title: t("Spend a saved rate-limit reset"),
			rows: Object.fromEntries(accounts.map(account => [resetAccountKey(account), terminalRow(account, now)])),
			empty: [{ t: t("No provider accounts with saved resets"), s: "muted" }],
			hint,
			hintWrap: true,
			notes: message ? ["", [{ t: oneLine(message), s: "warning" }]] : undefined,
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={() => t("Rate-limit resets")}
				subtitle={subtitle}
				icon="refresh"
				noun={() => t("accounts")}
				size="md"
				layout="cards"
				preview="none"
				query={null}
				columns={[
					{ id: "expires", priority: 1 },
					{ id: "resets", priority: 2 },
				]}
				items={items}
				current={accounts.filter(account => account.active).map(resetAccountKey)}
				selected={selected}
				empty={() => t("No provider accounts with saved resets")}
				actions={actions}
				confirm={confirm}
				term={term}
				onKey={onKey}
				onSelect={key => pick(key, false)}
				onActivate={key => pick(key, true)}
				onAction={act => {
					if (act === "confirm") activate();
					else if (act === "cancel" && pending() !== null) {
						pending.set(null);
						status.set(null);
					} else if (act === "close" || act === "cancel") props.onCancel();
				}}
			/>
		</col>
	);
}
