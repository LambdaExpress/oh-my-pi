# TUI runtime internals

This document maps terminal input and rendering ownership in interactive mode. See [`tui-core-renderer.md`](./tui-core-renderer.md) for terminal-write invariants.

## Ownership

- **`packages/tui`** (`@oh-my-pi/pi-tui`) owns terminal lifecycle (`host.ts`), the driver (`driver/`: input decoding, probes, the frame writer `driver/output/writer.ts`, images), the terminal backend (`term/backend.ts`: history batches, commit frontier, natural streaming, viewport allocation, replay, shutdown flush), painters (`term/painters/`) and the native Tern backend (`native/`).
- **`packages/coding-agent`** owns session semantics: it builds the surface (`src/modes/interactive/`: the transcript as `main`, composer/status/HUD as `dock`) and settles blocks when messages and tools finalize. Tool looks render viewport allocations (`src/ui/styles/tools/block.ts`).

The terminal backend never interprets messages, tools or transcript blocks: it sees `main` nodes, their settle marks and the rows (and stable heads) their painters return.

Runtime process hosting is separate from this terminal `Host`. The coding
agent's process-shared `daemonClient()` reaches the global daemon;
`src/launch/services.ts` owns named process services and connection-bound unit
leases isolate sessions. Closing a UI or releasing one resource does not shut
down a daemon used by another session. `proc://` service mode changes preserve
the process, stdin/stdout, and handles; detached services survive client exit.

Raw-pipe and PTY detached units keep the global daemon alive; only file-backed
detached units can outlive its explicit shutdown. Raw workers with
`ProcSpec.gracefulStdinClose` close stdin and await actual exit before pinned-tree
escalation; cleanup does not report a terminal process state while it still lives.

## Boot and root composition

`startHost()` starts the driver, negotiates TSP, and renders the program's `Surface` natively (Tern) or with the `TermBackend`. The coding agent's frame puts the transcript blocks in `main` and live chrome in `dock`.

