import * as path from "node:path";
// Deep import: the pi-utils barrel loads the host native addon, which is
// absent on cross-compiling release runners.
import { APP_NAME, USER_AGENT, VERSION } from "@oh-my-pi/pi-utils/dirs";
import { embeddedAddonFiles, type NativeEmbedTarget } from "../../natives/scripts/embed-native";
import { createEmbeddedCollabWebPlugin } from "./embed-collab-web";
import { author } from "../package.json" with { type: "json" };
import { buildDocsIndexPayload } from "./generate-docs-index";
import { embeddedRelayExtensionFiles } from "./embed-relay-extension";
import { createJsonParsePlugin } from "./json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";
import { brandWindowsExecutable, type WindowsBranding } from "./windows-branding";

/** Native runtime dependencies always resolved from the on-demand install instead of embedded into compiled binaries. */
export const COMPILED_EXTERNAL_DEPENDENCIES: readonly string[] = Object.freeze([
	"@huggingface/transformers",
	"fastembed",
	"onnxruntime-node",
]);

/** Inputs shared by local and release coding-agent binary builds. */
export interface CodingAgentCompileOptions {
	/** Absolute repository root used for package resolution. */
	readonly repoRoot: string;
	/** Absolute CLI entrypoint. */
	readonly entrypoint: string;
	/** Absolute standalone executable output path. */
	readonly outfile: string;
	/** Fork release code baked into `omp --version` and self-update verification. */
	readonly releaseCode?: string;
	/**
	 * Native addon target embedded for the runtime loader to extract; `null`
	 * compiles without one (probe builds that never load the addon).
	 */
	readonly native: NativeEmbedTarget | null;
	/** Optional cross-compilation runtime target. */
	readonly target?: Bun.Build.CompileTarget;
	/** Optional unmodified Bun executable used as the standalone runtime template. */
	readonly executablePath?: string;
	/** Match release builds that minify identifiers while retaining names. */
	readonly minifyIdentifiers?: boolean;
	/** Disable Bun's built-in Darwin signing before the caller re-signs. */
	readonly skipBuiltinCodesign?: boolean;
}

/**
 * Bun reports a failed bytecode pass only as an error log while still
 * resolving the build successfully, and the executable it writes then dies at
 * module load with `SyntaxError: import.meta is only valid inside modules.`
 * (issue #12127). The build verifies the artifact and drops bytecode when this
 * appears, so a failure can never ship.
 */
const BYTECODE_FAILURE_MESSAGE = /failed to generate bytecode/i;

/** The one dependency module in the graph that uses a non-inlinable `import.meta` member. */
const YARGS_APPLY_EXTENDS_MODULE = /yargs[\\/]build[\\/]lib[\\/]utils[\\/]apply-extends\.js$/;
const IMPORT_META_RESOLVE_CALL = "import.meta.resolve(";
const SHIM_REQUIRE_RESOLVE_CALL = "_shim.require.resolve(";
/** Any `import.meta` member Bun's bytecode pass cannot inline. */
const NON_INLINABLE_IMPORT_META = /\bimport\.meta\.(?!url\b|dir\b|main\b|path\b|dirname\b)[A-Za-z_$]/;

/**
 * Build plugin that removes the single non-inlinable `import.meta` usage in
 * the bundle graph so `bytecode: true` keeps working (issue #12127).
 *
 * `@puppeteer/browsers/lib/main.js` re-exports `CLI`, which pulls `yargs` in
 * through `lib/CLI.js`, and yargs' ESM build resolves extended configs with
 * `import.meta.resolve()`. Bun's bytecode pass inlines only
 * `import.meta.url`/`.dir`/`.main`/`.path`/`.dirname`; anything else survives
 * as a real `import.meta` and the module is evaluated as a script, so the
 * binary dies at boot. `applyExtends` loads the config through the yargs
 * platform shim's `require` right after resolving it, and that shim's `require`
 * is a `createRequire(import.meta.url)`, so resolving through it keeps the
 * original meaning. Drop this plugin once Bun inlines `import.meta.resolve`
 * (or yargs stops using it).
 */
export function createImportMetaCompatPlugin(): Bun.BunPlugin {
	return {
		name: "omp-import-meta-compat",
		setup(build) {
			build.onLoad({ filter: YARGS_APPLY_EXTENDS_MODULE }, async args => {
				const source = await Bun.file(args.path).text();
				if (!source.includes(IMPORT_META_RESOLVE_CALL)) {
					return { contents: source, loader: "js" };
				}
				const patched = source.replaceAll(IMPORT_META_RESOLVE_CALL, SHIM_REQUIRE_RESOLVE_CALL);
				const leftover = NON_INLINABLE_IMPORT_META.exec(patched);
				if (leftover) {
					throw new Error(
						`${args.path} still uses ${leftover[0]} after the bytecode compatibility rewrite; ` +
							"extend createImportMetaCompatPlugin() in scripts/compile-binary.ts, otherwise the compiled binary cannot boot.",
					);
				}
				return { contents: patched, loader: "js" };
			});
		},
	};
}

