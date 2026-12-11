import { type Component, Container, type HistoryBatch } from "../tui";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { popLoopPhase, pushLoopPhase } from "@oh-my-pi/pi-utils";
import { renderForScrollback } from "../components/image";
import { col } from "../native/describe";
import type { NativeNode } from "../native/node";
import { isNativeSettled, settleNative } from "../native/settle";
import { isUsageRowBlock } from "../overlays/usage-row";
import { isCompactToolActivityRow, isToolActivityComponent, isToolRowsFoldComponent } from "./tool-activity";
import { stripPromptZones } from "../utils";

/** Shared animation time supplied by the constrained transcript root. */
export interface AnimationFrame {
	readonly tick: number;
	readonly now: number;
}

/** Lets an active block adapt its presentation to its allocated viewport rows. */
export interface TranscriptPresentationTarget {
	setTranscriptAllocation?(rows: number, frame: AnimationFrame): void;
}

/** Presentation declaration captured permanently when a block is added. */
export type TranscriptBlockMode = "mutable" | "appendOnly";

/** Immutable width-independent identity for one stable semantic row. */
export interface TranscriptStableRow {
	readonly key: string;
}

/**
 * A stable head may enter native history before finalization. Publications
 * extend the prior keys exactly, and each row renderer is deterministic for
 * its width. Drift freezes further emission without retracting written rows.
 */
export interface AppendOnlyTranscriptBlock {
	readonly transcriptBlockMode: "appendOnly";
	getTranscriptStableRows(): readonly TranscriptStableRow[];
	/** Render the first `count` semantic rows as a prefix of the full render at this width. */
	renderTranscriptStableRows(count: number, width: number): readonly string[];
	/**
	 * Discard every published stable row so the block re-renders its head from
	 * scratch. Called only alongside a destructive display reset (e.g. a
	 * thinking-visibility toggle) that clears the native scrollback those rows
	 * occupied — the sole context in which the append-only "published bytes never
	 * change" contract may be retracted. Optional: blocks whose stable-row
	 * presentation never changes may omit it.
	 */
	resetTranscriptStableRows?(): void;
	/**
	 * Whether the container may retire this block's live rows before
	 * finalization — the overflow safety valve, which writes rows terminal
	 * history cannot later retract. Blocks whose bytes may still be revised
	 * (a `stream-revision: possible` wire) answer false; finalization still
	 * retires the whole block. Absent: allowed.
	 */
	allowsMidStreamRetirement?(): boolean;
}

interface FinalizableBlock {
	isTranscriptBlockFinalized?(): boolean;
	/** Provider-declared settled prefix retained while the rest of a mutable block stays live. */
	getTranscriptBlockSettledPrefix?(
		width: number,
		rendered: readonly string[],
	): { rowCount: number; cursor: unknown } | undefined;
	resolveTranscriptBlockSettledPrefix?(
		cursor: unknown,
		width: number,
		rendered: readonly string[],
	): number | undefined;
	/** Zero-row ordering markers may let finalized successors retire while the marker remains open. */
	allowsTranscriptSuccessorRetirement?(): boolean;
	/** Finalized content whose async figure raster has not landed cannot enter immutable history. */
	isTranscriptBlockPending?(): boolean;
	/** A component may still expose its compact fallback outside the full-fidelity viewport. */
	renderTranscriptBlockEmergencyRow?(width: number): string | undefined;
}

/**
 * Block lifecycle:
 * - `active`: still mutating; renders live and counts against tool admission.
 * - `settled`: finalized but retained in the mutable viewport until pressure.
 * - `committed`: logically retired; replay never rewinds this state.
 */
type BlockState = "active" | "settled" | "committed";

interface TranscriptEntry {
	component: Component;
	state: BlockState;
	mode: TranscriptBlockMode;
	stableRows: readonly TranscriptStableRow[];
	renderedStableByWidth: Map<number, readonly string[]>;
	/**
	 * Rendered row counts per `(width, snapshot count)`: lets the projected
	 * length skip the re-render when the same prefix was already rendered.
	 * Keyed on both dimensions because one snapshot commonly renders to
	 * multiple physical rows (Markdown wrap).
	 */
	stableRowCountByWidth: Map<number, Map<number, number>>;
	emitted: number;
	/**
	 * Set when a published stable row drifted (retraction, byte change within a
	 * width epoch, or no longer a render prefix). Rows already in native
	 * scrollback cannot be retracted, so the entry keeps its last good stable
	 * state for emitted-row slicing but never emits another mid-stream row.
	 */
	stableFrozen: boolean;
	/** Exact active rows already appended as an overflow safety valve. */
	snapshot?: SnapshotWatermark;
	/** Provider-declared settled prefix of a still-mutable block. */
	partial?: PartialWatermark;
	/** Physical head of a settled block or stable stream prefix committed while its tail remains live. */
	split: RowSplit | undefined;
}

interface PartialWatermark {
	cursor: unknown;
	width: number;
	rowCount: number;
}

interface SnapshotWatermark {
	width: number;
	rowCount: number;
	prefix: readonly string[];
	separator: boolean;
}

interface RetirementPreservingRebuild {
	entries: readonly TranscriptEntry[];
	width: number;
}

/**
 * A committed physical row prefix. Same-width unchanged rows match by hash;
 * after reflow or expansion, the seam follows committed letters and digits
 * without dropping a row whose content is no longer an exact continuation.
 */
interface RowSplit {
	readonly rows: number;
	readonly width: number;
	readonly hash: number | bigint;
	readonly text: string;
	located?: { readonly rendered: readonly string[]; readonly count: number };
}

type RetirementPolicy = "pressure" | "flush";
type Offered =
	| { batch: HistoryBatch; kind: "append"; entry: number; emittedEnd: number }
	| { batch: HistoryBatch; kind: "snapshot"; entry: number; watermark: SnapshotWatermark }
	| {
			batch: HistoryBatch;
			kind: "commit";
			entries: readonly number[];
			partial?: { entry: number; watermark: PartialWatermark };
			split?: { entry: number; watermark: RowSplit };
	  }
	| { batch: HistoryBatch; kind: "replay" };

/** Rows a progressive-append retirement offers, and the stable count they bring the head to. */
interface AppendBatch {
	rows: readonly string[];
	emittedEnd: number;
}

const MAX_LIVE_BLOCKS = 256;
/** Grace before a pressure-blocked frontier is reported; a streaming block may legitimately hold it briefly. */
const PINNED_FRONTIER_WARN_MS = 30_000;
/**
 * Wall-clock budget for composing one retirement batch. A resumed session
 * hands the container its whole ledger at once, and rendering all of it in the
 * frame that first paints it blocks the loop for as long as that render takes
 * (#12933). Retirement stops after the first block that crosses the budget;
 * the remainder follows on the next frames, which the TUI schedules through
 * timers, so terminal input runs between batches.
 */
const RETIREMENT_BUDGET_MS = 8;
const EMPTY_ROWS: readonly string[] = [];
const EMPTY_STABLE_ROWS: readonly TranscriptStableRow[] = [];

function isFinalized(component: Component): boolean {
	const block = component as Component & FinalizableBlock;
	return (block.isTranscriptBlockFinalized?.() ?? true) && block.isTranscriptBlockPending?.() !== true;
}

function blockMode(component: Component): TranscriptBlockMode {
	return (component as Component & Partial<AppendOnlyTranscriptBlock>).transcriptBlockMode === "appendOnly"
		? "appendOnly"
		: "mutable";
}

function allowsSuccessorRetirement(component: Component): boolean {
	return (component as Component & FinalizableBlock).allowsTranscriptSuccessorRetirement?.() === true;
}

/** A block's live rows retire mid-stream unless it declares its bytes revisable. */
function allowsMidStreamRetirement(component: Component): boolean {
	return (
		(component as Component & FinalizableBlock).isTranscriptBlockPending?.() !== true &&
		(component as Component & AppendOnlyTranscriptBlock).allowsMidStreamRetirement?.() !== false
	);
}

function isPlainBlank(line: string): boolean {
	return !/\S/.test(line);
}

/** Letters and digits of `rows` in reading order: the content rewrapping preserves. */
function contentOf(rows: readonly string[]): string {
	let text = "";
	for (const row of rows) text += Bun.stripANSI(row).replace(/[^\p{L}\p{N}]/gu, "");
	return text;
}

/**
 * Split committing the first `rows` rows of `scrollback` at `width`. The
 * fingerprint covers the scrollback bytes history receives, which can differ
 * from the measured render at the same row count (a SIXEL image encodes
 * synchronously instead of returning its reserved rows).
 */
function rowSplit(scrollback: readonly string[], rows: number, width: number): RowSplit {
	const committed = scrollback.slice(0, rows);
	return { rows, width, hash: Bun.hash(committed.join("\n")), text: contentOf(committed) };
}

/** Whether `prefix` matches `rows` byte-for-byte from the top. */
export function isRowPrefix(prefix: readonly string[], rows: readonly string[]): boolean {
	if (prefix.length > rows.length) return false;
	for (let index = 0; index < prefix.length; index++) {
		if (prefix[index] !== rows[index]) return false;
	}
	return true;
}

function isStablePrefix(prefix: readonly TranscriptStableRow[], rows: readonly TranscriptStableRow[]): boolean {
	if (prefix.length > rows.length) return false;
	for (let index = 0; index < prefix.length; index++) {
		if (prefix[index]!.key !== rows[index]!.key) return false;
	}
	return true;
}

function hasSameVisibleRows(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		if (Bun.stripANSI(left[index]!) !== Bun.stripANSI(right[index]!)) return false;
	}
	return true;
}

