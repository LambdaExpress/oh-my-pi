/**
 * SSH Command Controller
 *
 * Handles /ssh subcommands for managing SSH host configurations.
 */
import { getProjectDir, getSSHConfigPath } from "@oh-my-pi/pi-utils";
import { reportTextView } from "./command-views";
import { shortenPath } from "../../utils/render-utils";
import { type SSHHost, sshCapability } from "../../capability/ssh";
import { loadCapability } from "../../discovery";
import { t } from "../../i18n";
import { addSSHHost, readSSHConfigFile, removeSSHHost, type SSHHostConfig } from "../../ssh/config-writer";
import { parseNamedScopeArgs } from "../../slash-commands/helpers/parse";
import { parseCommandArgs } from "../../utils/command-args";
import type { InteractiveModeContext } from "../types";
import { groupBySource, readScopeFlag, type ScopeValue, showCommandMessage } from "./command-controller-shared";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

export class SSHCommandController {
	constructor(private ctx: InteractiveModeContext) {}

	/**
	 * Handle /ssh command and route to subcommands
	 */
	async handle(text: string): Promise<void> {
		const parts = text.trim().split(/\s+/);
		const subcommand = parts[1]?.toLowerCase();

		if (!subcommand || subcommand === "help") {
			this.#showHelp();
			return;
		}

		switch (subcommand) {
			case "add":
				await this.#handleAdd(text);
				break;
			case "list":
				await this.#handleList();
				break;
			case "remove":
			case "rm":
				await this.#handleRemove(text);
				break;
			default:
				this.ctx.showError(t("Unknown subcommand: {subcommand}. Type /ssh help for usage.", { subcommand }));
		}
	}

	/**
	 * Show help text
	 */
	#showHelp(): void {
		const helpText = [
			t("Manage SSH host configurations for remote command execution."),
			"",
			currentTheme().fg("accent", t("Commands:")),
			"  /ssh add <name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--proxy-jump <spec>] [--password <password>] [--desc <description>] [--compat] [--scope project|user]",
			t("  /ssh list             List all configured SSH hosts"),
			t("  /ssh remove <name> [--scope project|user]    Remove an SSH host (default: project)"),
			t("  /ssh help             Show this help message"),
			"",
		].join("\n");

