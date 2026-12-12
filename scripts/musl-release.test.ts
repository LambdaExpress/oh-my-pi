import { describe, expect, test } from "bun:test";
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..");

describe("musl release artifacts", () => {
	test("plans the x64 and arm64 musl assets using supported Bun targets", async () => {
		const proc = Bun.spawn(
			[
				process.execPath,
				"scripts/ci-release-build-binaries.ts",
				"--dry-run",
				"--targets",
				"linux-musl-x64,linux-musl-arm64",
			],
			{
				cwd: repoRoot,
				env: { ...process.env, OMP_RELEASE_CODE: "42" },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stdout + stderr).toBe(0);
		expect(stdout).toContain(
			"target=bun-linux-x64-baseline-musl outfile=packages/coding-agent/binaries/omp-linux-musl-x64",
		);
		expect(stdout).toContain(
			"target=bun-linux-arm64-musl outfile=packages/coding-agent/binaries/omp-linux-musl-arm64",
		);
	});
});
