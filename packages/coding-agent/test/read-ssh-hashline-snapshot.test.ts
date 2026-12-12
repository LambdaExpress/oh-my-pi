import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { SSHHost } from "@oh-my-pi/pi-coding-agent/capability/ssh";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { removeRemoteMirror } from "@oh-my-pi/pi-coding-agent/edit/remote-mirror";
import {
	InternalUrlRouter,
	parseInternalUrl,
	type RemoteEditLocation,
	SshProtocolHandler,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { posixCksum } from "@oh-my-pi/pi-coding-agent/internal-urls/remote-edit";
import type { SSHConnectionTarget } from "@oh-my-pi/pi-coding-agent/ssh/connection-manager";
import * as fileTransfer from "@oh-my-pi/pi-coding-agent/ssh/file-transfer";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const HASHLINE_HEADER = /^\[(ssh:\/\/icaro\/tmp\/app\.ts)#([0-9A-F]{4})\]/m;
const mirrors = new Map<string, RemoteEditLocation>();

function createSession(sshHosts: readonly SSHHost[] = []): ToolSession {
	const settings = Settings.isolated();
	settings.set("read.summarize.enabled", false);
	return {
		cwd: os.tmpdir(),
		hasEditTool: true,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
		getSessionSshHosts: async () => sshHosts,
	};
}

function installHandler(): SshProtocolHandler {
	const handler = new SshProtocolHandler();
	const locate = handler.edit.locate;
	vi.spyOn(handler.edit, "locate").mockImplementation(async (url, context, options) => {
		const location = await locate(url, context, options);
		if (location) mirrors.set(`${location.target}\n${location.path}`, location);
		return location;
	});
	InternalUrlRouter.instance().register(handler);
	return handler;
}

function textOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(content => content.type === "text")
		.map(content => content.text ?? "")
		.join("\n");
}

describe("read ssh:// hashline snapshots", () => {
	let settingsState: SettingsTestState | undefined;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		await Settings.init({ inMemory: true });
		InternalUrlRouter.resetForTests();
	});

	afterEach(async () => {
		for (const location of mirrors.values()) await removeRemoteMirror(location);
		mirrors.clear();
		InternalUrlRouter.resetForTests();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
	});

	it("records the canonical remote snapshot and recovers a stale hashline anchor", async () => {
		installHandler();
		let remoteText = "one\ntwo\nthree\n";
		const assertFile = (target: SSHConnectionTarget, remotePath: string, signal?: AbortSignal) => {
			signal?.throwIfAborted();
			if (target.name !== "icaro" || target.host !== "icaro" || remotePath !== "/tmp/app.ts") {
				throw new Error("Unexpected SSH snapshot destination");
			}
		};
		const readSnapshot = async (
			target: SSHConnectionTarget,
			remotePath: string,
			options: fileTransfer.RemoteFileReadOptions,
		) => {
			assertFile(target, remotePath, options.signal);
			const bytes = new TextEncoder().encode(remoteText);
			return { bytes: bytes.subarray(0, options.maxBytes), truncated: bytes.length > options.maxBytes };
		};
		vi.spyOn(fileTransfer, "statRemotePath").mockImplementation(async (target, remotePath, options) => {
			assertFile(target, remotePath, options?.signal);
			return "file";
		});
		vi.spyOn(fileTransfer, "readRemoteFile").mockImplementation(readSnapshot);
		vi.spyOn(fileTransfer, "readRemoteFileForEdit").mockImplementation(readSnapshot);
		vi.spyOn(fileTransfer, "writeRemoteFile").mockRejectedValue(new Error("Unexpected write without a checksum"));
		vi.spyOn(fileTransfer, "updateRemoteFileIfUnchanged").mockImplementation(
			async (target, remotePath, bytes, checksum, options) => {
				assertFile(target, remotePath, options.signal);
				if (posixCksum(new TextEncoder().encode(remoteText)) !== checksum) {
					throw new fileTransfer.RemoteFileChangedError(remotePath);
				}
				remoteText = new TextDecoder().decode(bytes);
			},
		);
		const session = createSession();
		const readResult = await new ReadTool(session).execute("read", { path: "ssh://icaro/tmp/app.ts:1-2" });
		const output = textOutput(readResult);
		const header = HASHLINE_HEADER.exec(output);
		const tag = header?.[2];

		expect(header?.[1]).toBe("ssh://icaro/tmp/app.ts");
		expect(tag).toBeDefined();
		expect(readResult.details?.resolvedPath).toBeUndefined();
		expect(readResult.details?.meta?.source).toEqual({ type: "internal", value: "ssh://icaro/tmp/app.ts" });

		remoteText = `inserted\n${remoteText}`;
		const editResult = await new EditTool(session, "hashline").execute("edit", {
			input: `[ssh://icaro/tmp/app.ts#${tag}]\nPUT 2.=2:\n+TWO`,
		});

		expect(editResult.isError).not.toBe(true);
		expect(remoteText).toBe("inserted\none\nTWO\nthree\n");
	});

	it("uses the session host snapshot while keeping credentials out of canonical keys and output", async () => {
		const handler = installHandler();
		const password = "hashline-session-password-sentinel";
		const host: SSHHost = {
			name: "ephemeral",
			connectionId: "session-revision",
			host: "192.0.2.60",
			username: "deploy",
			password,
			_source: {
				provider: "ssh-session",
				providerName: "Session SSH",
				level: "user",
				path: "session://session-1/revision-1",
			},
		};
		const assertFile = (target: SSHConnectionTarget, remotePath: string, signal?: AbortSignal) => {
			signal?.throwIfAborted();
			if (
				target.host !== host.host ||
				target.username !== host.username ||
				target.password !== password ||
				target.connectionId !== host.connectionId ||
				remotePath !== "/tmp/app.ts"
			) {
				throw new Error("Remote authentication rejected");
			}
		};
		vi.spyOn(fileTransfer, "statRemotePath").mockImplementation(async (target, remotePath, options) => {
			assertFile(target, remotePath, options?.signal);
			return "file";
		});
		vi.spyOn(fileTransfer, "readRemoteFile").mockImplementation(async (target, remotePath, options) => {
			assertFile(target, remotePath, options.signal);
			return {
				bytes: new TextEncoder().encode("export const value = 1;\n"),
				truncated: false,
			};
		});
		const session = createSession([host]);
		const result = await new ReadTool(session).execute("call", { path: "ssh://ephemeral/tmp/app.ts" });
		const output = textOutput(result);
		const location = await handler.edit.locate(parseInternalUrl("ssh://ephemeral/tmp/app.ts"), { session });
		if (!location) throw new Error("Missing canonical SSH edit location");

		expect(result.isError).not.toBe(true);
		expect(output).toContain("export const value = 1;");
		expect(output).toContain("[ssh://ephemeral/tmp/app.ts#");
		expect(output).not.toContain(password);
		expect(location.url).toBe("ssh://ephemeral/tmp/app.ts");
		expect(JSON.stringify(location)).not.toContain(password);
		expect(JSON.stringify(result)).not.toContain(password);
	});
});