		this.#showReport("SSH Host Management", helpText);
	}

	/**
	 * Handle /ssh add - parse flags and add host to config
	 */
	async #handleAdd(text: string): Promise<void> {
		const prefixMatch = text.match(/^\/ssh\s+add\b\s*(.*)$/i);
		const rest = prefixMatch?.[1]?.trim() ?? "";
		if (!rest) {
			this.ctx.showError(
				t(
					"Usage: /ssh add <name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--proxy-jump <spec>] [--password <password>] [--desc <description>] [--compat] [--scope project|user]",
				),
			);
			return;
		}

		const tokens = parseCommandArgs(rest);
		if (tokens.length === 0) {
			this.ctx.showError(
				t(
					"Usage: /ssh add <name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--proxy-jump <spec>] [--password <password>] [--desc <description>] [--compat] [--scope project|user]",
				),
			);
			return;
		}

		let name: string | undefined;
		let scope: ScopeValue = "project";
		let scopeWasExplicit = false;
		let host: string | undefined;
		let username: string | undefined;
		let port: number | undefined;
		let keyPath: string | undefined;
		let proxyJump: string | undefined;
		let password: string | undefined;
		let description: string | undefined;
		let compat = false;

		let i = 0;
		if (!tokens[0].startsWith("-")) {
			name = tokens[0];
			i = 1;
		}

		while (i < tokens.length) {
			const argToken = tokens[i];
			if (argToken === "--host") {
				const value = tokens[i + 1];
				if (!value) {
					this.ctx.showError(t("Missing value for --host."));
					return;
				}
				host = value;
				i += 2;
				continue;
			}
			if (argToken === "--user") {
				const value = tokens[i + 1];
				if (!value) {
					this.ctx.showError(t("Missing value for --user."));
					return;
				}
				username = value;
				i += 2;
				continue;
			}
			if (argToken === "--port") {
				const value = tokens[i + 1];
				if (!value) {
					this.ctx.showError(t("Missing value for --port."));
					return;
				}
				const parsed = Number.parseInt(value, 10);
				if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
					this.ctx.showError(t("Invalid --port value. Must be an integer between 1 and 65535."));
					return;
				}
				port = parsed;
				i += 2;
				continue;
			}
			if (argToken === "--key") {
				const value = tokens[i + 1];
				if (!value) {
					this.ctx.showError(t("Missing value for --key."));
					return;
				}
				keyPath = value;
				i += 2;
				continue;
			}
			if (argToken === "--proxy-jump") {
				const value = tokens[i + 1]?.trim();
				if (!value) {
					this.ctx.showError(t("Missing value for --proxy-jump."));
					return;
				}
				proxyJump = value;
				i += 2;
				continue;
			}
			if (argToken === "--password") {
				const value = tokens[i + 1];
				if (!value) {
					this.ctx.showError(t("Missing value for --password."));
					return;
				}
				password = value;
				i += 2;
				continue;
			}
			if (argToken === "--desc") {
				const value = tokens[i + 1];
				if (!value) {
					this.ctx.showError(t("Missing value for --desc."));
					return;
				}
				description = value;
				i += 2;
				continue;
			}
			if (argToken === "--compat") {
				compat = true;
				i += 1;
				continue;
			}
			if (argToken === "--scope") {
				const r = readScopeFlag(tokens[i + 1]);
				if (!r.ok) {
					this.ctx.showError(r.error);
					return;
				}
				scope = r.scope;
				scopeWasExplicit = true;
				i += 2;
				continue;
			}
			this.ctx.showError(t("Unknown option: {option}", { option: argToken }));
			return;
		}

		if (!name) {
			this.ctx.showError(t("Host name required. Usage: /ssh add <name> --host <host> ..."));
			return;
		}

		if (!host) {
			this.ctx.showError(t("--host is required. Usage: /ssh add <name> --host <host> ..."));
			return;
		}

		if (password && !scopeWasExplicit) scope = "user";

		try {
			const cwd = getProjectDir();
			const filePath = getSSHConfigPath(scope, cwd);

			const hostConfig: SSHHostConfig = { host };
			if (username) hostConfig.username = username;
			if (port) hostConfig.port = port;
			if (keyPath) hostConfig.keyPath = keyPath;
			if (proxyJump) hostConfig.proxyJump = proxyJump;
			if (password) hostConfig.password = password;
			if (description) hostConfig.description = description;
			if (compat) hostConfig.compat = true;

			await addSSHHost(filePath, name, hostConfig);
			await this.ctx.session.refreshSshTools({ activateIfAvailable: true });

			const scopeLabel = scope === "user" ? "user" : "project";
			const lines = [
				"",
				currentTheme().fg("success", t('+ Added SSH host "{name}" to {scope} config', { name, scope: scopeLabel })),
				"",
				t("  Host: {value}", { value: host }),
			];
			if (username) lines.push(t("  User: {value}", { value: username }));
			if (port) lines.push(t("  Port: {value}", { value: port }));
			if (keyPath) lines.push(t("  Key:  {value}", { value: keyPath }));
			if (proxyJump) lines.push(t("  Proxy jump: {value}", { value: proxyJump }));
			if (password) lines.push(t("  Password: ********"));
			if (description) lines.push(t("  Desc: {value}", { value: description }));
			if (compat) lines.push(t("  Compat: true"));
			lines.push("");
			lines.push(
				currentTheme().fg("muted", `Run ${currentTheme().fg("accent", "/ssh list")} to see all configured hosts.`),
			);
			lines.push("");

			this.#showMessage(lines.join("\n"));
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : String(error);

			let helpText = "";
			if (errorMsg.includes("already exists")) {
				helpText = `\n\n${t("Tip: Use {cmd} first, or choose a different name.", { cmd: currentTheme().fg("accent", "/ssh remove") })}`;
			}

			this.ctx.showError(t("Failed to add host: {error}{tip}", { error: errorMsg, tip: helpText }));
		}
	}

	/**
	 * Handle /ssh list - show all configured SSH hosts
	 */
	async #handleList(): Promise<void> {
		try {
			const cwd = getProjectDir();

			// Load from both user and project configs
			const userPath = getSSHConfigPath("user", cwd);
			const projectPath = getSSHConfigPath("project", cwd);

			const [userConfig, projectConfig] = await Promise.all([
				readSSHConfigFile(userPath),
				readSSHConfigFile(projectPath),
			]);

			const userHosts = Object.keys(userConfig.hosts ?? {});
			const projectHosts = Object.keys(projectConfig.hosts ?? {});

			// Load discovered hosts via capability system
			const configHostNames = new Set([...userHosts, ...projectHosts]);
			let discoveredHosts: SSHHost[] = [];
			try {
				const result = await loadCapability<SSHHost>(sshCapability.id, { cwd });
				discoveredHosts = result.items.filter(h => !configHostNames.has(h.name));
			} catch {
				// Ignore discovery errors
			}

			if (userHosts.length === 0 && projectHosts.length === 0 && discoveredHosts.length === 0) {
				this.#showReport(
					"SSH Hosts",
					[
						currentTheme().fg("muted", t("No SSH hosts configured.")),
						"",
						t("Use {cmd} to add a host.", { cmd: currentTheme().fg("accent", "/ssh add") }),
					].join("\n"),
				);
				return;
			}

			const lines: string[] = [];

			// Show user-level hosts
			if (userHosts.length > 0) {
				lines.push(
					currentTheme().fg("accent", t("User level")) +
						currentTheme().fg("muted", ` (${shortenPath(userPath)}):`),
				);
				for (const name of userHosts) {
					const config = userConfig.hosts![name];
					const details = this.#formatHostDetails(config);
					lines.push(`  ${currentTheme().fg("accent", name)} ${details}`);
				}
				lines.push("");
			}

			// Show project-level hosts
			if (projectHosts.length > 0) {
				lines.push(
					currentTheme().fg("accent", t("Project level")) +
						currentTheme().fg("muted", ` (${shortenPath(projectPath)}):`),
				);
				for (const name of projectHosts) {
					const config = projectConfig.hosts![name];
					const details = this.#formatHostDetails(config);
					lines.push(`  ${currentTheme().fg("accent", name)} ${details}`);
				}
				lines.push("");
			}

			// Show discovered hosts (ssh.json/.ssh.json in project root, ~/.ssh/config aliases, etc.)
			if (discoveredHosts.length > 0) {
				for (const { providerName, shortPath, items: hosts } of groupBySource(discoveredHosts, h => h._source)) {
					lines.push(
						currentTheme().fg("accent", t("Discovered")) +
							currentTheme().fg("muted", ` (${providerName}: ${shortPath}):`) +
							currentTheme().fg("dim", ` ${t("read-only")}`),
					);
					for (const host of hosts) {
						const details = this.#formatHostDetails({
							host: host.host,
							username: host.username,
							port: host.port,
							proxyJump: host.proxyJump,
							password: host.password,
						});
						lines.push(`  ${currentTheme().fg("accent", host.name)} ${details}`);
					}
					lines.push("");
				}
			}

			this.#showReport("Configured SSH Hosts", lines.join("\n"));
		} catch (error) {
			this.ctx.showError(
				t("Failed to list hosts: {error}", { error: error instanceof Error ? error.message : String(error) }),
			);
		}
	}

	/**
	 * Format host details (host, user, port) for display
	 */
	#formatHostDetails(config: {
		host?: string;
		username?: string;
		port?: number;
		proxyJump?: string;
		password?: string;
	}): string {
		const parts: string[] = [];
		if (config.host) parts.push(config.host);
		if (config.username) parts.push(`user=${config.username}`);
		if (config.port && config.port !== 22) parts.push(`port=${config.port}`);
		if (config.proxyJump) parts.push(`proxy-jump=${config.proxyJump}`);
		if (config.password) parts.push("password=********");
		return currentTheme().fg("dim", parts.length > 0 ? `[${parts.join(", ")}]` : "");
	}

	/**
	 * Handle /ssh remove <name> - remove a host from config
	 */
	async #handleRemove(text: string): Promise<void> {
		const match = text.match(/^\/ssh\s+(?:remove|rm)\b\s*(.*)$/i);
		const rest = match?.[1]?.trim() ?? "";
		const { name, scope, error } = parseNamedScopeArgs(parseCommandArgs(rest));
		if (error) {
			this.ctx.showError(error);
			return;
		}
		if (!name) {
			this.ctx.showError(t("Host name required. Usage: /ssh remove <name> [--scope project|user]"));
			return;
		}

		try {
			const cwd = getProjectDir();
			const filePath = getSSHConfigPath(scope, cwd);
			const config = await readSSHConfigFile(filePath);
			if (!config.hosts?.[name]) {
				this.ctx.showError(t('Host "{name}" not found in {scope} config.', { name, scope }));
				return;
			}

			await removeSSHHost(filePath, name);
			await this.ctx.session.refreshSshTools();

			this.#showMessage(
				[
					"",
					currentTheme().fg("success", t('- Removed SSH host "{name}" from {scope} config', { name, scope })),
					"",
				].join("\n"),
			);
		} catch (error) {
			this.ctx.showError(
				t("Failed to remove host: {error}", { error: error instanceof Error ? error.message : String(error) }),
			);
		}
	}

	/**
	 * Show a message in the chat
	 */
	#showMessage(text: string): void {
		showCommandMessage(this.ctx, text);
	}

	/** A read-only listing shown outside the transcript (see `InteractiveModeContext.showCommandReport`). */
	#showReport(title: string, text: string): void {
		this.ctx.showCommandReport({ title: t(title), body: () => reportTextView(text.trim()) });
	}
}
