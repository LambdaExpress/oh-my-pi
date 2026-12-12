// RPC fixture for the Rust subprocess boundary: real JSON ready, live stdout and stdin-EOF shutdown.
import { writeFileSync, writeSync } from "node:fs";

const args = process.argv.slice(2);
if (args[args.indexOf("--mode") + 1] !== "rpc-ui" || process.env.OMP_DESKTOP_HOST !== "1" || args.includes("--no-open")) {
	writeSync(2, "Expected rpc-ui with OMP_DESKTOP_HOST=1 and no obsolete core-mode flags.\n");
	process.exit(1);
}
const expectedCwdArg = args.find(arg => arg.startsWith("--expect-project-cwd="));
if (expectedCwdArg) {
	const expected = expectedCwdArg.slice("--expect-project-cwd=".length);
	const cwdIndex = args.indexOf("--cwd");
	const actual = cwdIndex >= 0 ? args[cwdIndex + 1] : args.find(arg => arg.startsWith("--cwd="))?.slice(6);
	if (actual !== expected) {
		writeSync(2, `Expected explicit project --cwd ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.\n`);
		process.exit(1);
	}
}
if (args.includes("--fail")) {
	// Synchronous stderr write so the Rust side reliably captures it before exit.
	writeSync(2, "No models available.\n");
	process.exit(1);
}
if (!args.includes("--silent")) {
	if (args.includes("--notice-first")) console.log(JSON.stringify({ type: "notice", message: "starting" }));
	console.log(JSON.stringify({
		type: "ready",
		protocolVersion: 1,
		...(args.includes("--no-desktop") ? {} : {
			collab: {
				controlLink: "http://127.0.0.1:0/#ws://127.0.0.1:0/r/ctrl-fake.key",
				sessionLink: "http://127.0.0.1:0/#ws://127.0.0.1:0/r/room.key",
			},
		}),
	}));
}
const timer = setInterval(() => {
	if (args.includes("--burst")) console.log(JSON.stringify({ type: "notice", message: "x".repeat(8192) }));
}, args.includes("--burst") ? 10 : 60_000);
process.stdin.resume();
process.stdin.once("end", () => {
	clearInterval(timer);
	const marker = args.find(arg => arg.startsWith("--shutdown-marker="))?.slice("--shutdown-marker=".length);
	if (marker) writeFileSync(marker, "stdin closed");
	process.exit(0);
});
