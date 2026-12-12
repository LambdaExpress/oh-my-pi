import { expect, test } from "bun:test";
import { runBun } from "./helpers/Ucodingagen30";

test("normal CLI startup keeps computer worker modules lazy", async () => {
	const cli = new URL("../src/cli.ts", import.meta.url).href;
	// Windows legitimately loads path-expansion natives; reject only eager computer worker evaluation.
	const probe = [
		'import { plugin } from "bun";',
		"plugin({",
		'  name: "reject-eager-computer-worker",',
		"  setup(build) {",
		"    build.onLoad({ filter: /[\\\\/]tools[\\\\/]computer[\\\\/]worker(?:-entry)?\\.ts$/ }, () => {",
		'      throw new Error("Computer worker evaluated during ordinary CLI startup");',
		"    });",
		"  },",
		"});",
		`const { runCli } = await import(${JSON.stringify(cli)});`,
		'await runCli(["--version"]);',
	].join("\n");
	const { exitCode, stderr } = await runBun(["--eval", probe], import.meta.dir);
	expect(exitCode, stderr).toBe(0);
});
