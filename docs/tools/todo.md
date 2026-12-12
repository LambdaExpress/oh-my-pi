# todo

> Applies one mutation to the session todo list and returns a text summary plus the full phase/task state.

## Source

- Entry: `packages/coding-agent/src/tools/todo.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/todo.md`
- Key collaborators:
   - `packages/coding-agent/src/tools/index.ts` — registers tool, exposes session hooks, gates availability.
   - `packages/coding-agent/src/modes/interactive/controllers/event-controller.ts` — updates the visible todo UI on tool completion.
   - `packages/coding-agent/src/session/todo-tracker.ts` — owns canonical phases, restores branch snapshots, and manages completion reminders.
   - `packages/coding-agent/src/session/agent-session.ts` — exposes todo state hooks and emits failure reminders.
   - `packages/coding-agent/src/slash-commands/` — `/todo` command metadata and routing.
   - `packages/coding-agent/src/ui/tools/todo.tsx` — reactive `todoPresenter` and checklist state.

## Inputs

The params object **is** a single op — the discriminator and its fields live at the top level (no `ops` array wrapper).

| Op | Required fields | Optional fields | Effect |
| --- | --- | --- | --- |
| `init` | `list` **or** flat `items` | `phase` (names the phase for the flat `items` form; defaults to `Tasks`) | Replaces the entire list — with `list`, uses the given phases; with a flat `items` array, synthesizes one phase. Every new task starts `pending` before normalization. |
| `start` | `task` | None | Marks one task `in_progress`; any other `in_progress` task is demoted to `pending`. |
| `done` | `task` or `phase` or neither | None | Marks the target task, phase, or all tasks `completed`. |
| `drop` | `task` or `phase` or neither | None | Marks the target task, phase, or all tasks `abandoned`. |
| `block` | `task` or `phase` | `reason` | Marks actionable target tasks `blocked`; completed/abandoned tasks are left closed. Whitespace in `reason` is collapsed to one line. |
| `unblock` | `task` or `phase` | None | Returns blocked target tasks to `pending` and clears their blocker notes. |
| `rm` | `task` or `phase` or neither | None | Removes the target task, clears the phase's task list, or clears all task lists. |
| `append` | `items` | `phase` | Appends new `pending` tasks to the named phase, creating it if missing. Without a phase, follows the earliest active phase, then the earliest pending phase, then the final existing phase; when no phases exist, creates `Tasks`. |
| `view` | None | None | Echoes the current list. A `view` call is read-only: no normalization, no state write. |

### Fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `op` | `"init" \| "start" \| "done" \| "rm" \| "drop" \| "block" \| "unblock" \| "append" \| "view"` | Yes in the schema | Operation discriminator. At execution time, an omitted op is repaired only for unambiguous `list`/`items` payloads (see Flow). |
| `list` | `{ phase: string; items: string[] }[]` | For `init` (unless a flat `items` list is given) | Full replacement payload. Each phase's `items` has `minItems: 1`; an explicit `list: []` clears all phases. |
| `task` | `string` | For `start`; for task-targeted `done`/`drop`/`block`/`unblock`/`rm` | Exact task content match. |
| `phase` | `string` | For phase-targeted `done`/`drop`/`block`/`unblock`/`rm`; optional for `append` and a flat `init` | Exact phase name match, except `append` lazily creates a missing phase and a flat `init` synthesizes one (default `Tasks`). An omitted append phase selects an existing phase as described below. Provider-supplied `null` is normalized to omission; an explicitly empty append phase remains invalid. |
| `items` | `string[]` | For `append`; or as a flat `init` payload | Tasks to append, or the full task list for a flat `init`. Op-specific validation requires at least one item; a stray empty array on an unrelated op is schema-valid and ignored. |
| `reason` | `string` | No | Optional blocker note for `block`; normalized to a single trimmed line. |

For `init`, an absent or empty phase name becomes `Tasks`; duplicate phase names are rejected after this default applies. For `append`, an omitted phase selects the active task's phase, then the earliest pending task's phase, then the final existing phase, or a new `Tasks` phase. Explicit empty names are rejected. Omitting both `op` and `phase` when a list already exists is not inferred as `append`.

