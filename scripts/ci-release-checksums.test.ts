import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

async function runChecksums(args: string[]) {
	const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "ci-release-checksums.ts"), ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("release checksums CLI", () => {
	it("hashes assets and writes a sorted checksum manifest", async () => {
		using dir = TempDir.createSync("@omp-release-checksums-");
		const aPath = dir.join("omp-a");
		const zPath = dir.join("omp-z");
		const outPath = dir.join("SHA256SUMS.txt");
		await Promise.all([Bun.write(aPath, "abc"), Bun.write(zPath, "")]);
		const result = await runChecksums([outPath, zPath, aPath]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(outPath).text()).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  omp-a\n" +
				"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  omp-z\n",
		);
	});

	it("writes complete asset digests into GitHub Release body Markdown", async () => {
		using dir = TempDir.createSync("@omp-release-checksums-markdown-");
		const assetPath = dir.join("omp-windows-x64.exe");
		const bodyPath = dir.join("release-notes.md");
		await Bun.write(assetPath, "abc");
		const result = await runChecksums(["--markdown", bodyPath, assetPath]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		const body = await Bun.file(bodyPath).text();
		expect(/```text\n([\s\S]*?)```/.exec(body)?.[1]).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  omp-windows-x64.exe\n",
		);
	});
});
