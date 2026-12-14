import { errorMessage, getSSHConfigPath } from "@oh-my-pi/pi-utils";
import { t } from "../../i18n";
import { addSSHHost, readSSHConfigFile, removeSSHHost, type SSHHostConfig } from "../../ssh/config-writer";
import { assertProxyJumpPasswordCompatible, normalizeProxyJump } from "../../ssh/utils";
import { parseCommandArgs } from "../../utils/command-args";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { type ConfigScope, commandConsumed, parseNamedScopeArgs, parseSubcommand, usage } from "./parse";

interface ParsedSshAddArgs {
	name?: string;
	scope: ConfigScope;
	host?: SSHHostConfig;
	scopeWasExplicit?: boolean;
}

const INVALID_PORT = "Invalid --port value. Must be an integer between 1 and 65535.";

function parseSshAddArgs(rest: string): ParsedSshAddArgs | { error: string } {
	const tokens = parseCommandArgs(rest);
	const parsed: ParsedSshAddArgs = { scope: "project" };
	const options: Partial<SSHHostConfig> = {};
	let index = 0;
	if (tokens.length > 0 && !tokens[0]!.startsWith("-")) {
		parsed.name = tokens[0];
		index = 1;
	}
	for (; index < tokens.length; index += 2) {
		const arg = tokens[index]!;
		const value = tokens[index + 1];
		if (arg === "--scope") {
			if (value !== "project" && value !== "user")
				return { error: t("Invalid --scope value. Use project or user.") };
			parsed.scope = value;
			parsed.scopeWasExplicit = true;
			continue;
		}
		const field =
			arg === "--host"
				? "host"
				: arg === "--user"
					? "username"
					: arg === "--key"
						? "keyPath"
						: arg === "--proxy-jump"
							? "proxyJump"
							: arg === "--password"
								? "password"
								: undefined;
		if (field) {
			if (!value || (field === "proxyJump" && !value.trim()))
				return { error: t("Missing value for {option}.", { option: arg }) };
			options[field] = field === "proxyJump" ? value.trim() : value;
		} else if (arg === "--port") {
			if (!value) return { error: t("Missing value for --port.") };
			// `parseInt` accepts trailing garbage ("22oops" → 22): require digits only.
			const port = /^\d+$/.test(value) ? Number.parseInt(value, 10) : 0;
			if (port < 1 || port > 65535) return { error: t(INVALID_PORT) };
			options.port = port;
		} else {
			return { error: t("Unknown option: {option}", { option: arg }) };
		}
	}
	if (options.host) {
		parsed.host = { ...options, host: options.host };
	}
	return parsed;
}

const SSH_HELP_LINES = [
	"SSH host management (ACP mode)",
	"  /ssh add <name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--proxy-jump <spec>] [--password <password>] [--scope project|user]",
	"  /ssh list                                       List configured SSH hosts",
	"  /ssh remove <name> [--scope project|user]       Remove an SSH host",
	"  /ssh help                                        Show this help",
];

async function handleListCommand(runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	try {
		const [userConfig, projectConfig] = await Promise.all([
			readSSHConfigFile(getSSHConfigPath("user", runtime.cwd)),
			readSSHConfigFile(getSSHConfigPath("project", runtime.cwd)),
		]);
		// The capability loader resolves project before user: list project hosts first and
		// skip shadowed user duplicates, so a shared host shows under the scope in effect.
		const rows = new Map<string, string>();
		const scopes = [
			["project", projectConfig.hosts],
			["user", userConfig.hosts],
		] as const;
		for (const [scope, hosts] of scopes) {
			for (const name in hosts) {
				if (rows.has(name)) continue;
				const config = hosts[name]!;
				rows.set(
					name,
					`${name} | ${config.host} | ${config.username ?? "-"} | ${config.port ?? 22} | proxy-jump=${config.proxyJump ?? "-"} [${scope}]`,
				);
			}
		}
		await runtime.output(rows.size === 0 ? t("No SSH hosts configured.") : [...rows.values()].join("\n"));
	} catch (err) {
		return usage(t("Failed to list SSH hosts: {error}", { error: errorMessage(err) }), runtime);
	}
}

async function handleRemoveCommand(rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const parsed = parseNamedScopeArgs(parseCommandArgs(rest));
	if (parsed.error) return usage(parsed.error, runtime);
	if (!parsed.name) return usage(t("Usage: /ssh remove <name> [--scope project|user]"), runtime);
	try {
		const filePath = getSSHConfigPath(parsed.scope, runtime.cwd);
		await removeSSHHost(filePath, parsed.name);
		await runtime.session.refreshSshTools();
		await runtime.output(
			t('Removed SSH host "{name}" from {scope} config.', { name: parsed.name, scope: parsed.scope }),
		);
		return commandConsumed();
	} catch (err) {
		return usage(t("Failed to remove SSH host: {error}", { error: errorMessage(err) }), runtime);
	}
}

async function handleAddCommand(rest: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!rest)
		return usage(
			t(
				"Usage: /ssh add <name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--proxy-jump <spec>] [--password <password>] [--scope project|user]",
			),
			runtime,
		);
	const parsed = parseSshAddArgs(rest);
	if ("error" in parsed) return usage(parsed.error, runtime);
	if (!parsed.name) return usage(t("Host name required. Usage: /ssh add <name> --host <host> ..."), runtime);
	if (!parsed.host) return usage(t("--host is required. Usage: /ssh add <name> --host <host> ..."), runtime);
	try {
		if (parsed.host.proxyJump !== undefined) parsed.host.proxyJump = normalizeProxyJump(parsed.host.proxyJump);
		assertProxyJumpPasswordCompatible(parsed.host.proxyJump, parsed.host.password);
	} catch (err) {
		return usage(errorMessage(err), runtime);
	}
	const scope = parsed.scopeWasExplicit ? parsed.scope : parsed.host.password ? "user" : parsed.scope;
	try {
		await addSSHHost(getSSHConfigPath(scope, runtime.cwd), parsed.name, parsed.host);
		await runtime.session.refreshSshTools({ activateIfAvailable: true });
		await runtime.output(t('Added SSH host "{name}" ({scope}).', { name: parsed.name, scope }));
		return commandConsumed();
	} catch (err) {
		return usage(t("Failed to add SSH host: {error}", { error: errorMessage(err) }), runtime);
	}
}

/** ACP/text-mode `/ssh` handler. Shared by both dispatchers via the spec. */
export async function handleSshAcp(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const { verb, rest } = parseSubcommand(command.args);
	switch (verb) {
		case "":
		case "help":
			await runtime.output(SSH_HELP_LINES.map(line => t(line)).join("\n"));
			return commandConsumed();
		case "list":
			return (await handleListCommand(runtime)) ?? commandConsumed();
		case "remove":
		case "rm":
			return (await handleRemoveCommand(rest, runtime)) ?? commandConsumed();
		case "add":
			return (await handleAddCommand(rest, runtime)) ?? commandConsumed();
		default:
			return usage(
				t("Unknown /ssh subcommand: {verb}. Use /ssh help for available subcommands.", { verb }),
				runtime,
			);
	}
}
