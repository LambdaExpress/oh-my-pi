---
name: completed-run-collapse-lifecycle
description: "Use when changing completed-run collapse, queued follow-up, compaction rebuild, or transcript live-gate behavior in coding-agent."
---

## Completed-run lifecycle checks

1. Distinguish agent lifecycle boundaries from user-message boundaries. `app.message.followUp` may drain inside the current `agent_start`/`agent_end`, so a new non-synthetic user `message_start` can close a naturally completed assistant segment without another `agent_start`.
2. Before rebuilding a projection at that boundary, await `AgentSession.waitForMessagePersistence(finalAssistant)` because display listeners see `message_end` before JSONL persistence.
3. Split only when the final assistant belongs to the current lifecycle and satisfies `isCollapsibleRunFinalAssistant`. Preserve aborted, errored, tool-use, force-flush, and cross-lifecycle continuation spans.
4. During transcript rebuild, a recovered collapse summary and an active `CompletedRunGate` may share one user-message anchor. Render both in one transcript block: summary first, gate second. Expose the summary through `getTranscriptBlockSettledPrefix()` and resolve its semantic cursor across widths while the gate remains unfinalized.
5. For native-history visual snapshots, reconcile same-width settlement against the ANSI-stripped visible-text common prefix and resume at the first divergence. Never replay the whole block merely because streamed arguments grew, an early separator became stale, or pending/success/error ANSI styling changed. Width changes still require full replay because row boundaries changed.
6. Verify both contracts:
   - same-lifecycle queued follow-up immediately records/rebuilds the preceding run after persistence;
   - compaction rebuild shows the recovered summary before the active gate and keeps the live tail after its acknowledged prefix;
   - overflowing active tool rows remain unique after settlement styling changes.
7. For an interrupted run collapsed before F5 resume, preserve that folding behavior. A historical summary reappearing among resumed tool rows is a replay-order/ownership problem, not evidence that interruption folding should be disabled:
   - Keep acknowledged provider-declared `partial` prefix cursors across `beginReplay()`, replay requests deferred until batch acknowledgement, and append-only presentation resets such as `resetStableEmission()`.
   - Replay all owned partial/split/append-only prefixes interleaved with committed successors in transcript order. Rendering all committed successors before an active prefix moves the old summary into current output.
   - Include a standalone partial prefix in replay eligibility even when no whole block has committed.
   - Exercise retired summaries followed by continued tool output, shrinking status chrome, display toggles, width changes, and subsequent live updates. The full terminal buffer must retain exactly one summary before the resumed tools; it must not reappear in the current viewport once retired.
8. Run the focused suites:
   - `bun --cwd=packages/coding-agent test test/modes/controllers/event-controller-completed-run-collapse.test.ts`
   - `bun --cwd=packages/coding-agent test test/interactive-mode-completed-run-collapse.test.ts test/compaction-lifecycle.test.ts test/agent-session-manual-retry.test.ts`
   - `bun --cwd=packages/tui test test/transcript-container.test.ts test/transcript-committed-release.test.ts test/transcript-seam-loss.test.ts`
   - `bun --cwd=packages/coding-agent test test/interactive-terminal-e2e.test.ts`

Use `packages/tui/test/virtual-terminal.ts` with a real `Composer` and `VirtualRenderScheduler` for terminal-surface smoke. Keep its adapter dependencies installed from `bun.lock`; module-load failures are environment blockers, not passing UI coverage.
