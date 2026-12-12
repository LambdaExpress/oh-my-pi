import "../../../src/ui/styles/tools/github";
import { expect, test } from "bun:test";
import { githubPresenter } from "../../../src/ui/tools/github";
import { printRows } from "../../../src/ui/print-rows";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { toolScreenSuite } from "./presenter-corpus";

toolScreenSuite("github", "github", githubPresenter);

test.each([true, false])("GitHub watch durations advance only for live jobs and steps (live: %p)", live => {
	const observedAtMs = Date.parse("2026-08-28T13:42:00Z");
	let clock = observedAtMs;
	const status = live ? "in_progress" : "completed";
	const result = {
		content: [],
		details: {
			watch: {
				mode: "run",
				state: live ? "watching" : "complete",
				repo: "owner/repo",
				observedAtMs,
				run: {
					id: 77,
					status,
					jobs: [
						{
							id: 202,
							name: "Build linux-x64",
							status,
							durationSeconds: 145,
							steps: [{ number: 1, name: "Compile native addon", status, durationSeconds: 42 }],
						},
					],
				},
			},
		},
	};
	const call = new ToolCall({
		id: "watch-clock",
		name: "github",
		presenter: githubPresenter,
		args: { op: "run_watch", run: "77" },
		now: () => clock,
	});
	try {
		call.setArgsComplete();
		call.setExecutionStarted(observedAtMs);
		call.updateResult(result, live);
		call.setExpanded(true);
		const initial = printRows(() => ToolBlock({ call }), 120, { now: clock, motion: true })
			.map(Bun.stripANSI)
			.join("\n");
		expect(initial).toContain("2m25s");
		expect(initial).toContain("42s");
		clock += 2000;
		// Only the painter clock moves; no API poll or replacement result arrives.
		const later = printRows(() => ToolBlock({ call }), 120, { now: clock, motion: true })
			.map(Bun.stripANSI)
			.join("\n");
		expect(later).toContain(live ? "2m27s" : "2m25s");
		expect(later).toContain(live ? "44s" : "42s");
		expect(result.details.watch.run.jobs[0]?.durationSeconds).toBe(145);
		expect(result.details.watch.run.jobs[0]?.steps[0]?.durationSeconds).toBe(42);
	} finally {
		call.dispose();
	}
});
