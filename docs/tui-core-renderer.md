# TUI core renderer — explicit history and viewport contract

This document describes the terminal renderer contract of `@oh-my-pi/pi-tui`
(`packages/tui`). The relevant implementation lives in:

- [`packages/tui/src/term/backend.ts`](../packages/tui/src/term/backend.ts) — the
  terminal backend: frame composition, the commit frontier, history batches,
  natural streaming, viewport allocation, replay and the shutdown flush.
- [`packages/tui/src/driver/output/writer.ts`](../packages/tui/src/driver/output/writer.ts)
  — the frame writer: history appends, viewport diffing, synchronized output,
  resize borrow and anchor recovery, fail-stop.
- [`packages/tui/src/driver/contract.ts`](../packages/tui/src/driver/contract.ts) —
  `FramePlan` and `TerminalDriver`, the seam between the two.
- [`packages/tui/src/text/markdown/render.ts`](../packages/tui/src/text/markdown/render.ts)
  — streaming Markdown and its stable head.
- [`packages/tui/src/host.ts`](../packages/tui/src/host.ts) — host lifecycle
  (start, suspend, graceful stop).

Application code owns transcript lifecycle. The renderer does not inspect node
content to guess which rows are final. The model is the Elastic Speculative
Slots protocol ([paper](https://stencil.so/blog/harness-playbook/elastic-slots.pdf));
`packages/tui/test/term/elastic-slots.test.tsx` and
`packages/tui/test/driver-output/elastic-slots.test.ts` check the backend and the
writer against it.

## 1. Frame ownership

A program describes a `Surface` (`packages/tui/src/surface.ts`): `main` (the
transcript, in order), `dock` (live chrome under it) and `layer` (overlays).
The program decides finality with `settle(node)`; nothing else marks a block
final. On each frame the backend paints the regions and hands the driver a
`FramePlan`:

```ts
interface FramePlan {
	readonly history?: { readonly id: number; readonly rows: readonly string[]; readonly kind?: "append" | "replay" };
	readonly viewport: readonly string[];
	readonly cursor: { readonly row: number; readonly col: number } | null;
	readonly fullscreen?: readonly string[];
}
```

`viewport` is the complete mutable screen image for this frame. An `append`
history batch holds the rows of settled blocks retiring whole, or rows of a
streaming block's stable head. A `replay` batch holds the complete ledger at
the current width: every committed block, then whatever retires in the same
frame (a streaming head's stable rows under pressure among it).

A history batch has a monotonic id. `present()` returns the id once the writer
wrote it (the acknowledgement); the backend keeps offering the same batch until
then and never reuses or reorders ids. A batch still unwritten is never written
later under its id once it was dropped, so the backend may drop and prepare it
again: it does when the width changed since it was painted, when the blocks it
writes no longer follow the commit frontier, when the display is lost again
(`onReplay`), and at the shutdown flush.

Block states, per `main` node:

- **active** — unsettled: repainted every frame, viewport only, except for a
  streaming node's stable head;
- **settled** — final but still live: it repaints at the current width (so
  resizes reflow it) until row pressure retires it. Pressure moves only the
  rows that no longer fit: a settled block at the top of the live tail may be
  partly in history, its other rows still live and repainted (a tool card
  collapsing below its rows in history);
- **committed** — acknowledged in history whole. Committed blocks are always
  a prefix of `main` (the commit frontier), in commit order. A block inserted
  above committed blocks (or above the block partly in history), a removal of
  that block, or committed blocks changing places replays history, so every
  block is written once, in order.

Streaming heads: a painter reports a leading-row count through `Block.stable`
(`md` with `stream`, the coding agent's assistant look). Markdown has two
publication strengths:

- `MarkdownFrame.stable` covers finished blocks whose rows stay unchanged for
  every extension of the source. The head ends before a block the text may still
  join (continued list or indented code), an open display-math block, or a link
  depending on a later definition. Reference links use only prior definitions.
- `MarkdownFrame.appendSafe` may publish completed physical rows of one currently
  safe plain paragraph with ordinary text or closed inline code, excluding its
  last row. It does not wait for the paragraph to end. Later syntax
  reinterpretation may invalidate this weaker snapshot.

Generic `md` takes the larger count into `Block.stable`, and the coding agent's
assistant painter consumes the same publication. The backend checks already
acknowledged visible rows and replays a changed prefix instead of trusting an
opaque Markdown cursor. Under row pressure only the first live block may move
rows into history, only as many as needed; its first separator counts and may
be all that leaves. Neither publication settles the block's mutable tail.

The backend remembers the rows of that block it wrote and checks every frame
that the block still starts with them; a block that changed them anyway (a
stable head that was not, `stream` turned off with a different final
rendering) replays history. At another width the rows cannot match and
nothing is replayed for it: the prefix in history (as written, at its width)
is mapped to the rows of the new width by its letters and digits, so wrapping
and padding do not matter (the leading rows whose content is all in history
stay out of the viewport; back at the width it was written at, nothing is
mapped). A block cut inside a paragraph repeats that row's words once; a cut
between blocks maps exactly. When the driver keeps history at its old width on
a resize (`TerminalDriver.replaysOnResize()` false: `preserve` or in-place
resize), pressure moves whole blocks and whole stable heads only, so every cut
is between blocks; one that still does not map (the block changed) replays.

### Provider-owned settled prefixes

A custom main painter may return `Block.settledPrefix` from `term/paint.ts`:

```ts
interface Block {
	readonly rows: readonly string[];
	readonly settledPrefix?: { readonly key: object; readonly rows: number };
}
```

This is terminal-painter metadata, not a `UiNode` property or a TSP wire field.

Keep `key` for the same logical prefix; recompute `rows` at the current width and
presentation, including zero. This is an explicit ownership boundary, not a
guess from rendered content. Acknowledged ownership survives replay even when
no whole block committed. If the prefix covers all of the owner's current rows,
settled successors can retire while that owner remains active; a later mutable
tail restores their transcript ordering.

The backend replays acknowledged prefixes and committed successors interleaved
in `main` order, including a standalone prefix and replay requested while a
history batch awaits acknowledgement. Same-width comparisons ignore ANSI
styling, so a status-color change does not duplicate unchanged visible text.
Large stable publications may retire at physical-row boundaries in the same
transaction as settled predecessors, retaining the mutable suffix.

For a completed-run summary followed by resumed work, application code should
prefer a separate settled summary `UiNode` before ordinary active tail nodes.
The prefix contract supports combined custom painters without making a
completed-run gate part of the renderer's public API.

## 2. Rendering a frame

For every frame the backend:

1. Paints the dock; the rest of the screen height is the room for `main`.
2. Retires the shortest settled prefix after the commit frontier that lets the
   live tail fit, or moves stable rows of the first live block. Retirement
   stops at the first active block.
3. Allocates the room among the live blocks (section 2.1).
4. Composites layers over the viewport and hands the plan to the driver.

When the driver acknowledges a batch the backend commits its blocks and asks
for another frame: whatever became eligible while the batch waited retires
then.

The writer (`FrameWriter`):

1. Appends an unacknowledged history batch exactly once, right where the
   viewport begins, then acknowledges its id. A history batch under an empty
   viewport ends with one blank row the cursor parks on, so the next frame or
   the shell never writes over the last history row.
2. Anchors the mutable viewport immediately below history.
3. Normalizes and width-fits rows, writes only changed rows with autowrap off.
   Trailing spaces that paint nothing (no background, underline, inverse,
   strike, overline or open hyperlink) become an erase to the line end.
4. Parks the hardware cursor inside the synchronized-output frame.

History and viewport have different update rules. History is an ordered
append stream; viewport rows are replaceable. A replay that fits one fill
chunk is one write: the clear (for `rebuild`/display resets) fused with the
replayed ledger and the viewport. A longer one is a fill: the first write
draws the screen it ends with (the newest history above the viewport), then
the older history goes into scrollback oldest first, one drain-paced chunk per
synchronized update, each followed by the same screen, so the screen never
changes while scrollback grows. Scrollback is partial until the fill ends; a
resize drops the fill and replays again.

Without synchronized output (Terminal.app ignores DEC 2026) the terminal may
present any prefix of a frame's write, so those frames never repaint through
rows that only moved. Rows about to leave the screen first show their history
line, line feeds on the bottom row push them into scrollback, surviving rows
shift into place with DL/IL (never deleting on the top row, which Terminal.app
archives into scrollback), and only rows that still differ are rewritten. Every
intermediate screen is the previous frame scrolled or shifted, never a row
beside its stale copy or an erased band awaiting repaint. With synchronized
output the terminal shows only whole frames, so the same shifting skips the
stale-copy clears; it runs when history scrolls in, the viewport shrinks, or at
least three rows changed and two of them only moved. Frames with images or
OSC 66 text keep the plain row-rewrite path.

On the alternate screen a frame whose changed rows mostly moved by the same
distance scrolls them in place: DECSTBM margins around the changed band, DL or
IL, margins reset, then only rows that still differ from the scrolled screen
are rewritten. Images, Kitty placements and raster anchors keep the row
rewrite.

Retirement and viewport layout use the same current dock measurement, including
growing loaders, subagent panels, and drafts. A later viewport crop cannot remove
rows that have not entered history. Contraction preserves the history anchor
and clears the unused tail below the viewport, without replaying history merely
to realign the dock. A fresh short transcript stays top-anchored; an already
bottom-aligned dock follows the explicit preservation rules below.

Visible overlays are screen-coordinate content. They composite over the
viewport and never become history.

The writer is fail-stop: a sink write that throws stops it for good (no later
write, no acknowledgement of the batch that failed) and rethrows. The process
driver also stops on a failing or stalled stdout.

On a TTY (a Windows console included) the process sink queues writes and hands
them to the OS as asynchronous fd writes of up to 64 KiB, so a slow terminal never blocks input
handling. A write that cannot take the rest of the queue ends between escape
sequences (past a line end or a string terminator, or before a CSI; ConPTY
pieces follow the same rule), and TSP messages go out in chunks that fit one
write, so another process writing to the terminal lands between sequences, never
inside one. While more than 64 KiB wait, the driver holds frames and repaints once
the queue drains. A crash or hard exit cannot await the queue: a running
session drops the stale frame backlog (a short tail still goes out), closes
whatever the cut left open without moving the cursor, and tears down afresh; a
stop already in progress writes its queued teardown out synchronously, since it
cannot be produced again.

### 2.1 Viewport allocation

While the live tail fits it shows whole. A taller tail is allocated, newest
first: every active block keeps at least one row, the newest blocks take the
surplus, settled blocks only what is left. A block given fewer rows than it
has is painted at that height (`paint(node, width, height)`: tool looks draw
their compact presentation) and clipped to its tail when its painter ignores
the height. When active blocks outnumber the rows, the newest `rows - 1` keep
one row each under a summary row (`⋯ N more running`, counting the older
active blocks that draw something; the newest of them, at least 16, are
painted to tell, older ones count as drawing). Allocation never retires,
settles or cancels anything.

Dock rows a painter reports as `Block.covering` (the composer's completion
popup) draw over the transcript instead of taking room from it: the room for
`main` stays as it was, and the live rows under them are hidden, not retired.

Once the viewport has reached the bottom of the screen it keeps its height
there: when live content shrinks, blank rows between the live main rows and the
dock keep the dock at the bottom. Those rows are not live rows: retirement and
allocation never count them. A surface whose `holdDock` reads false (the coding
agent's, while no work runs) keeps no padding, replays included: the dock rises
under the content, the viewport keeps its top, and the vacated rows go blank
below the dock. Otherwise the dock stays on the bottom row when the backend
replays history because previously emitted rows changed or retired blocks were
replaced. A caller rebuilding the same transcript can request the same behavior
with `replayHistory({ preserveDock: true })`, as the coding agent does during
compaction. When a settled resize clears the normal screen and rebuilds history
(for example, on ConPTY), a dock that already occupied the last row there
returns to the last row at the new size. Other resize scrollback policies keep
their existing placement. A plain `replayHistory()` or a display reset starts
a fresh viewport. A fullscreen layer leaves the normal screen in place.

### 2.2 Fullscreen screen mode

`TermBackendOptions.screen` (`HostOptions.screen`; the coding agent's
`tui.screen`) chooses where the session draws: `inline` (everything above) or
`fullscreen`. A fullscreen frame is a `FramePlan.fullscreen` frame: the
writer keeps the alternate screen for the whole session and the normal screen
is left as it was.

- The dock is painted as inline and pinned to the bottom row, also under a
  short transcript; `main` fills the rows above it in a window. Blocks paint at
  natural height (what inline history would hold): no allocation, no summary
  row, no retirement, no history batch. Layers composite over the frame;
  a fullscreen layer replaces it as it does inline.
- The window follows the tail or stays anchored to a row of a `main` block.
  When a width change rewraps matching plain text, the window keeps the original
  reading point or paragraph gap until you scroll again. If the rows no longer
  match, for example when a tool card adds a gutter on each wrapped row, the
  window keeps the last displayed row number within that block. Output below
  the window never moves it. The scrollbar shows the position without taking
  a transcript row.
  With the scrollbar off, its last row reads `↓ N lines below` if room allows.
  Leading blank dock padding yields to transcript rows. An anchor whose rows from
  there on fit (scrolled to the end, a taller screen, the blocks below
  removed) follows the tail again; an anchor row past a block that shrank is
  clamped; an anchor node that left `main` follows the tail.
- `TermBackend.scroll(by)` (`Host.scroll`) moves it by a page (the window less
  one row), a row count, to `start`, or to `end` (following). It returns false
  when no window is on screen (inline, a fullscreen layer up, Tern) so the
  caller's key goes elsewhere. Line, half-page and semantic user-prompt actions
  use the same window. Wheel reports use automatic or fixed steps; modal
  sheets keep their own input. The right-edge scrollbar tracks the viewport.
- Fullscreen requests SGR button-motion and focus reports. Drag selects
  transcript cells, double-click selects words, triple-click selects rows,
  and holding at an edge extends the selection beyond the screen. Copy runs
  through the app's clipboard sink (OSC 52 and local platform helpers).
- `Host.openSearch()` opens incremental transcript find without putting query
  text in the editor. Matches are highlighted; Enter and Shift+Enter cycle
  them, Escape restores the reading position and draft. Inline and native
  hosts decline transcript actions.
- Nothing reaches history until the shutdown flush, which composes the usual
  inline frame: the writer leaves the alternate screen and writes every block
  after the commit frontier below where the session started. With
  `tui.exitTranscript: false`, fullscreen exits without this flush. Emergency
  restoration never invokes application painters: the crash reporter prints a
  resume command after cleanup when the session reached durable storage.
- The commit frontier survives switching modes at runtime: blocks committed
  inline stay committed, a fullscreen stretch commits nothing, and the next
  inline frame retires from the frontier on, so every block reaches history
  once.
- With only fullscreen frames so far (nothing of ours on the normal screen), a
  settled resize repaints instead of replaying and a display reset repaints the
  alternate screen whole instead of clearing: such a session never clears
  native history. `Host.suspend()` does not reset the display on resume unless
  history was written; the next frame enters the alternate screen again.

## 3. Reset and resize behavior

`Host.replayHistory()` (`driver.resetDisplay()`) clears terminal history and the
screen and replays the ledger: the frame after it carries a `replay` batch under
a fresh id. Ordinary renders never clear history; the backend asks for a replay
itself only when history no longer matches the ledger (blocks inserted above
history, reordered or removed, a block whose history rows changed at the same
width), and when it starts again after a stop (`Host.suspend`: what the
terminal holds is unknown).

A resize invalidates viewport geometry and repaints the viewport at the new
width and height. After a settled resize the writer applies the scrollback
policy (`tui.resizeScrollback`, `PI_TUI_RESIZE_SCROLLBACK`):

- `rebuild` clears native history and replays one current-width transcript;
- `append` keeps native history and appends a current-width transcript on
  width changes (height-only resizes do not append a duplicate);
- `preserve` repaints only the viewport and leaves old-width history as it is,
  never clearing it (see the word mapping in section 1).

A height shrink can push the top rows of the screen into scrollback before the
program hears of it. The writer works out which viewport rows the terminal
pushed (blank rows below the cursor go first, then the top rows), checks that
model against the cursor report of the anchor recovery, and only then does not
write them again when the next history batch starts with them (a report
elsewhere, or a second step in the same burst, writes them: duplicates, never
a loss).

The raw default is `preserve`; the coding agent sets `rebuild`. A replay keeps
the commit frontier and acknowledges only after the write returned.

In-place resize (by default: Warp outside multiplexers/ConPTY, Herdr panes,
and Herdr desktop terminals outside multiplexers and native Windows ConPTY; or
forced with `PI_TUI_RESIZE_IN_PLACE=1`) skips resize replay and repaints once the drag
settles. `PI_TUI_RESIZE_IN_PLACE=0` forces the borrowed-buffer path.
See [runtime resize details](./tui-runtime-internals.md#resize).

The renderer never probes the user's scroll position.

### 3.1 Shutdown

`Host.stop(): Promise<void>` shares one complete shutdown promise across repeated
calls. With the debug server active, it awaits `DebugServer.stop()`: in-flight
input dispatch and queued `keys`/`bytes`/`paste` responses drain before the IPC
connection, renderer, and driver are torn down. Debug `quit` releases its
dispatch barrier before awaiting the target's stop, avoiding a shutdown cycle.
This does not intercept or acknowledge a hard synchronous `process.exit()`.

`Host.stop()` flushes before it hands the terminal back
(`TermBackend.flush()`): one last frame writes every live `main` block as it is
now (settled or not) into history, after the ledger a pending replay still
owes, and keeps the dock as the viewport. When the writer cannot write inline
yet (a resize borrow, a quiet resize, an anchor probe), or the driver skips the
frame because output is backlogged, the writer holds that frame and writes it
from the viewport top when the driver stops. `Host.suspend()` does
not flush: the display is replayed when the program resumes.

## 4. ANSI and width invariants

`visibleWidth`, `truncate`, `slice`, and `wrap` from
`@oh-my-pi/pi-tui/text/width` share one ANSI-aware UAX#11 width model.
Measuring, slicing, truncation, and wrapping
must route through these helpers so escape sequences remain zero-width and
column boundaries agree.

- Printable ASCII uses the fast one-cell-per-code-unit path.
- Non-ASCII text uses the shared narrow-ambiguous width model, with a shared
  terminal/platform-aware Hangul Compatibility Jamo correction.
- Tabs use `DEFAULT_TAB_WIDTH`.
- OSC 66 sized spans contribute their declared cell width.
- Over-wide rows are truncated to the viewport width; the render hot path must
  not throw for a cosmetic width mismatch.

ANSI state is normalized at row boundaries so independently updated rows remain
valid. Cursor writes stay inside synchronized output, before ESU, to avoid a
second visible frame.

## 5. Terminal capabilities and input probes

Terminal detection selects optimizations such as synchronized output, DECCARA,
and image protocols; it does not change history semantics.

Inside tmux, the pane environment identifies tmux rather than the attached
emulator. At startup, terminal detection asks the local tmux server for
`#{client_termtype}` and `#{client_termname}` and maps recognized names through
the normal capability table: the terminal-type reply first, then a client `TERM`
that names its emulator (`xterm-kitty`, `xterm-ghostty`, `wezterm`). The pane's
own `TERM` (`tmux-*`) never selects an image protocol; an unrecognized client
leaves images to the runtime SIXEL probe. Modified keys still require tmux
`extended-keys`, while OSC notifications and Kitty graphics require
`allow-passthrough`.

The terminal driver pairs capability queries with typed DA1 sentinel owners.
Private CSI replies may be split across stdin flushes, so reassembly must retain
partial replies until their terminator and must not leak probe bytes as user
input. New probes need a typed sentinel owner and byte-by-byte split-reply
coverage.

SIXEL discovery accepts either a positive XTSMGRAPHICS geometry reply or DA1
attribute 4. The terminal driver publishes and caches the DA1 advertisement
while consuming the reply bytes and preserving sentinel ownership.
A missing DA1 attribute does not reject support reported by XTSMGRAPHICS.
Selecting SIXEL from DA1 does not end a pending XTSMGRAPHICS query: its input
consumer remains until the graphics reply arrives or the probe times out.
Explicit `PI_FORCE_IMAGE_PROTOCOL` choices, including `none`/`off`, take priority;
native TSP surfaces keep their own image transport.

### Native rendering (Tern Surface Protocol)

The terminal driver also sends the TSP `hello` query (APC `tsp`) behind a `tsp`
DA1 sentinel owner. `PI_TUI_NATIVE=0` or Tern's `TERN_TSP=0` (which outranks
`PI_TUI_NATIVE=1`) disables it; multiplexers, devenv's
reloading shell (`DEVENV_RELOAD_FILE`: its terminal layer forwards DA1 but drops
APC) and Bun tests skip it by default, while `PI_TUI_NATIVE=1` forces the probe
(tmux still needs `@tern-tsp`). With `TERM_PROGRAM=tern` only a multiplexer's
session marker counts, not a `screen*`/`tmux*` `TERM` alone, and the debug log
records once why the pane stayed on rows. A supported-version reply lets
`startHost()` select `native/backend.ts`: the surface's retained `UiNode`s are
reconciled into document operations (`native/reconcile.ts`) and sent as frames,
paced by the terminal's acknowledgements instead of the render cadence. A frame that echoes
user input (a key, a paste, or any UI event Tern reports for a node: a click, a
toggle, an `edit`, …) may run two frames past the credits, counting only frames
unacknowledged for less than 250 ms, so a controlled editor keeps echoing
typing, and a clicked button's effect shows (a form it closes leaves the
screen), while Tern is slow to acknowledge a streaming transcript. The
allowance is a rate, not a total: while Tern stays silent, input sends at most
`credits + 2` frames per 250 ms until
the 5 s stall reset, and each echo carries every change held behind the
credits. Other frames wait for an ack or that reset. None of this
document's history, viewport, resize-replay or CPR machinery runs on that path;
SIGWINCH refreshes the width used by integration `rows` nodes. While a surface
is live the nerd symbol preset is forced process-locally, and icon glyphs are
sent as `icon` spans. Direct Tern sessions optimistically open a surface and
fall back to rows if the terminal does not confirm it. `startHost()` holds key
and paste events while probes choose the renderer, then dispatches them in
arrival order through the host interceptor. A shutdown during the handshake
does not reopen a surface. The coding-agent composer remains writable but
not sendable until its submission handlers and session subscriptions are ready.
The debug socket's `doc` operation describes the retained surface; `tsp`
returns recent native frames.

#### Explicit composer submission

omp's `q: "hello"` advertises `features: ["edit", "undo", "send"]`.
The `editor`/`input` prop `sendable` is separate from text editability:
`sendable: true` means the owner is ready to accept an atomic prompt submission.
An absent or false value is not ready, even if the field is writable or focused.
The coding agent's `Composer` publishes readiness on its editable field;
disabled submission, dictation, or passthrough mode prevents a send. Ordinary
editor/input nodes are not send targets unless their owner explicitly wires it.

During interactive bootstrap the composer stays writable with `sendable: false`.
Once all handlers and subscriptions are ready, init lifts the submit gate and
requests a render to publish `sendable: true`, without requiring user input.
A terminal must retain a pending prompt until that readiness update arrives; it
must not dispatch early, sleep, poll, or defer a simulated Enter.

A terminal that sees `"send"` and a ready composer may submit a supplied prompt
with an `e` message:

```json
{ "ev": "send", "sf": "s:1", "id": "k.line/input", "text": "First line\nSecond line" }
```

`sf` must name a live surface and `id` its editable composer field (the
`editor` descendant of the `omp.editor` role), not the composer wrapper or its
Send button. Take both identifiers from the live described surface; the
identifiers in the example are illustrative, not a fixed address. All three payload fields are
required strings; surface and node ids must be nonempty. Malformed payloads,
unknown or closed surfaces, and stale/noneditable node targets are ignored.
The terminal must also require `sendable === true` on the addressed node before
dispatching the advertised `send` event. The backend resolves the node's owner and delivers
`{ type: "send", key: "line/input", text }`, independent of keyboard focus.

`Composer` submits this text once through its ordinary `submit()` /
`onSubmit` path. Multiline text remains one prompt; the usual loaded-text
normalization, outer-whitespace trimming, command processing, main-versus-viewed
agent routing and submitted history rules still apply. This is not a paste:
large prompts do not open the large-paste selection menu, and the terminal
must not follow the event with a simulated Enter. Empty or whitespace-only
text is a no-op, never a submission of the existing draft or a stream interrupt.
Disabled or not-yet-wired composers also leave the draft untouched.

Before a nonblank send replaces a draft, the old text, paste expansions and
attachments are retained in local recall history (not persisted as a submitted
prompt). The explicit payload is submitted by itself, without those old
attachments or paste expansions. Native `onSend` captures and replaces the draft
synchronously, then waits for the captured media before dispatch. It does not
delay saving the displaced draft until the raw-input FIFO drains. Captured rich
text/images and one-shot clearing keep later UI events from changing that send.
Raw keys and pastes use the input FIFO: pending clipboard/attachment work settles
before a queued raw Enter is dispatched, including failures. Native Send-button
actions submit the current draft rather than an explicit payload.

## 6. Inline images and memory

Kitty images are transmit-once, place-many. `ImageBudget` retains only the most
recent images; demotion deletes image pixels by id and repaints the affected
viewport rows with the height-preserving text fallback. It does not replay
history. An image already retained in terminal history may lose its pixels when
demoted because historical rows are immutable.

In a fullscreen transcript the viewport clips Kitty placements and SIXEL bands.
OSC 1337 has no source rectangle: a clipped iTerm2 image keeps its space and
reappears when fully visible. A sheet must not be punched through by a
non-cell graphic underneath. Buffer switches invalidate alternate placements;
the graceful transcript flush recreates eligible images on the normal screen.

Never retransmit full base64 image data on every frame. Kitty Unicode
placeholders remain capability-gated and can be overridden with the existing
image environment settings.

A Kitty transmit carries either the PNG as chunked base64 (`t=d`) or the
canonical path of a file holding it (`t=f`, one command of a few hundred
bytes). File transfer needs two things: the host installed blob files
(`setBlobFiles` in `@oh-my-pi/pi-tui/native/blobs`; the coding agent backs
them with its content-addressed blob store, converted non-PNG images
included), and the terminal answered OK to a startup `a=q` query naming a
1×1 PNG from them, fenced by DA1 alongside the cursor probe (after Ghostty's
startup graphics hold). The query is never sent over SSH, inside a terminal
multiplexer, without Kitty graphics, or with `PI_NO_KITTY_FILES=1`. An
image's rows stay reserved until its file is found or written; an upload
whose file went missing, changed size, or whose path exceeds one command
sends the data instead.

## 7. Core invariants

1. Programs decide finality (`settle`); only settled blocks and declared streaming
   or settled prefixes reach history, through ordered history batches.
2. Each batch is written exactly once and acknowledged by id; committed blocks
   are a prefix of `main`, and every block's rows are in history once, in
   order (replays rewrite the whole ledger in a new epoch).
3. Strong finished-block heads are monotone; an append-safe paragraph is a checked
   snapshot. Emitted visible rows are verified every frame, and a mismatch replays.
4. Ordinary frames diff and repaint the viewport only. They never rewrite,
   audit or clear retained history.
5. Every active block keeps a viewport row while rows allow; overflow is
   summarized, never retired.
6. Only explicit display resets, `rebuild` resizes and ledger mismatches
   destructively clear native history, and only once rows of ours are on the
   normal screen (never in a session that drew only fullscreen frames).
7. A failed write stops the writer; a graceful stop flushes the transcript.
8. Width handling uses the shared ANSI-aware helpers and clamps rather than
   throwing in the render hot path. The renderer never probes scroll position.
