#!/usr/bin/env bun

import * as path from "node:path";
import { isDevelopmentBuildCode, parseReleaseCode } from "../src/release-code";
import { compileCodingAgent } from "./compile-binary";

const packageDir = path.join(import.meta.dir, "..");
const repoRoot = path.join(packageDir, "..", "..");

/** Binary cross-compilation settings selected by `CROSS_TARGET`. */
export interface CrossBuild {
	readonly id: string;
	readonly platform: string;
	readonly arch: string;
	readonly target: Bun.Build.CompileTarget;
}

/** Resolves a CROSS_TARGET value to the Bun compile target used by local binary builds. */
function resolveCrossBuild(value: string | undefined): CrossBuild | null {
	switch (value) {
		case undefined:
		case "":
			return null;
		case "darwin-arm64":
			return { id: value, platform: "darwin", arch: "arm64", target: "bun-darwin-arm64" };
		case "darwin-x64":
			return { id: value, platform: "darwin", arch: "x64", target: "bun-darwin-x64" };
		case "linux-arm64":
			return { id: value, platform: "linux", arch: "arm64", target: "bun-linux-arm64" };
		case "linux-x64":
			return { id: value, platform: "linux", arch: "x64", target: "bun-linux-x64-baseline" };
		case "win32-x64":
		case "windows-x64":
			return { id: value, platform: "win32", arch: "x64", target: "bun-windows-x64-baseline" };
		case "win32-arm64":
		case "windows-arm64":
			return { id: value, platform: "win32", arch: "arm64", target: "bun-windows-arm64" };
		default:
			throw new Error(`Unsupported CROSS_TARGET: ${value}`);
	}
}

async function runCommand(command: string[]): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd: packageDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
	}
}

/**
 * Execute what we just built. A broken module graph (for example a live
 * `import.meta` under precompiled bytecode, see issue #12127) dies before
 * printing anything, and only running the artifact catches it — every other
 * gate exercises the TypeScript entrypoint through `bun`, which cannot
 * reproduce the failure.
 */
async function verifyBinaryBoots(outfile: string): Promise<void> {
	const proc = Bun.spawn([outfile, "--version"], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (exitCode !== 0 || stdout.trim().length === 0) {
		throw new Error(
			`Compiled binary ${outfile} does not boot (exit code ${exitCode}).\n` +
				`stdout: ${stdout.trim()}\nstderr: ${stderr.trim()}`,
		);
	}
	console.log(`verified: ${outfile} boots (${stdout.trim()})`);
}

async function main(): Promise<void> {
	const configuredReleaseCode = Bun.env.OMP_RELEASE_CODE;
	if (
		configuredReleaseCode !== undefined &&
		parseReleaseCode(configuredReleaseCode) === undefined &&
		!isDevelopmentBuildCode(configuredReleaseCode)
	) {
		throw new Error(`OMP_RELEASE_CODE must be a non-negative safe integer or dev, got: ${configuredReleaseCode}`);
	}
	const releaseCode = configuredReleaseCode ?? "0";
	const crossBuild = resolveCrossBuild(Bun.env.CROSS_TARGET);
	const shouldAdhocSign =
		process.platform === "darwin" &&
		(!crossBuild || crossBuild.platform === "darwin") &&
		Bun.env.BUN_NO_CODESIGN_MACHO_BINARY !== "1";
	const outName = crossBuild ? `omp-${crossBuild.id}` : "omp";
	const configuredOutput = Bun.env.OMP_BINARY_OUTFILE?.trim();
	const outputPath = configuredOutput
		? path.resolve(packageDir, configuredOutput)
		: path.join(packageDir, "dist", outName);
	// Generate inside the try so the finally always restores the empty checked-in
	// placeholders (stats client archive, docs index) even on failure.
	try {
		await runCommand(["bun", "--cwd=../stats", "run", "gen:stats"]);
		await runCommand(["bun", "--cwd=../collab-web", "run", "gen:export-viewer"]);
		await runCommand(["bun", "--cwd=../collab-web", "run", "build"]);
		const compiledPath = await compileCodingAgent({
			repoRoot,
			entrypoint: path.join(packageDir, "src", "cli.ts"),
			outfile: outputPath,
			releaseCode,
			native: crossBuild ?? { platform: process.platform, arch: process.arch },
			target: crossBuild?.target,
			executablePath: Bun.env.BUN_COMPILE_EXECUTABLE_PATH || undefined,
			skipBuiltinCodesign: shouldAdhocSign,
		});

		if (shouldAdhocSign) {
			await runCommand([
				"codesign",
				"--force",
				"--sign",
				"-",
				"--entitlements",
				path.join(repoRoot, "scripts", "macos-entitlements.plist"),
				outputPath,
			]);
		}
		if (!crossBuild) {
			await verifyBinaryBoots(compiledPath);
		}
	} finally {
		await runCommand(["bun", "--cwd=../stats", "run", "gen:stats:reset"]);
	}
}

if (import.meta.main) await main();