## Outputs

The tool returns a single-shot `AgentToolResult`:

- `content`: one text part containing the summary from `formatSummary(...)`.
   - Empty final state with no errors: `Todo list cleared.` (`Todo list is empty.` for a pure-`view` call).
   - Non-empty final state: remaining-item list, current phase progress, then a per-phase tree.
   - Op-specific errors prefix the summary with `Errors: ...`; schema failures instead return `Invalid todo arguments: ...`. Both set `isError: true` and leave returned/persisted phases at their pre-call state.
- `details`:
   - `phases: TodoPhase[]`
   - `storage: "session" | "memory"`
   - `completedTasks?: TodoCompletionTransition[]` when a task changed from non-completed to `completed` during the call
   - `op?: TodoOperation` identifies the resolved operation, including a mutation that later produced op-specific errors; absent on schema-validation failures and legacy transcript entries.

`TodoPhase` / `TodoItem` state model:

- `TodoPhase`: `{ name: string, tasks: TodoItem[] }`
- `TodoItem`: `{ content: string, status: "pending" | "in_progress" | "completed" | "abandoned" }`

The reactive `todoPresenter` merges call and result into one transcript block and renders a full checklist. Completed phases collapse by default; current activity and completed-task strike-through use display state without rewriting the canonical phases.

## Flow

1. `TodoTool.execute(...)` clones the current cached phases from `session.getTodoPhases?.() ?? []` (`packages/coding-agent/src/tools/todo.ts`).
2. Provider argument validation treats optional `phase: null` as omitted while preserving `phase: ""` for op-specific validation. `resolveTodoParams(...)` validates the single-op payload. With `lenientArgValidation`, an omitted `op` can be inferred from non-empty `list` (`init`), non-empty `items` plus a non-empty `phase` (`append`), or non-empty `items` without that phase when no phases exist (`init`). Targeting fields alone cannot infer an op. Other schema failures return `Invalid todo arguments: ...`.
3. `applyParams(...)` applies the resolved op with `applyEntry(...)`.
4. Each op mutates the working phase array:
   - `initPhases(...)` rebuilds the list from scratch.
   - `start` resolves a task by exact `content`, demotes every other `in_progress` task to `pending`, then marks the target `in_progress`.
   - `done` / `drop` use `getTaskTargets(...)` to target one task, one phase, or every task.
   - `rm` removes one task, clears one phase's `tasks`, or clears all phases' task arrays.
   - `appendItems(...)` resolves or creates an explicitly named phase. Without `phase`, it selects the first phase containing an `in_progress` task, else the first phase containing a `pending` task, else the final existing phase, else creates `Tasks`. It pushes new `pending` tasks unless the same task content already exists anywhere; existing completed/abandoned tasks stay closed.
5. Missing task/phase references and op-specific failures are recorded in an `errors` array; any error discards the op's mutations at the end.
6. After a successful mutation, `normalizeInProgressTask(...)` enforces the single-active-task invariant:
   - if multiple tasks are `in_progress`, only the first stays active and the rest become `pending`;
   - if none are `in_progress`, the first `pending` task in phase/task order is auto-promoted to `in_progress`;
7. `execute(...)` stores the updated phases with `session.setTodoPhases?.(...)` only when the op produced no errors and was not a `view`; a failed op is discarded. In the main session, with a selected backend that defines `apply`, the change is committed only once the backend accepts it. `storage` is `"session"` when `session.getSessionFile()` exists, else `"memory"`.
8. `getCompletionTransitions(...)` compares the previous and updated phases (skipped for failed or `view` calls); newly completed tasks are returned in `details.completedTasks`.
9. Details include the resolved `op` on success or op-specific failure, including an op inferred from omitted input. A payload that cannot be schema-validated returns before an op is available.
10.   The agent runtime watches `todo` tool results in `packages/coding-agent/src/session/agent-session.ts`; successful results refresh cached todos, failed results inject a hidden next-turn reminder telling the model that todo progress is not visible until it retries. A call a todo backend kept from committing (refused by `apply`, or failed there for another reason) is the exception: it gets no reminder, since the payload was fine.
11.   The event controller updates the visible todo UI from `result.details.phases` on success, or shows a warning on error (`packages/coding-agent/src/modes/controllers/event-controller.ts`).

