import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ToolExample } from "@oh-my-pi/pi-ai";
import { ShellDeadline } from "@oh-my-pi/pi-natives";
import { ShellRunDeadline } from "../exec/shell-deadline";
import { cfgToolsMaxTimeout } from "./settings";
import { prompt } from "@oh-my-pi/pi-utils";
import sshDescriptionBase from "../prompts/tools/ssh.md" with { type: "text" };
import { DEFAULT_MAX_BYTES, streamTailUpdates, TailBuffer } from "./streaming-output";
import type { SSHConnectionTarget, SSHHostInfo } from "../ssh/connection-manager";
import { ensureHostInfo, getCachedHostInfoSync } from "../ssh/connection-manager";
import { executeSSH } from "../ssh/ssh-executor";
import type { ToolSession } from ".";
import { truncateForPrompt } from "./approval";
import type { OutputMeta } from "./output-meta-format";
import { formatSshHostsDescription, getOpenSshConfigFingerprint, loadSshHosts } from "./ssh-hosts";
import { ToolAbortError } from "./tool-errors";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

const sshSchema = type({
	host: type("string").describe("available SSH or local WSL target name"),
	command: type("string").describe("remote command"),
	"cwd?": type("string").describe("absolute remote working directory; omit unless required"),
	"timeout?": type("number").describe("timeout in seconds; defaults to 60"),
});

type SshToolParams = typeof sshSchema.infer;

export type SshCommandLanguage = "bash" | "powershell";
export interface SSHToolDetails {
	exitCode?: number;
	timeoutSeconds?: number;
	wallTimeMs?: number;
	timedOut?: boolean;
	meta?: OutputMeta;
	commandLanguage?: SshCommandLanguage;
}