/** omp's Windows executable identity, stamped over Bun's. */
const OMP_WINDOWS_BRANDING: WindowsBranding = {
	name: APP_NAME,
	icon: path.join(import.meta.dir, "..", "..", "tauri-shell", "icons", "icon.ico"),
	title: APP_NAME,
	publisher: author.name,
	version: VERSION,
	description: `${APP_NAME} coding agent`,
	copyright: `Copyright (c) ${author.name}`,
};

/**
 * Compile the coding-agent executable with its legacy Pi compatibility module
 * graph supplied by an in-memory build plugin rather than generated files.
 * Windows executables get omp's icon and version resources in place of Bun's.
 * @returns The executable actually written, including its platform suffix.
 */
export async function compileCodingAgent(options: CodingAgentCompileOptions): Promise<string> {
	const previousCodesignSetting = Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
	const isWindowsTarget = options.target?.startsWith("bun-windows-") ?? process.platform === "win32";
	if (options.skipBuiltinCodesign) {
		Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = "1";
	}
	try {
		const compileOptions = {
			entrypoints: [options.entrypoint],
			root: options.repoRoot,
			external: [...COMPILED_EXTERNAL_DEPENDENCIES],
			files: {
				...(options.native ? await embeddedAddonFiles(options.native) : {}),
				...(await embeddedRelayExtensionFiles()),
			},
			define: {
				"process.env.PI_COMPILED": JSON.stringify("true"),
				"process.env.PI_DOCS_EMBED": JSON.stringify((await buildDocsIndexPayload()).payload),
				"process.env.OMP_RELEASE_CODE": JSON.stringify(options.releaseCode ?? "0"),
			},
			// Keep import.meta.resolve in bundled dependencies valid under bytecode.
			format: "esm",
			splitting: true,
			// The legacy Pi registry lazily imports every exported module, so side-effect-only
			// modules (e.g. tui `painters/input.ts` and `widgets/input.ts`) become facade chunks
			// holding only identical imports of shared chunks: same content, same hash. Mirror
			// each source path so same-named modules in different directories never collide.
			naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
			minify: {
				identifiers: options.minifyIdentifiers ?? false,
				keepNames: true,
			},
			compile: {
				// Bun's process-wide fetch User-Agent default. Any explicit
				// provider fingerprint (Anthropic/Codex OAuth) still wins.
				execArgv: [`--user-agent=${USER_AGENT}`],
				...(options.executablePath
					? { executablePath: options.executablePath }
					: options.target
						? { target: options.target }
						: {}),
				outfile: options.outfile,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			throw: false,
		} satisfies Omit<Bun.BuildConfig, "bytecode" | "plugins">;
		const buildBundle = async (bytecode: boolean): Promise<Bun.BuildOutput> =>
			Bun.build({
				...compileOptions,
				// Precompiled bytecode skips parsing the ~20 MB bundle at boot:
				// `omp --version` 256 ms -> 30 ms on M4 Max (+52 MB binary).
				// Bytecode rejects top-level await in the bundle graph, and its
				// failure mode is a binary that cannot boot, so it is verified
				// below and dropped for the affected graph.
				bytecode,
				plugins: [
					createJsonParsePlugin(),
					await createLegacyPiVirtualModulePlugin(),
					createEmbeddedCollabWebPlugin(),
					createImportMetaCompatPlugin(),
				],
			});
		const wantsBytecode = Bun.env.OMP_BUILD_BYTECODE !== "0";
		let output = await buildBundle(wantsBytecode);
		const bytecodeFailures = output.logs
			.filter(log => BYTECODE_FAILURE_MESSAGE.test(log.message))
			.map(log => log.message);
		if (wantsBytecode && bytecodeFailures.length > 0) {
			console.warn(
				`warning: precompiled bytecode failed for this bundle graph, rebuilding without it (slower startup):\n${bytecodeFailures.join("\n")}`,
			);
			output = await buildBundle(false);
		}
		if (!output.success) {
			throw new Error(`Coding-agent binary bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
		const executable = output.outputs[0];
		if (!executable) throw new Error("Coding-agent binary build produced no executable");
		if (isWindowsTarget) await brandWindowsExecutable(executable.path, OMP_WINDOWS_BRANDING);
		return executable.path;
	} finally {
		if (previousCodesignSetting === undefined) {
			delete Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
		} else {
			Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = previousCodesignSetting;
		}
	}
}
