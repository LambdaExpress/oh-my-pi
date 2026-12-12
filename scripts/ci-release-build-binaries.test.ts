import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { compileCodingAgent } from "../packages/coding-agent/scripts/compile-binary";

const repoRoot = path.join(import.meta.dir, "..");

async function runReleasePlan(targets: string) {
	const proc = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "ci-release-build-binaries.ts"), "--dry-run", "--targets", targets],
		{ cwd: repoRoot, env: { ...Bun.env, OMP_RELEASE_CODE: "42" }, stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("release binary plans", () => {
	it.each([
		{
			ids: "win32-x64,win32-arm64",
			assets: [
				["bun-windows-x64-baseline", "packages/coding-agent/binaries/omp-windows-x64.exe"],
				["bun-windows-arm64", "packages/coding-agent/binaries/omp-windows-arm64.exe"],
			],
		},
		{
			ids: "darwin-arm64,darwin-x64",
			assets: [
				["bun-darwin-arm64", "packages/coding-agent/binaries/omp-darwin-arm64"],
				["bun-darwin-x64", "packages/coding-agent/binaries/omp-darwin-x64"],
			],
		},
		{
			ids: "linux-musl-x64,linux-musl-arm64",
			assets: [
				["bun-linux-x64-baseline-musl", "packages/coding-agent/binaries/omp-linux-musl-x64"],
				["bun-linux-arm64-musl", "packages/coding-agent/binaries/omp-linux-musl-arm64"],
			],
		},
	])("plans only the selected $ids assets with the release code", async ({ ids, assets }) => {
		const result = await runReleasePlan(ids);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		const records = [...result.stdout.matchAll(/\btarget=(\S+) outfile=(\S+) releaseCode=(\S+) external=(\S+)/g)];
		expect(records.map(([, target, outfile]) => [target, outfile])).toEqual(assets);
		for (const [, , , releaseCode, external] of records) {
			expect(releaseCode).toBe("42");
			expect(external.split(",")).toEqual(
				expect.arrayContaining(["@huggingface/transformers", "fastembed", "onnxruntime-node"]),
			);
		}
	});
});

async function runCompiledProbe(outfile: string): Promise<string[]> {
	const proc = Bun.spawn([outfile], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	expect(exitCode, stdout + stderr).toBe(0);
	return stdout.trim().split(/\r?\n/);
}

it("boots a compiled probe with import.meta resolution and the embedded release code", async () => {
	using temp = TempDir.createSync("@omp-bytecode-");
	const entrypoint = temp.join("entry.ts");
	const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
	await Bun.write(
		entrypoint,
		'console.log(import.meta.resolve("node:fs"));\nconsole.log(process.env.OMP_RELEASE_CODE);\n',
	);
	await compileCodingAgent({
		repoRoot: temp.path(),
		entrypoint,
		outfile,
		releaseCode: "42",
		native: null,
	});
	expect(await runCompiledProbe(outfile)).toEqual(["node:fs", "42"]);
}, 30_000);

it("runs code behind a lazy import() from a split chunk of the compiled binary", async () => {
	using temp = TempDir.createSync("@omp-split-chunk-");
	const entrypoint = temp.join("entry.ts");
	const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
	// The probe's dynamic import() is the chunk boundary under test: with
	// `splitting`, lazy.ts compiles into a separate embedded chunk.
	await Bun.write(temp.join("lazy.ts"), 'export const value = ["lazy", "chunk"].join(" ");\n');
	await Bun.write(entrypoint, 'const { value } = await import("./lazy.ts");\nconsole.log(value);\n');
	await compileCodingAgent({
		repoRoot: temp.path(),
		entrypoint,
		outfile,
		native: null,
	});
	expect(await runCompiledProbe(outfile)).toEqual(["lazy chunk"]);
}, 30_000);