function quoteRemotePath(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function quotePowerShellPath(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function quoteCmdPath(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

function getSshCommandLanguage(info: SSHHostInfo): SshCommandLanguage | undefined {
	if (info.compatEnabled) return "bash";
	if (info.shell === "powershell") return "powershell";
	if (info.shell === "bash" || info.shell === "zsh" || info.shell === "sh") return "bash";
	return undefined;
}

function assertValidSshCwd(cwd: string | undefined): void {
	if (!cwd) return;
	if (cwd === "~" || cwd.startsWith("~/")) {
		throw new ToolError("SSH cwd must be an absolute remote path; omit cwd instead of using ~.");
	}
}

function buildRemoteCommand(command: string, cwd: string | undefined, info: SSHHostInfo): string {
	if (!cwd) return command;
	if (info.os === "windows" && !info.compatEnabled) {
		return info.shell === "powershell"
			? `Set-Location -Path ${quotePowerShellPath(cwd)}; ${command}`
			: `cd /d ${quoteCmdPath(cwd)} && ${command}`;
	}
	return `cd -- ${quoteRemotePath(cwd)} && ${command}`;
}

export class SshTool implements AgentTool<typeof sshSchema, SSHToolDetails> {
	readonly name = "ssh";
	readonly approval = "exec" as const;
	readonly summary = "Execute commands on SSH hosts and local WSL distributions";
	readonly loadMode = "discoverable" as const;
	readonly label = "SSH";
	readonly parameters = sshSchema;
	readonly concurrency = "shared" as const;
	readonly strict = true;
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<SshToolParams>;
		const host = typeof params.host === "string" ? params.host : "(missing)";
		const command = typeof params.command === "string" ? params.command : "(missing)";
		return [`Host: ${truncateForPrompt(host)}`, `Command: ${truncateForPrompt(command)}`];
	};
	readonly examples: readonly ToolExample<SshToolParams>[] = [
		{
			caption: "List files on a Linux host",
			call: { host: "server1", command: "ls -la /home/user" },
		},
		{
			caption: "Show running processes on Windows PowerShell",
			call: { host: "winbox", command: "Get-Process" },
		},
	];
	readonly #allowedHosts: Set<string>;
	readonly #commandLanguagesByHost = new Map<string, SshCommandLanguage>();
	readonly #baseDescription: string;
	#openSshConfigFingerprint: string | undefined;
	#refreshPromise: Promise<void> | undefined;
	readonly hostNames: string[];
	readonly hostsByName: Map<string, SSHConnectionTarget>;
	description: string;

	constructor(
		private readonly session: ToolSession,
		hostNames: string[],
		hostsByName: Map<string, SSHConnectionTarget>,
		description: string,
		openSshConfigFingerprint?: string,
	) {
		this.hostNames = hostNames;
		this.hostsByName = hostsByName;
		this.description = description;
		this.#baseDescription = prompt.render(sshDescriptionBase);
		this.#openSshConfigFingerprint = openSshConfigFingerprint;
		this.#allowedHosts = new Set(hostNames);
		for (const [name, host] of hostsByName) {
			const cached = getCachedHostInfoSync(host);
			const commandLanguage = cached ? getSshCommandLanguage(cached) : undefined;
			if (commandLanguage) this.#commandLanguagesByHost.set(name, commandLanguage);
		}
	}

	async #refreshHostsIfChanged(): Promise<void> {
		// Tools built directly by embedders/tests do not carry a discovery
		// fingerprint and intentionally retain their supplied snapshot.
		if (this.#openSshConfigFingerprint === undefined) return;
		if (this.#refreshPromise) return this.#refreshPromise;

		const refresh = (async () => {
			const currentFingerprint = await getOpenSshConfigFingerprint();
			if (currentFingerprint === this.#openSshConfigFingerprint) return;

			const loaded = await loadSshHosts(this.session);
			this.hostNames.splice(0, this.hostNames.length, ...loaded.hostNames);
			this.hostsByName.clear();
			for (const [name, host] of loaded.hostsByName) this.hostsByName.set(name, host);
			this.#allowedHosts.clear();
			for (const name of loaded.hostNames) this.#allowedHosts.add(name);
			this.#commandLanguagesByHost.clear();
			for (const [name, host] of loaded.hostsByName) {
				const cached = getCachedHostInfoSync(host);
				const commandLanguage = cached ? getSshCommandLanguage(cached) : undefined;
				if (commandLanguage) this.#commandLanguagesByHost.set(name, commandLanguage);
			}
			this.#openSshConfigFingerprint = loaded.openSshConfigFingerprint;
			const hosts = loaded.hostNames.flatMap(name => {
				const host = loaded.hostsByName.get(name);
				return host ? [host] : [];
			});
			this.description = formatSshHostsDescription(this.#baseDescription, hosts);
		})();
		this.#refreshPromise = refresh;
		try {
			await refresh;
		} finally {
			if (this.#refreshPromise === refresh) this.#refreshPromise = undefined;
		}
	}

	async execute(
		_toolCallId: string,
		{ host, command, cwd, timeout: rawTimeout }: SshToolParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<SSHToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<SSHToolDetails>> {
		const timeoutSec = clampTimeout("ssh", rawTimeout, cfgToolsMaxTimeout.get(this.session.settings));
		const deadline = new ShellDeadline(timeoutSec * 1000);
		const preparation = new ShellRunDeadline(deadline, signal);
		const startedAt = performance.now();
		try {
			await preparation.wait(() => this.#refreshHostsIfChanged());
			if (!this.#allowedHosts.has(host))
				throw new ToolError(`Unknown SSH host: ${host}. Available hosts: ${this.hostNames.join(", ")}`);
			const hostConfig = this.hostsByName.get(host);
			if (!hostConfig) throw new ToolError(`SSH host not loaded: ${host}`);
			assertValidSshCwd(cwd);
			const hostInfo = await preparation.wait(() => ensureHostInfo(hostConfig));
			const commandLanguage = getSshCommandLanguage(hostInfo);
			if (commandLanguage) this.#commandLanguagesByHost.set(host, commandLanguage);
			else this.#commandLanguagesByHost.delete(host);
			const details: SSHToolDetails = { commandLanguage, timeoutSeconds: timeoutSec };
			onUpdate?.({ content: [], details });
			preparation.throwIfStopped();
			const result = await executeSSH(hostConfig, buildRemoteCommand(command, cwd, hostInfo), {
				timeout: timeoutSec * 1000,
				deadline,
				signal,
				compatEnabled: hostInfo.compatEnabled,
				allocateArtifact: this.session.allocateOutputArtifact,
				sanitizeOutput: ctx?.toolSecrets?.sanitizeText,
				onChunk: streamTailUpdates(new TailBuffer(DEFAULT_MAX_BYTES), onUpdate, details),
			});
			details.wallTimeMs = performance.now() - startedAt;
			details.timedOut = result.timedOut;
			details.exitCode = result.exitCode;
			if (result.cancelled && signal?.aborted) throw new ToolAbortError(result.output || "SSH command aborted");
			const failed = result.cancelled || result.exitCode === undefined || result.exitCode !== 0;
			const text = result.output || "(no output)";
			return toolResult(details)
				.text(
					result.exitCode !== undefined && result.exitCode !== 0
						? `${text}\n\nCommand exited with code ${result.exitCode}`
						: text,
				)
				.truncationFromSummary(result, { direction: "tail" })
				.error(failed)
				.done();
		} finally {
			preparation.dispose();
		}
	}
}

export async function loadSshTool(session: ToolSession): Promise<SshTool | null> {
	const { hostNames, hostsByName, openSshConfigFingerprint } = await loadSshHosts(session);
	if (hostNames.length === 0) return null;
	const hosts = hostNames.flatMap(name => {
		const host = hostsByName.get(name);
		return host ? [host] : [];
	});
	return new SshTool(
		session,
		hostNames,
		hostsByName,
		formatSshHostsDescription(prompt.render(sshDescriptionBase), hosts),
		openSshConfigFingerprint,
	);
}
