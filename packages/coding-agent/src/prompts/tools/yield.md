{% if workPoolItems %}
Submit ONE workpool item at a time as `{ key, data }` or `{ key, error }`: `key` is its 1-based number; `data` is the self-contained outcome/evidence value, `error` is a failure reason. The result tells you which keys remain. The final key ends the turn automatically. NEVER submit multiple items together. NEVER use `type` or schema-field sections for workpool items.
{% else %}
Submit subagent output: `{ data: <your output> }` for success, `{ error: "message" }` for failure. NEVER both; NEVER a bare payload outside `data`.

Omit `type` for the usual single terminal structured result. Use non-empty `type: string[]` for incremental, non-terminal sections.

{{incrementalLabels}}
- One label → `data` is that field's value, NEVER the full output object. Array field → one element per call.
- Multiple labels → each receives the SAME `data`; it MUST satisfy every selected field. A keyed object is NOT split by label.
- Different field shapes → separate single-label calls.
- Open/unconstrained schema → additional labels are accepted; declared field payloads retain their field shape.
{% if incrementalPayloadSchemas %}

Incremental `data` schemas by field label (array fields show the element schema):
```json
{{incrementalPayloadSchemas}}
```
{% endif %}
{% if incrementalExamples %}

Valid incremental calls for this task:
{% for example in incrementalExamples %}
```json
{{example}}
```
{% endfor %}
{% endif %}

Sections sent after a complete result replace it. Resend the whole result as one object or as all its sections.
A data-less `type: "result"` finalizes the sections sent since the last complete result. If there are none, send the result in `data`.
{% if hasOutputSchema %}
The terminal `data` MUST be the full object matching the output schema.
{% endif %}
{% endif %}
