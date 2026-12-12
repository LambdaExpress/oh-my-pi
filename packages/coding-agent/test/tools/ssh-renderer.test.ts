import * as os from "node:os";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SSHHost } from "@oh-my-pi/pi-coding-agent/ssh/host-registry";
import { streamTailUpdates, TailBuffer } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import * as connectionManager from "@oh-my-pi/pi-coding-agent/ssh/connection-manager";
import * as sshExecutor from "@oh-my-pi/pi-coding-agent/ssh/ssh-executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type SSHToolDetails, SshTool } from "@oh-my-pi/pi-coding-agent/tools/ssh";
import { formatSshHostEntry } from "@oh-my-pi/pi-coding-agent/tools/ssh-hosts";
import { toolCall, toolCallText } from "../helpers/tool-text";

const host: SSHHost = {
	name: "remote",
	host: "remote.example",
	_source: { provider: "test", providerName: "Test", path: "test://ssh", level: "project" },
};

function createTool(): SshTool {
	const session = {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	} as unknown as ToolSession;
	return new SshTool(session, [host.name], new Map([[host.name, host]]), "Test SSH tool");
}

describe("SSH command highlighting", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("preserves the detected command language through streaming and final details", async () => {
		vi.spyOn(connectionManager, "ensureHostInfo").mockResolvedValue({
			version: 5,
			os: "windows",
			shell: "powershell",
			compatEnabled: false,
		});
		vi.spyOn(sshExecutor, "executeSSH").mockImplementation(async (_target, _command, options) => {
			options?.onChunk?.("complete\n");
			return {
				output: "complete\n",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 9,
				outputLines: 1,
				outputBytes: 9,
			};
		});
		const updates: SSHToolDetails[] = [];

		const result = await createTool().execute(
			"call-1",
			{ host: "remote", command: "Get-Process" },
			undefined,
			update => {
				updates.push(update.details ?? {});
			},
		);

		expect(updates.length).toBeGreaterThanOrEqual(2);
		expect(updates.every(details => details.commandLanguage === "powershell")).toBe(true);
		expect(result.details?.commandLanguage).toBe("powershell");
	});

	it.each(["bash", "zsh", "sh"] as const)("displays cached WSL %s host info", shell => {
		vi.spyOn(connectionManager, "getCachedHostInfoSync").mockReturnValue({
			version: 7,
			os: "wsl",
			shell,
			transferShell: shell,
			compatEnabled: false,
		});

		expect(formatSshHostEntry(host)).toEndWith(`| wsl/${shell}`);
	});

	it("executes WSL cwd commands directly as POSIX shell commands", async () => {
		vi.spyOn(connectionManager, "ensureHostInfo").mockResolvedValue({
			version: 7,
			os: "wsl",
			shell: "bash",
			transferShell: "bash",
			compatEnabled: false,
		});
		const execute = vi.spyOn(sshExecutor, "executeSSH").mockImplementation(async (_target, _command, options) => {
			options?.onChunk?.("/srv/app\n");
			return {
				output: "/srv/app\n",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 9,
				outputLines: 1,
				outputBytes: 9,
			};
		});
		const updates: SSHToolDetails[] = [];

		const result = await createTool().execute(
			"call-wsl",
			{ host: "remote", command: "pwd", cwd: "/srv/app" },
			undefined,
			update => {
				updates.push(update.details ?? {});
			},
		);

		expect(execute).toHaveBeenCalledTimes(1);
		const [, command, options] = execute.mock.calls[0]!;
		expect(command).toBe("cd -- '/srv/app' && pwd");
		expect(command).not.toContain("wsl.exe");
		expect(options?.compatEnabled).toBe(false);
		expect(updates.length).toBeGreaterThanOrEqual(2);
		expect(updates.every(details => details.commandLanguage === "bash")).toBe(true);
		expect(result.details?.commandLanguage).toBe("bash");
	});

	it.each(["bash", "powershell"] as const)(
		"keeps a %s command and its output in a width-bounded node",
		commandLanguage => {
			const command =
				commandLanguage === "powershell" ? "$items = Get-Process | Where-Object {" : "if true; then echo first; fi";
			const call = toolCall({
				name: "ssh",
				args: { host: "remote", command },
				result: { content: [{ type: "text", text: "complete" }], details: { commandLanguage } },
				expanded: true,
			});
			const text = toolCallText(call, 120);
			expect(text).toContain(command);
			expect(text).toContain("complete");
			expect(text.split("\n").every(line => Bun.stringWidth(line) <= 120)).toBe(true);
		},
	);
	it("allows streaming tail updates to retain caller-supplied details", () => {
		const updates: SSHToolDetails[] = [];
		const tail = new TailBuffer(1024);
		const onChunk = streamTailUpdates<SSHToolDetails>(tail, update => updates.push(update.details ?? {}), {
			commandLanguage: "bash",
		});

		onChunk("hello");

		expect(updates).toEqual([{ commandLanguage: "bash" }]);
	});
});
