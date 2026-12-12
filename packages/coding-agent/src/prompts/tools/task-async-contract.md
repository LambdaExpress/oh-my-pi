Results auto-deliver; NEVER poll.{% if waitTool %} Completely blocked? Call `wait` until it returns the first settled job you started.{% endif %}
{% if ircEnabled %}Coordinate while peers run via `write agent://<id>`; broadcast only when this session's messaging policy permits it.{% endif %}

`read proc://` lists jobs, agents, and services; `read proc://<id>` inspects status/output without consuming delivery. `write proc://<id>/kill` with empty `content` cancels/stops. A cancelled SSH transfer delivers only after its remote cleanup settles.

Job IDs are process-local; delivered rows expire shortly (~30s), unconsumed rows within ~5min by default. Agent output/transcripts remain readable at `agent://<id>` / `history://<id>`.{% if ircEnabled %} `write agent://<id>` messages a live agent.{% endif %}

`completed`: subagent yielded successfully; claimed artifacts unverified.
