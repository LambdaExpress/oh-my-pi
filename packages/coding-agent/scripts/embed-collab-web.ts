import * as fs from "node:fs/promises";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const EMBEDDED_COLLAB_MODULE = /[\\/]collab[\\/]embedded-collab-web\.generated\.ts$/;

async function scanFiles(dir: string, prefix = ""): Promise<string[]> {
	const entries = await fs.readdir(dir, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) files.push(...(await scanFiles(path.join(dir, entry.name), relative)));
		else files.push(relative);
	}
	return files;
}

async function renderEmbeddedCollabWebModule(): Promise<string> {
	const distDir = path.join(repoRoot, "packages", "collab-web", "dist");
	const relativePaths = (await scanFiles(distDir)).sort();
	if (!relativePaths.includes("index.html")) {
		throw new Error(
			"Collaboration assets are missing; run `bun --cwd=packages/collab-web run build` before compiling.",
		);
	}
	const entries = await Promise.all(
		relativePaths.map(
			async relative => [relative, (await fs.readFile(path.join(distDir, relative))).toString("base64")] as const,
		),
	);
	const files = Object.fromEntries(entries);
	const hash = new Bun.CryptoHasher("sha1");
	for (const [relative, content] of entries) {
		hash.update(relative);
		hash.update(content);
	}
	const version = hash.digest("hex").slice(0, 16);
	return `export const EMBEDDED_COLLAB_WEB_FILES: Record<string, string> = ${JSON.stringify(files)};\nexport const EMBEDDED_COLLAB_WEB_VERSION = ${JSON.stringify(version)};\n`;
}

/** Embed desktop assets only when the compiled graph imports them; never rewrite the source manifest. */
export function createEmbeddedCollabWebPlugin(): Bun.BunPlugin {
	return {
		name: "omp-embedded-collab-web",
		setup(build) {
			let manifest: Promise<string> | undefined;
			build.onLoad({ filter: EMBEDDED_COLLAB_MODULE }, async () => ({
				contents: await (manifest ??= renderEmbeddedCollabWebModule()),
				loader: "ts",
			}));
		},
	};
}
