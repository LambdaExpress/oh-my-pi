/**
 * SSH CLI command handlers.
 *
 * Handles `omp ssh <command>` subcommands for SSH host configuration management.
 */

import { getSSHConfigPath } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { t } from "../i18n";
import {
	addSSHHost,
	readSSHConfigFile,
	removeSSHHost,
	type SSHConfigFile,
	type SSHHostConfig,
} from "../ssh/config-writer";
import { assertProxyJumpPasswordCompatible, normalizeProxyJump } from "../ssh/utils";

// =============================================================================
// Types
// =============================================================================

export type SSHAction = "add" | "remove" | "list";

export interface SSHCommandArgs {
	action: SSHAction;
	args: string[];
	flags: {
		json?: boolean;
		host?: string;
		user?: string;
		port?: string;
		key?: string;
		password?: string;
		proxyJump?: string;
		desc?: string;
		compat?: boolean;
		scope?: "project" | "user";
	};
}

// =============================================================================
// Main dispatcher
// =============================================================================

export async function runSSHCommand(cmd: SSHCommandArgs): Promise<void> {
	switch (cmd.action) {
		case "add":
			await handleAdd(cmd);
			break;
		case "remove":
			await handleRemove(cmd);
			break;
		case "list":
			await handleList(cmd);
			break;
		default:
			process.stdout.write(chalk.red(`${t("Unknown action: {action}", { action: cmd.action })}\n`));
			process.stdout.write(`${t("Valid actions: add, remove, list")}\n`);
			process.exitCode = 1;
	}
}

// =============================================================================
// Handlers
// =============================================================================

async function handleAdd(cmd: SSHCommandArgs): Promise<void> {
	const name = cmd.args[0];
	if (!name) {
		process.stdout.write(chalk.red(`${t("Error: Host name required")}\n`));
		process.stdout.write(
			chalk.dim(
				`${t("Usage: omp ssh add <name> --host <address> [--user <user>] [--port <port>] [--key <path>] [--password <password>] [--proxy-jump <jump>]")}\n`,
			),
		);
		process.exitCode = 1;
		return;
	}

	const password = cmd.flags.password;
	if (password === "") {
		process.stdout.write(chalk.red(`${t("Error: --password requires a non-empty value")}\n`));
		process.exitCode = 1;
		return;
	}

	let proxyJump: string | undefined;
	try {
		proxyJump = cmd.flags.proxyJump === undefined ? undefined : normalizeProxyJump(cmd.flags.proxyJump);
		assertProxyJumpPasswordCompatible(proxyJump, password);
	} catch (err) {
		process.stdout.write(
			chalk.red(`${t("Error: {message}", { message: err instanceof Error ? err.message : String(err) })}\n`),
		);
		process.exitCode = 1;
		return;
	}

	const host = cmd.flags.host;
	if (!host) {
		process.stdout.write(chalk.red(`${t("Error: --host is required")}\n`));
		process.stdout.write(
			chalk.dim(
				`${t("Usage: omp ssh add <name> --host <address> [--user <user>] [--port <port>] [--key <path>] [--password <password>] [--proxy-jump <jump>]")}\n`,
			),
		);
		process.exitCode = 1;
		return;
	}

	let port: number | undefined;
	if (cmd.flags.port !== undefined) {
		const value = cmd.flags.port.trim();
		port = Number(value);
		if (!/^\d+$/.test(value) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
			process.stdout.write(chalk.red(`${t("Error: Port must be an integer between 1 and 65535")}\n`));
			process.exitCode = 1;
			return;
		}
	}

	const hostConfig: SSHHostConfig = { host };
	if (cmd.flags.user) hostConfig.username = cmd.flags.user;
	if (port !== undefined) hostConfig.port = port;
	if (cmd.flags.key) hostConfig.keyPath = cmd.flags.key;
	if (password) hostConfig.password = password;
	if (proxyJump) hostConfig.proxyJump = proxyJump;
	if (cmd.flags.desc) hostConfig.description = cmd.flags.desc;
	if (cmd.flags.compat) hostConfig.compat = true;

	const scope = cmd.flags.scope ?? (password ? "user" : "project");
	const filePath = getSSHConfigPath(scope);

	try {
		await addSSHHost(filePath, name, hostConfig);
		process.stdout.write(chalk.green(`${t('Added SSH host "{name}" to {scope} config', { name, scope })}\n`));
	} catch (err) {
		process.stdout.write(
			chalk.red(`${t("Error: {message}", { message: err instanceof Error ? err.message : String(err) })}\n`),
		);
		process.exitCode = 1;
	}
}

