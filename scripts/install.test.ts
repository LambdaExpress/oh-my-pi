import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..");
const installer = path.join(repoRoot, "scripts", "install.sh");
const powershellInstaller = path.join(repoRoot, "scripts", "install.ps1");
const cleanups: (() => Promise<void> | void)[] = [];
const previousBinary = "#!/bin/sh\necho previous-install\n";
const powershell = Bun.which("pwsh");

interface ProcessResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

interface InstallerFixture {
	dir: string;
	home: string;
	binDir: string;
	tmpDir: string;
	installDir: string;
	executionMarker: string;
	requests: string;
	commands: string;
	musl: boolean;
	env: Record<string, string | undefined>;
	run(args: string[], overrides?: Record<string, string | undefined>, input?: string): Promise<ProcessResult>;
	runPowerShell(args: string[], overrides?: Record<string, string | undefined>): Promise<ProcessResult>;
}

const binary = `#!/bin/sh
printf '%s\\n' "$*" >> "$OMP_INSTALL_TEST_EXECUTED"
case "$1" in
    --version) echo omp/1.0.0 ;;
    --smoke-test)
        [ "$PWD" = "$HOME" ] || exit 70
        case "$PI_CODING_AGENT_DIR:$PI_NATIVES_DIR" in
            "\${HOME%/home}/agent:\${HOME%/home}/natives") ;;
            *) exit 71 ;;
        esac
        mkdir -p "$HOME/.omp"; echo smoke > "$HOME/.omp/probe" ;;
    *) exit 99 ;;
esac
`;
const binarySize = Buffer.byteLength(binary);
const invalidSizes: [string, unknown][] = [
	["missing", undefined],
	["null", null],
	["zero", 0],
	["negative", -1],
	["fractional", 1.5],
	["numeric string", String(binarySize)],
	["boolean", true],
	["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function sha256(content: string | Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

function shellPath(file: string): string {
	if (process.platform !== "win32") return file;
	return file.replace(/^([A-Za-z]):[\\/]/, (_, drive: string) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/");
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function powershellQuote(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function writeExecutable(file: string, content: string): Promise<void> {
	await Bun.write(file, content);
	await fs.chmod(file, 0o755);
}

async function run(command: string[], env: Record<string, string | undefined>, input = ""): Promise<ProcessResult> {
	const proc = Bun.spawn(command, {
		cwd: repoRoot,
		env,
		stdin: Buffer.from(input),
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

async function createFixture(
	options: { existing?: boolean; musl?: boolean; customDestination?: boolean } = {},
): Promise<InstallerFixture> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-install-"));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	const home = path.join(dir, "home");
	const binDir = path.join(dir, "bin");
	const tmpDir = path.join(dir, "tmp");
	const installDir =
		options.customDestination === false
			? options.existing
				? binDir
				: path.join(home, ".local", "bin")
			: path.join(dir, "install");
	const executionMarker = path.join(dir, "executed");
	const requests = path.join(dir, "requests");
	const commands = path.join(dir, "commands");
	const bunRoot = path.join(dir, "bun");
	const npmRoot = path.join(dir, "npm", "node_modules");
	await Promise.all(
		[home, binDir, tmpDir, installDir, npmRoot].map(directory => fs.mkdir(directory, { recursive: true })),
	);
	await writeExecutable(path.join(binDir, "uname"), '#!/bin/sh\n[ "$1" = "-s" ] && echo Linux || echo x86_64\n');
	await writeExecutable(
		path.join(binDir, "ldd"),
		`#!/bin/sh\necho '${options.musl === false ? "glibc 2.39" : "musl libc (x86_64)"}'\n`,
	);
	for (const command of ["curl", "bun", "git", "git-lfs"]) {
		await writeExecutable(
			path.join(binDir, command),
			`#!/bin/sh\nprintf '%s\\n' ${shellQuote(command)} "$*" >> ${shellQuote(shellPath(commands))}\nexit 99\n`,
		);
	}
	await writeExecutable(
		path.join(binDir, "npm"),
		`#!/bin/sh\n[ "$1" = root ] && { printf '%s\\n' ${shellQuote(shellPath(npmRoot))}; exit 0; }\nexit 99\n`,
	);
	await writeExecutable(path.join(binDir, "brew"), "#!/bin/sh\nexit 1\n");
	if (process.platform === "win32") {
		await Bun.write(
			path.join(binDir, "npm.cmd"),
			`@echo off\r\nif "%1"=="root" (echo ${npmRoot}& exit /b 0)\r\nexit /b 99\r\n`,
		);
	}
	if (options.existing) await writeExecutable(path.join(installDir, "omp"), previousBinary);
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: shellPath(home),
		USERPROFILE: home,
		LOCALAPPDATA: path.join(dir, "local"),
		TMPDIR: shellPath(tmpDir),
		TEMP: tmpDir,
		TMP: tmpDir,
		PI_CONFIG_DIR: ".omp",
		PI_BUILD_URL: "",
		PI_INSTALL_DIR: options.customDestination === false ? "" : shellPath(installDir),
		BUN_INSTALL: shellPath(bunRoot),
		BUN_INSTALL_GLOBAL_DIR: shellPath(path.join(bunRoot, "install", "global")),
		BUN_INSTALL_BIN: shellPath(path.join(bunRoot, "bin")),
		XDG_CONFIG_HOME: shellPath(path.join(dir, "xdg-config")),
		XDG_DATA_HOME: shellPath(path.join(dir, "xdg-data")),
		XDG_STATE_HOME: shellPath(path.join(dir, "xdg-state")),
		XDG_CACHE_HOME: shellPath(path.join(dir, "xdg-cache")),
		OMP_INSTALL_TEST_EXECUTED: shellPath(executionMarker),
	};
	return {
		dir,
		home,
		binDir,
		tmpDir,
		installDir,
		executionMarker,
		requests,
		commands,
		musl: options.musl !== false,
		env,
		run: (args: string[], overrides: Record<string, string | undefined> = {}, input = "") =>
			run(
				[
					// Set PATH after launching MSYS sh, which can otherwise prepend /usr/bin.
					"sh",
					"-c",
					'installer=$2; PATH="$1:$PATH"; export PATH; shift 2; . "$installer" "$@"',
					"sh",
					shellPath(binDir),
					shellPath(installer),
					...args,
				],
				{ ...env, ...overrides },
				input,
			),
		runPowerShell: (args: string[], overrides: Record<string, string | undefined> = {}) =>
			run([powershell!, "-NoProfile", "-NonInteractive", "-File", powershellInstaller, ...args], {
				...env,
				HOME: home,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
				PI_INSTALL_DIR: installDir,
				BUN_INSTALL: bunRoot,
				BUN_INSTALL_GLOBAL_DIR: path.join(bunRoot, "install", "global"),
				BUN_INSTALL_BIN: path.join(bunRoot, "bin"),
				PROCESSOR_ARCHITECTURE: "AMD64",
				PROCESSOR_ARCHITEW6432: "",
				...overrides,
			}),
	};
}

/** The answer contains valid decoy hashes/sizes outside the selected top-level file. */
function startService(file: { name?: unknown; size?: unknown; sha256?: unknown } = {}, content = binary) {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request): Response {
			const url = new URL(request.url);
			requests.push(url.pathname + url.search);
			if (url.pathname === "/dl/omp-linux-musl-x64") {
				return url.searchParams.get("b") === "2"
					? new Response(content)
					: new Response("bad query", { status: 403 });
			}
			if (!url.pathname.startsWith("/api/products/omp/")) return new Response("no build", { status: 404 });
			const decoy = "0".repeat(64);
			const answer = {
				build: {
					version: "1.0.0",
					notes: `Answers look like {"file":{"sha256":"${decoy}"},"version":"9.9.9"}`,
					files: [
						{ name: "omp-linux-x64", size: binarySize, sha256: decoy },
						{ name: "omp-linux-musl-x64", size: binarySize, sha256: decoy },
					],
				},
				file: { name: "omp-linux-musl-x64", size: Buffer.byteLength(content), sha256: sha256(content), ...file },
				download: `${server.url.origin}/dl/omp-linux-musl-x64?a=1&b=2`,
				patch: { from_sha256: decoy, size: binarySize, sha256: "f".repeat(64) },
			};
			return new Response(JSON.stringify(answer).replaceAll("&", "\\u0026"), {
				headers: { "Content-Type": "application/json" },
			});
		},
	});
	cleanups.push(() => server.stop(true));
	return { url: `${server.url.origin}/`, requests };
}

async function allowService(fixture: InstallerFixture, url: string): Promise<void> {
	const curl = Bun.which("curl");
	if (!curl) throw new Error("curl is required for the installer subprocess tests");
	await writeExecutable(
		path.join(fixture.binDir, "curl"),
		`#!/bin/sh
case "$*" in
    *${shellQuote(new URL(url).origin)}/*) exec ${shellQuote(shellPath(curl))} "$@" ;;
    *) exit 99 ;;
esac
`,
	);
}

async function expectRetainedInstall(fixture: InstallerFixture, result: ProcessResult, executed = false) {
	expect(result.exitCode, result.stdout + result.stderr).not.toBe(0);
	if (!executed) expect(await Bun.file(fixture.executionMarker).exists()).toBe(false);
	expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(previousBinary);
	expect((await fs.readdir(fixture.installDir)).filter(name => /\.(?:new|bak)(?:\.exe)?$/.test(name))).toEqual([]);
	expect(await fs.readdir(fixture.tmpDir)).toEqual([]);
}

async function configureCodeRelease(
	fixture: InstallerFixture,
	options: {
		content?: string;
		asset?: Record<string, unknown>;
		badChecksum?: boolean;
		missingAsset?: boolean;
		duplicateAsset?: boolean;
	} = {},
) {
	const content = options.content ?? binary.replace("omp/1.0.0", "omp/1.0.0+code.9");
	const name = `omp-linux-${fixture.musl ? "musl-" : ""}x64`;
	const download = `https://github.com/LambdaExpress/oh-my-pi/releases/download/code-9/${name}`;
	const asset = {
		name,
		size: Buffer.byteLength(content),
		browser_download_url: download,
		uploader: { login: "braces-{}[]" },
		...options.asset,
	};
	const release = {
		tag_name: "code-9",
		draft: false,
		prerelease: false,
		body: `## SHA256\n\n\`\`\`text\n${options.badChecksum ? "0".repeat(64) : sha256(content)}  ${name}\n\`\`\`\n`,
		assets: options.missingAsset ? [] : options.duplicateAsset ? [asset, asset] : [asset],
	};
	const releases = [
		{ ...release, tag_name: "code-11", prerelease: true },
		{ ...release, tag_name: "code-10", draft: true },
		{ ...release, tag_name: "v999.0.0" },
		{ ...release, tag_name: "code-9007199254740992" },
		release,
		{ ...release, tag_name: "code-8" },
	];
	await writeExecutable(
		path.join(fixture.binDir, "curl"),
		`#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(shellPath(fixture.requests))}
case "$*" in
    *api.github.com/repos/LambdaExpress/oh-my-pi/releases/tags/code-9*) printf '%s\\n' ${shellQuote(JSON.stringify(release))} ;;
    *api.github.com/repos/LambdaExpress/oh-my-pi/releases\\?per_page=100*) printf '%s\\n' ${shellQuote(JSON.stringify(releases))} ;;
    *${shellQuote(download)}*)
        while [ "$#" -gt 0 ]; do
            [ "$1" = -o ] && { printf '%s' ${shellQuote(content)} > "$2"; exit 0; }
            shift
        done
        exit 99 ;;
    *) exit 99 ;;
esac
`,
	);
	return { content, download };
}

async function configureSource(fixture: InstallerFixture, fail?: "lfs" | "install" | "native" | "build" | "missing") {
	const sourceBinary = path.join(fixture.dir, "source-binary");
	await writeExecutable(sourceBinary, binary.replace("omp/1.0.0", "omp/1.0.0+code.dev"));
	await writeExecutable(path.join(fixture.binDir, "git-lfs"), "#!/bin/sh\nexit 0\n");
	await writeExecutable(
		path.join(fixture.binDir, "git"),
		`#!/bin/sh
printf 'git %s\\n' "$*" >> ${shellQuote(shellPath(fixture.commands))}
case "$1" in
    clone)
        for destination do :; done
        mkdir -p "$destination/packages/coding-agent/src" "$destination/packages/coding-agent/scripts"
        printf '{}' > "$destination/package.json"
        printf '{"version":"1.0.0"}' > "$destination/packages/coding-agent/package.json"
        printf fixture > "$destination/packages/coding-agent/src/cli.ts"
        printf fixture > "$destination/packages/coding-agent/scripts/build-binary.ts" ;;
    lfs) ${fail === "lfs" ? "exit 31" : "exit 0"} ;;
    *) exit 99 ;;
esac
`,
	);
	await writeExecutable(
		path.join(fixture.binDir, "bun"),
		`#!/bin/sh
printf 'bun %s\\n' "$*" >> ${shellQuote(shellPath(fixture.commands))}
case "$*" in
    --version) echo 1.4.4 ;;
    -e*) echo x64 ;;
    -p*) echo 1.0.0 ;;
    install) ${fail === "install" ? "exit 32" : "exit 0"} ;;
    'run build:native') ${fail === "native" ? "exit 33" : "exit 0"} ;;
    '--cwd=packages/coding-agent run build')
        [ "$OMP_RELEASE_CODE" = dev ] || exit 97
        [ -z "$CROSS_TARGET" ] || exit 98
        ${fail === "build" ? "exit 34" : fail === "missing" ? "exit 0" : `mkdir -p "$(dirname "$OMP_BINARY_OUTFILE")"; cp ${shellQuote(shellPath(sourceBinary))} "$OMP_BINARY_OUTFILE"; chmod +x "$OMP_BINARY_OUTFILE"`} ;;
    *) exit 99 ;;
esac
`,
	);
}

describe("installer safe arguments", () => {
	test("shell help has no install, state, or subprocess side effects", async () => {
		const fixture = await createFixture({ existing: true });
		const result = await fixture.run(["--help"]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("LambdaExpress/oh-my-pi");
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(previousBinary);
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
		expect(await fs.readdir(fixture.tmpDir)).toEqual([]);
	});

	test.each([
		{ args: ["--uninstall", "--source"] },
		{ args: ["--purge", "--binary"] },
		{ args: ["--purge", "--ref", "code-9"] },
		{ args: ["--binary", "--source"] },
		{ args: ["--ref"] },
		{ args: ["--ref", "--binary"] },
		{ args: ["--ref="] },
		{ args: ["-r"] },
		{ args: ["--unknown"] },
	])("rejects shell arguments %j before touching an install", async ({ args }) => {
		const fixture = await createFixture({ existing: true });
		const result = await fixture.run(args);
		await expectRetainedInstall(fixture, result);
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
	});
});

describe("install.sh build-service artifacts", () => {
	test("verifies the host file's own size/hash and both staged runtime paths", async () => {
		const fixture = await createFixture();
		const service = startService();
		await allowService(fixture, service.url);
		const result = await fixture.run(["--binary"], { PI_BUILD_URL: service.url });
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(service.requests[0]).toBe("/api/products/omp/latest/linux-musl-x86_64?channel=stable");
		expect(await fs.readdir(fixture.installDir)).toEqual(["omp"]);
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(binary);
		expect(await Bun.file(fixture.executionMarker).text()).toBe("--version\n--smoke-test\n");
		expect(await Bun.file(path.join(fixture.home, ".omp", "probe")).exists()).toBe(false);
		expect(await fs.readdir(fixture.tmpDir)).toEqual([]);
	});

	test.each(invalidSizes)("rejects a %s file size without falling back to decoy metadata", async (_, size) => {
		const fixture = await createFixture({ existing: true });
		const service = startService({ size });
		await allowService(fixture, service.url);
		const result = await fixture.run(["--binary", "--ref", "v1.0.0"], { PI_BUILD_URL: service.url });
		await expectRetainedInstall(fixture, result);
		expect(service.requests).toEqual(["/api/products/omp/versions/1.0.0/linux-musl-x86_64"]);
	});

	test.each([
		["host identity", { name: "omp-linux-x64" }],
		["length", { size: binarySize + 1 }],
		["checksum", { sha256: sha256("different bytes") }],
	] as const)("retains the previous binary for an invalid %s", async (_, file) => {
		const fixture = await createFixture({ existing: true });
		const service = startService(file);
		await allowService(fixture, service.url);
		await expectRetainedInstall(fixture, await fixture.run(["--binary"], { PI_BUILD_URL: service.url }));
	});

	test("resolves explicit semver through the versions endpoint and rejects branch refs without requests", async () => {
		const fixture = await createFixture();
		const service = startService();
		await allowService(fixture, service.url);
		const tagged = await fixture.run(["--binary", "--ref", "v1.0.0"], { PI_BUILD_URL: service.url });
		expect(tagged.exitCode, tagged.stdout + tagged.stderr).toBe(0);
		expect(service.requests[0]).toBe("/api/products/omp/versions/1.0.0/linux-musl-x86_64");
		const branch = await fixture.run(["--binary", "--ref", "dev"], { PI_BUILD_URL: service.url });
		expect(branch.exitCode).not.toBe(0);
		expect(service.requests).toHaveLength(2);
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(binary);
	});

	test("compares the reported raw semver separately from the release code", async () => {
		const fixture = await createFixture({ existing: true });
		const service = startService({}, binary.replace("omp/1.0.0", "omp/2.0.0+code.9"));
		await allowService(fixture, service.url);
		await expectRetainedInstall(fixture, await fixture.run(["--binary"], { PI_BUILD_URL: service.url }), true);
		expect(await Bun.file(fixture.executionMarker).text()).toBe("--version\n");
	});
});

describe("install.sh fork releases", () => {
	test("defaults to the newest published safe code-N asset and ignores unrelated semver/draft releases", async () => {
		const fixture = await createFixture();
		const release = await configureCodeRelease(fixture);
		const result = await fixture.run([]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(release.content);
		expect(await Bun.file(fixture.requests).text()).toContain(release.download);
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
		expect(await fs.readdir(fixture.tmpDir)).toEqual([]);
	});

	test("an explicit code tag still uses the fork even when PI_BUILD_URL is set", async () => {
		const fixture = await createFixture();
		const release = await configureCodeRelease(fixture);
		const result = await fixture.run(["--ref", "code-9"], { PI_BUILD_URL: "http://127.0.0.1:1" });
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(fixture.requests).text()).not.toContain("per_page");
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(release.content);
	});

	test("takes over a regular previous upstream binary without routing through Bun/npm", async () => {
		const fixture = await createFixture({ existing: true, customDestination: false, musl: false });
		const release = await configureCodeRelease(fixture);
		const result = await fixture.run([]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toBe(release.content);
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
	});

	test.each(invalidSizes)("rejects a %s GitHub asset size before downloading or executing", async (_, size) => {
		const fixture = await createFixture({ existing: true });
		await configureCodeRelease(fixture, { asset: { size } });
		await expectRetainedInstall(fixture, await fixture.run([]));
		expect(await Bun.file(fixture.requests).text()).not.toContain("releases/download");
	});

	test.each([
		["wrong host", { asset: { name: "omp-linux-arm64" } }],
		["missing asset", { missingAsset: true }],
		["duplicate asset", { duplicateAsset: true }],
		[
			"foreign repository",
			{
				asset: {
					browser_download_url: "https://github.com/can1357/oh-my-pi/releases/download/code-9/omp-linux-musl-x64",
				},
			},
		],
		["wrong length", { asset: { size: binarySize + 100 } }],
		["bad checksum", { badChecksum: true }],
	] as const)("retains the previous binary for a %s fork artifact", async (_, options) => {
		const fixture = await createFixture({ existing: true });
		await configureCodeRelease(fixture, options);
		await expectRetainedInstall(fixture, await fixture.run([]));
	});

	test("retains the previous install when a valid-hash executable reports another release code", async () => {
		const fixture = await createFixture({ existing: true });
		await configureCodeRelease(fixture, { content: binary.replace("omp/1.0.0", "omp/1.0.0+code.8") });
		await expectRetainedInstall(fixture, await fixture.run([]), true);
		expect(await Bun.file(fixture.executionMarker).text()).toBe("--version\n");
	});

	test("retains the previous install and cleans isolated state when the embedded runtime fails", async () => {
		const fixture = await createFixture({ existing: true });
		await configureCodeRelease(fixture, {
			content: binary.replace("omp/1.0.0", "omp/1.0.0+code.9").replace("echo smoke >", "exit 38; echo smoke >"),
		});
		await expectRetainedInstall(fixture, await fixture.run([]), true);
		expect(await Bun.file(fixture.executionMarker).text()).toBe("--version\n--smoke-test\n");
	});

	test("reports PATH shadowing without deleting the other executable", async () => {
		const fixture = await createFixture();
		const other = path.join(fixture.binDir, "omp");
		await writeExecutable(other, previousBinary);
		await configureCodeRelease(fixture);
		const result = await fixture.run([]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(other).text()).toBe(previousBinary);
		expect(result.stdout).toContain(shellPath(other));
	});
});

describe("install.sh source builds", () => {
	test("builds the fork dev workspace and activates its real output without global package links", async () => {
		const fixture = await createFixture({ existing: true });
		await configureSource(fixture);
		const result = await fixture.run(["--source"]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		const commands = await Bun.file(fixture.commands).text();
		expect(commands).toContain("git clone --depth 1 --branch dev https://github.com/LambdaExpress/oh-my-pi.git");
		expect(commands).toContain("git lfs pull\n");
		expect(commands).toContain("bun install\n");
		expect(commands).toContain("bun run build:native\n");
		expect(commands).toContain("bun --cwd=packages/coding-agent run build\n");
		expect(commands).not.toContain("install -g");
		expect(await Bun.file(path.join(fixture.installDir, "omp")).text()).toContain("omp/1.0.0+code.dev");
		expect(await fs.readdir(fixture.tmpDir)).toEqual([]);
	});

	test.each(["lfs", "install", "native", "build", "missing"] as const)(
		"propagates source %s failures and cleans the checkout",
		async step => {
			const fixture = await createFixture({ existing: true });
			await configureSource(fixture, step);
			await expectRetainedInstall(fixture, await fixture.run(["--source", "--ref", "feature/source"]));
			expect(await Bun.file(fixture.commands).text()).toContain("--branch feature/source");
		},
	);

	test("source cleanup cannot inherit another process's staging paths", async () => {
		const fixture = await createFixture({ existing: true });
		await configureSource(fixture, "native");
		const foreignFile = path.join(fixture.dir, "foreign-stage");
		const foreignDirectory = path.join(fixture.dir, "foreign-smoke");
		await Bun.write(foreignFile, "keep");
		await Bun.write(path.join(foreignDirectory, "session"), "keep");
		await expectRetainedInstall(
			fixture,
			await fixture.run(["--source"], {
				NEW_PATH: shellPath(foreignFile),
				SMOKE_DIR: shellPath(foreignDirectory),
			}),
		);
		expect(await Bun.file(foreignFile).text()).toBe("keep");
		expect(await Bun.file(path.join(foreignDirectory, "session")).text()).toBe("keep");
	});

	test("rejects an unreadable Bun architecture instead of claiming a source install can succeed", async () => {
		const fixture = await createFixture({ existing: true });
		await writeExecutable(
			path.join(fixture.binDir, "bun"),
			'#!/bin/sh\n[ "$1" = --version ] && { echo 1.4.4; exit 0; }\nexit 39\n',
		);
		await expectRetainedInstall(fixture, await fixture.run(["--source"]));
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
	});
});

describe("install.sh uninstall boundaries", () => {
	test("ordinary uninstall retains config/XDG state even when stdin says yes, and cleans only update files", async () => {
		const fixture = await createFixture({ existing: true });
		const state = path.join(fixture.home, ".omp", "session");
		const xdgState = path.join(fixture.dir, "xdg-state", "omp", "session");
		await Promise.all([Bun.write(state, "keep"), Bun.write(xdgState, "keep")]);
		for (const name of [
			"omp.100.200.new",
			"omp.bak",
			".omp.download.123",
			"omp.history.bak",
			".omp.download.secret",
		]) {
			await Bun.write(path.join(fixture.installDir, name), name);
		}
		await fs.mkdir(path.join(fixture.installDir, "omp.100.bak"));
		const result = await fixture.run(["--uninstall"], {}, "yes\n");
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(path.join(fixture.installDir, "omp")).exists()).toBe(false);
		expect(await Bun.file(state).text()).toBe("keep");
		expect(await Bun.file(xdgState).text()).toBe("keep");
		expect(await fs.readdir(fixture.installDir)).toEqual([".omp.download.secret", "omp.100.bak", "omp.history.bak"]);
	});

	test("only explicit purge deletes the config and XDG state directories", async () => {
		const fixture = await createFixture({ existing: true });
		const roots = [
			path.join(fixture.home, ".omp"),
			path.join(fixture.dir, "xdg-data", "omp"),
			path.join(fixture.dir, "xdg-state", "omp"),
			path.join(fixture.dir, "xdg-cache", "omp"),
		];
		for (const root of roots) await Bun.write(path.join(root, "session"), "delete");
		const result = await fixture.run(["--purge"]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		for (const root of roots) expect(await fs.stat(root).catch(() => undefined)).toBeUndefined();
		expect(await fs.stat(fixture.home)).toBeDefined();
	});

	test.each([".", ".."])("refuses unsafe state root %s before uninstalling the binary", async configDir => {
		const fixture = await createFixture({ existing: true });
		await expectRetainedInstall(fixture, await fixture.run(["--purge"], { PI_CONFIG_DIR: configDir }));
		expect(await fs.stat(fixture.home)).toBeDefined();
	});

	test("does not infer an uninstall ownership boundary from the active PATH executable", async () => {
		const fixture = await createFixture({ customDestination: false });
		const foreign = path.join(fixture.binDir, "omp");
		await writeExecutable(foreign, previousBinary);
		const result = await fixture.run(["--uninstall"]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(await Bun.file(foreign).text()).toBe(previousBinary);
	});

	test.skipIf(process.platform === "win32")("keeps another manager's symlink and the file it points to", async () => {
		const fixture = await createFixture();
		const foreign = path.join(fixture.dir, "foreign");
		await writeExecutable(foreign, previousBinary);
		await fs.symlink(foreign, path.join(fixture.installDir, "omp"));
		const result = await fixture.run(["--uninstall"]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect((await fs.lstat(path.join(fixture.installDir, "omp"))).isSymbolicLink()).toBe(true);
		expect(await Bun.file(foreign).text()).toBe(previousBinary);
	});
});

describe.skipIf(!powershell)("PowerShell installer safe arguments", () => {
	test("help never changes an install or executes dependency tools", async () => {
		const fixture = await createFixture();
		await Bun.write(path.join(fixture.installDir, "omp.exe"), "previous");
		const result = await fixture.runPowerShell(["-Help"]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("LambdaExpress/oh-my-pi");
		expect(await Bun.file(path.join(fixture.installDir, "omp.exe")).text()).toBe("previous");
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
	});

	test.each([
		{ args: ["-Uninstall", "-Source"] },
		{ args: ["-Purge", "-Binary"] },
		{ args: ["-Purge", "-Ref", "code-9"] },
		{ args: ["-Source", "-Binary"] },
		{ args: ["-Ref", ""] },
		{ args: ["-NotAnOption"] },
	])("rejects PowerShell arguments %j before touching an install", async ({ args }) => {
		const fixture = await createFixture();
		await Bun.write(path.join(fixture.installDir, "omp.exe"), "previous");
		const result = await fixture.runPowerShell(args);
		expect(result.exitCode, result.stdout + result.stderr).not.toBe(0);
		expect(await Bun.file(path.join(fixture.installDir, "omp.exe")).text()).toBe("previous");
		expect(await Bun.file(fixture.commands).exists()).toBe(false);
	});
});

describe.skipIf(process.platform !== "win32" || !powershell)("Windows installer safety", () => {
	test.each([false, true])(
		"uninstall purge=%s only touches temporary state and leaves the nonempty install directory/PATH alone",
		async purge => {
			const fixture = await createFixture();
			await Bun.write(path.join(fixture.installDir, "omp.exe"), "previous");
			await Bun.write(path.join(fixture.installDir, "keep"), "unrelated");
			const state = path.join(fixture.home, ".omp", "session");
			await Bun.write(state, "session");
			const result = await fixture.runPowerShell([purge ? "-Purge" : "-Uninstall"]);
			expect(result.exitCode, result.stdout + result.stderr).toBe(0);
			expect(await Bun.file(path.join(fixture.installDir, "omp.exe")).exists()).toBe(false);
			expect(await Bun.file(path.join(fixture.installDir, "keep")).text()).toBe("unrelated");
			if (purge) expect(await Bun.file(state).exists()).toBe(false);
			else expect(await Bun.file(state).text()).toBe("session");
		},
	);

	test("unsafe purge refuses before binary deletion or user PATH writes", async () => {
		const fixture = await createFixture();
		await Bun.write(path.join(fixture.installDir, "omp.exe"), "previous");
		const result = await fixture.runPowerShell(["-Purge"], { PI_CONFIG_DIR: "." });
		expect(result.exitCode, result.stdout + result.stderr).not.toBe(0);
		expect(await Bun.file(path.join(fixture.installDir, "omp.exe")).text()).toBe("previous");
		expect(await fs.stat(fixture.home)).toBeDefined();
	});

	test("refuses a purge path whose intermediate junction resolves back to the profile", async () => {
		const fixture = await createFixture();
		await Bun.write(path.join(fixture.installDir, "omp.exe"), "previous");
		const sentinel = path.join(fixture.home, "session");
		await Bun.write(sentinel, "keep");
		await fs.symlink(fixture.dir, path.join(fixture.home, "link"), "junction");
		const result = await fixture.runPowerShell(["-Purge"], { PI_CONFIG_DIR: "link\\home" });
		expect(result.exitCode, result.stdout + result.stderr).not.toBe(0);
		expect(await Bun.file(path.join(fixture.installDir, "omp.exe")).text()).toBe("previous");
		expect(await Bun.file(sentinel).text()).toBe("keep");
	});

	test("restores a previous Windows binary after staged takeover fails, without reaching PATH updates", async () => {
		const fixture = await createFixture();
		const entry = path.join(fixture.dir, "entry.ts");
		const executable = path.join(fixture.dir, "release.exe");
		await Bun.write(
			entry,
			'if (process.argv.at(-1) === "--version") console.log("omp/1.0.0+code.9"); else if (process.argv.at(-1) === "--smoke-test") console.log("smoke-test: ok"); else process.exit(99);\n',
		);
		const build = await Bun.build({
			entrypoints: [entry],
			format: "esm",
			compile: {
				outfile: executable,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
		});
		expect(build.success, build.logs.map(log => log.message).join("\n")).toBe(true);
		const bytes = await fs.readFile(executable);
		const assetName = "omp-windows-x64.exe";
		const download = `https://github.com/LambdaExpress/oh-my-pi/releases/download/code-9/${assetName}`;
		const metadata = path.join(fixture.dir, "release.json");
		await Bun.write(
			metadata,
			JSON.stringify({
				tag_name: "code-9",
				draft: false,
				prerelease: false,
				body: `${sha256(bytes)}  ${assetName}\n`,
				assets: [{ name: assetName, size: bytes.length, browser_download_url: download }],
			}),
		);
		const harness = path.join(fixture.dir, "rollback.ps1");
		await Bun.write(
			harness,
			`
$ErrorActionPreference = 'Stop'
function global:Invoke-RestMethod {
    param($Uri, $TimeoutSec)
    if ($Uri -ne 'https://api.github.com/repos/LambdaExpress/oh-my-pi/releases/tags/code-9') { throw 'Unexpected network request' }
    Get-Content -LiteralPath ${powershellQuote(metadata)} -Raw | ConvertFrom-Json
}
function global:Invoke-WebRequest {
    param($Uri, $OutFile, $TimeoutSec)
    if ($Uri -ne ${powershellQuote(download)}) { throw 'Unexpected asset download' }
    Microsoft.PowerShell.Management\\Copy-Item -LiteralPath ${powershellQuote(executable)} -Destination $OutFile
}
function global:Move-Item {
    [CmdletBinding()]
    param([string]$LiteralPath, [string]$Destination)
    if ($LiteralPath.EndsWith('.new.exe') -and $Destination -eq ${powershellQuote(path.join(fixture.installDir, "omp.exe"))}) { throw 'Injected staged takeover failure' }
    Microsoft.PowerShell.Management\\Move-Item @PSBoundParameters
}
& ${powershellQuote(powershellInstaller)} -Binary -Ref code-9
`,
		);
		await Bun.write(path.join(fixture.installDir, "omp.exe"), "previous-windows-install");
		const result = await run([powershell!, "-NoProfile", "-NonInteractive", "-File", harness], {
			...fixture.env,
			HOME: fixture.home,
			PI_INSTALL_DIR: fixture.installDir,
			PROCESSOR_ARCHITECTURE: "AMD64",
			PROCESSOR_ARCHITEW6432: "",
		});
		expect(result.exitCode, result.stdout + result.stderr).not.toBe(0);
		expect(result.stdout + result.stderr).toContain("Injected staged takeover failure");
		expect(await Bun.file(path.join(fixture.installDir, "omp.exe")).text()).toBe("previous-windows-install");
		expect(await fs.readdir(fixture.installDir)).toEqual(["omp.exe"]);
		expect(await fs.readdir(fixture.tmpDir)).toEqual([]);
	}, 60_000);
});