## Modes / Variants

### State transitions

| Current status | `start`                                                              | `done`                          | `drop`                          | `rm`    | `append`                     |
| -------------- | -------------------------------------------------------------------- | ------------------------------- | ------------------------------- | ------- | ---------------------------- |
| `pending`      | `in_progress` on target                                              | `completed`                     | `abandoned`                     | Removed | New tasks enter as `pending` |
| `in_progress`  | Target stays `in_progress`; non-target active tasks become `pending` | `completed`                     | `abandoned`                     | Removed | No status change             |
| `completed`    | Can be set back to `in_progress` if targeted                         | Stays `completed`               | Becomes `abandoned` if targeted | Removed | No status change             |
| `abandoned`    | Can be set back to `in_progress` if targeted                         | Becomes `completed` if targeted | Stays `abandoned`               | Removed | No status change             |

Normalization then re-applies the single-active-task rule after the op runs.

### Op targeting rules

- `done`, `drop`, `rm`:
  - `task` set: affect one exact-content task.
  - else `phase` set: affect every task in that exact-name phase.
  - else: affect every task in every phase.
- `block` and `unblock` use the same task-or-phase lookup but reject an omitted target.
- `append` creates a missing named phase. With no phase, it follows the earliest `in_progress` task, then the earliest `pending` task, then the final existing phase, or creates `Tasks` when no phases exist. Appending does not reopen completed tasks; normal auto-start promotes the first pending task if there is no active task.
- `init` discards previous phases entirely.

### Markdown round-trip helpers

The same file also exposes non-tool helpers used by `/todo`:

- `phasesToMarkdown(...)` serializes phases as headings plus checklist items (`[ ]`, `[/]`, `[x]`, `[-]`).
- `markdownToPhases(...)` parses that format, defaults orphan tasks into a `Todos` phase, also accepts `>` as `in_progress` and `~` as `abandoned` and runs the same normalization step.

## Side Effects

- Filesystem
   - None in the tool itself.
- Session state (transcript, memory, jobs, checkpoints, registries)
   - Mutates the session todo cache through `setTodoPhases`.
   - `storage` reports whether the session has a backing session file, but the tool does not append a custom session entry itself.
   - Successful state-changing tool-result messages carry `details.phases`; `getLatestTodoPhasesFromEntries(...)` restores the latest canonical snapshot. Failed and pure-`view` results are skipped.
   - Eval callers use `committedTodoPhases(...)` to persist mutations separately when there is no direct `todo` tool-result entry.
   - Failed `todo` results cause `agent-session` to enqueue a hidden next-turn reminder (`customType: "todo-error-reminder"`).
   - With `todo.backend` set to an extension's backend, every committed change to the main session's list is then handed to it as a whole list (`docs/extensions.md`, Todo backends). `replace` is told after the commit and cannot refuse it; a backend's optional `apply` is asked before the model's `todo` call commits and can refuse it.
- User-visible prompts / interactive UI
   - Transcript block is rendered by `todoPresenter` and merged with the call line.
   - `event-controller` updates the visible todo panel from successful results.
   - On error, `event-controller` shows `Todo update failed...`; the visible panel may stay stale until a later successful call.
   - `/todo expand` shows every phase and task in the sticky HUD; `/todo collapse` restores its bounded preview. Both are display-only and leave todo state unchanged.
- Background work / cancellation
   - When every task is `completed` or `abandoned`, the TUI hides the HUD after `tasks.todoClearDelay`. Canonical phases are not removed. The dismissal is persisted as a `todo_hud_state` custom entry tied to the exact canonical snapshot (`packages/coding-agent/src/modes/interactive-mode.ts`).

## Limits & Caps