async function handleRemove(cmd: SSHCommandArgs): Promise<void> {
	const name = cmd.args[0];
	if (!name) {
		process.stdout.write(chalk.red(`${t("Error: Host name required")}\n`));
		process.stdout.write(chalk.dim(`${t("Usage: omp ssh remove <name> [--scope project|user]")}\n`));
		process.exitCode = 1;
		return;
	}

	const scope = cmd.flags.scope ?? "project";
	const filePath = getSSHConfigPath(scope);

	try {
		await removeSSHHost(filePath, name);
		process.stdout.write(chalk.green(`${t('Removed SSH host "{name}" from {scope} config', { name, scope })}\n`));
	} catch (err) {
		process.stdout.write(
			chalk.red(`${t("Error: {message}", { message: err instanceof Error ? err.message : String(err) })}\n`),
		);
		process.exitCode = 1;
	}
}

async function handleList(cmd: SSHCommandArgs): Promise<void> {
	const projectPath = getSSHConfigPath("project");
	const userPath = getSSHConfigPath("user");

	const [projectConfig, userConfig] = await Promise.all([readSSHConfigFile(projectPath), readSSHConfigFile(userPath)]);

	const projectHosts = projectConfig.hosts ?? {};
	const userHosts = userConfig.hosts ?? {};

	if (cmd.flags.json) {
		process.stdout.write(
			JSON.stringify(
				{ project: redactSSHConfigForDisplay(projectConfig), user: redactSSHConfigForDisplay(userConfig) },
				null,
				2,
			),
		);
		process.stdout.write("\n");
		return;
	}

	const hasProject = Object.keys(projectHosts).length > 0;
	const hasUser = Object.keys(userHosts).length > 0;

	if (!hasProject && !hasUser) {
		process.stdout.write(chalk.dim(`${t("No SSH hosts configured")}\n`));
		process.stdout.write(chalk.dim(`${t("Add one with: omp ssh add <name> --host <address>")}\n`));
		return;
	}

	if (hasProject) {
		process.stdout.write(chalk.bold(`${t("Project SSH Hosts ({path}):", { path: projectPath })}\n`));
		printHosts(projectHosts);
	}

	if (hasProject && hasUser) {
		process.stdout.write("\n");
	}

	if (hasUser) {
		process.stdout.write(chalk.bold(`${t("User SSH Hosts ({path}):", { path: userPath })}\n`));
		printHosts(userHosts);
	}
}

// =============================================================================
// Helpers
// =============================================================================

function printHosts(hosts: Record<string, SSHHostConfig>): void {
	for (const [name, config] of Object.entries(hosts)) {
		const parts = [chalk.cyan(name), config.host];
		if (config.username) parts.push(chalk.dim(config.username));
		if (config.port && config.port !== 22) parts.push(chalk.dim(`port:${config.port}`));
		if (config.keyPath) parts.push(chalk.dim(config.keyPath));
		if (config.password) parts.push(chalk.dim("password:********"));
		if (config.proxyJump) parts.push(chalk.dim(`jump:${config.proxyJump}`));
		if (config.description) parts.push(chalk.dim(`- ${config.description}`));
		process.stdout.write(`  ${parts.join("  ")}\n`);
	}
}

function redactSSHConfigForDisplay(config: SSHConfigFile): Record<string, unknown> {
	const hosts: Record<string, unknown> = {};
	for (const [name, host] of Object.entries(config.hosts ?? {})) {
		hosts[name] = host.password ? { ...host, password: "********" } : { ...host };
	}
	return hosts;
}