`HostOptions.screen` (the coding agent's `tui.screen`, also cached for the prepaint frame) picks the terminal backend's screen mode: `inline` (below) or `fullscreen`, where every frame is an alternate-screen frame with the dock pinned to the bottom and `main` scrolled in an app-owned window (see [fullscreen screen mode](./tui-core-renderer.md#22-fullscreen-screen-mode)). It may change at runtime; Tern ignores it. In fullscreen the shell requests drag and focus reports (or hover reports with `tui.mouse`) so selection and wheel input reach the window, unless `tui.fullscreenMouse` is disabled. The composer routes `app.transcript.*` actions ahead of the editor (the completion popup keeps its own paging); submitting a prompt follows the tail again.

Each terminal frame (`TermBackend.#compose`):

1. Paint the dock; the rest of the screen height is the room for `main`.
2. Under row pressure, offer the settled prefix after the commit frontier that must retire for the live tail to fit, or stable rows of the first live block (a streaming head). A display that lost its history gets the replay batch instead (the ledger, then what retires in the same frame).
3. Allocate the room among the live blocks (see below), composite layers.
4. Hand one `FramePlan` to the driver; an acknowledged batch commits its blocks and schedules the next frame.

Retirement and live layout reserve the same measured dock height, including the current composer, status rows, and panels. A later crop cannot discard uncommitted rows at the history/live seam. The writer preserves the native-history anchor on contraction and clears stale rows below the viewport; a contraction alone does not replay retired content. A fresh short transcript is top-aligned, while a viewport that already reached the bottom retains its dock alignment as described below.

The welcome block is an ordinary settled `main` block: it stays in the viewport while the screen has room and retires first when content overflows.

## Input and focus

Input path (terminal backend):

`stdin -> driver tokenizer -> decoder -> host intercept -> onKey bubbling -> focused widget -> host onKey`

`packages/tui/src/driver/input/tokenizer.ts` reassembles fragmented CSI/SS3/OSC/DCS/APC sequences and bracketed paste across reads (a lone ESC becomes Escape after a timeout). `decoder.ts` turns them into `InputEvent`s; `keys.ts` gives each key a canonical `KeyEvent.id` (`ctrl+c`, `shift+enter`, …) and a `kind` (`press`, `repeat`, `release`); `replies.ts` routes terminal reports (probe answers) to their owners so they never reach input listeners.

The host's `intercept` sees every decoded event first and may consume it (coding-agent's `Shell` uses it for input interceptors). `TermBackend` (`packages/tui/src/term/backend.ts`) then routes a key along the focus path (`packages/tui/src/dispatch.ts`, `bubbleKey`): `onKey` handlers from the focused node up, then the focused kind's widget (`term/widgets.ts`, `term/widgets/*`: editor edits, picker select/activate, button actions), then the host's global `onKey`. Pastes go to `onPaste` handlers and the widget's `paste`; mouse clicks resolve through the last frame's hit regions.

Widgets read their keys from the widget keymap (`packages/tui/src/term/keymap.ts`: `select.*`, `editor.*`); coding-agent fills it from the user's keybindings via `setWidgetKeymap` (`packages/coding-agent/src/config/keybindings/keybindings.ts`). Matchers ignore key releases.

`Surface.focus(node)` moves focus; both backends draw the caret/focus ring on the focused node, and an `editor`/`input` painter places the terminal cursor. Under Tern the terminal handles input itself and sends the resulting events, which the native backend routes to the same node handlers.

Transcript rebuilds preserve pending plain-text and custom user requests, including `/skill:` submissions, while delivery is in flight. Journaled custom requests are matched by type and timestamp, so replay owns their rows even before the live confirmation event is handled. This prevents disappearing skill input and duplicate rows without confusing a new submission with an older request containing the same text.

`EventController.dispatchSessionEvent()` closes a pending cumulative-update
window when a non-update event arrives, before placing its handler on the
serialized chain. Otherwise a later message's delta could enter the preceding
window while an earlier handler awaits I/O. The queue records the viewed
session and dispatch generation; stale subscription work is discarded after a
focus change. After asynchronous link refresh, finalization also checks the
same streaming block is still owned by that viewed session and is not disposed.
Speech remains per-delta at arrival rather than being lost to coalescing.

## Explicit transcript lifecycle

`main` keeps blocks in semantic order:

- **active** — unsettled: mutable and viewport-resident (a streaming head may move its stable rows to history ahead of settling);
- **settled** — `settle(node)` was called: final but still live; it repaints at the current width every frame (so resizes reflow it) until row pressure retires it — only the rows that no longer fit, so a settled block may be partly in history and still repaint the rest (a tool card collapsing with Ctrl+O below its rows in history);
- **committed** — all its rows were acknowledged by the writer. Committed blocks always form a prefix of `main` (the commit frontier), in commit order.

Settling a later block never bypasses an active predecessor: retirement takes the rows of the settled prefix after the frontier that must leave for the live tail to fit (whole blocks, then the leading rows of the block the room ends in), stops at the first active block, and reoffers the batch until `present()` acknowledges it. An unwritten batch is prepared again, under a fresh id, if the display is lost or anything that decided it changes: the geometry, the blocks in `main`, or the rows of any block it painted (a live tail that shrank no longer presses it). `retired(node)` includes pending batches so removing or redrawing them replays; `contentInHistory(node)` counts only acknowledged rows the node wrote itself, not a separator or an empty block committed with others. An append-only head (`Block.stable`, e.g. streaming Markdown) may instead emit a monotonically extending prefix of stable rows under pressure, never more than the pressure asks; final retirement emits only the remainder. The backend checks every frame that a block partly in history still starts with the rows it wrote; one that changed them at the same width replays history. After a width change the prefix in history (kept as written, at its width) is mapped to the new rows by its letters and digits instead (no replay: `preserve` and in-place resize keep scrollback; when content overflows under these policies, pressure moves whole blocks and whole stable heads so the mapping is exact). Inserting a block above history, removing the block partly in history, or reordering committed blocks replays history, so each block is written once and in order. A backend started again after a stop (an external editor) replays history too.

A custom main painter can report `Block.settledPrefix: { key, rows }`: keep the same key for the same logical prefix and recompute its row count at the current width and presentation, including zero. Acknowledged ownership survives replay. A prefix covering the whole current block permits settled successors to retire without settling its mutable owner; if a tail later appears, the backend restores transcript order. Large stable publications may retire at physical row boundaries in the same batch as their settled predecessors.

Same-width reconciliation compares visible text without ANSI styling, so a status-color change or growing arguments does not duplicate an unchanged prefix. Width changes reflow it. Markdown's semantic source retains paragraph whitespace independently of viewport-edge clipping.

Markdown also reports `MarkdownFrame.appendSafe`: completed physical rows of a
currently safe plain paragraph with text or closed inline code, excluding the
last row. Generic `md` and the assistant painter combine it with the stronger
finished-block head in `Block.stable`. It can publish before the paragraph ends,
but syntax reinterpretation can invalidate it; acknowledged visible rows are
checked and replayed when necessary. This is distinct from the provider-owned
settled boundary and does not finalize a live run.

Display replay rewrites the committed ledger under a fresh id, followed by whatever retires in the same frame (stable head rows included), at the current width. It never rewinds the commit frontier.

Display replay has an independent cursor over committed entries. It never changes
`committed` states or the logical frontier, and an offered replay never removes
the active tail from the projected viewport.

Separators: `separator(above, below)` blank rows go before a non-empty block, written with it into history (or shown in the viewport) and never duplicated across batches. The coding agent returns zero between adjacent folded activity rows and one for ordinary blocks. The following block owns the separator; tool completion cannot leave an eager trailing blank in a folded run.

## Viewport tail

While the live tail fits it shows whole. A taller tail is allocated newest first: the dock is reserved first, every active (unsettled) block gets at least one row, newer blocks take the surplus, settled blocks get what is left. When active blocks outnumber the rows, the newest `rows - 1` keep a row each under a bounded summary row (`⋯ N more running`) — never by committing or cancelling work. The allocation's bookkeeping is O(viewport): unsettled indices are a memo over `main` and settle marks.

A block allocated fewer rows than it has is painted at that height (`paint(node, width, height)`); painters that ignore the height are clipped to their tail. The coding agent's tool block (`src/ui/styles/tools/block.ts`, `paintAllocated`) owns compact presentation:

- its own look when it fits the allocation;
- two rows: a frame edge with the title;
- one row: a status line (spinner while running);
- zero rows: nothing, without changing execution or finality.

Dock rows a painter marks `Block.covering` (the composer's completion popup) draw over the transcript: the room for `main` does not shrink for them and the live rows under them are hidden, not retired.

Once the viewport has reached the bottom of the screen, it keeps its height when live content shrinks: blank rows between the live main rows and the dock hold the dock at the bottom. Retirement and allocation ignore the padding. While the surface's `holdDock` reads false there is no padding: the dock rises under the content and the rows it left go blank below it. A resize that clears the normal screen and rebuilds history restores a previously bottom-aligned dock at the new height. An explicit display reset starts fresh. See the [renderer contract](tui-core-renderer.md) for transcript replays and fullscreen layers.

## Display projections and context injection

The coding agent's reactive transcript (`src/modes/interactive/transcript.tsx`, `src/ui/transcript/`) owns display choices independently of viewport allocation. `display.foldToolRows` folds built-in, custom, extension, and MCP tools, grouped reads, skills, Inject notices, TTSR, todo reminders, and late diagnostics into activity rows. `display.toolActivity` selects detailed, concise, or hidden activity; Ctrl+O opens full content. Summaries keep status, meaningful targets and diff colors, distinguish failures from benign interruption, and sanitize model-controlled text within the available width. Browser/Eval classification survives failed, aborted, and background results without exposing its internal marker in expanded output. None of these choices changes execution or model history.

`display.collapseCompletedRuns` keeps a qualifying final answer expanded until the next submission or an explicit completed-run toggle records the segment. A queued plain or skill request may start while the same run remains open: the event controller awaits final-assistant persistence before recording that boundary. Every model loop emits `agent_start`; `agent_pause` leaves the run live, and only the final internal `agent_end` ends it. Wire/extension loop ends with `isTerminal: false` are pauses, not completed runs. Aborted, errored, tool-use, and force-flush continuations are not mistaken for natural completion. A recorded interrupted run remains folded across resume.

Completed-run projection reads the full persisted display transcript, including history before compaction, so expansion is reversible without undoing model-context compaction. A recovered summary is a separate settled `main` node before the active tail. Combined custom painters can instead expose the explicit settled-prefix contract above. Replay interleaves acknowledged prefixes and committed successors in transcript order, including a standalone prefix and requests deferred until batch acknowledgement; one summary cannot move among resumed tools or acquire another owner on focus, width, or projection changes. Rebuilds preserve the active stream, pending tools, queued submissions, and mounted composer.

`src/ui/transcript/messages/inject-notice.tsx` renders persisted context-injection records with source labels, counts, and previews. Rebuilds recover the same notice; `display.foldToolRows` reduces it to one `Inject:` row and tool-activity visibility still governs it. Global folding, expansion, and visibility gestures update reactive display flags before replaying native history, so retired rows use the chosen projection too.

`display.language` (`auto`, `en`, `zh-CN`) configures the shared `@oh-my-pi/pi-tui/i18n` runtime. English source keys are the fallback. Translation applies to UI labels and built-in metadata at the shared boundary, never arbitrary model/tool payloads or persisted model history; source names remain names, and `Read` and `SSH Transfer` remain English.

Preference values use typed display rules (`term/painters/prefs-model.ts`,
`rowValue`): an explicit `term.values` override wins; otherwise a choice shows
its host-prepared option label or the raw value. Those labels are not globally
translated again. Typed switches localize `true`/`false`, and an empty multi-choice
localizes `default`/`none`. Raw text, provider identifiers, key names, and action
labels remain as supplied; no generic property-localization layer or wire field
is added.

## Terminal write path

The backend hands the driver a `FramePlan` (`packages/tui/src/driver/contract.ts`): an optional history batch (`{ id, rows, kind?: "append" | "replay" }`), the viewport rows, the cursor, or a fullscreen layer.

The writer (`packages/tui/src/driver/output/writer.ts`):

1. Normalizes and width-fits every row with autowrap disabled.
2. Appends only an unacknowledged history id, right where the viewport begins (a replay first clears, unless an `append` resize asked to keep history). History under an empty viewport ends with a blank row the cursor parks on.
3. Repaints the anchored mutable viewport in place, rewriting only changed rows.
4. Clears stale rows below the viewport.
5. Restores autowrap, synchronized-output state, and cursor state.
6. Acknowledges the history id only after the sink accepted the write. A sink write that throws stops the writer for good (nothing is written or acknowledged after it) and rethrows.

Viewport-only frames cannot create history. Theme changes leave native history terminal-owned; settled resizes may replay it according to the scrollback policy.

## Resize

During resize, the writer normally borrows the alternate buffer. Frames show their viewport tail there, at the row the viewport held when the burst began if it did not reach the bottom (moving up only as far as the tail needs to fit), else bottom-anchored; history offers are never acknowledged there (the backend prepares an unwritten batch again at the new width). After a quiet window the writer restores the normal buffer and recovers its viewport anchor with a DSR (CSI 6n) round trip. The parked cursor offset and stale viewport rows are remeasured at the new width, including inside multiplexers.

Direct terminals use a bottom-preserving bound: `max(0, min(reported − reflowedParkOffset, height − staleReflowedRows))`. Multiplexer CPR replies instead outrank that bound, because height shrink can discard rows below the cursor rather than pushing rows above it. A missing reply falls back to retained geometry and tracked growth/shrink; multiplexer or growth timeouts retry once before falling back. `FrameWriter` (`packages/tui/src/driver/output/writer.ts`) owns these distinct anchor-recovery paths.

Warp is the exception: it re-reports size on `CSI ?1049h` / `CSI ?1049l`, so borrowing that buffer loops. Warp defaults to in-place repaint outside multiplexers/ConPTY. Herdr desktop (herdr-core, `HC_TERMINAL_ID`) terminals do too outside multiplexers and native Windows ConPTY (WSL included, where the core's own pty owns the grid), since the core keeps the history an ED3 replay would erase; inside a multiplexer the mux owns the grid and consumes the toggles itself, so an inherited Warp marker keeps the mux-tuned borrow path. `PI_TUI_RESIZE_IN_PLACE=1` forces in-place repaint even inside a multiplexer or ConPTY. `PI_TUI_RESIZE_IN_PLACE=0` forces the borrow even on Warp. The first Warp height-only ±1 SIGWINCH after a toggle write is consumed as that echo: while a borrow owns the alt buffer it is swallowed without probing (a CPR issued now would snapshot the alternate grid); otherwise the in-flight anchor probe is retired and reissued at the echoed size so a predating CPR reply cannot anchor it. A later real one-row resize still restarts the transaction.

A ConPTY host is excluded from in-place resize for the same reason as a multiplexer: conhost owns the grid the application writes to, so `Terminal.hostOwnsGridOnResize` routes those sessions to the borrow. Measured on conhost, resizing the pseudoconsole makes it re-emit its whole viewport from `CSI H` with absolute addressing while the application writes nothing, and it re-homes the cursor, so a DSR reply after a resize reports column 1 instead of the parked tag column and can never be attributed. In-place resize has neither of its preconditions there — a recoverable anchor and a grid nobody else repaints — so the anchor probe is skipped outright (an unattributable reply would only burn a tag column for the session and stall the settled repaint for the full timeout), the settled repaint anchors on the fallback, and the `ResizeScrollbackMode` rebuild erases conhost's stale copy. Two exemptions keep the probe: inside a multiplexer the mux, not conhost, answers the DSR from its own grid, so the reply is attributable and the width-reflow and hidden-grow logic still needs it; and `PI_TUI_RESIZE_IN_PLACE=1` forces in-place there, which restores the CPR round trip along with it.

Warp drags therefore only re-arm the settle window and paint nothing until it goes quiet; each drag event blanks the live viewport up front (the alt path's pre-erase, without the borrow) so shrink reflows can only push committed rows or blanks into scrollback. The single settled repaint runs the same CPR anchor probe and skips the `ResizeScrollbackMode` replay, so native scrollback keeps whatever width it reflowed at instead of an ED3 rewrap. A toggle echo that arrives while a fullscreen overlay owns the alt buffer repaints the modal instead of probing the normal anchor against the alternate grid.

A settled borrowed-buffer resize then applies `ResizeScrollbackMode`. `rebuild` clears native history with ED3 and asks the backend to replay the complete committed ledger (and what retires with it, a streaming head's stable rows included) under a fresh monotonic id. `append` performs the same independent replay below retained history on width changes, skipping height-only duplicates. `preserve` skips replay and only repaints the anchored viewport; history keeps its old width (the backend maps a block partly in history to the new width by its words, see the transcript lifecycle). The raw default is `preserve`; the coding agent sets `rebuild`.

The writer acknowledges a long replay at once and writes it as a fill (`FrameWriter` module docs): one write draws the final screen (newest history above the viewport), then chunks push the older history into scrollback oldest first, each one synchronized update ending with the same screen. A chunk aims at 8 ms of drain time at the measured rate (4–64 KiB; the ceiling stays within the driver's backlog hold), never ends inside an anchored image's rows, and introduces at most one kitty image; the next waits for the sink to drain and a macrotask. Frames during a fill redraw the screen in place, and their history joins the queue's end. A resize drops the fill and its settle replays the same way, even for a height-only change; a stop writes the rest at once. During the borrow only the images the borrowed rows draw are uploaded: the image store sends kitty data per screen with the write whose rows draw it, and image data streams ahead of a synchronized update unless that update first switches or erases the screen.

A shrink can make the terminal itself push live viewport rows into scrollback before the app hears about the resize. The writer computes which rows it pushed (blank rows below the cursor are dropped first, then top rows go), confirms that with the cursor report of the anchor recovery, and skips them when the next history batch starts with the same rows, so a transcript block retired after the shrink is not written twice. The screen itself always converges to exactly one copy. Likewise, when a history append overflows the screen, the writer first erases the old live viewport region so a scroll can only push committed rows and blanks into scrollback, never an unfinished frame.

## Explicit display reset

`Host.replayHistory()` (`driver.resetDisplay()`) is destructive and user-driven. It is reserved for session replacement, tree/resume replacement, the display-reset action (Alt+L by default), removing or redrawing a block with rows in history, and settings that rebuild the semantic transcript. The next frame carries a replay of the committed ledger under a fresh monotonic history id; it does not rewind the commit frontier. The backend replays on its own only when history no longer matches the ledger: a block inserted above committed blocks, or a streaming head whose history rows changed. Ordinary rendering, animation, and tool finalization cannot reach it.

Global tool expansion, row folding, activity visibility, thinking visibility, and completed-run gestures update the retained reactive projection before `shell.host.replayHistory({ preserveDock: true })`. A viewport-only repaint cannot alter retired rows. Native Tern nodes are re-described rather than replaying terminal history. Ctrl+T is available when thinking is enabled or displayable reasoning was observed, even if model metadata reports thinking off; a rebuild renders emitted reasoning under the new preference rather than retaining an old visible snapshot.

Theme or visibility changes that affect only current/future output repaint the mutable viewport; already-retired history remains immutable.

## Overlays and images

Fullscreen overlays use the alternate buffer and never append history. Normal overlays composite over the mutable viewport only (over the whole frame in fullscreen screen mode, where pages and pickers switch frames without toggling the buffer).

Inline image data and purge commands are emitted before row placements. Active images may remain graphical in the viewport; finalized history uses textual fallback unless the protocol can account for stable physical rows.

## Native surfaces

A supported Tern Surface Protocol handshake bypasses the row/history renderer.
The shell's `Surface` supplies retained `UiNode`s in `main`, `dock`, and `layer`;
the native backend reconciles them into TSP document operations and the terminal
owns layout and scrolling. Extension rows objects are an integration escape
hatch rendered through `canvas`/`rows` nodes, not a second component framework.
Terminal acknowledgements pace native frames. See [native rendering](./tui-core-renderer.md#native-rendering-tern-surface-protocol).

## Shutdown

Repeated `Host.stop()` calls await the same complete shutdown promise. An active
debug server drains in-flight dispatch and queued input responses before IPC
destruction and renderer/driver teardown; `DebugServer.stop()` is awaited, not a
fire-and-forget close. Debug `quit` releases its dispatch barrier before awaiting
target shutdown. Hard synchronous process exit has no response guarantee.

`Host.stop()` flushes before handing the terminal back (in fullscreen too, unless `tui.exitTranscript` is disabled: the flush frame is inline, so the transcript lands on the normal screen below where the session started): `TermBackend.flush()` composes one last frame that writes every live `main` block as it is now (settled or not: frozen), after the ledger a pending replay still owes, into history, with the dock as the viewport. Overlays and fullscreen layers are not part of it. When the writer cannot write inline yet (a resize borrow or quiet resize, an anchor probe), or the driver skipped it for an output backlog, the writer keeps that frame and writes it from the viewport top in `FrameWriter.stop()`, which then leaves any alternate buffer, places the shell cursor directly after the visible content, and restores autowrap and the cursor before the driver restores terminal modes. `Host.suspend()` does not flush; the backend replays history when it starts again after the external program returns.