/** Strip leading/trailing all-blank rows; the viewport allocator measures blocks by this trimmed height. */
export function trimBlankEdges(rows: readonly string[]): readonly string[] {
	let start = 0;
	let end = rows.length;
	while (start < end && isPlainBlank(rows[start]!)) start++;
	while (end > start && isPlainBlank(rows[end - 1]!)) end--;
	return start === 0 && end === rows.length ? rows : rows.slice(start, end);
}

/** One live block's row span in the last `renderViewport` output (half-open `[start, end)`). */
export interface TranscriptViewportSpan {
	component: Component;
	start: number;
	end: number;
}

/** Owns transcript order, live capacity, and ordered immutable retirement. */
export class TranscriptContainer extends Container {
	#entries: TranscriptEntry[] = [];
	#frontier = 0;
	#nextBatchId = 1;
	#offered: Offered | undefined;
	#replayPending = false;
	#replayRequested = false;
	#toolActivityVisible = true;
	#toolRowsFolded = false;
	// Tail of the immutable terminal tape: the block whose rows were written
	// last, and whether a separator blank already follows them. Separators are
	// only ever written by the block that FOLLOWS, because a run of folded tool
	// rows is open-ended — the next row of the run may arrive long after this one
	// retires, and a trailing blank written now could not be taken back.
	#tapeTail: { component: Component | undefined; separated: boolean } = {
		component: undefined,
		separated: false,
	};
	#lastFrame: AnimationFrame = { tick: 0, now: 0 };
	#retirementPreservingRebuild: RetirementPreservingRebuild | undefined;
	// Start rows from the last full render(), keyed by child component (transcript deep-links).
	#childStartRows = new Map<Component, number>();
	// Watchdog for the wedge where an unfinalized frontier block pins pressure
	// retirement: everything behind it stays live and its oldest rows clip
	// from the viewport. Logs once per pinned episode after a grace period.
	#pinnedFrontier: { index: number; since: number; logged: boolean } | undefined;
	/** Block spans of the last `renderViewport` output, for click hit-testing. */
	#lastViewportSpans: TranscriptViewportSpan[] = [];
	/**
	 * The composed frame {@link beginFrame} opened; `undefined` outside one.
	 * {@link renderViewport} closes it, so it never outlives the synchronous
	 * composition that opened it.
	 */
	#openFrame: AnimationFrame | undefined;
	/**
	 * Full-allocation blank-trimmed renders of the blocks measured during the
	 * open frame, keyed by entry at {@link #frameRowsWidth}. A retirement peek
	 * and the viewport measure the same live blocks back to back inside one
	 * composition, with no block mutation possible in between; replaying the
	 * first measurement spares every block its second render per frame.
	 */
	#frameRows = new Map<TranscriptEntry, readonly string[]>();
	#frameRowsWidth = 0;
	#releaseFailures = new WeakSet<Component>();
	/** The `children` array `#entries` last mirrored; see {@link #syncEntries}. */
	#syncedChildren: Component[] | undefined;
	/** Forces the next {@link #syncEntries} to compare every entry, not just the live tail. */
	#entriesUnverified = false;
	/** Block list handed to the native frame provider, reused while the children are unchanged. */
	#nativeBlocks: readonly Component[] = [];
	#nativeNode: NativeNode | undefined;
	override addChild(component: Component): void {
		if (isToolActivityComponent(component)) component.setToolActivityVisible(this.#toolActivityVisible);
		if (isToolRowsFoldComponent(component)) component.setToolRowsFolded(this.#toolRowsFolded);
		super.addChild(component);
		this.#entries.push({
			component,
			state: "active",
			mode: blockMode(component),
			stableRows: EMPTY_STABLE_ROWS,
			renderedStableByWidth: new Map(),
			stableRowCountByWidth: new Map(),
			emitted: 0,
			stableFrozen: false,
			snapshot: undefined,
			partial: undefined,
			split: undefined,
		});
		// `children` is public and may be edited externally; re-check the whole
		// list once instead of trusting positions. Insert-after-anchor callers
		// use insertChildAt, which keeps both arrays in lockstep.
		this.#entriesUnverified = true;
	}

	/**
	 * `#entries` mirrors `children`; move both together or the next `#syncEntries`
	 * pays a full O(n) rebuild.
	 */
	insertChildAt(component: Component, index: number): void {
		this.addChild(component);
		const from = this.children.length - 1;
		if (index >= from) {
			this.#entriesUnverified = false;
			return;
		}
		const [moved] = this.children.splice(from, 1);
		if (moved) this.children.splice(index, 0, moved);
		const [entry] = this.#entries.splice(this.#entries.length - 1, 1);
		if (entry) this.#entries.splice(index, 0, entry);
		// Both arrays moved in lockstep, so the live-tail check applies again.
		this.#entriesUnverified = false;
	}

	/** Removes `component` if {@link canRemoveBlock} allows it; otherwise does nothing. */
	override removeChild(component: Component): void {
		const index = this.#removableIndex(component);
		if (index < 0) return;
		// #removableIndex synced entries, which now mirror children index for
		// index. This class renders through its own entries, never Container's
		// memoized render, so splicing children directly is the whole removal.
		this.children.splice(index, 1);
		this.#entries.splice(index, 1);
		this.#frontier = Math.min(this.#frontier, this.#entries.length);
		this.#childStartRows.delete(component);
	}

	override clear(): void {
		super.clear();
		this.#closeFrame();
		this.#entries = [];
		this.#frontier = 0;
		this.#offered = undefined;
		this.#childStartRows.clear();
		this.#pinnedFrontier = undefined;
		this.#replayPending = false;
		this.#replayRequested = false;
		this.#retirementPreservingRebuild = undefined;
		this.#lastViewportSpans = [];
		this.#tapeTail = { component: undefined, separated: false };
	}

	/**
	 * Clear the component tree for a rebuild that should retain the same visible
	 * history. {@link finishRetirementPreservingRebuild} transfers acknowledged
	 * native-scrollback ownership to equivalent rebuilt blocks.
	 */
	beginRetirementPreservingRebuild(width: number): void {
		this.#syncEntries();
		const entries = this.#entries.slice();
		super.clear();
		this.#closeFrame();
		this.#entries = [];
		this.#frontier = 0;
		this.#offered = undefined;
		this.#childStartRows.clear();
		this.#pinnedFrontier = undefined;
		this.#replayPending = false;
		this.#replayRequested = false;
		this.#retirementPreservingRebuild = { entries, width: Math.max(1, Math.trunc(width)) };
	}

	/**
	 * Reconcile rebuilt blocks with the rows already owned by native scrollback.
	 * Returns false when any retired block changed shape; callers must then erase
	 * and replay the logical transcript instead of appending across the mismatch.
	 */
	finishRetirementPreservingRebuild(): boolean {
		const rebuild = this.#retirementPreservingRebuild;
		if (!rebuild) return true;
		this.#retirementPreservingRebuild = undefined;
		let preserved = true;
		for (let index = 0; index < rebuild.entries.length; index++) {
			const previous = rebuild.entries[index]!;
			if (
				previous.state !== "committed" &&
				previous.emitted === 0 &&
				previous.snapshot === undefined &&
				previous.partial === undefined &&
				previous.split === undefined
			)
				continue;
			const current = this.#entries[index];
			if (!current) {
				preserved = false;
				break;
			}
			if (previous.component === current.component) {
				this.#entries[index] = previous;
				continue;
			}
			this.#setAllocation(previous.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			this.#setAllocation(current.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const previousRows = trimBlankEdges(previous.component.render(rebuild.width));
			const currentRows = trimBlankEdges(current.component.render(rebuild.width));
			if (!isFinalized(current.component) || !hasSameVisibleRows(previousRows, currentRows)) {
				preserved = false;
				break;
			}
			if (previous.state === "committed") {
				this.#entries[index] = { ...current, state: "committed" };
				continue;
			}
			const retired = this.#retiredPrefixLength(previous, rebuild.width, previousRows);
			if (retired <= 0 || retired > currentRows.length) {
				preserved = false;
				break;
			}
			this.#entries[index] = {
				...current,
				state: previous.state,
				split: previous.split === undefined ? undefined : rowSplit(currentRows, retired, rebuild.width),
				snapshot:
					previous.split !== undefined
						? undefined
						: {
								width: rebuild.width,
								rowCount: retired,
								prefix: currentRows.slice(0, retired),
								separator: previous.snapshot?.separator === true,
							},
			};
		}
		this.#frontier = this.#entries.findIndex(entry => entry.state !== "committed");
		if (this.#frontier < 0) this.#frontier = this.#entries.length;
		return preserved;
	}

	setToolActivityVisible(visible: boolean): void {
		if (this.#toolActivityVisible === visible) return;
		this.#toolActivityVisible = visible;
		for (const child of this.children) {
			if (isToolActivityComponent(child)) child.setToolActivityVisible(visible);
		}
		this.invalidate();
	}

	/**
	 * Fold every tool row into its one-line activity summary (or restore the
	 * full cards). Children keep their own copy so blocks mounting later —
	 * live streaming, transcript rebuilds — land in the same presentation.
	 */
	setToolRowsFolded(folded: boolean): void {
		if (this.#toolRowsFolded === folded) return;
		this.#toolRowsFolded = folded;
		for (const child of this.children) {
			if (isToolRowsFoldComponent(child)) child.setToolRowsFolded(folded);
		}
		this.invalidate();
	}

	/**
	 * Forget the append-only emission ledger — emitted counts, published stable
	 * rows, per-width render cache, and freeze state — for every block, and ask
	 * each append-only block to drop its own published rows. The next replay then
	 * re-renders each block from its current {@link Component.render}, applying a
	 * changed presentation (e.g. a thinking-visibility toggle) to rows that were
	 * already emitted as stable heads while streaming (#10177).
	 * Provider-declared settled prefixes retain their independent history ownership.
	 *
	 * Callers MUST pair this with a scrollback-clearing {@link resetDisplay}: the
	 * emitted rows it forgets still sit in native history until that clear
	 * rewrites them, so unpaired use would duplicate them on the next retirement.
	 */
	resetStableEmission(): void {
		this.#syncEntries();
		this.#closeFrame();
		if (
			this.#offered?.kind === "append" ||
			this.#offered?.kind === "snapshot" ||
			(this.#offered?.kind === "commit" && (this.#offered.split || this.#offered.partial))
		) {
			this.#offered = undefined;
		}
		for (const entry of this.#entries) {
			entry.emitted = 0;
			entry.stableRows = EMPTY_STABLE_ROWS;
			entry.renderedStableByWidth = new Map();
			entry.stableRowCountByWidth = new Map();
			entry.stableFrozen = false;
			entry.snapshot = undefined;
			entry.split = undefined;
			if (entry.mode === "appendOnly") {
				(entry.component as Component & AppendOnlyTranscriptBlock).resetTranscriptStableRows?.();
			}
		}
	}

	/** Whether a transient block may be discarded without leaving tape history. */
	canRemoveBlock(component: Component): boolean {
		return this.#removableIndex(component) >= 0;
	}

	/**
	 * Syncs entries, then returns `component`'s index if it can be discarded
	 * without leaving tape history (not committed, not emitted, not in an
	 * offered batch), else -1.
	 */
	#removableIndex(component: Component): number {
		this.#syncEntries();
		// Removable blocks are transient ones near the live tail, so search from there.
		const index = this.#entries.findLastIndex(entry => entry.component === component);
		if (index < 0) return -1;
		const entry = this.#entries[index]!;
		if (
			entry.state === "committed" ||
			entry.emitted > 0 ||
			entry.snapshot !== undefined ||
			entry.partial !== undefined ||
			entry.split !== undefined
		)
			return -1;
		if (
			this.#offered?.kind === "commit" &&
			(this.#offered.entries.includes(index) ||
				this.#offered.partial?.entry === index ||
				this.#offered.split?.entry === index)
		)
			return -1;
		if ((this.#offered?.kind === "append" || this.#offered?.kind === "snapshot") && index === this.#offered.entry)
			return -1;
		return index;
	}

	/** A snapshot directly above a usage row must not leave behind a usage-only turn. */
	canDisplaceBlock(component: Component): boolean {
		if (!this.canRemoveBlock(component)) return false;
		const next = this.children[this.children.indexOf(component) + 1];
		return next === undefined || !isUsageRowBlock(next);
	}

	/** Lifecycle state per block in transcript order (diagnostics and tests). */
	blockStates(): readonly BlockState[] {
		this.#syncEntries();
		return this.#entries.map(entry => entry.state);
	}

	/** Permanently captured presentation mode per block (diagnostics and tests). */
	blockModes(): readonly TranscriptBlockMode[] {
		this.#syncEntries();
		return this.#entries.map(entry => entry.mode);
	}

	/** Emitted stable semantic-row counts in transcript order. */
	emittedStableRows(): readonly number[] {
		this.#syncEntries();
		return this.#entries.map(entry => entry.emitted);
	}

	/** Whether any block is still streaming or otherwise unfinalized. */
	hasActiveBlock(): boolean {
		this.#syncEntries();
		this.#settleFinalized();
		for (let index = this.#frontier; index < this.#entries.length; index++) {
			if (this.#entries[index]!.state === "active") return true;
		}
		return false;
	}

	/** Whether visible active capacity and live-block memory permit another admission. */
	canAdmit(rows: number): boolean {
		const active = this.#entries.filter(entry => entry.state === "active").length;
		return Math.max(0, Math.trunc(rows)) > active && this.#liveCount() < MAX_LIVE_BLOCKS;
	}

	/** Prepares one atomic replay of the committed ledger and an emitted active-head prefix. */
	beginReplay(): void {
		this.#syncEntries();
		if (this.#offered !== undefined) {
			this.#replayRequested = true;
			return;
		}
		// Mutable overflow snapshots have no width-independent identity. A
		// destructive replay clears them and returns the complete mutable block to
		// the live viewport. Declared settled prefixes and append-only rows retain
		// their semantic ownership so replay cannot append them after later history.
		for (const entry of this.#entries) {
			entry.snapshot = undefined;
		}
		this.#startReplay();
	}

	/** Legacy destructive reset retained for embedders that rebuild directly. */
	resetRetirement(): void {
		this.#closeFrame();
		this.#frontier = 0;
		this.#offered = undefined;
		this.#replayPending = false;
		this.#replayRequested = false;
		for (const entry of this.#entries) {
			entry.snapshot = undefined;
			entry.partial = undefined;
			entry.split = undefined;
			entry.emitted = 0;
			if (entry.state === "committed") entry.state = isFinalized(entry.component) ? "settled" : "active";
		}
	}
	/**
	 * Drop a not-yet-offered replay so a shutdown flush emits only un-retired
	 * rows. The terminal already holds the committed ledger; re-streaming it at
	 * quit is pure write volume. An already offered replay batch stays valid.
	 */
	cancelReplay(): void {
		this.#replayPending = false;
		this.#replayRequested = false;
	}

	/**
	 * Open one composed frame: every live-block measurement until this frame's
	 * {@link renderViewport} returns renders against `frame` and is taken once,
	 * so the retirement peek and the viewport share each block's render.
	 *
	 * Callers MUST call {@link renderViewport} with the same `frame` in the same
	 * synchronous composition, without mutating any transcript block in
	 * between: the shared rows are only as fresh as that first measurement.
	 */
	beginFrame(frame: AnimationFrame): void {
		this.#lastFrame = frame;
		this.#frameRows.clear();
		this.#openFrame = frame;
	}

	/**
	 * Total rows the live, un-emitted tail occupies at `width`.
	 *
	 * `limit` stops the walk once the total passes it: measuring a resumed
	 * session's whole ledger costs one full render per block, and callers only
	 * compare the height against a viewport budget. Past `limit` the result is
	 * a lower bound, guaranteed only to be greater than `limit`.
	 */
	liveRowCount(width: number, limit = Number.POSITIVE_INFINITY): number {
		this.#syncEntries();
		this.#settleFinalized();
		let total = 0;
		let previous: Component | undefined;
		for (const { entry, index } of this.#liveEntries()) {
			const block = this.#liveBlockRows(entry, index, width);
			if (block.length > 0) {
				if (previous !== undefined && this.#keepsBlankBetween(previous, entry.component)) total++;
				total += block.length;
				previous = entry.component;
			}
			if (total > limit) break;
		}
		return total;
	}

	/** One live block's un-emitted rows at `width`, rendered against its full-height allocation. */
	#liveBlockRows(entry: TranscriptEntry, index: number, width: number): readonly string[] {
		const rows = this.#measuredRows(entry, width);
		const emitted = this.#projectedPrefixLength(entry, index, width, rows);
		return emitted === 0 ? rows : rows.slice(emitted);
	}

	/**
	 * One block's blank-trimmed render at its full-height allocation. Inside an
	 * open frame the first measurement of each block is replayed to later ones,
	 * leaving whatever allocation the viewport has since rendered it at.
	 */
	#measuredRows(entry: TranscriptEntry, width: number): readonly string[] {
		if (this.#openFrame === undefined) {
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			return this.#renderEntry(entry, width);
		}
		if (this.#frameRowsWidth !== width) {
			this.#frameRows.clear();
			this.#frameRowsWidth = width;
		}
		let rows = this.#frameRows.get(entry);
		if (rows === undefined) {
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			rows = this.#renderEntry(entry, width);
			this.#frameRows.set(entry, rows);
		}
		return rows;
	}

	#closeFrame(): void {
		this.#openFrame = undefined;
		this.#frameRows.clear();
	}

	/** Block spans of the last `renderViewport` output, in output coordinates. Empty when the tail is empty. */
	getLastViewportSpans(): readonly TranscriptViewportSpan[] {
		return this.#lastViewportSpans;
	}

	/** Collapse a per-line owner list into run-length block spans, clamped to `length`. */
	#commitViewportSpans(owners: readonly (Component | undefined)[], length: number = owners.length): void {
		const spans: TranscriptViewportSpan[] = [];
		let index = 0;
		while (index < length) {
			const component = owners[index];
			if (component === undefined) {
				index++;
				continue;
			}
			let end = index + 1;
			while (end < length && owners[end] === component) end++;
			spans.push({ component, start: index, end });
			index = end;
		}
		this.#lastViewportSpans = spans;
	}

	/**
	 * Render the live tail, constrained to the supplied transcript height.
	 * Closes the frame {@link beginFrame} opened; a different `frame` discards
	 * its measurements first.
	 */
	renderViewport(width: number, rows: number, frame: AnimationFrame = this.#lastFrame): readonly string[] {
		if (frame !== this.#openFrame) this.#closeFrame();
		this.#lastFrame = frame;
		try {
			return this.#composeViewport(width, rows);
		} finally {
			this.#closeFrame();
		}
	}

	#composeViewport(width: number, rows: number): readonly string[] {
		this.#syncEntries();
		this.#settleFinalized();
		const live = this.#liveEntries();
		const capacity = Math.max(0, Math.trunc(rows));
		if (live.length === 0 || capacity === 0) {
			this.#lastViewportSpans = [];
			return EMPTY_ROWS;
		}

		// Measure only the full-fidelity tail that can survive cropping. A
		// resumed ledger's offscreen blocks must not render in every frame.
		const shown: Array<{ component: Component; rows: readonly string[] }> = [];
		let height = 0;
		let next: Component | undefined;
		for (let cursor = live.length - 1; cursor >= 0; cursor--) {
			const candidate = live[cursor]!;
			const block = this.#liveBlockRows(candidate.entry, candidate.index, width);
			if (block.length === 0) continue;
			const component = candidate.entry.component;
			if (next !== undefined && this.#keepsBlankBetween(component, next)) height++;
			shown.push({ component, rows: block });
			height += block.length;
			next = component;
			if (height >= capacity) break;
		}

		const output: string[] = [];
		const owners: (Component | undefined)[] = [];
		// The first live block separates from the tape's last block when that
		// boundary is not a folded run (the tape never writes a trailing blank
		// after a folded row, so the decision lands here).
		let previous: Component | undefined = this.#tapeTail.separated ? undefined : this.#tapeTail.component;
		const first = shown.at(-1)?.component;
		const leadingGap =
			previous !== undefined && first !== undefined && previous !== first && this.#keepsBlankBetween(previous, first)
				? 1
				: 0;
		let drop = Math.max(0, height + leadingGap - capacity);
		for (let index = shown.length - 1; index >= 0; index--) {
			const block = shown[index]!;
			if (
				previous !== undefined &&
				previous !== block.component &&
				this.#keepsBlankBetween(previous, block.component)
			) {
				if (drop > 0) drop--;
				else {
					output.push("");
					owners.push(undefined);
				}
			}
			const start = Math.min(drop, block.rows.length);
			drop -= start;
			// Cropping a prompt's opening row must not leave its closing OSC 133
			// markers to latch prompt semantics onto the remaining viewport.
			const visibleRows = start === 0 ? block.rows : stripPromptZones(block.rows.slice(start));
			for (const line of visibleRows) {
				output.push(line);
				owners.push(block.component);
			}
			previous = block.component;
		}
		this.#commitViewportSpans(owners);
		return output;
	}

	/** Offers stable-head emission or the shortest finalized prefix needed under pressure. */
	peekFinalizedBatch(width: number, capacity: number): HistoryBatch | undefined {
		return this.#peekBatch(width, capacity, "pressure");
	}

	/** Returns only a prepared complete replay, never a normal retirement offer. */
	peekReplayBatch(width: number): HistoryBatch | undefined {
		this.#syncEntries();
		this.#settleFinalized();
		return this.#peekReplayBatch(width);
	}

	#peekReplayBatch(width: number): HistoryBatch | undefined {
		if (this.#offered !== undefined) {
			return this.#offered.kind === "replay" ? this.#offered.batch : undefined;
		}
		if (!this.#replayPending) return undefined;
		// The one path that must compose the whole ledger in a single frame; the
		// phase label attributes any watchdog block here instead of "unknown".
		pushLoopPhase("ui.transcript-replay");
		let rows: readonly string[];
		try {
			rows = this.#renderReplay(width);
		} finally {
			popLoopPhase();
		}
		this.#replayPending = false;
		if (rows.length === 0) {
			this.#releaseCommittedRenderCaches();
			return undefined;
		}
		const batch: HistoryBatch = { id: this.#nextBatchId++, rows, kind: "replay" };
		this.#offered = { batch, kind: "replay" };
		return batch;
	}

	/** Offers the complete currently eligible prefix for graceful shutdown. */
	peekFlushBatch(width: number): HistoryBatch | undefined {
		return this.#peekBatch(width, 0, "flush");
	}

	/** Recompose the unacknowledged batch so a discarded TUI frame can be rendered again. */
	rerenderOfferedBatch(width: number): HistoryBatch | undefined {
		const offered = this.#offered;
		if (offered === undefined) return undefined;
		let rows: readonly string[];
		if (offered.kind === "append") {
			const entry = this.#entries[offered.entry];
			if (entry === undefined) return undefined;
			const before = this.#renderStablePrefix(entry, entry.emitted, width);
			const after = this.#renderStablePrefix(entry, offered.emittedEnd, width);
			rows = after.slice(before.length);
			this.#recordTapeTail(entry.component, rows);
		} else if (offered.kind === "snapshot") {
			const entry = this.#entries[offered.entry];
			if (entry === undefined) return undefined;
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const rendered = renderForScrollback(() => this.#renderEntry(entry, width));
			const start = this.#retiredPrefixLength(entry, width, rendered);
			const offeredRows = Math.max(0, offered.batch.rows.length - (offered.watermark.separator ? 1 : 0));
			const rowCount = Math.min(rendered.length, start + offeredRows);
			const watermark: SnapshotWatermark = {
				width,
				rowCount,
				prefix: rendered.slice(0, rowCount),
				separator: rowCount > start && rowCount === rendered.length && !this.#isFoldedToolRow(entry.component),
			};
			const rerendered = Array.from(rendered.slice(start, rowCount));
			if (watermark.separator) rerendered.push("");
			offered.watermark = watermark;
			this.#recordTapeTail(entry.component, rerendered);
			rows = rerendered;
		} else if (offered.kind === "commit") {
			const retirement = this.#renderSelection(
				offered.entries,
				width,
				offered.partial === undefined && offered.split === undefined,
			);
			const rerendered = Array.from(retirement.rows);
			let tail = retirement.tail;
			const continuation = offered.partial ?? offered.split;
			if (continuation !== undefined) {
				const entry = this.#entries[continuation.entry];
				if (entry !== undefined) {
					this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
					const rendered = renderForScrollback(() => this.#renderEntry(entry, width));
					let end: number;
					if (offered.partial !== undefined) {
						end = this.#resolvePartial(offered.partial.watermark, entry, width, rendered);
					} else {
						const watermark = offered.split!.watermark;
						end = Math.min(
							width === watermark.width ? watermark.rows : this.#splitRowCount(entry, watermark, width),
							rendered.length,
						);
						// A discarded frame never reached history: preserve its cut, but
						// fingerprint the replacement bytes (for example demoted graphics).
						offered.split!.watermark = rowSplit(rendered, end, width);
					}
					const prefix = rendered.slice(this.#retiredPrefixLength(entry, width, rendered), end);
					if (prefix.length > 0) {
						if (
							tail !== undefined &&
							tail !== entry.component &&
							this.#keepsBlankBetween(tail, entry.component)
						) {
							rerendered.push("");
						}
						rerendered.push(...prefix);
						tail = entry.component;
					}
				}
			}
			this.#recordTapeTail(tail, rerendered);
			rows = rerendered;
		} else {
			rows = this.#renderReplay(width);
		}
		offered.batch = { id: offered.batch.id, rows, kind: offered.batch.kind };
		return offered.batch;
	}

	#peekBatch(width: number, capacity: number, policy: RetirementPolicy): HistoryBatch | undefined {
		this.#syncEntries();
		this.#settleFinalized();
		if (this.#offered !== undefined) return this.#offered.batch;
		const replay = this.#peekReplayBatch(width);
		if (replay !== undefined) return replay;

		this.#completeFullyEmittedHeads(width);
		const room = Math.max(0, Math.trunc(capacity));
		const live = this.#liveEntries();
		if (live.length === 0) return undefined;

		// Peeks outside beginFrame still reuse their measurements within this
		// transaction, but never retain them across a later component mutation.
		const measured = new Map<TranscriptEntry, readonly string[]>();
		const measure = (entry: TranscriptEntry): readonly string[] => {
			let rows = measured.get(entry);
			if (rows === undefined) {
				rows = this.#measuredRows(entry, width);
				measured.set(entry, rows);
			}
			return rows;
		};

		// Only a render publishes a block's stable rows, so the head renders
		// before its progressive-append eligibility is read.
		const head = this.#entries[this.#frontier];
		if (head?.mode === "appendOnly") measure(head);
		const appendHead =
			policy === "pressure" &&
			head?.mode === "appendOnly" &&
			!head.stableFrozen &&
			head.state !== "committed" &&
			allowsMidStreamRetirement(head.component) &&
			head.split === undefined &&
			head.snapshot === undefined &&
			head.emitted < head.stableRows.length
				? head
				: undefined;

		// Measure the live tail newest-first and stop at the first block that
		// does not fit: `keep` counts the leading blocks bound for scrollback,
		// and everything behind them stays unmeasured. Measuring the whole live
		// region costs one full render per block, which on a resumed session's
		// first paint is every message it ever had (#12933). The progressive
		// append path below needs the exact live height to size its emission,
		// and only runs while a streaming head pins retirement.
		let tailRows = 0;
		let liveRows = 0;
		let keep = 0;
		let fits = true;
		let successor: Component | undefined;
		for (let cursor = live.length - 1; cursor >= 0; cursor--) {
			const candidate = live[cursor]!;
			const full = measure(candidate.entry);
			const height = full.length - this.#retiredPrefixLength(candidate.entry, width, full);
			const gap =
				height > 0 && successor !== undefined && this.#keepsBlankBetween(candidate.entry.component, successor)
					? 1
					: 0;
			if (height > 0) liveRows += height + gap;
			if (fits) {
				const next = height > 0 ? tailRows + height + gap : tailRows;
				if (next > room) {
					fits = false;
					keep = cursor + 1;
				} else {
					tailRows = next;
				}
			}
			if (height > 0) successor = candidate.entry.component;
			if (!fits && appendHead === undefined) break;
		}
		const liveCount = live.length;
		const overflowing = keep > 0 || liveCount >= MAX_LIVE_BLOCKS;
		if (policy === "pressure" && !overflowing) {
			this.#pinnedFrontier = undefined;
			return undefined;
		}

		if (appendHead !== undefined && keep > 0) {
			// Emit as many finished rows as the overflow needs, in one batch. A
			// fast stream adds finished rows quicker than one per pressure cycle,
			// and the live region has to fall back under `room` to stay readable:
			// rows left behind here are rows dropped from the top of the viewport.
			// `liveRows` is exact here: the append path measured every live block.
			const overflow = liveRows - room;
			const { rows, emittedEnd } =
				this.#measuredAppendBatch(appendHead, width, overflow) ??
				this.#renderedAppendBatch(appendHead, width, overflow);
			if (emittedEnd > appendHead.emitted) {
				const batch: HistoryBatch = {
					id: this.#nextBatchId++,
					rows,
					kind: "append",
				};
				this.#offered = { batch, kind: "append", entry: this.#frontier, emittedEnd };
				this.#recordTapeTail(appendHead.component, batch.rows);
				this.#pinnedFrontier = undefined;
				return batch;
			}
		}

		const commitEntries: number[] = [];
		let liveIndex = 0;
		for (const candidate of live) {
			const entry = candidate.entry;
			if (
				entry.state === "active" &&
				measure(entry).length === this.#retiredPrefixLength(entry, width, measure(entry)) &&
				(allowsSuccessorRetirement(entry.component) || entry.snapshot?.separator === true)
			) {
				liveIndex++;
				continue;
			}
			if (entry.state !== "settled") break;
			if (policy === "pressure" && liveIndex >= keep && liveCount - commitEntries.length < MAX_LIVE_BLOCKS) break;
			commitEntries.push(candidate.index);
			liveIndex++;
		}
		// A settled block straddling the screen's top edge commits only the rows
		// that left it. Its visible tail stays mutable so shrinking chrome can
		// refill the viewport instead of leaving a band stranded in scrollback.
		let split: { entry: number; rows: readonly string[]; watermark: RowSplit } | undefined;
		if (policy === "pressure" && keep > 0) {
			const boundary = live[keep - 1]!;
			if (boundary.entry.state === "settled" && commitEntries.at(-1) === boundary.index) {
				let nextVisible: Component | undefined;
				for (let index = keep; index < live.length; index++) {
					const candidate = live[index]!;
					const full = measure(candidate.entry);
					if (full.length > this.#retiredPrefixLength(candidate.entry, width, full)) {
						nextVisible = candidate.entry.component;
						break;
					}
				}
				const gap =
					nextVisible !== undefined && this.#keepsBlankBetween(boundary.entry.component, nextVisible) ? 1 : 0;
				const visible = room - tailRows - gap;
				if (visible > 0) {
					const offer = this.#splitOffer(boundary.entry, width, visible);
					if (offer !== undefined) {
						split = { entry: boundary.index, rows: offer.rows, watermark: offer.split };
						commitEntries.pop();
					}
				}
			}
		}

		const next =
			split === undefined
				? live.find(({ entry, index }) => {
						if (commitEntries.includes(index)) return false;
						const full = measure(entry);
						return (
							full.length > this.#retiredPrefixLength(entry, width, full) ||
							(!allowsSuccessorRetirement(entry.component) && entry.snapshot?.separator !== true)
						);
					})
				: undefined;
		const partial =
			next === undefined ||
			(next.entry.component as Component & FinalizableBlock).getTranscriptBlockSettledPrefix === undefined
				? undefined
				: this.#legacyPrefix(next.entry, width, measure(next.entry));
		if (
			policy === "pressure" &&
			split === undefined &&
			partial === undefined &&
			next?.entry.state === "active" &&
			next.entry.mode === "appendOnly" &&
			next.entry.stableRows.length > 0
		) {
			let remainingRows = 0;
			let previous: Component | undefined;
			for (const candidate of live) {
				if (commitEntries.includes(candidate.index)) continue;
				const full = measure(candidate.entry);
				const height = full.length - this.#retiredPrefixLength(candidate.entry, width, full);
				if (height === 0) continue;
				const component = candidate.entry.component;
				if (previous !== undefined && this.#keepsBlankBetween(previous, component)) remainingRows++;
				remainingRows += height;
				previous = component;
			}
			const offer = this.#stableSplitOffer(next.entry, width, remainingRows - room);
			if (offer !== undefined) split = { entry: next.index, rows: offer.rows, watermark: offer.split };
		}

		if (commitEntries.length > 0 || split !== undefined) {
			pushLoopPhase("ui.transcript-retire");
			let retirement: { rows: readonly string[]; count: number; tail: Component | undefined };
			try {
				retirement = this.#renderSelection(
					commitEntries,
					width,
					partial === undefined && split === undefined,
					policy === "flush" ? undefined : RETIREMENT_BUDGET_MS,
				);
			} finally {
				popLoopPhase();
			}
			const reachedBoundary = retirement.count === commitEntries.length;
			const committed = reachedBoundary ? commitEntries : commitEntries.slice(0, retirement.count);
			const rows = Array.from(retirement.rows);
			let tail = retirement.tail;
			let partialOffer: { entry: number; watermark: PartialWatermark } | undefined;
			let splitOffer: { entry: number; watermark: RowSplit } | undefined;
			if (reachedBoundary) {
				let prefix: readonly string[] = EMPTY_ROWS;
				let component: Component | undefined;
				if (split !== undefined) {
					prefix = split.rows;
					component = this.#entries[split.entry]!.component;
					splitOffer = { entry: split.entry, watermark: split.watermark };
				} else if (partial !== undefined && next !== undefined) {
					const full = renderForScrollback(() => this.#renderEntry(next.entry, width));
					prefix = full.slice(this.#retiredPrefixLength(next.entry, width, full), partial.rowCount);
					component = next.entry.component;
					partialOffer = { entry: next.index, watermark: partial };
				}
				if (prefix.length > 0 && component !== undefined) {
					if (tail !== undefined && tail !== component && this.#keepsBlankBetween(tail, component)) rows.push("");
					rows.push(...prefix);
					tail = component;
				}
			}
			const batch: HistoryBatch = { id: this.#nextBatchId++, rows, kind: "append" };
			this.#offered = { batch, entries: committed, kind: "commit", partial: partialOffer, split: splitOffer };
			this.#recordTapeTail(tail, rows);
			this.#pinnedFrontier = undefined;
			return batch;
		}

		// A pinned active frontier needs the exact overflow for its declared
		// settled prefix or visual snapshot. The normal finalized-ledger path
		// above never measures the offscreen backlog.
		const fullRendered = live.map(({ entry }) => measure(entry));
		const rendered = fullRendered.map((rows, index) =>
			rows.slice(this.#retiredPrefixLength(live[index]!.entry, width, rows)),
		);
		let total = 0;
		let previous: Component | undefined;
		for (let index = 0; index < live.length; index++) {
			if (rendered[index]!.length === 0) continue;
			const component = live[index]!.entry.component;
			if (previous !== undefined && this.#keepsBlankBetween(previous, component)) total++;
			total += rendered[index]!.length;
			previous = component;
		}

		if (policy === "pressure" && total > room) {
			const candidate = live.find(({ entry }, index) => {
				return entry.partial === undefined && this.#legacyPrefix(entry, width, rendered[index]!) !== undefined;
			});
			if (candidate !== undefined) {
				const candidateIndex = live.indexOf(candidate);
				const watermark = this.#legacyPrefix(candidate.entry, width, rendered[candidateIndex]!)!;
				const rows = fullRendered[candidateIndex]!.slice(
					this.#retiredPrefixLength(candidate.entry, width, rendered[candidateIndex]!),
					watermark.rowCount,
				);
				if (rows.length > 0) {
					const batch: HistoryBatch = { id: this.#nextBatchId++, rows, kind: "append" };
					this.#offered = {
						batch,
						entries: [],
						kind: "commit",
						partial: { entry: candidate.index, watermark },
					};
					this.#recordTapeTail(candidate.entry.component, rows);
					this.#pinnedFrontier = undefined;
					return batch;
				}
			}
		}

		if (policy === "pressure" && total > room) {
			// A transparent zero-row ordering gate cannot later contribute visible
			// content. Any other active zero-row predecessor remains a hard barrier.
			const activeCount = live.reduce(
				(count, { entry }, index) =>
					count +
					(entry.state === "active" && (rendered[index]!.length > 0 || !allowsSuccessorRetirement(entry.component))
						? 1
						: 0),
				0,
			);
			const visibleCount = rendered.filter(rows => rows.length > 0).length;
			const candidate = live.find(({ entry }, index) => {
				if (
					activeCount !== 1 ||
					entry.state !== "active" ||
					entry.stableFrozen ||
					!allowsMidStreamRetirement(entry.component) ||
					// Once a semantic prefix exists, it retires only as whole
					// publications. A visual snapshot taken before that publication
					// keeps ownership of the physical seam until finalization.
					(entry.mode === "appendOnly" && entry.snapshot === undefined && entry.stableRows.length > 0) ||
					(!isToolActivityComponent(entry.component) && visibleCount !== 1)
				)
					return false;
				return rendered[index]!.length > 0;
			});
			if (candidate !== undefined) {
				const full = renderForScrollback(() => this.#renderEntry(candidate.entry, width));
				const start = this.#retiredPrefixLength(candidate.entry, width, full);
				const rowCount = Math.min(full.length, start + Math.max(1, total - room));
				if (rowCount > start) {
					const watermark: SnapshotWatermark = {
						width,
						rowCount,
						prefix: full.slice(0, rowCount),
						// Trailing blanks are deferred past a folded row: its run may
						// continue with the next block.
						separator: rowCount === full.length && !this.#isFoldedToolRow(candidate.entry.component),
					};
					const rows = Array.from(full.slice(start, rowCount));
					if (watermark.separator) rows.push("");
					const batch: HistoryBatch = { id: this.#nextBatchId++, rows, kind: "append" };
					this.#offered = { batch, entry: candidate.index, kind: "snapshot", watermark };
					this.#recordTapeTail(candidate.entry.component, rows);
					this.#pinnedFrontier = undefined;
					return batch;
				}
			}
		}
		if (policy === "pressure") this.#notePinnedFrontier();
		return undefined;
	}

	/**
	 * A publication can exceed the viewport, or sit behind a transparent run
	 * gate. Split its verified stable rows at the physical screen edge instead
	 * of waiting for an entire semantic publication to leave the screen.
	 */
	#stableSplitOffer(
		entry: TranscriptEntry,
		width: number,
		overflow: number,
	): { rows: readonly string[]; split: RowSplit } | undefined {
		if (
			overflow <= 0 ||
			entry.stableFrozen ||
			entry.snapshot !== undefined ||
			!allowsMidStreamRetirement(entry.component)
		)
			return undefined;
		const full = this.#measuredRows(entry, width);
		const start = this.#retiredPrefixLength(entry, width, full);
		const stable = entry.renderedStableByWidth.get(width);
		const end = Math.min(stable?.length ?? 0, start + overflow);
		if (end <= start) return undefined;
		return { rows: full.slice(start, end), split: rowSplit(full, end, width) };
	}

	/**
	 * The head rows of settled `entry` beyond its committed prefix that leave
	 * `visible` rows live, or undefined when nothing would remain committed
	 * past that prefix or the scrollback render would not line up row for row.
	 */
	#splitOffer(
		entry: TranscriptEntry,
		width: number,
		visible: number,
	): { rows: readonly string[]; split: RowSplit } | undefined {
		const measured = this.#measuredRows(entry, width);
		const start = this.#retiredPrefixLength(entry, width, measured);
		const total = measured.length - visible;
		if (total <= start) return undefined;
		const scrollback = renderForScrollback(() => this.#renderEntry(entry, width));
		if (scrollback.length !== measured.length) return undefined;
		return { rows: scrollback.slice(start, total), split: rowSplit(scrollback, total, width) };
	}

	/** Acknowledges exactly the most recently offered append, commit, or replay transaction. */
	acknowledgeFinalizedBatch(id: number): void {
		const offered = this.#offered;
		if (offered === undefined || offered.batch.id !== id) return;
		if (offered.kind === "append") {
			const entry = this.#entries[offered.entry];
			// The offered end must still extend this entry's emitted prefix: a
			// stale offer (already-advanced entry) or a retraction (entry reset to
			// zero with the offer still live) must not move it backwards.
			if (entry === undefined || offered.entry !== this.#frontier || offered.emittedEnd <= entry.emitted) return;
			entry.emitted = offered.emittedEnd;
		} else if (offered.kind === "snapshot") {
			const entry = this.#entries[offered.entry];
			if (entry === undefined) return;
			entry.snapshot = offered.watermark;
		} else if (offered.kind === "commit") {
			for (const index of offered.entries) {
				const entry = this.#entries[index];
				if (entry === undefined) continue;
				this.#retireEntry(entry);
			}
			if (offered.partial !== undefined) {
				const entry = this.#entries[offered.partial.entry];
				if (entry !== undefined) entry.partial = offered.partial.watermark;
			}
			if (offered.split !== undefined) {
				const entry = this.#entries[offered.split.entry];
				if (entry !== undefined) {
					entry.split = offered.split.watermark;
					entry.snapshot = undefined;
					entry.partial = undefined;
				}
			}
			this.#frontier = this.#entries.findIndex(entry => entry.state !== "committed");
			if (this.#frontier < 0) this.#frontier = this.#entries.length;
		} else {
			this.#releaseCommittedRenderCaches();
		}
		this.#offered = undefined;
		if (this.#replayRequested) {
			for (const entry of this.#entries) {
				entry.snapshot = undefined;
			}
			this.#startReplay();
		}
	}

	/**
	 * Render only the trailing `maxRows` semantic rows, walking blocks bottom-up.
	 * Used by the transient resize-buffer repaint, which needs one viewport of
	 * tail rows per resize event — never the full committed ledger.
	 */
	renderTail(width: number, maxRows: number): readonly string[] {
		this.#syncEntries();
		const cap = Math.max(0, Math.trunc(maxRows));
		if (cap === 0) return EMPTY_ROWS;
		const rows: string[] = [];
		let next: Component | undefined;
		for (let index = this.#entries.length - 1; index >= 0; index--) {
			const entry = this.#entries[index]!;
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const block = trimBlankEdges(entry.component.render(width));
			if (entry.state === "committed") this.#releaseRenderCaches(entry);
			if (block.length === 0) continue;
			if (rows.length > 0 && this.#keepsBlankBetween(entry.component, next)) rows.unshift("");
			rows.unshift(...block);
			next = entry.component;
			if (rows.length >= cap) break;
		}
		return rows.length > cap ? stripPromptZones(rows.slice(rows.length - cap)) : rows;
	}

	/**
	 * The transcript's blocks for a native (TSP) surface, one component per
	 * `main` child in transcript order; ids follow component identity, so
	 * inserts, removals (rewind, displacement) and reorders become targeted ops.
	 * Finalized blocks are settled as a hint; they stay editable, so a later
	 * expansion, late result or reaction still reaches them wherever they sit.
	 * No retirement happens on this path: the whole transcript is one document.
	 * Returns the same array while the block list is unchanged.
	 */
	nativeBlocks(): readonly Component[] {
		this.#syncEntries();
		const children = this.children;
		for (const child of children) {
			if (!isNativeSettled(child) && isFinalized(child)) settleNative(child);
		}
		const previous = this.#nativeBlocks;
		if (previous.length === children.length && previous.every((child, index) => child === children[index])) {
			return previous;
		}
		this.#nativeBlocks = children.slice();
		this.#nativeNode = undefined;
		return this.#nativeBlocks;
	}

	/** Embedded as a child (transcript viewers): a stack of the {@link nativeBlocks}. */
	override describe(): NativeNode {
		const blocks = this.nativeBlocks();
		this.#nativeNode ??= col(blocks, { role: "omp.transcript" });
		return this.#nativeNode;
	}

	/** Full semantic render used by exports and non-terminal commands. */
	override render(width: number): readonly string[] {
		this.#syncEntries();
		this.#childStartRows.clear();
		const rows: string[] = [];
		let previous: Component | undefined;
		for (const entry of this.#entries) {
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const block = this.#renderEntry(entry, width);
			if (entry.state === "committed") this.#releaseRenderCaches(entry);
			if (block.length === 0) continue;
			if (rows.length > 0 && this.#keepsBlankBetween(previous, entry.component)) rows.push("");
			this.#childStartRows.set(entry.component, rows.length);
			rows.push(...block);
			previous = entry.component;
		}
		return rows;
	}

	/** Rendered row where a child's block begins in the last full render() (transcript deep-links). */
	getChildStartRow(child: Component): number | undefined {
		return this.#childStartRows.get(child);
	}

	#renderEntry(entry: TranscriptEntry, width: number): readonly string[] {
		const rendered = trimBlankEdges(entry.component.render(width));
		if (entry.state === "committed" || entry.mode === "mutable" || entry.stableFrozen) return rendered;
		const appendOnly = entry.component as Component & AppendOnlyTranscriptBlock;
		const stable = appendOnly.getTranscriptStableRows();
		if (!isStablePrefix(entry.stableRows, stable)) {
			return this.#freezeStableRows(entry, rendered, "publication retracted the published prefix");
		}
		if (entry.emitted > stable.length) {
			return this.#freezeStableRows(entry, rendered, "publication retracted emitted history");
		}
		const published =
			stable.length > entry.stableRows.length
				? [...entry.stableRows, ...stable.slice(entry.stableRows.length)]
				: entry.stableRows;
		const stableRendered = appendOnly.renderTranscriptStableRows(published.length, width);
		if (!isRowPrefix(stableRendered, rendered)) {
			return this.#freezeStableRows(entry, rendered, "stable rows no longer render as a prefix of the block");
		}
		const priorRender = entry.renderedStableByWidth.get(width);
		if (priorRender && !isRowPrefix(priorRender, stableRendered)) {
			return this.#freezeStableRows(entry, rendered, "stable rows changed within a width epoch");
		}
		entry.stableRows = published;
		// The prefix check above proves equal-length rows are byte-identical.
		// Reuse our snapshot then; copy new rows so mutable renderer buffers
		// cannot change the bytes checked on the next frame.
		if (priorRender === undefined || priorRender.length !== stableRendered.length) {
			entry.renderedStableByWidth.set(width, stableRendered.slice());
		}
		let perCount = entry.stableRowCountByWidth.get(width);
		if (perCount === undefined) {
			perCount = new Map();
			entry.stableRowCountByWidth.set(width, perCount);
		}
		perCount.set(published.length, stableRendered.length);
		return rendered;
	}

	/**
	 * Demote a drifting append-only publication: rows already written to native
	 * scrollback cannot be retracted, so keep the last good stable state for
	 * emitted-row slicing and stop mid-stream emission for this block. The block
	 * still renders and retires whole on finalization; worst case is the old
	 * finalize-time behavior plus a possible stale-byte seam in scrollback.
	 */
	#freezeStableRows(entry: TranscriptEntry, rendered: readonly string[], reason: string): readonly string[] {
		entry.stableFrozen = true;
		logger.warn("Append-only transcript block frozen", { reason, emitted: entry.emitted });
		return rendered;
	}

	#renderStablePrefix(entry: TranscriptEntry, count: number, width: number): readonly string[] {
		if (count === 0) return EMPTY_ROWS;
		const appendOnly = entry.component as Component & AppendOnlyTranscriptBlock;
		return appendOnly.renderTranscriptStableRows(Math.min(count, entry.stableRows.length), width);
	}

	/**
	 * Rows of `entry` at `width` already in native history or in the
	 * unacknowledged offer: the row split when one is pending or committed,
	 * else its emitted stable prefix.
	 */
	#projectedEmittedRowCount(entry: TranscriptEntry, index: number, width: number): number {
		const offered = this.#offered;
		if (offered?.kind === "commit" && offered.split?.entry === index) {
			return this.#splitRowCount(entry, offered.split.watermark, width);
		}
		if (offered?.kind === "append" && offered.entry === index && entry.split === undefined) {
			return this.#stablePrefixRowCount(entry, offered.emittedEnd, width);
		}
		return this.#emittedRowCount(entry, width);
	}

	/** Rows of `entry` at `width` already acknowledged into native history. */
	#emittedRowCount(entry: TranscriptEntry, width: number): number {
		if (entry.split !== undefined) return this.#splitRowCount(entry, entry.split, width);
		return this.#stablePrefixRowCount(entry, entry.emitted, width);
	}

	/**
	 * Length-only variant of `#renderStablePrefix`: answers the emitted row
	 * count without re-rendering the prefix when this width already recorded it.
	 */
	#stablePrefixRowCount(entry: TranscriptEntry, count: number, width: number): number {
		if (count === 0) return 0;
		const perCount = entry.stableRowCountByWidth.get(width);
		const memo = perCount?.get(Math.min(count, entry.stableRows.length));
		if (memo !== undefined) return memo;
		return this.#renderStablePrefix(entry, count, width).length;
	}

	/**
	 * Rows of `entry`'s current render at `width` that `split` committed: all
	 * of them while they render unchanged, else the longest prefix whose
	 * content continues the committed text exactly. A row the seam falls
	 * inside, a row the block changed, a row with no content (a rule or other
	 * punctuation the block revealed), or one whose decoration reads as
	 * content stays live: it can repeat committed text but never drop any.
	 */
	#splitRowCount(entry: TranscriptEntry, split: RowSplit, width: number): number {
		const rendered = this.#measuredRows(entry, width);
		if (split.located?.rendered === rendered) return split.located.count;
		let count = 0;
		if (
			width === split.width &&
			rendered.length >= split.rows &&
			Bun.hash(rendered.slice(0, split.rows).join("\n")) === split.hash
		) {
			count = split.rows;
		} else {
			let consumed = 0;
			while (count < rendered.length && consumed < split.text.length) {
				const row = contentOf([rendered[count]!]);
				// An empty-content row matches at any offset, so the walk cannot
				// tell it apart from a revealed row history never received.
				if (row.length === 0 || !split.text.startsWith(row, consumed)) break;
				consumed += row.length;
				count++;
			}
		}
		split.located = { rendered, count };
		return count;
	}

	/**
	 * Size a progressive-append batch from the stable renders `#renderEntry`
	 * recorded at this width, without rendering any prefix. Each recorded count
	 * was checked to render as a byte prefix of every later one, and
	 * `renderedStableByWidth` holds the newest, so each count's rows are a
	 * prefix of it and the batch is one slice. Undefined when a count the walk
	 * needs was never recorded here (published between renders, or before a
	 * resize); the rendered walk then decides. Like the rendered walk, it never
	 * passes `overflow`: a prefix reaching onto the screen waits.
	 */
	#measuredAppendBatch(entry: TranscriptEntry, width: number, overflow: number): AppendBatch | undefined {
		const counts = entry.stableRowCountByWidth.get(width);
		const newest = entry.renderedStableByWidth.get(width);
		const target = entry.stableRows.length;
		if (counts === undefined || newest === undefined || counts.get(target) !== newest.length) return undefined;
		const start = entry.emitted === 0 ? 0 : counts.get(entry.emitted);
		if (start === undefined) return undefined;
		let emittedEnd = entry.emitted;
		let end = start;
		while (emittedEnd < target) {
			const next = counts.get(emittedEnd + 1);
			if (next === undefined) return undefined;
			if (next <= start) {
				if (emittedEnd === entry.emitted) {
					this.#freezeStableRows(entry, EMPTY_ROWS, "semantic row render added no suffix");
				}
				break;
			}
			if (next - start > overflow) break;
			end = next;
			emittedEnd += 1;
		}
		return { rows: emittedEnd > entry.emitted ? newest.slice(start, end) : EMPTY_ROWS, emittedEnd };
	}

	/**
	 * Size a progressive-append batch by rendering each further stable prefix:
	 * extend the emitted prefix while its new rows stay within `overflow` — the
	 * rows that left the screen — stopping at the first prefix that would reach
	 * onto it, adds no row, or stops extending the emitted one (freezing the
	 * block when that is the very next prefix). A prefix still partly on screen
	 * stays live: committing it would strand those rows above the live tail,
	 * where a later shrink of the chrome below opens a band no frame can fill.
	 */
	#renderedAppendBatch(entry: TranscriptEntry, width: number, overflow: number): AppendBatch {
		const before = this.#renderStablePrefix(entry, entry.emitted, width);
		let emittedEnd = entry.emitted;
		let after = before;
		while (emittedEnd < entry.stableRows.length) {
			const next = this.#renderStablePrefix(entry, emittedEnd + 1, width);
			if (!isRowPrefix(before, next) || next.length === before.length) {
				if (emittedEnd === entry.emitted) {
					this.#freezeStableRows(entry, EMPTY_ROWS, "semantic row render added no suffix");
				}
				break;
			}
			if (next.length - before.length > overflow) break;
			after = next;
			emittedEnd += 1;
		}
		return { rows: emittedEnd > entry.emitted ? after.slice(before.length) : EMPTY_ROWS, emittedEnd };
	}

	/**
	 * Record that pressure retirement is blocked behind a not-yet-settled
	 * frontier block, and log its identity once the episode outlives the grace
	 * period. A block that never finalizes (a dropped terminal event) pins the
	 * whole live region here while older semantic rows clip from the viewport,
	 * so the log line identifies the block preventing their retirement.
	 */
	#notePinnedFrontier(): void {
		const entry = this.#entries[this.#frontier];
		if (entry === undefined) return;
		const now = Date.now();
		if (this.#pinnedFrontier?.index !== this.#frontier) {
			this.#pinnedFrontier = { index: this.#frontier, since: now, logged: false };
			return;
		}
		if (this.#pinnedFrontier.logged || now - this.#pinnedFrontier.since < PINNED_FRONTIER_WARN_MS) return;
		this.#pinnedFrontier.logged = true;
		logger.warn("Transcript retirement pinned by unfinalized frontier block", {
			component: entry.component.constructor.name,
			state: entry.state,
			mode: entry.mode,
			liveBlocks: this.#liveCount(),
		});
	}

	#snapshotStart(snapshot: SnapshotWatermark | undefined, width: number, rendered: readonly string[]): number {
		if (snapshot === undefined || snapshot.width !== width) return 0;
		const comparable = Math.min(snapshot.rowCount, rendered.length);
		// Mutable previews can replace earlier rows before they finalize.
		// Only the unchanged visible prefix is already represented in history.
		for (let row = 0; row < comparable; row++) {
			const previous = snapshot.prefix[row]!;
			const current = rendered[row]!;
			if (previous !== current && Bun.stripANSI(previous) !== Bun.stripANSI(current)) return row;
		}
		return comparable;
	}

	#retiredPrefixLength(entry: TranscriptEntry, width: number, rendered: readonly string[]): number {
		return Math.max(
			this.#emittedRowCount(entry, width),
			this.#legacyPrefixLength(entry, width, rendered),
			this.#snapshotStart(entry.snapshot, width, rendered),
		);
	}

	#legacyPrefix(entry: TranscriptEntry, width: number, rendered: readonly string[]): PartialWatermark | undefined {
		if (entry.partial !== undefined) return entry.partial;
		const block = entry.component as Component & FinalizableBlock;
		if (block.getTranscriptBlockSettledPrefix === undefined) return undefined;
		try {
			const result = block.getTranscriptBlockSettledPrefix(width, rendered);
			if (result === undefined || !Number.isSafeInteger(result.rowCount)) return undefined;
			if (result.rowCount <= 0 || result.rowCount > rendered.length) return undefined;
			return { cursor: result.cursor, width, rowCount: result.rowCount };
		} catch {
			return undefined;
		}
	}

	#legacyPrefixLength(entry: TranscriptEntry, width: number, rendered: readonly string[]): number {
		const partial = entry.partial;
		if (partial === undefined) return 0;
		return this.#resolvePartial(partial, entry, width, rendered);
	}

	#resolvePartial(
		partial: PartialWatermark,
		entry: TranscriptEntry,
		width: number,
		rendered: readonly string[],
	): number {
		if (partial.width === width) return Math.min(partial.rowCount, rendered.length);
		const block = entry.component as Component & FinalizableBlock;
		if (block.resolveTranscriptBlockSettledPrefix === undefined) return 0;
		try {
			const count = block.resolveTranscriptBlockSettledPrefix(partial.cursor, width, rendered);
			return count !== undefined && Number.isSafeInteger(count) ? Math.max(0, Math.min(count, rendered.length)) : 0;
		} catch {
			return 0;
		}
	}

	/**
	 * Render one ordered retirement selection. Live pressure stops after the
	 * first block crossing the budget; replay, re-offers and shutdown render it
	 * completely. `count` is the acknowledged selection, not a physical height.
	 */
	#renderSelection(
		indices: readonly number[],
		width: number,
		trailingBlank: boolean,
		budgetMs?: number,
	): { rows: readonly string[]; count: number; tail: Component | undefined } {
		const rows: string[] = [];
		const startedAt = budgetMs === undefined ? 0 : performance.now();
		let count = 0;
		let terminalAlreadySeparated = false;
		let hasRetiredContent = false;
		// The batch continues the terminal tape, so its first block separates from
		// whatever the tape wrote last — unless that was this same block's own
		// emitted prefix, which continues without a gap.
		let previous: Component | undefined = this.#tapeTail.separated ? undefined : this.#tapeTail.component;
		for (const index of indices) {
			const entry = this.#entries[index];
			if (entry === undefined) continue;
			// History cannot repaint reserved graphics rows. Re-render inside the
			// scrollback scope so a pending SIXEL encode resolves synchronously.
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const rendered = renderForScrollback(() => this.#renderEntry(entry, width));
			const retired = this.#retiredPrefixLength(entry, width, rendered);
			const block = rendered.slice(retired);
			hasRetiredContent ||= retired > 0;
			count++;
			if (block.length === 0) {
				terminalAlreadySeparated = entry.snapshot?.separator === true;
			} else {
				if (
					previous !== undefined &&
					previous !== entry.component &&
					this.#keepsBlankBetween(previous, entry.component)
				) {
					rows.push("");
				}
				rows.push(...block);
				previous = entry.component;
				terminalAlreadySeparated = false;
			}
			if (budgetMs !== undefined && performance.now() - startedAt >= budgetMs) break;
		}
		// A trailing blank is written only when the block that follows can no
		// longer join the run: a folded tool row defers the whole decision to
		// whatever follows it.
		if (
			trailingBlank &&
			!terminalAlreadySeparated &&
			(rows.length > 0 || hasRetiredContent) &&
			!this.#batchesEndWithFoldedRow(previous)
		) {
			rows.push("");
		}
		return { rows, count, tail: previous };
	}

	#renderReplay(width: number): readonly string[] {
		// A replay replaces the whole tape, so its separator ownership starts over.
		this.#tapeTail = { component: undefined, separated: false };
		const rows: string[] = [];
		let tail: Component | undefined;
		let trailingBlank = false;
		for (const entry of this.#entries) {
			if (
				entry.state !== "committed" &&
				entry.split === undefined &&
				entry.partial === undefined &&
				(entry.mode !== "appendOnly" || entry.emitted === 0)
			)
				continue;
			// Transparent run gates can retain a settled summary before committed
			// successors. Replay every owned prefix in transcript order.
			this.#setAllocation(entry.component, Number.MAX_SAFE_INTEGER, this.#lastFrame);
			const rendered = renderForScrollback(() => this.#renderEntry(entry, width));
			const block =
				entry.state === "committed"
					? rendered
					: entry.split !== undefined || entry.partial !== undefined
						? rendered.slice(0, this.#retiredPrefixLength(entry, width, rendered))
						: this.#renderStablePrefix(entry, entry.emitted, width);
			if (block.length === 0) continue;
			if (tail !== undefined && tail !== entry.component && this.#keepsBlankBetween(tail, entry.component))
				rows.push("");
			rows.push(...block);
			tail = entry.component;
			trailingBlank = entry.state === "committed";
		}
		if (trailingBlank && !this.#batchesEndWithFoldedRow(tail)) rows.push("");
		this.#recordTapeTail(tail, rows);
		return rows;
	}

	#completeFullyEmittedHeads(width: number): void {
		while (this.#frontier < this.#entries.length) {
			const entry = this.#entries[this.#frontier]!;
			if (entry.state !== "settled") return;
			if (entry.split !== undefined) {
				if (this.#splitRowCount(entry, entry.split, width) < this.#measuredRows(entry, width).length) return;
			} else if (entry.snapshot !== undefined || entry.partial !== undefined) {
				const rendered = this.#measuredRows(entry, width);
				if (this.#retiredPrefixLength(entry, width, rendered) < rendered.length) return;
			} else {
				if (entry.mode !== "appendOnly") return;
				const rendered = this.#measuredRows(entry, width);
				if (entry.emitted !== entry.stableRows.length) return;
				if (this.#renderStablePrefix(entry, entry.emitted, width).length !== rendered.length) return;
			}
			this.#retireEntry(entry);
			this.#frontier++;
		}
	}

	#retireEntry(entry: TranscriptEntry): void {
		entry.state = "committed";
		entry.emitted = 0;
		entry.snapshot = undefined;
		entry.partial = undefined;
		entry.split = undefined;
		entry.stableRows = EMPTY_STABLE_ROWS;
		entry.renderedStableByWidth = new Map();
		entry.stableRowCountByWidth = new Map();
		this.#frameRows.delete(entry);
		this.#releaseRenderCaches(entry);
	}

	#releaseCommittedRenderCaches(): void {
		for (const entry of this.#entries) {
			if (entry.state === "committed") this.#releaseRenderCaches(entry);
		}
	}

	#releaseRenderCaches(entry: TranscriptEntry): void {
		const release = entry.component.releaseRenderCaches;
		if (release === undefined) return;
		try {
			release.call(entry.component);
		} catch (err) {
			if (this.#releaseFailures.has(entry.component)) return;
			this.#releaseFailures.add(entry.component);
			logger.warn("Transcript block failed to release render caches", {
				component: entry.component.constructor.name,
				error: String(err),
			});
		}
	}

	#startReplay(): void {
		this.#replayPending = this.#entries.some(
			entry =>
				entry.state === "committed" ||
				entry.split !== undefined ||
				entry.partial !== undefined ||
				(entry.mode === "appendOnly" && entry.emitted > 0),
		);
		this.#replayRequested = false;
	}

	#projectedPrefixLength(entry: TranscriptEntry, index: number, width: number, rendered: readonly string[]): number {
		const offered = this.#offered;
		const snapshot = offered?.kind === "snapshot" && offered.entry === index ? offered.watermark : entry.snapshot;
		const partial =
			offered?.kind === "commit" && offered.partial?.entry === index ? offered.partial.watermark : entry.partial;
		let partialRows: number;
		if (partial === entry.partial) partialRows = this.#legacyPrefixLength(entry, width, rendered);
		else if (partial !== undefined) partialRows = this.#resolvePartial(partial, entry, width, rendered);
		else partialRows = 0;
		return Math.max(
			this.#projectedEmittedRowCount(entry, index, width),
			partialRows,
			this.#snapshotStart(snapshot, width, rendered),
		);
	}

	#setAllocation(component: Component, rows: number, frame: AnimationFrame): void {
		(component as Component & TranscriptPresentationTarget).setTranscriptAllocation?.(rows, frame);
	}

	/** A folded tool block or preformatted compact activity in the folded transcript. */
	#isFoldedToolRow(component: Component): boolean {
		return this.#toolRowsFolded && (isToolRowsFoldComponent(component) || isCompactToolActivityRow(component));
	}

	/**
	 * Whether a blank row still separates two consecutive blocks. A run of
	 * folded tool rows drops it — that spacing is exactly what the fold exists
	 * to remove — while every boundary touching prose, a user message, or a
	 * full card keeps the transcript's standard block gap. A neighbour the
	 * caller cannot name (the ends of the transcript, a batch whose successor is
	 * unknown) keeps its blank, so those callers never change shape.
	 */
	#keepsBlankBetween(previous: Component | undefined, next: Component | undefined): boolean {
		if (previous === undefined || next === undefined) return true;
		return !(this.#isFoldedToolRow(previous) && this.#isFoldedToolRow(next));
	}

	/**
	 * Record the block and separator state the terminal holds after a batch.
	 * `component` is the block whose rows were written last; `separated` is
	 * whether a blank row already follows it.
	 */
	#recordTapeTail(component: Component | undefined, rows: readonly string[]): void {
		if (rows.length === 0) return;
		this.#tapeTail = {
			component: component ?? this.#tapeTail.component,
			separated: rows.at(-1) === "",
		};
	}

	/** A batch only end-runs a folded row when that row is its last visible block. */
	#batchesEndWithFoldedRow(last: Component | undefined): boolean {
		return last !== undefined && this.#isFoldedToolRow(last);
	}

	#settleFinalized(): void {
		for (let index = this.#frontier; index < this.#entries.length; index++) {
			const entry = this.#entries[index]!;
			if (entry.state === "active" && isFinalized(entry.component)) entry.state = "settled";
		}
	}

	#liveEntries(): Array<{ entry: TranscriptEntry; index: number }> {
		const offeredCommits = this.#offered?.kind === "commit" ? new Set(this.#offered.entries) : undefined;
		const live: Array<{ entry: TranscriptEntry; index: number }> = [];
		for (let index = this.#frontier; index < this.#entries.length; index++) {
			const entry = this.#entries[index]!;
			if (entry.state !== "committed" && !offeredCommits?.has(index)) live.push({ entry, index });
		}
		return live;
	}

	#liveCount(): number {
		let count = 0;
		for (const entry of this.#entries) if (entry.state !== "committed") count++;
		return count;
	}

	/**
	 * Mirror `children` into `#entries`. The container's own add/remove/clear
	 * keep the two aligned, so the per-frame check stays off the committed
	 * ledger: external edits to the public `children` array are caught by array
	 * identity (replacement), length (push, removing splices), and an identity
	 * scan of the live tail (in-place reorders and index writes). Committed
	 * blocks are immutable history nothing reorders, and the scan skipping
	 * them keeps this proportional to the live tail rather than the session.
	 */
	#syncEntries(): void {
		const children = this.children;
		if (
			!this.#entriesUnverified &&
			children === this.#syncedChildren &&
			this.#entriesMatch(children, this.#frontier)
		) {
			return;
		}
		this.#entriesUnverified = false;
		this.#syncedChildren = children;
		if (this.#entriesMatch(children, 0)) return;
		const existing = new Map(this.#entries.map(entry => [entry.component, entry]));
		this.#entries = this.children.map(
			component =>
				existing.get(component) ?? {
					component,
					state: "active",
					mode: blockMode(component),
					stableRows: EMPTY_STABLE_ROWS,
					renderedStableByWidth: new Map(),
					stableRowCountByWidth: new Map(),
					emitted: 0,
					stableFrozen: false,
					snapshot: undefined,
					partial: undefined,
					split: undefined,
				},
		);
		this.#frontier = this.#entries.findIndex(entry => entry.state !== "committed");
		if (this.#frontier < 0) this.#frontier = this.#entries.length;
	}

	/** Whether `#entries` has `children`'s length and components from `start` on. */
	#entriesMatch(children: readonly Component[], start: number): boolean {
		const entries = this.#entries;
		if (entries.length !== children.length) return false;
		for (let index = start; index < entries.length; index++) {
			if (entries[index]!.component !== children[index]) return false;
		}
		return true;
	}
}

/** Groups sibling rows into one conservative mutable semantic transcript block. */
export class TranscriptBlock extends Container {}
