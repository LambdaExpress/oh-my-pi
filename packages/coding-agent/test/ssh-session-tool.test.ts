import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { loadCapability, reset as resetCapabilities } from "@oh-my-pi/pi-coding-agent/capability";
import { type SSHHost, sshCapability } from "@oh-my-pi/pi-coding-agent/capability/ssh";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SessionSshConfig, SessionSshConfigMutation } from "@oh-my-pi/pi-coding-agent/session/session-ssh-config";
import { addSSHHost, updateSSHHost } from "@oh-my-pi/pi-coding-agent/ssh/config-writer";
import { loadEffectiveSshHosts } from "@oh-my-pi/pi-coding-agent/ssh/host-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	type SshSessionParams,
	type SshSessionToolDetails,
	SshSessionTool,
} from "@oh-my-pi/pi-coding-agent/tools/ssh-session";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { getSSHConfigPath, TempDir } from "@oh-my-pi/pi-utils";
import { printRows } from "../src/ui/print-rows";
import { ToolBlock, type ToolCall } from "../src/ui/transcript/tool-block";
import { toolCall, toolCallText } from "./helpers/tool-text";

const SENTINEL = "session-ssh-password-sentinel";
const originalTheme = currentTheme();
const commandCwds = new Set<string>();
const calls = new Set<ToolCall>();

interface Harness {
	configs: Map<string, SessionSshConfig>;
	mutations: SessionSshConfigMutation[];
	session: ToolSession;
	tool: SshSessionTool;
}

function createHarness(cwd: string): Harness {
	const configs = new Map<string, SessionSshConfig>();
	const mutations: SessionSshConfigMutation[] = [];
	let revision = 0;
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "compaction.enabled": false }),
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		timedPromotion: false,
		getSessionSshConfigs: () => configs,
		mutateSessionSshConfig: async mutation => {
			mutations.push(structuredClone(mutation));
			if (mutation.operation === "delete") {
				configs.delete(mutation.name);
				return;
			}
			configs.set(mutation.name, {
				config: structuredClone(mutation.config),
				revisionEntryId: `revision-${++revision}`,
			});
		},
	};
	return { configs, mutations, session, tool: new SshSessionTool(session) };
}

async function execute(harness: Harness, params: SshSessionParams) {
	return harness.tool.execute(crypto.randomUUID(), params);
}

function createCommandHost(harness: Harness): BashTool {
	const { session, tool } = harness;
	session.toolCommands = {
		tools: new Map([[tool.name, tool]]),
		mountedNames: new Set([tool.name]),
		builtInNames: new Set([tool.name]),
		isActive: () => false,
	};
	session.isToolActive = name => name === "bash";
	commandCwds.add(session.cwd);
	return new BashTool(session);
}

async function executeCommand(host: BashTool, params: SshSessionParams) {
	const result = await host.execute(crypto.randomUUID(), {
		command: `ssh_session --json ${quotePosixArgument(JSON.stringify(params))}`,
		timeout: 0,
	});
	expect(result.isError).not.toBe(true);
	const dispatch = result.details?.toolCommands?.find(dispatch => dispatch.tool === "ssh_session");
	expect(dispatch?.exitCode).toBe(0);
	return {
		content: result.content,
		details: dispatch?.inner as SshSessionToolDetails | undefined,
	};
}

beforeAll(() => initTheme());
afterAll(() => setCurrentTheme(originalTheme));

afterEach(() => {
	for (const call of calls) call.dispose();
	calls.clear();
	for (const cwd of commandCwds) releaseShellSessions(cwd);
	commandCwds.clear();
	resetCapabilities();
});

