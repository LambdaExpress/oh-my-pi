import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import * as vm from "node:vm";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { spillUrl, spillUrlIds, TempDir } from "@oh-my-pi/pi-utils";
import { createHelpers } from "../src/eval/js/shared/helpers";
import { JAVASCRIPT_PRELUDE_SOURCE } from "../src/eval/js/shared/prelude";
import { callSessionTool } from "../src/eval/js/tool-bridge";

function resultText(result: AgentToolResult): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

describe("forked session artifact namespace", () => {
	it("round-trips a URL spill after the child allocator initialized before inherited artifacts were copied", async () => {
		using temp = TempDir.createSync("@omp-artifacts-fork-");
		const manager = SessionManager.create(temp.path(), temp.join("sessions"));
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
			"eval.py": false,
		});
		const authStorage = await AuthStorage.create(temp.join("auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		const coordinates = Array.from({ length: 940 }, (_, index) => [120 + index / 1000, 36 + index / 2000]);
		const route = { code: "Ok", routes: [{ geometry: { type: "LineString", coordinates } }] };
		const routeJson = [
			'{\n  "code": "Ok",\n  "routes": [{\n    "geometry": {\n      "type": "LineString",\n      "coordinates": [',
			coordinates.map(coordinate => `        ${JSON.stringify(coordinate)}`).join(",\n"),
			"      ]\n    }\n  }]\n}",
		].join("\n");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(routeJson, { headers: { "Content-Type": "application/json" } }),
		});
		try {
			const { session } = await createAgentSession({
				cwd: temp.path(),
				agentDir: temp.path(),
				sessionManager: manager,
				authStorage,
				model: getBundledModel("openai", "gpt-4o-mini"),
				settings,
				restrictToolNames: true,
				toolNames: ["read"],
				disableExtensionDiscovery: true,
				preloadedCustomToolPaths: [],
				skipPythonPreflight: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				workspaceTree: {
					rootPath: temp.path(),
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const readTool = session.getToolByName("read");
				if (!readTool) throw new Error("Expected SDK read tool");
				// Allocations reserve real empty files. Keep those ids below every inherited payload.
				const parentReservations = await Promise.all(
					Array.from({ length: 5 }, () => manager.allocateArtifactPath()),
				);
				const inheritedArtifacts = new Map<string, string>();
				for (let index = 0; index < 5; index++) {
					const content = `parent-${index}`;
					const id = await manager.saveArtifact(content);
					if (!id) throw new Error("Expected persisted parent artifact");
					inheritedArtifacts.set(id, content);
				}
				const template = '<!DOCTYPE html>\n<html lang="zh-CN">\n<title>Parent template</title>\n</html>\n';
				const templateId = await manager.saveArtifact(template);
				if (!templateId) throw new Error("Expected persisted template artifact");
				inheritedArtifacts.set(templateId, template);
				manager.appendMessage({ role: "user", content: `Inspect ${spillUrl(templateId)}`, timestamp: 1 });
				await manager.ensureOnDisk();
				const parentFile = manager.getSessionFile()!;
				const parentHistory = await Bun.file(parentFile).text();
				const parentArtifacts = manager.getArtifactManager()!;

				const fork = await manager.fork();
				if (!fork) throw new Error("Expected persisted fork");
				// Initialize the child allocator with real reservations before copying inherited payloads.
				const childArtifacts = manager.getArtifactManager()!;
				const childReservations = await Promise.all(
					Array.from({ length: 5 }, () => manager.allocateArtifactPath()),
				);
				expect(childReservations.map(reservation => reservation.id).sort()).toEqual(
					parentReservations.map(reservation => reservation.id).sort(),
				);
				await copySessionArtifacts(fork.oldSessionFile, fork.newSessionFile);

				// This tool was built before the fork. Its SDK allocation callback must
				// use the active child's namespace, including the inherited high-water mark.
				const initial = await readTool.execute("route-spill", { path: `${server.url.origin}/route:raw` });
				const [spillId] = spillUrlIds(resultText(initial));
				if (spillId === undefined) throw new Error("Expected URL read to spill to an artifact");
				const artifactId = String(spillId);
				expect(Number(artifactId)).toBeGreaterThan(Number(templateId));
				const artifactPath = await manager.getArtifactPath(artifactId);
				if (!artifactPath) throw new Error("Expected spilled artifact file");
				expect(path.dirname(artifactPath)).toBe(childArtifacts.dir);
				expect(await Bun.file(artifactPath).text()).toBe(routeJson);
				const selector = `${spillUrl(artifactId)}:raw:1-3000`;
				const direct = resultText(await readTool.execute("recover-route", { path: selector }));
				expect(direct).toBe(routeJson);
				expect(JSON.parse(direct)).toEqual(route);

				const bridgeSession: ToolSession = {
					cwd: temp.path(),
					hasUI: false,
					getSessionFile: () => manager.getSessionFile() ?? null,
					getSessionSpawns: () => "*",
					getArtifactsDir: () => manager.getArtifactsDir(),
					getToolContext: (): AgentToolContext => ({
						sessionManager: manager,
						modelRegistry: session.modelRegistry,
						model: session.model,
						isIdle: () => !session.isRunActive,
						hasQueuedMessages: () => session.queuedMessageCount > 0,
						abort: () => void session.abort(),
						settings,
					}),
					getToolByName: name => session.getToolByName(name),
					sessionManager: manager,
					settings,
				};
				const sandbox = vm.createContext({
					__omp_helpers__: createHelpers({
						cwd: () => temp.path(),
						env: new Map(),
						localRoots: () => ({}),
						writeText: async (filePath, text) => {
							await Bun.write(filePath, text);
						},
						emitStatus: () => {},
					}),
					__omp_call_tool__: (name: string, args: unknown) =>
						callSessionTool(name, args, { session: bridgeSession }),
				});
				vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);
				expect(await vm.runInContext(`read(${JSON.stringify(selector)})`, sandbox)).toBe(direct);

				const contents = Array.from({ length: 16 }, (_, index) => `child-output-${index}`);
				const ids = await Promise.all(contents.map(content => manager.saveArtifact(content)));
				expect(new Set(ids).size).toBe(contents.length);
				for (const [index, id] of ids.entries()) {
					expect(Number(id)).toBeGreaterThan(Number(artifactId));
					expect(await Bun.file((await manager.getArtifactPath(id!))!).text()).toBe(contents[index]);
				}

				expect(
					resultText(await readTool.execute("inherited-template", { path: `${spillUrl(templateId)}:raw:1-25` })),
				).toBe(template);
				for (const [id, expected] of inheritedArtifacts) {
					expect(await Bun.file((await parentArtifacts.getPath(id))!).text()).toBe(expected);
					expect(await Bun.file((await childArtifacts.getPath(id))!).text()).toBe(expected);
				}
				for (const reservation of childReservations) {
					expect(await Bun.file(reservation.path!).text()).toBe("");
				}
				expect(await Bun.file(parentFile).text()).toBe(parentHistory);
			} finally {
				await session.dispose();
			}
		} finally {
			server.stop(true);
			authStorage.close();
			await manager.close();
		}
	}, 30_000);
});