- `init.list`: applies to a single op (`todoSchema`). The params object carries exactly one op.
- `init.list[*].items`: schema-level `minItems: 1`.
- Flat `init.items` and `append.items`: the shared schema allows any array length, but op-specific execution rejects missing/empty lists.
- Execution-time repair: an omitted `op` is inferred only for the unambiguous payloads described above; the schema itself still requires `op`.
- HUD auto-hide delay: `tasks.todoClearDelay` default `60` seconds; `< 0` disables hiding, `0` hides immediately. Applies only when all tasks are closed; pending or in-progress work keeps the HUD visible. Canonical state survives the display change and session resume.
- Tool execution mode: each call waits for every earlier call of its batch, `strict = true`, `loadMode = "discoverable"`.

## Errors

- Ordinary bad op payloads are accumulated as human-readable strings in `errors`; the result is marked `isError: true` and the mutation is discarded — the returned and persisted state stay at the pre-call list.
- Error strings come from the helpers in `packages/coding-agent/src/tools/todo.ts`, including:
  - `Missing list for init operation`
  - `Missing task content`
  - `Duplicate phase "..." in init list` / `Duplicate task "..." in init list`
  - `Task "..." not found` with an extra empty-list hint when applicable, or a hint that tasks are referenced by content (not `task-N` IDs) when the missing content looks like an ID
  - `Missing phase name`
  - `Phase "..." not found`
  - `Missing phase name for append operation` for an explicitly empty phase, not an omitted phase
  - `block requires a task or phase target`
  - `unblock requires a task or phase target`
  - `Missing items for append operation`
  - `Task "..." already exists`
- A `todo` call carries a single op; any error in it discards every mutation the op made.
- Runtime-level tool failure is handled outside the tool body: `agent-session` injects a hidden reminder and the event controller warns the user that visible progress may be stale.
- Idempotency is op-specific:
   - `init` is a full replacement; replaying the same payload yields the same state.
   - `start`, `done`, and `drop` are effectively idempotent on an existing target state, though `start` also demotes another active task.
   - Task-targeted `rm` is not idempotent: the second call errors because the task is gone. Phase-targeted `rm` only empties the phase, so repeating it succeeds; untargeted `rm` similarly clears task lists without removing phase objects.
   - `append` is not idempotent: duplicate task content is rejected with `Task "..." already exists`; the `append` op validates up front, so an op with any duplicate appends nothing.

## Notes

- Task lookup is exact string equality inside the tool. The model-facing prompt says task content and phase names are identifiers and should stay unique; `append` enforces task uniqueness globally, and `init` rejects duplicate phase names and duplicate task contents in its payload.
- `findTaskByContent(...)` returns the first matching task across phases. Duplicate task contents make later targeted ops ambiguous.
- `normalizeInProgressTask(...)` runs once after the op, not mid-op. A single op (e.g. `init`) can build an intermediate invalid state and rely on final normalization.
- `storage: "session"` means the session has a session-file backing; it does not mean this tool wrote a durable custom entry.
- Reload persistence differs by path:
   - plain `todo` calls survive in transcript tool-result details;
   - `/todo` command edits additionally append `customType: "user_todo_edit"` entries and inject a visible-to-model `<system-reminder>` developer message describing the manual edit.
- On resume, rewind, fork, or branch rehydration, `TodoTracker.syncFromBranch()` restores the latest successful mutation/custom-entry snapshot, including completed and abandoned tasks. Pure `view` results do not replace canonical state.
- Tool availability is gated by `todo.enabled`, and the registry excludes it when `includeYield` is enabled, unless prewalk claims it (`ToolSession.prewalkOwnsTodo`, `packages/coding-agent/src/tools/registry.ts`): a startup prewalk arm or the first prewalk plan nudge adds `todo` whatever `todo.enabled` says, and `/new` releases it.
- Subagents do not inherit `todo`; `packages/coding-agent/src/task/executor.ts` also filters it from the active set as a parent-owned tool. Exception (both layers): prewalk-armed subagents keep it — the prewalk plan nudge and todo gate require the child to commit its own todo list before the hand-off.
