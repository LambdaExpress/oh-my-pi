{% if budgetStop %}
{% if structured %}
{% if workPool %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. MUST call `yield` NOW; only one more `yield` is accepted and it ends the run.

- Send the item you can complete: `yield` its numbered `key` with the report in `data`, `type` omitted. If blocked on that item, `yield` its `key` with `error`.
- Do NOT call another tool or resume assignment; do not investigate further.
</system-reminder>
{% else %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. MUST call `yield` NOW with best final report from completed work.

- Consolidate all gathered value; mark remaining gaps incomplete, do not investigate further.
- Do NOT call another tool or resume assignment.
- Follow the active `yield` interface: workpool → one `{ key, data }` or `{ key, error }` item; otherwise terminal report in `data`, `type` omitted.
- Constrained output schema → full terminal output object in `data`. Data-less `type: "result"` ONLY finalizes previously submitted sections; NEVER use prose instead of schema data.
- Without an output-schema constraint, data-less `type: string` ONLY when that report is already written out as prose this turn.
</system-reminder>
{% endif %}
{% else %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. Tools disabled. Reply NOW with best final report from completed work; this message is your result.

- Consolidate all gathered value; mark remaining gaps incomplete, do not investigate further.
</system-reminder>
{% endif %}
{% else %}
<system-reminder>
Last turn had no tool call → session idle. Reminder {{retryCount}} of {{maxRetries}}.
{% if retryCount >= maxRetries %}
{% if workPool %}

This is the last reminder. Call `yield` now; do not call any other tool. Only one more `yield` is accepted and it ends the run; items you do not send are not submitted. First applicable:
1. **Yield the item you can complete** — `yield` with its numbered `key` and its report in `data`, `type` omitted. If it is incomplete, yield what you have and say what is missing.
2. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): `yield` that item's `key` with `error` describing attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

{% else %}

This is the last reminder. Call `yield` now; do not call any other tool. First applicable:
1. **Yield the result** — terminal `yield` with the whole result in `data`, `type` omitted. It replaces any sections already sent, so include their content. If the work is incomplete, yield what you have and say what is missing.
2. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): describe attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

{% endif %}
{% else %}
{% if workPool %}

Every turn MUST end with a tool call. First applicable:
1. **Resume work** (items remain and you are not submitting one): call next intended tool (edit, write, bash, grep, etc.). NEVER treat this reminder as forced stop.
2. **Yield an item** — once an item is done: `yield` with its numbered `key` and its report in `data`, `type` omitted; the run completes when every item is submitted.
3. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): `yield` that item's `key` with `error` describing attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

Default option 1 unless an item is done or blocked.

{% else %}

Every turn MUST end with a tool call. First applicable:
1. **Resume work** — assignment incomplete and not recording an incremental section: call next intended tool (edit, write, bash, search, etc.). NEVER treat this reminder as forced stop.
2. **Yield incremental section** — only if useful and not a workpool item: use `yield`'s declared labels/payload schemas with non-empty `type: string[]`. One label → field value (`report: string` means string `data`; array field means one element). Multiple labels → SAME `data` for each; keyed objects are NOT split. Differing field shapes require separate calls. Open/unconstrained schemas permit additional labels.
3. **Yield success** — only if genuinely complete: report in `data`, `type` omitted; workpool → one `{ key, data }` item. Constrained schema → full output object; data-less `type: "result"` ONLY finalizes previously submitted sections. Without an output-schema constraint, data-less `type: string` is valid ONLY when the last assistant turn already spells the report out in prose.
4. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): describe attempts and exact blocker; workpool → `{ key, error }`. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

Default option 1 unless work done, blocked, or ready for an incremental section.

{% endif %}
{% endif %}
NEVER end this turn with text only.
</system-reminder>
{% endif %}
