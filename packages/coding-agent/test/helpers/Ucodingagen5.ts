import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { spillUrl } from "@oh-my-pi/pi-utils";

export function toolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

export function artifactSession(cwd: string, settings: Record<string, unknown> = {}): ToolSession {
	const dir = path.join(cwd, "session");
	const localProtocolOptions = { getArtifactsDir: () => dir };
	let nextId = 0;
	return toolSession(cwd, {
		getSessionFile: () => `${dir}.jsonl`,
		getArtifactsDir: localProtocolOptions.getArtifactsDir,
		localProtocolOptions,
		allocateOutputArtifact: async () => {
			const id = String(nextId++);
			return { id, path: resolveLocalUrlToPath(spillUrl(id), localProtocolOptions) };
		},
		settings: Settings.isolated(settings),
	});
}

export function resultText(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}

export function browserSession(settings: Record<string, unknown> = {}, overrides: Partial<ToolSession> = {}) {
	return toolSession(process.cwd(), {
		settings: Settings.isolated({
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
		...overrides,
	});
}

export function browserHarness(session = browserSession()) {
	const prelude = createBrowserPrelude(session);
	const invoke = (parameters: unknown) => prelude.invoke(parameters, { session, toolCallId: crypto.randomUUID() });
	return {
		invoke,
		tab(name: string) {
			return {
				open: (url: string, viewport?: { width: number; height: number; scale?: number }) =>
					invoke({ action: "open", name, url, ...(viewport && { viewport }) }),
				close: () => invoke({ action: "close", name, kill: true }).catch(() => undefined),
				call: (method: string, ...args: unknown[]) => invoke({ action: "call", name, chain: [{ method, args }] }),
				run: (code: string) => invoke({ action: "run", name, code }),
			};
		},
	};
}

export function browserValue<T = unknown>(result: { details?: unknown }): T {
	if (!result.details || typeof result.details !== "object") {
		throw new Error("Browser result did not include details");
	}
	// Undefined returns omit the value field at the host-result boundary.
	return ("value" in result.details ? result.details.value : undefined) as T;
}

export function htmlUrl(html: string, mime = "text/html"): string {
	return `data:${mime},${encodeURIComponent(html)}`;
}