describe("ssh_session tool", () => {
	it("treats nullable create fields as omitted through the mounted command", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-device-null-create-");
		try {
			const harness = createHarness(tempDir.path());
			const writer = createCommandHost(harness);
			const empty = await executeCommand(writer, {
				op: "create",
				name: "empty",
				host: "203.0.113.10",
				username: null,
				key_path: null,
				password: null,
				description: null,
				port: null,
				compat: null,
				proxy_jump: null,
			});
			expect(harness.configs.get("empty")?.config).toEqual({ host: "203.0.113.10" });
			expect(empty.details?.host).toEqual({ name: "empty", host: "203.0.113.10", hasPassword: false });
			expect(empty.details?.changedFields).toEqual(["host"]);

			const created = await executeCommand(writer, {
				op: "create",
				name: "direct",
				host: "203.0.113.11",
				username: "deploy",
				key_path: "C:/keys/direct",
				port: 22,
				compat: false,
				proxy_jump: null,
				description: "direct connection",
			});
			expect(harness.configs.get("direct")?.config).toEqual({
				host: "203.0.113.11",
				username: "deploy",
				keyPath: "C:/keys/direct",
				port: 22,
				compat: false,
				description: "direct connection",
			});
			expect(created.details?.changedFields).not.toContain("proxy_jump");

			await executeCommand(writer, { op: "update", name: "direct", proxy_jump: "relay.example" });
			await executeCommand(writer, { op: "update", name: "direct", port: null, proxy_jump: null });
			expect(harness.configs.get("direct")?.config).toEqual({
				host: "203.0.113.11",
				username: "deploy",
				keyPath: "C:/keys/direct",
				compat: false,
				description: "direct connection",
			});
		} finally {
			tempDir.removeSync();
		}
	});

	it("clears a command-stored password while setting a key and preserves omitted fields", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-device-password-");
		try {
			const harness = createHarness(tempDir.path());
			const writer = createCommandHost(harness);
			await executeCommand(writer, {
				op: "create",
				name: "prod",
				host: "203.0.113.10",
				username: "deploy",
				port: 2222,
				description: "production",
			});
			const passwordSet = await executeCommand(writer, { op: "update", name: "prod", password: SENTINEL });
			expect(passwordSet.details?.host?.hasPassword).toBe(true);
			expect(JSON.stringify(passwordSet)).not.toContain(SENTINEL);

			await executeCommand(writer, { op: "update", name: "prod", username: "ops" });
			const keyOnly = await executeCommand(writer, { op: "update", name: "prod", key_path: "C:/keys/previous" });
			expect(keyOnly.details?.host?.hasPassword).toBe(true);
			expect(harness.configs.get("prod")?.config).toEqual({
				host: "203.0.113.10",
				username: "ops",
				port: 2222,
				description: "production",
				password: SENTINEL,
				keyPath: "C:/keys/previous",
			});

			const cleared = await executeCommand(writer, {
				op: "update",
				name: "prod",
				password: null,
				key_path: "C:/keys/prod",
			});
			expect(harness.configs.get("prod")?.config).toEqual({
				host: "203.0.113.10",
				username: "ops",
				port: 2222,
				description: "production",
				keyPath: "C:/keys/prod",
			});
			const clearedHost = cleared.details?.host;
			expect(clearedHost).toBeDefined();
			if (!clearedHost) throw new Error("Expected cleared SSH host metadata");
			expect(clearedHost).toEqual({
				name: "prod",
				host: "203.0.113.10",
				username: "ops",
				port: 2222,
				description: "production",
				keyPath: "C:/keys/prod",
				hasPassword: false,
			});
			expect(cleared.details?.changedFields).toEqual(["key_path", "password"]);

			const listed = await executeCommand(writer, { op: "list" });
			expect(listed.details?.hosts).toEqual([clearedHost]);
			expect(JSON.stringify(listed)).not.toContain(SENTINEL);
		} finally {
			tempDir.removeSync();
		}
	});

	it("clears every declared nullable SSH field through the mounted command", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-device-clear-");
		try {
			const harness = createHarness(tempDir.path());
			const writer = createCommandHost(harness);
			await executeCommand(writer, {
				op: "create",
				name: "prod",
				host: "203.0.113.10",
				username: "deploy",
				port: 2222,
				key_path: "C:/keys/prod",
				description: "production",
				compat: true,
				proxy_jump: "relay.example",
			});
			const cleared = await executeCommand(writer, {
				op: "update",
				name: "prod",
				username: null,
				key_path: null,
				password: null,
				description: null,
				port: null,
				compat: null,
				proxy_jump: null,
			});
			expect(harness.configs.get("prod")?.config).toEqual({ host: "203.0.113.10" });
			expect(cleared.details?.host).toEqual({ name: "prod", host: "203.0.113.10", hasPassword: false });
			const listed = await executeCommand(writer, { op: "list" });
			expect(listed.details?.hosts).toEqual([{ name: "prod", host: "203.0.113.10", hasPassword: false }]);
		} finally {
			tempDir.removeSync();
		}
	});

	it("creates, lists, updates, clears, and deletes session-only aliases", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-tool-");
		try {
			const harness = createHarness(tempDir.path());
			const created = await execute(harness, {
				op: "create",
				name: "prod",
				host: "203.0.113.10",
				username: "deploy",
				port: 2222,
				key_path: "C:/keys/prod",
				description: "production",
				compat: false,
				proxy_jump: "  bastion@jump.example:2200,backup.example  ",
			});
			expect(created.details?.host).toEqual({
				name: "prod",
				host: "203.0.113.10",
				username: "deploy",
				port: 2222,
				keyPath: "C:/keys/prod",
				description: "production",
				compat: false,
				proxyJump: "bastion@jump.example:2200,backup.example",
				hasPassword: false,
			});
			expect(created.details?.changedFields).toContain("proxy_jump");
			const createdText = created.content[0]?.type === "text" ? created.content[0].text : "";
			expect(createdText).toContain("via bastion@jump.example:2200,backup.example");
			expect(JSON.stringify(created)).not.toContain(SENTINEL);
			expect(harness.mutations[0]).toEqual({
				operation: "upsert",
				name: "prod",
				config: {
					host: "203.0.113.10",
					username: "deploy",
					port: 2222,
					keyPath: "C:/keys/prod",
					description: "production",
					compat: false,
					proxyJump: "bastion@jump.example:2200,backup.example",
				},
			});

			const listed = await execute(harness, { op: "list" });
			expect(listed.details?.hosts?.map(host => host.name)).toEqual(["prod"]);
			expect(listed.details?.hosts?.[0]?.proxyJump).toBe("bastion@jump.example:2200,backup.example");
			const listedText = listed.content[0]?.type === "text" ? listed.content[0].text : "";
			expect(listedText).toContain("via bastion@jump.example:2200,backup.example");
			expect(JSON.stringify(listed)).not.toContain(SENTINEL);

			const updated = await execute(harness, {
				op: "update",
				name: "prod",
				host: "203.0.113.11",
				port: null,
				proxy_jump: " relay.example ",
			});
			expect(updated.details?.changedFields).toContain("proxy_jump");
			const updatedText = updated.content[0]?.type === "text" ? updated.content[0].text : "";
			expect(updatedText).toContain("via relay.example");
			expect(harness.configs.get("prod")?.config).toMatchObject({
				host: "203.0.113.11",
				username: "deploy",
				proxyJump: "relay.example",
			});
			expect(harness.configs.get("prod")?.config.port).toBeUndefined();

			const cleared = await execute(harness, {
				op: "update",
				name: "prod",
				key_path: null,
				proxy_jump: null,
			});
			expect(cleared.details?.changedFields).toContain("proxy_jump");
			expect(harness.configs.get("prod")?.config.password).toBeUndefined();
			expect(harness.configs.get("prod")?.config.keyPath).toBeUndefined();
			expect(harness.configs.get("prod")?.config.proxyJump).toBeUndefined();

			await execute(harness, { op: "delete", name: "prod" });
			expect(harness.configs.has("prod")).toBe(false);
			expect(harness.mutations.at(-1)).toEqual({ operation: "delete", name: "prod" });
		} finally {
			tempDir.removeSync();
		}
	});

	it("normalizes persistent ProxyJump values and rejects unsafe configs before writing", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-persistent-proxy-jump-");
		try {
			const configPath = getSSHConfigPath("project", tempDir.path());
			await addSSHHost(configPath, "persistent", {
				host: "persistent.example",
				proxyJump: "  user@bastion.example:2200,next.example  ",
			});
			let rawConfig = await Bun.file(configPath).text();
			expect(rawConfig).toContain('"proxyJump": "user@bastion.example:2200,next.example"');

			await updateSSHHost(configPath, "persistent", {
				host: "persistent.example",
				proxyJump: "  relay.example  ",
			});
			rawConfig = await Bun.file(configPath).text();
			expect(rawConfig).toContain('"proxyJump": "relay.example"');

			const validConfig = rawConfig;
			await expect(
				addSSHHost(configPath, "dangerous", {
					host: "dangerous.example",
					proxyJump: "relay.example -oProxyCommand=calc",
				}),
			).rejects.toThrow(/Invalid SSH ProxyJump specification/);
			expect(await Bun.file(configPath).text()).toBe(validConfig);

			await expect(
				updateSSHHost(configPath, "persistent", {
					host: "persistent.example",
					password: SENTINEL,
					proxyJump: "relay.example",
				}),
			).rejects.toThrow(/cannot be used with password authentication/);
			expect(await Bun.file(configPath).text()).toBe(validConfig);
		} finally {
			tempDir.removeSync();
		}
	});

	it("skips unsafe persistent ProxyJump aliases with safe warnings", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-discovery-proxy-jump-");
		try {
			const cwd = tempDir.path();
			const configPath = getSSHConfigPath("project", cwd);
			await addSSHHost(configPath, "bootstrap", { host: "bootstrap.example" });
			const dangerousSpec = "relay.example -oProxyCommand=calc";
			await Bun.write(
				configPath,
				JSON.stringify({
					hosts: {
						valid: {
							host: "valid.example",
							proxyJump: "  user@bastion.example:2200,next.example  ",
						},
						"wrong-type": { host: "wrong-type.example", proxyJump: 42 },
						dangerous: { host: "dangerous.example", proxyJump: dangerousSpec },
						"password-combo": {
							host: "password-combo.example",
							password: SENTINEL,
							proxyJump: "relay.example",
						},
					},
				}),
			);
			resetCapabilities();

			const discovered = await loadCapability<SSHHost>(sshCapability.id, {
				cwd,
				providers: ["ssh-json"],
			});
			expect(discovered.items.find(host => host.name === "valid")).toMatchObject({
				host: "valid.example",
				proxyJump: "user@bastion.example:2200,next.example",
			});
			for (const name of ["wrong-type", "dangerous", "password-combo"]) {
				expect(discovered.items.some(host => host.name === name)).toBe(false);
			}
			const warnings = discovered.warnings.join("\n");
			expect(warnings).toContain("wrong-type");
			expect(warnings).toContain("dangerous");
			expect(warnings).toContain("password-combo");
			expect(warnings).not.toContain(dangerousSpec);
			expect(warnings).not.toContain(SENTINEL);
		} finally {
			tempDir.removeSync();
		}
	});

	it("shadows a persistent alias and reveals it after delete without changing its file", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-fallback-");
		try {
			const cwd = tempDir.path();
			const configPath = getSSHConfigPath("project", cwd);
			await addSSHHost(configPath, "shared", {
				host: "persistent.example",
				username: "disk",
				proxyJump: "persistent-bastion.example",
			});
			const originalConfig = await Bun.file(configPath).text();
			const harness = createHarness(cwd);

			await execute(harness, {
				op: "create",
				name: "shared",
				host: "session.example",
				username: "branch",
				password: SENTINEL,
			});
			let effective = await loadEffectiveSshHosts(cwd, { sessionId: "session-1", hosts: harness.configs });
			expect(effective.find(host => host.name === "shared")).toMatchObject({
				host: "session.example",
				username: "branch",
				password: SENTINEL,
			});

			await execute(harness, { op: "delete", name: "shared" });
			resetCapabilities();
			effective = await loadEffectiveSshHosts(cwd, { sessionId: "session-1", hosts: harness.configs });
			expect(effective.find(host => host.name === "shared")).toMatchObject({
				host: "persistent.example",
				username: "disk",
				proxyJump: "persistent-bastion.example",
			});
			expect(await Bun.file(configPath).text()).toBe(originalConfig);
		} finally {
			tempDir.removeSync();
		}
	});

	it("rejects invalid operations without exposing password arguments", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-validation-");
		try {
			const harness = createHarness(tempDir.path());
			const invalidCreates: SshSessionParams[] = [
				{ op: "create", name: "bad/name", host: "example.com" },
				{ op: "create", name: "empty-host", host: " " },
				{ op: "create", name: "bad-port", host: "example.com", port: 0 },
				{ op: "create", name: "fractional-port", host: "example.com", port: 22.5 },
				{ op: "create", name: "empty-password", host: "example.com", password: " " },
				{ op: "create", name: "empty-key", host: "example.com", key_path: " " },
				{ op: "create", name: "empty-proxy-jump", host: "example.com", proxy_jump: " " },
				{
					op: "create",
					name: "dangerous-proxy-jump",
					host: "example.com",
					proxy_jump: "relay.example -oProxyCommand=calc",
				},
				{
					op: "create",
					name: "password-proxy-jump",
					host: "example.com",
					password: SENTINEL,
					proxy_jump: "relay.example",
				},
			];
			for (const params of invalidCreates) await expect(execute(harness, params)).rejects.toThrow();
			await expect(execute(harness, { op: "update", name: "persistent-only", password: SENTINEL })).rejects.toThrow(
				/not found/,
			);
			await expect(execute(harness, { op: "delete", name: "persistent-only" })).rejects.toThrow(/not found/);
			await expect(execute(harness, { op: "update", name: "missing" })).rejects.toThrow(/at least one|not found/);
		} finally {
			tempDir.removeSync();
		}
	});

	it("validates ProxyJump compatibility against the final merged session config", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-proxy-jump-compat-");
		try {
			const harness = createHarness(tempDir.path());
			await execute(harness, {
				op: "create",
				name: "switchable",
				host: "example.com",
				password: SENTINEL,
			});
			await expect(
				execute(harness, {
					op: "update",
					name: "switchable",
					proxy_jump: "relay.example",
				}),
			).rejects.toThrow(/cannot be used with password authentication/);

			await execute(harness, {
				op: "update",
				name: "switchable",
				password: null,
				proxy_jump: "  relay.example  ",
			});
			expect(harness.configs.get("switchable")?.config).toMatchObject({
				host: "example.com",
				proxyJump: "relay.example",
			});
			expect(harness.configs.get("switchable")?.config.password).toBeUndefined();

			await expect(
				execute(harness, {
					op: "update",
					name: "switchable",
					password: SENTINEL,
				}),
			).rejects.toThrow(/cannot be used with password authentication/);

			await execute(harness, {
				op: "update",
				name: "switchable",
				password: SENTINEL,
				proxy_jump: null,
			});
			expect(harness.configs.get("switchable")?.config).toMatchObject({
				host: "example.com",
				password: SENTINEL,
			});
			expect(harness.configs.get("switchable")?.config.proxyJump).toBeUndefined();
		} finally {
			tempDir.removeSync();
		}
	});

	it("merges pending and completed create presentations into one password-free card", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-render-");
		try {
			const harness = createHarness(tempDir.path());
			const args = {
				op: "create",
				name: "temporary",
				host: "connect.example.com",
				username: "root",
				port: 24314,
				password: SENTINEL,
			} satisfies SshSessionParams;
			const call = toolCall({ name: "ssh_session", args });
			calls.add(call);
			const pendingRows = printRows(() => ToolBlock({ call }), 300).filter(
				row => Bun.stripANSI(row).trim().length > 0,
			);
			const endpoint = `${args.username}@${args.host}:${args.port}`;
			const pending = Bun.stripANSI(pendingRows.join("\n"));
			expect(pendingRows.filter(row => row.includes(harness.tool.label))).toHaveLength(1);
			expect(pending.split(endpoint)).toHaveLength(2);
			expect(pending).not.toContain(SENTINEL);
			call.updateResult(await execute(harness, args), false);
			const completedRows = printRows(() => ToolBlock({ call }), 300).filter(
				row => Bun.stripANSI(row).trim().length > 0,
			);
			const rendered = Bun.stripANSI(completedRows.join("\n"));

			expect(completedRows.filter(row => row.includes(harness.tool.label))).toHaveLength(1);
			expect(completedRows).not.toEqual(pendingRows);
			expect(rendered).toContain(args.name);
			expect(rendered.split(endpoint)).toHaveLength(2);
			expect(rendered).not.toContain(SENTINEL);
		} finally {
			tempDir.removeSync();
		}
	});

	it("keeps approval, rendering, results, and errors free of password text", async () => {
		const tempDir = TempDir.createSync("@pi-ssh-session-secret-");
		try {
			const harness = createHarness(tempDir.path());
			const args: SshSessionParams = {
				op: "create",
				name: "secret",
				host: "example.com",
				password: SENTINEL,
			};
			const approvalDetails = JSON.stringify(harness.tool.formatApprovalDetails?.(args));
			expect(approvalDetails).not.toContain(SENTINEL);
			const call = toolCall({ name: "ssh_session", args });
			calls.add(call);
			const renderedCall = toolCallText(call, 100);
			expect(renderedCall).not.toContain(SENTINEL);
			const result = await execute(harness, args);
			call.updateResult(result, false);
			const renderedResult = toolCallText(call, 100);
			expect(renderedResult).not.toContain(SENTINEL);
			expect(JSON.stringify(result)).not.toContain(SENTINEL);
			let errorText = "";
			try {
				await execute(harness, args);
			} catch (error) {
				errorText = error instanceof Error ? error.message : String(error);
			}
			expect(errorText).not.toContain(SENTINEL);
			const errorCall = toolCall({
				name: "ssh_session",
				args,
				result: { content: [{ type: "text", text: errorText }], isError: true },
			});
			calls.add(errorCall);
			expect(toolCallText(errorCall, 100)).not.toContain(SENTINEL);

			const proxyArgs: SshSessionParams = {
				op: "create",
				name: "jump",
				host: "example.com",
				proxy_jump: "bastion@jump.example:2200,backup.example",
			};
			expect(JSON.stringify(harness.tool.formatApprovalDetails?.(proxyArgs))).toContain(
				"bastion@jump.example:2200,backup.example",
			);
			const proxyCall = toolCall({ name: "ssh_session", args: proxyArgs });
			calls.add(proxyCall);
			expect(toolCallText(proxyCall, 100)).toContain(`${proxyArgs.name}: ${proxyArgs.host}`);
			const proxyResult = await execute(harness, proxyArgs);
			expect(proxyResult.details?.host?.proxyJump).toBe(proxyArgs.proxy_jump ?? undefined);
			proxyCall.updateResult(proxyResult, false);
			expect(toolCallText(proxyCall, 100)).toContain(`${proxyArgs.name}: ${proxyArgs.host}`);
		} finally {
			tempDir.removeSync();
		}
	});
});
