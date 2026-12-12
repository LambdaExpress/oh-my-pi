import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isCompiledBinary } from "@oh-my-pi/pi-utils";
import { EMBEDDED_COLLAB_WEB_FILES, EMBEDDED_COLLAB_WEB_VERSION } from "./embedded-collab-web.generated";

/** Materialize embedded files into a content-hashed cache; the marker is written only after extraction. */
export async function materializeCollabWebFiles(
	cacheRoot: string,
	files: Record<string, string>,
	version: string,
): Promise<string | null> {
	if (Object.keys(files).length === 0) return null;
	const dir = path.join(cacheRoot, version);
	const marker = path.join(dir, ".complete");
	try {
		await fs.access(marker);
		return dir;
	} catch {
		// A prior extraction did not finish.
	}
	await fs.mkdir(dir, { recursive: true });
	for (const [rel, b64] of Object.entries(files)) {
		const target = path.join(dir, rel);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.writeFile(target, Buffer.from(b64, "base64"));
	}
	await fs.writeFile(marker, "");
	return dir;
}

/** Resolve the actual desktop web build, failing explicitly when it has not been supplied. */
export async function resolveCollabWebDistDir(): Promise<string> {
	const dir = process.env.OMP_COLLAB_WEB_DIST
		? path.resolve(process.env.OMP_COLLAB_WEB_DIST)
		: isCompiledBinary()
			? await materializeCollabWebFiles(
					path.join(os.tmpdir(), "omp-collab-web"),
					EMBEDDED_COLLAB_WEB_FILES,
					EMBEDDED_COLLAB_WEB_VERSION,
				)
			: path.resolve(import.meta.dir, "../../../collab-web/dist");
	if (!dir) throw new Error("collab-web assets are not embedded; set OMP_COLLAB_WEB_DIST to a built collab-web dist");
	if (!(await Bun.file(path.join(dir, "index.html")).exists())) {
		throw new Error(`collab-web build output not found at ${dir}; run bun --cwd=packages/collab-web run build`);
	}
	return dir;
}
