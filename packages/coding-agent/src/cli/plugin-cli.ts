/**
 * Plugin CLI command handlers.
 *
 * Handles `omp plugin <command>` subcommands for plugin lifecycle management.
 */

import * as path from "node:path";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { APP_NAME, getPluginsNodeModules, getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { resolveOrDefaultProjectRegistryPath } from "../discovery/helpers";
import { PluginManager, parseSettingValue, validateSetting } from "../extensibility/plugins";
import { setInstalledPluginEnabled } from "../extensibility/plugins/toggle";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
	parsePluginId,
} from "../extensibility/plugins/marketplace/index.js";
import type { InstalledPlugin } from "../extensibility/plugins/types";
import { t } from "../i18n";
import { classifyInstallTarget, handleMarketplaceInstall } from "./classify-install-target";

// =============================================================================
// Types
// =============================================================================

export type PluginAction =
	| "install"
	| "uninstall"
	| "list"
	| "link"
	| "doctor"
	| "features"
	| "config"
	| "enable"
	| "disable"
	| "marketplace"
	| "discover"
	| "upgrade";

export interface PluginCommandArgs {
	action: PluginAction;
	args: string[];
	flags: {
		json?: boolean;
		fix?: boolean;
		force?: boolean;
		dryRun?: boolean;
		local?: boolean;
		enable?: string;
		disable?: string;
		set?: string;
		scope?: "user" | "project";
	};
}

export { classifyInstallTarget } from "./classify-install-target";

// =============================================================================
// Command Handlers
// =============================================================================

/**
 * Stop a mutating command that has no preview mode before it applies its change under `--dry-run`.
 */
function refuseDryRun(flags: { dryRun?: boolean }, command: string): void {
	if (!flags.dryRun) return;
	console.error(
		chalk.red(
			t("--dry-run is not supported by '{app} plugin {command}'. Nothing was changed.", {
				app: APP_NAME,
				command,
			}),
		),
	);
	process.exit(1);
}

/**
 * Run a plugin command.
 */
export async function runPluginCommand(cmd: PluginCommandArgs): Promise<void> {
	const manager = new PluginManager();

	switch (cmd.action) {
		case "install":
			await handleInstall(manager, cmd.args, cmd.flags);
			break;
		case "uninstall":
			await handleUninstall(manager, cmd.args, cmd.flags);
			break;
		case "list":
			await handleList(manager, cmd.flags);
			break;
		case "link":
			await handleLink(manager, cmd.args, cmd.flags);
			break;
		case "doctor":
			await handleDoctor(manager, cmd.flags);
			break;
		case "features":
			await handleFeatures(manager, cmd.args, cmd.flags);
			break;
		case "config":
			await handleConfig(manager, cmd.args, cmd.flags);
			break;
		case "enable":
			await handleEnable(manager, cmd.args, cmd.flags);
			break;
		case "disable":
			await handleDisable(manager, cmd.args, cmd.flags);
			break;
		case "marketplace":
			await handleMarketplace(cmd.args, cmd.flags);
			break;
		case "discover":
			await handleDiscover(cmd.args, cmd.flags);
			break;
		case "upgrade":
			await handleUpgrade(manager, cmd.args, cmd.flags);
			break;
	}
}

// =============================================================================
// Marketplace Handlers
// =============================================================================

async function makeMarketplaceManager(): Promise<MarketplaceManager> {
	return new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(getProjectDir()),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	});
}

async function handleMarketplace(args: string[], flags: PluginCommandArgs["flags"]): Promise<void> {
	const subcommand = args[0] ?? "list";
	const manager = await makeMarketplaceManager();

	switch (subcommand) {
		case "add": {
			const source = args[1];
			if (!source) {
				console.error(chalk.red(t("Usage: {app} plugin marketplace add <source>", { app: APP_NAME })));
				process.exit(1);
			}
			refuseDryRun(flags, "marketplace add");
			try {
				await manager.addMarketplace(source);
				console.log(
					chalk.green(
						`${currentTheme().symbols.symbol("status.success")} ${t("Added marketplace: {name}", { name: source })}`,
					),
				);
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to add marketplace: {error}", { error: err })}`,
					),
				);
				process.exit(1);
			}
			break;
		}
		case "remove":
		case "rm": {
			const name = args[1];
			if (!name) {
				console.error(chalk.red(t("Usage: {app} plugin marketplace remove <name>", { app: APP_NAME })));
				process.exit(1);
			}
			refuseDryRun(flags, "marketplace remove");
			try {
				await manager.removeMarketplace(name);
				console.log(
					chalk.green(
						`${currentTheme().symbols.symbol("status.success")} ${t("Removed marketplace: {name}", { name })}`,
					),
				);
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to remove marketplace: {error}", { error: err })}`,
					),
				);
				process.exit(1);
			}
			break;
		}
		case "update": {
			refuseDryRun(flags, "marketplace update");
			try {
				const name = args[1];
				if (name) {
					await manager.updateMarketplace(name);
					console.log(
						chalk.green(
							`${currentTheme().symbols.symbol("status.success")} ${t("Updated marketplace: {name}", { name })}`,
						),
					);
				} else {
					const results = await manager.updateAllMarketplaces();
					console.log(
						chalk.green(
							`${currentTheme().symbols.symbol("status.success")} ${t("Updated {count} marketplace(s)", { count: results.length })}`,
						),
					);
				}
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to update marketplace: {error}", { error: err })}`,
					),
				);
				process.exit(1);
			}
			break;
		}
		default: {
			if (subcommand !== "list") {
				console.error(chalk.red(t("Unknown marketplace subcommand: {subcommand}", { subcommand })));
				console.error(chalk.dim(t("Valid subcommands: add, remove, update, list")));
				process.exit(1);
			}
			try {
				const marketplaces = await manager.listMarketplaces();
				if (marketplaces.length === 0) {
					console.log(chalk.dim(t("No marketplaces configured")));
					console.log(chalk.dim(t("\nAdd one with: {app} plugin marketplace add <source>", { app: APP_NAME })));
					return;
				}
				console.log(chalk.bold(t("Configured Marketplaces:\n")));
				for (const mp of marketplaces) {
					console.log(`  ${chalk.cyan(mp.name)}  ${chalk.dim(mp.sourceUri)}`);
				}
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to list marketplaces: {error}", { error: err })}`,
					),
				);
				process.exit(1);
			}
			break;
		}
	}
}

async function handleDiscover(args: string[], _flags: PluginCommandArgs["flags"]): Promise<void> {
	const marketplace = args[0];
	const manager = await makeMarketplaceManager();
	try {
		const plugins = await manager.listAvailablePlugins(marketplace);

		if (plugins.length === 0) {
			console.log(
				chalk.dim(
					marketplace ? t("No plugins found in {marketplace}", { marketplace }) : t("No plugins available"),
				),
			);
			return;
		}

		console.log(
			chalk.bold(
				marketplace ? t("Available Plugins ({marketplace}):\n", { marketplace }) : t("Available Plugins:\n"),
			),
		);
		for (const plugin of plugins) {
			console.log(`  ${chalk.cyan(plugin.name)}${plugin.version ? `@${plugin.version}` : ""}`);
			if (plugin.description) {
				console.log(chalk.dim(`    ${plugin.description}`));
			}
		}
	} catch (err) {
		console.error(
			chalk.red(
				`${currentTheme().symbols.symbol("status.error")} ${t("Failed to discover plugins: {error}", { error: err })}`,
			),
		);
		process.exit(1);
	}
}

async function handleUpgrade(
	pluginManager: PluginManager,
	args: string[],
	flags: PluginCommandArgs["flags"],
): Promise<void> {
	const manager = await makeMarketplaceManager();
	try {
		if (args.length === 0) {
			if (flags.scope) {
				console.error(
					chalk.yellow(
						t(
							"Warning: --scope is ignored when upgrading all plugins. Use 'omp plugin upgrade <id> --scope {scope}' to target a specific plugin and scope.",
							{ scope: flags.scope },
						),
					),
				);
			}
			if (flags.dryRun) {
				await previewMarketplaceUpgradeAll(manager);
				return;
			}
			const results = await manager.upgradeAllPlugins();
			if (results.length === 0) {
				console.log(t("All marketplace plugins are up to date."));
			} else {
				for (const r of results) {
					console.log(chalk.green(`  ${r.pluginId} (${r.scope}): ${r.from} -> ${r.to}`));
				}
			}
			return;
		}

		for (let pluginId of args) {
			// Marketplace IDs are `name@marketplace`; anything else is either a bare
			// marketplace plugin name or an npm/git-installed plugin (e.g. `ida-mcp`
			// from `github:HexRaysSA/ida-mcp#latest`, or a scoped `@scope/pkg`).
			if (!parsePluginId(pluginId)) {
				const bareName = pluginId;
				const candidates = (await manager.listInstalledPlugins())
					.map(p => p.id)
					.filter(id => id.slice(0, id.lastIndexOf("@")) === bareName);
				const uniqueCandidates = [...new Set(candidates)];
				if (uniqueCandidates.length > 1) {
					console.error(
						chalk.red(
							t("{name} is installed from {count} marketplaces. Qualify it: {candidates}", {
								name: bareName,
								count: uniqueCandidates.length,
								candidates: uniqueCandidates.join(", "),
							}),
						),
					);
					process.exit(1);
				}
				if (uniqueCandidates.length === 1) {
					pluginId = uniqueCandidates[0];
				} else {
					await upgradePackagePlugin(pluginManager, bareName, flags);
					continue;
				}
			}
			if (flags.dryRun) {
				await previewMarketplaceReinstall(manager, pluginId, flags.scope);
			} else if (flags.scope) {
				const result = await manager.upgradePlugin(pluginId, flags.scope);
				console.log(
					chalk.green(
						t("Upgraded {plugin} ({scope}) to {version}", {
							plugin: pluginId,
							scope: flags.scope,
							version: result.version,
						}),
					),
				);
			} else {
				const entries = await manager.upgradePluginAcrossScopes(pluginId);
				for (const entry of entries) {
					console.log(
						chalk.green(
							t("Upgraded {plugin} ({scope}) to {version}", {
								plugin: pluginId,
								scope: entry.scope,
								version: entry.version,
							}),
						),
					);
				}
			}
		}
	} catch (err) {
		console.error(chalk.red(t("Failed to upgrade: {error}", { error: err })));
		process.exit(1);
	}
}

/**
 * `upgrade --dry-run` with no id: the rows `upgradeAllPlugins` would reinstall, which are the
 * outdated rows of `checkForUpdates` without the ones whose install the current state refuses.
 */
async function previewMarketplaceUpgradeAll(manager: MarketplaceManager): Promise<void> {
	const updates = await manager.previewUpgradeAllPlugins();
	if (updates.length === 0) {
		console.log(chalk.dim(t("[dry-run] All marketplace plugins are up to date")));
		return;
	}
	for (const u of updates) {
		console.log(
			chalk.dim(
				t("[dry-run] Would upgrade {plugin} ({scope}): {from} -> {to}", {
					plugin: u.pluginId,
					scope: u.scope,
					from: u.from,
					to: u.to,
				}),
			),
		);
	}
}

/**
 * `upgrade <id> --dry-run`: one row per scope the real command reinstalls. `upgradePlugin` and
 * `upgradePluginAcrossScopes` force a reinstall of the catalog's current version whatever it is,
 * so a same or older catalog version is reported as a reinstall or downgrade, not skipped.
 */
async function previewMarketplaceReinstall(
	manager: MarketplaceManager,
	pluginId: string,
	scope: "user" | "project" | undefined,
): Promise<void> {
	for (const row of await manager.previewUpgradePlugin(pluginId, scope)) {
		const label = `${pluginId} (${row.scope})`;
		const line =
			row.to && row.change
				? t("Would {change} {label}: {from} -> {to}", {
						change: t(row.change),
						label,
						from: row.from ?? "?",
						to: row.to,
					})
				: t("Would reinstall {label} from {from}; the new version is known only after fetching its source", {
						label,
						from: row.from ?? "?",
					});
		console.log(chalk.dim(`[dry-run] ${line}`));
	}
}

/** Upgrade an npm/git-installed plugin in place from its recorded source. */
async function upgradePackagePlugin(
	manager: PluginManager,
	name: string,
	flags: PluginCommandArgs["flags"],
): Promise<void> {
	if (flags.dryRun) {
		try {
			await manager.validateUpgrade(name);
		} catch (err) {
			console.error(
				chalk.red(
					t("Failed to upgrade {name}: {error}", {
						name,
						error: err instanceof Error ? err.message : err,
					}),
				),
			);
			process.exit(1);
		}
		refuseDryRun(flags, `upgrade ${name}`);
	}
	if (flags.scope === "project") {
		console.error(
			chalk.yellow(
				t("Warning: --scope is only supported for marketplace plugins (name@marketplace). Ignoring for {name}.", {
					name,
				}),
			),
		);
	}
	try {
		const { from, plugin, changed } = await manager.upgrade(name);
		if (flags.json) {
			console.log(
				JSON.stringify({ upgraded: plugin.name, from: from ?? null, to: plugin.version, changed }, null, 2),
			);
		} else if (!changed) {
			console.log(
				chalk.green(t("{name} is up to date ({version})", { name: plugin.name, version: plugin.version })),
			);
		} else if (from === plugin.version) {
			console.log(
				chalk.green(
					t("Upgraded {name} to a new revision ({version})", { name: plugin.name, version: plugin.version }),
				),
			);
		} else {
			console.log(
				chalk.green(
					t(from ? "Upgraded {name} from {from} to {version}" : "Upgraded {name} to {version}", {
						name: plugin.name,
						from: from ?? "",
						version: plugin.version,
					}),
				),
			);
		}
	} catch (err) {
		console.error(
			chalk.red(t("Failed to upgrade {name}: {error}", { name, error: err instanceof Error ? err.message : err })),
		);
		process.exit(1);
	}
}

function printLinkPreview(pluginPath: string, json?: boolean): void {
	if (json) {
		console.log(JSON.stringify({ dryRun: true, action: "link", path: pluginPath }, null, 2));
	} else {
		console.log(chalk.dim(t("[dry-run] Would link {spec}", { spec: pluginPath })));
	}
}

async function handleInstall(
	manager: PluginManager,
	packages: string[],
	flags: { json?: boolean; force?: boolean; dryRun?: boolean; local?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (packages.length === 0) {
		console.error(chalk.red(t("Usage: {app} plugin install <source>[features] ...", { app: APP_NAME })));
		console.error(chalk.dim(t("Examples:")));
		console.error(chalk.dim(`  ${APP_NAME} plugin install @oh-my-pi/exa`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install name@marketplace`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install github:user/repo`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install https://github.com/user/repo#v1.0`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install ./path/to/local/plugin`));
		process.exit(1);
	}

	// Build known marketplace set for classification
	const mktMgr = await makeMarketplaceManager();
	const knownMarketplaces = new Set((await mktMgr.listMarketplaces()).map(m => m.name));

	// Validate every spec before mutating anything: npm and local-path installs
	// always land in the user plugin registry, so a project destination cannot be honored.
	if (flags.local) {
		console.error(
			chalk.red(
				`${currentTheme().symbols.symbol("status.error")} ${t("--local is not supported for install. Use --scope project with a marketplace install (name@marketplace).")}`,
			),
		);
		process.exit(1);
	}
	if (flags.scope === "project") {
		const unsupported = packages.filter(
			spec => classifyInstallTarget(spec, knownMarketplaces).type !== "marketplace",
		);
		if (unsupported.length > 0) {
			console.error(
				chalk.red(
					`${currentTheme().symbols.symbol("status.error")} ${t("--scope project is only supported for marketplace installs (name@marketplace). Unsupported: {sources}", { sources: unsupported.join(", ") })}`,
				),
			);
			process.exit(1);
		}
	}

	for (const spec of packages) {
		const target = classifyInstallTarget(spec, knownMarketplaces);

		if (target.type === "marketplace") {
			try {
				const handled = await handleMarketplaceInstall(
					mktMgr,
					target,
					{ dryRun: flags.dryRun ?? false, force: flags.force, scope: flags.scope },
					preview => {
						if (flags.json) {
							console.log(JSON.stringify(preview, null, 2));
						} else {
							console.log(chalk.dim(t("[dry-run] Would install {spec}", { spec })));
						}
					},
				);
				if (handled) continue;
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to install {spec}: {error}", { spec, error: err })}`,
					),
				);
				process.exit(1);
			}
			try {
				const entry = await mktMgr.installPlugin(target.name, target.marketplace, {
					force: flags.force,
					scope: flags.scope,
				});
				console.log(
					chalk.green(
						`${currentTheme().symbols.symbol("status.success")} ${t(
							"Installed {name} from {marketplace} ({version})",
							{
								name: target.name,
								marketplace: target.marketplace,
								version: entry.version,
							},
						)}`,
					),
				);
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to install {spec}: {error}", { spec, error: err })}`,
					),
				);
				process.exit(1);
			}
			continue;
		}

		if (target.type === "local") {
			// Local paths route to link(): symlink the directory into the plugins
			// node_modules tree so source edits show up without a reinstall. Matches
			// `omp plugin link <path>` so users can use either verb interchangeably.
			if (flags.force) {
				console.error(
					chalk.yellow(
						t(
							"Warning: --force has no effect for local path installs (link is already idempotent). Ignoring for {spec}.",
							{ spec },
						),
					),
				);
			}
			if (flags.dryRun) {
				printLinkPreview(spec, flags.json);
				continue;
			}
			try {
				const result = await manager.link(target.path);
				if (flags.json) {
					console.log(JSON.stringify(result, null, 2));
				} else {
					console.log(
						chalk.green(
							`${currentTheme().symbols.symbol("status.success")} ${t("Linked {name} from {spec}", { name: result.name, spec })}`,
						),
					);
					if (result.manifest.description) {
						console.log(chalk.dim(`  ${result.manifest.description}`));
					}
				}
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to install {spec}: {error}", { spec, error: err })}`,
					),
				);
				process.exit(1);
			}
			continue;
		}

		// npm path
		try {
			const result = await manager.install(spec, { force: flags.force, dryRun: flags.dryRun });

			if (flags.json) {
				console.log(JSON.stringify(result, null, 2));
			} else {
				if (flags.dryRun) {
					console.log(chalk.dim(t("[dry-run] Would install {spec}", { spec })));
				} else {
					console.log(
						chalk.green(
							`${currentTheme().symbols.symbol("status.success")} ${t("Installed {name}@{version}", {
								name: result.name,
								version: result.version,
							})}`,
						),
					);
					if (result.enabledFeatures && result.enabledFeatures.length > 0) {
						console.log(chalk.dim(t("  Features: {features}", { features: result.enabledFeatures.join(", ") })));
					}
					if (result.manifest.description) {
						console.log(chalk.dim(`  ${result.manifest.description}`));
					}
				}
			}
		} catch (err) {
			console.error(
				chalk.red(
					`${currentTheme().symbols.symbol("status.error")} ${t("Failed to install {spec}: {error}", { spec, error: err })}`,
				),
			);
			process.exit(1);
		}
	}
}

async function handleUninstall(
	manager: PluginManager,
	packages: string[],
	flags: { json?: boolean; dryRun?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (packages.length === 0) {
		console.error(chalk.red(t("Usage: {app} plugin uninstall <package> ...", { app: APP_NAME })));
		process.exit(1);
	}

	// For uninstall, check the installed plugins registry directly.
	// This works even if the marketplace entry was later removed from marketplaces.json.
	const mktMgr = await makeMarketplaceManager();
	const installedIds = (await mktMgr.listInstalledPlugins()).map(p => p.id);
	const installedPlugins = new Set(installedIds);

	// Installed marketplace IDs are `name@marketplace`, so a bare name never matches one
	// exactly. Resolve it when exactly one marketplace supplies that name: without this the
	// bare form falls through to the npm path, where `bun uninstall` exits 0 for a package
	// that was never a dependency and the command reports a removal that did not happen.
	const marketplaceIdsFor = (name: string): string[] =>
		installedIds.filter(id => id.slice(0, id.lastIndexOf("@")) === name);

	for (const rawName of packages) {
		let name = rawName;
		if (!installedPlugins.has(name)) {
			const candidates = marketplaceIdsFor(name);
			if (candidates.length === 1) {
				name = candidates[0] as string;
			} else if (candidates.length > 1) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t(
							"{name} is installed from {count} marketplaces. Qualify it: {candidates}",
							{
								name: rawName,
								count: candidates.length,
								candidates: candidates.join(", "),
							},
						)}`,
					),
				);
				process.exit(1);
			}
		}

		const viaMarketplace = installedPlugins.has(name);

		if (flags.dryRun) {
			if (viaMarketplace) {
				try {
					await mktMgr.uninstallPlugin(name, flags.scope, { dryRun: true });
				} catch (err) {
					console.error(
						chalk.red(
							`${currentTheme().symbols.symbol("status.error")} ${t("Failed to uninstall {name}: {error}", { name, error: err })}`,
						),
					);
					process.exit(1);
				}
			}

			// Marketplace dry-runs validate the requested scope before reporting.
			if (flags.json) {
				console.log(
					JSON.stringify({
						dryRun: true,
						action: "uninstall",
						plugin: name,
						source: viaMarketplace ? "marketplace" : "npm",
					}),
				);
			} else {
				console.log(chalk.dim(t("[dry-run] Would uninstall {name}", { name })));
			}
			continue;
		}

		if (viaMarketplace) {
			// Exact match against installed marketplace plugin IDs (name@marketplace)
			try {
				await mktMgr.uninstallPlugin(name, flags.scope);
				console.log(
					chalk.green(`${currentTheme().symbols.symbol("status.success")} ${t("Uninstalled {name}", { name })}`),
				);
			} catch (err) {
				console.error(
					chalk.red(
						`${currentTheme().symbols.symbol("status.error")} ${t("Failed to uninstall {name}: {error}", { name, error: err })}`,
					),
				);
				process.exit(1);
			}
			continue;
		}

		// npm path. `bun uninstall` exits 0 for a package that is not a dependency, so an
		// unknown name would otherwise print a success line having removed nothing.
		const npmPlugins = await manager.list();
		if (!npmPlugins.some(p => p.name === name)) {
			console.error(
				chalk.red(
					`${currentTheme().symbols.symbol("status.error")} ${t("{name} is not installed", { name: rawName })}`,
				),
			);
			process.exit(1);
		}

		try {
			await manager.uninstall(name);
			if (flags.json) {
				console.log(JSON.stringify({ uninstalled: name }));
			} else {
				console.log(
					chalk.green(`${currentTheme().symbols.symbol("status.success")} ${t("Uninstalled {name}", { name })}`),
				);
			}
		} catch (err) {
			console.error(
				chalk.red(
					`${currentTheme().symbols.symbol("status.error")} ${t("Failed to uninstall {name}: {error}", { name, error: err })}`,
				),
			);
			process.exit(1);
		}
	}
}

async function handleList(manager: PluginManager, flags: { json?: boolean }): Promise<void> {
	const npmPlugins = await manager.list();
	const mktMgr = await makeMarketplaceManager();
	const mktPlugins = await mktMgr.listInstalledPlugins();

	if (flags.json) {
		console.log(JSON.stringify({ npm: npmPlugins, marketplace: mktPlugins }, null, 2));
		return;
	}

	if (npmPlugins.length === 0 && mktPlugins.length === 0) {
		console.log(chalk.dim(t("No plugins installed")));
		console.log(chalk.dim(t("\nInstall plugins with: {app} plugin install <package>", { app: APP_NAME })));
		return;
	}

	if (npmPlugins.length > 0) {
		console.log(chalk.bold(t("npm Plugins:\n")));
		for (const plugin of npmPlugins) {
			const status = plugin.enabled
				? chalk.green(currentTheme().symbols.symbol("status.enabled"))
				: chalk.dim(currentTheme().symbols.symbol("status.disabled"));
			const nameVersion = `${plugin.name}@${plugin.version}`;
			console.log(`${status} ${nameVersion}`);
			if (plugin.manifest.description) {
				console.log(chalk.dim(`  ${plugin.manifest.description}`));
			}
			if (plugin.enabledFeatures && plugin.enabledFeatures.length > 0) {
				console.log(chalk.dim(t("  Features: {features}", { features: plugin.enabledFeatures.join(", ") })));
			}
			if (plugin.manifest.features) {
				const availableFeatures = Object.keys(plugin.manifest.features);
				if (availableFeatures.length > 0) {
					const enabledSet = new Set(plugin.enabledFeatures ?? []);
					const featureDisplay = availableFeatures
						.map(f => (enabledSet.has(f) ? chalk.green(f) : chalk.dim(f)))
						.join(", ");
					console.log(chalk.dim(t("  Available: [{features}]", { features: featureDisplay })));
				}
			}
		}
	}

	if (mktPlugins.length > 0) {
		if (npmPlugins.length > 0) console.log();
		console.log(chalk.bold(t("Marketplace Plugins:\n")));
		for (const plugin of mktPlugins) {
			const entry = plugin.entries[0];
			const version = entry?.version ?? t("unknown");
			const shadowLabel = plugin.shadowedBy ? chalk.dim(t(" [shadowed]")) : "";
			const scopeLabel = chalk.dim(` (${plugin.scope})`);
			console.log(`  ${plugin.id} (${version})${scopeLabel}${shadowLabel}`);
		}
	}
}

async function handleLink(
	manager: PluginManager,
	paths: string[],
	flags: { json?: boolean; dryRun?: boolean },
): Promise<void> {
	if (paths.length === 0) {
		console.error(chalk.red(t("Usage: {app} plugin link <path>", { app: APP_NAME })));
		process.exit(1);
	}

	if (flags.dryRun) {
		printLinkPreview(paths[0], flags.json);
		return;
	}

	try {
		const result = await manager.link(paths[0]);

		if (flags.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(
				chalk.green(
					`${currentTheme().symbols.symbol("status.success")} ${t("Linked {name} from {spec}", { name: result.name, spec: paths[0] })}`,
				),
			);
		}
	} catch (err) {
		console.error(
			chalk.red(`${currentTheme().symbols.symbol("status.error")} ${t("Failed to link: {error}", { error: err })}`),
		);
		process.exit(1);
	}
}

async function handleDoctor(
	manager: PluginManager,
	flags: { json?: boolean; fix?: boolean; dryRun?: boolean },
): Promise<void> {
	if (flags.fix) refuseDryRun(flags, "doctor --fix");
	const checks = await manager.doctor({ fix: flags.fix });

	if (flags.json) {
		console.log(JSON.stringify(checks, null, 2));
		return;
	}

	console.log(chalk.bold(t("Plugin Health Check\n")));

	for (const check of checks) {
		const icon =
			check.status === "ok"
				? chalk.green(currentTheme().symbols.symbol("status.success"))
				: check.status === "warning"
					? chalk.yellow(currentTheme().symbols.symbol("status.warning"))
					: chalk.red(currentTheme().symbols.symbol("status.error"));
		console.log(`${icon} ${check.name}: ${check.message}`);
		if (check.fixed) {
			console.log(chalk.dim(`  ${currentTheme().symbols.symbol("nav.cursor")} ${t("Fixed")}`));
		}
	}

	const errors = checks.filter(c => c.status === "error" && !c.fixed).length;
	const warnings = checks.filter(c => c.status === "warning" && !c.fixed).length;
	const ok = checks.filter(c => c.status === "ok").length;
	const fixed = checks.filter(c => c.fixed).length;

	console.log("");
	console.log(
		t(
			fixed > 0
				? "Summary: {ok} ok, {warnings} warnings, {errors} errors, {fixed} fixed"
				: "Summary: {ok} ok, {warnings} warnings, {errors} errors",
			{ ok, warnings, errors, fixed },
		),
	);

	if (errors > 0) {
		if (!flags.fix) {
			console.log(chalk.dim(t("\nRun with --fix to attempt automatic repair")));
		}
		process.exit(1);
	}
}

async function handleFeatures(
	manager: PluginManager,
	args: string[],
	flags: { json?: boolean; enable?: string; disable?: string; set?: string; dryRun?: boolean },
): Promise<void> {
	if (args.length === 0) {
		console.error(
			chalk.red(
				t("Usage: {app} plugin features <plugin> [--enable f1,f2] [--disable f1] [--set f1,f2]", {
					app: APP_NAME,
				}),
			),
		);
		process.exit(1);
	}

	const pluginName = args[0];
	const plugin = await manager.getPlugin(pluginName, { path: path.join(getPluginsNodeModules(), pluginName) });

	if (!plugin) {
		console.error(chalk.red(t('Plugin "{plugin}" not found', { plugin: pluginName })));
		process.exit(1);
	}

	// Handle modifications
	if (flags.enable || flags.disable || flags.set) {
		let currentFeatures = new Set((await manager.getEnabledFeatures(pluginName)) ?? []);

		if (flags.set) {
			// --set replaces all features
			currentFeatures = new Set(
				flags.set
					.split(",")
					.map(f => f.trim())
					.filter(Boolean),
			);
		} else {
			if (flags.enable) {
				for (const f of flags.enable
					.split(",")
					.map(f => f.trim())
					.filter(Boolean)) {
					currentFeatures.add(f);
				}
			}
			if (flags.disable) {
				for (const f of flags.disable
					.split(",")
					.map(f => f.trim())
					.filter(Boolean)) {
					currentFeatures.delete(f);
				}
			}
		}

		refuseDryRun(flags, "features");
		await manager.setEnabledFeatures(pluginName, [...currentFeatures]);
		console.log(
			chalk.green(
				`${currentTheme().symbols.symbol("status.success")} ${t("Updated features for {plugin}", { plugin: pluginName })}`,
			),
		);
	}

	// Display current state
	const updatedFeatures = await manager.getEnabledFeatures(pluginName);

	if (flags.json) {
		console.log(
			JSON.stringify(
				{
					plugin: pluginName,
					enabledFeatures: updatedFeatures,
					availableFeatures: plugin.manifest.features ? Object.keys(plugin.manifest.features) : [],
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(chalk.bold(t("Features for {plugin}:\n", { plugin: pluginName })));

	if (!plugin.manifest.features || Object.keys(plugin.manifest.features).length === 0) {
		console.log(chalk.dim(t("  No optional features available")));
		return;
	}

	const enabledSet = new Set(updatedFeatures ?? []);
	for (const [name, feat] of Object.entries(plugin.manifest.features)) {
		const enabled = enabledSet.has(name);
		const icon = enabled
			? chalk.green(currentTheme().symbols.symbol("status.enabled"))
			: chalk.dim(currentTheme().symbols.symbol("status.disabled"));
		const defaultLabel = feat.default ? chalk.dim(t(" (default)")) : "";
		console.log(`${icon} ${name}${defaultLabel}`);
		if (feat.description) {
			console.log(chalk.dim(`    ${feat.description}`));
		}
	}
}

async function handleConfig(
	manager: PluginManager,
	args: string[],
	flags: { json?: boolean; local?: boolean; dryRun?: boolean },
): Promise<void> {
	if (args.length === 0) {
		console.error(
			chalk.red(
				t("Usage: {app} plugin config <list|get|set|delete|validate> <plugin> [key] [value]", {
					app: APP_NAME,
				}),
			),
		);
		process.exit(1);
	}

	const [subcommand, pluginName, key, ...valueArgs] = args;

	// Special case: validate doesn't need a plugin name
	if (subcommand === "validate") {
		await handleConfigValidate(manager, flags);
		return;
	}

	if (!pluginName) {
		console.error(chalk.red(t("Plugin name required")));
		process.exit(1);
	}

	const plugin = await manager.getPlugin(pluginName);

	if (!plugin) {
		console.error(chalk.red(t('Plugin "{plugin}" not found', { plugin: pluginName })));
		process.exit(1);
	}

	switch (subcommand) {
		case "list": {
			const settings = await manager.getPluginSettings(pluginName);
			const schema = plugin.manifest.settings || {};

			if (flags.json) {
				console.log(JSON.stringify({ settings, schema }, null, 2));
				return;
			}

			console.log(chalk.bold(t("Settings for {plugin}:\n", { plugin: pluginName })));

			if (Object.keys(schema).length === 0) {
				console.log(chalk.dim(t("  No settings defined")));
				return;
			}

			for (const [k, s] of Object.entries(schema)) {
				const value = settings[k] ?? s.default;
				const displayValue = s.secret && value ? "********" : String(value ?? chalk.dim(t("(not set)")));
				console.log(`  ${k}: ${displayValue}`);
				if (s.description) {
					console.log(chalk.dim(`    ${s.description}`));
				}
				if (s.env) {
					console.log(chalk.dim(t("    env: {env}", { env: s.env })));
				}
			}
			break;
		}

		case "get": {
			if (!key) {
				console.error(chalk.red(t("Key required")));
				process.exit(1);
			}

			const settings = await manager.getPluginSettings(pluginName);
			const schema = plugin.manifest.settings?.[key];
			const value = settings[key] ?? schema?.default;

			if (flags.json) {
				console.log(JSON.stringify({ [key]: value }));
			} else {
				const displayValue = schema?.secret && value ? "********" : String(value ?? t("(not set)"));
				console.log(displayValue);
			}
			break;
		}

		case "set": {
			if (!key) {
				console.error(chalk.red(t("Key required")));
				process.exit(1);
			}

			const valueStr = valueArgs.join(" ");
			const schema = plugin.manifest.settings?.[key];

			// Parse value according to type
			let value: unknown = valueStr;
			if (schema) {
				value = parseSettingValue(valueStr, schema);

				// Validate
				const validation = validateSetting(value, schema);
				if (!validation.valid) {
					console.error(chalk.red(validation.error!));
					process.exit(1);
				}
			}

			refuseDryRun(flags, "config set");
			await manager.setPluginSetting(pluginName, key, value);
			console.log(chalk.green(`${currentTheme().symbols.symbol("status.success")} ${t("Set {key}", { key })}`));
			break;
		}

		case "delete": {
			if (!key) {
				console.error(chalk.red(t("Key required")));
				process.exit(1);
			}

			refuseDryRun(flags, "config delete");
			await manager.deletePluginSetting(pluginName, key);
			console.log(chalk.green(`${currentTheme().symbols.symbol("status.success")} ${t("Deleted {key}", { key })}`));
			break;
		}

		default:
			console.error(chalk.red(t("Unknown config subcommand: {subcommand}", { subcommand })));
			console.error(chalk.dim(t("Valid subcommands: list, get, set, delete, validate")));
			process.exit(1);
	}
}

/**
 * Enumerate every installed plugin to validate — npm/link plugins from
 * {@link PluginManager.list} plus marketplace runtime packages, which `list()`
 * intentionally omits. Marketplace summaries are resolved through their trusted
 * install path; deduped by resolved package name using the same active-scope
 * precedence as runtime loading.
 */
async function collectPluginsForValidation(manager: PluginManager): Promise<InstalledPlugin[]> {
	const byName = new Map<string, InstalledPlugin>();
	for (const plugin of await manager.list()) {
		byName.set(plugin.name, plugin);
	}
	const mktMgr = await makeMarketplaceManager();
	for (const summary of await mktMgr.listInstalledPlugins()) {
		const entry = summary.entries[0];
		if (!entry) continue;
		const fallbackName = parsePluginId(summary.id)?.name ?? summary.id;
		const resolved = await manager.getPlugin(fallbackName, { path: entry.installPath });
		if (!resolved) continue;
		byName.set(resolved.name, (await manager.getPlugin(resolved.name)) ?? resolved);
	}
	return [...byName.values()];
}

async function handleConfigValidate(manager: PluginManager, flags: { json?: boolean }): Promise<void> {
	const plugins = await collectPluginsForValidation(manager);
	const results: Array<{ plugin: string; key: string; error: string }> = [];

	for (const plugin of plugins) {
		const settings = await manager.getPluginSettings(plugin.name);
		const schema = plugin.manifest.settings || {};

		for (const [key, s] of Object.entries(schema)) {
			const value = settings[key];
			if (value !== undefined) {
				const validation = validateSetting(value, s);
				if (!validation.valid) {
					results.push({ plugin: plugin.name, key, error: validation.error! });
				}
			}
		}
	}

	if (flags.json) {
		console.log(JSON.stringify({ valid: results.length === 0, errors: results }, null, 2));
		return;
	}

	if (results.length === 0) {
		console.log(chalk.green(`${currentTheme().symbols.symbol("status.success")} ${t("All settings valid")}`));
	} else {
		for (const { plugin, key, error } of results) {
			console.log(chalk.red(`${currentTheme().symbols.symbol("status.error")} ${plugin}.${key}: ${error}`));
		}
		process.exit(1);
	}
}

async function handleEnable(
	manager: PluginManager,
	plugins: string[],
	flags: { json?: boolean; scope?: "user" | "project"; dryRun?: boolean },
): Promise<void> {
	return handleSetEnabled(manager, plugins, flags, true);
}

async function handleDisable(
	manager: PluginManager,
	plugins: string[],
	flags: { json?: boolean; scope?: "user" | "project"; dryRun?: boolean },
): Promise<void> {
	return handleSetEnabled(manager, plugins, flags, false);
}

async function handleSetEnabled(
	manager: PluginManager,
	plugins: string[],
	flags: { json?: boolean; scope?: "user" | "project"; dryRun?: boolean },
	enabled: boolean,
): Promise<void> {
	const action = enabled ? "enable" : "disable";
	const successKey = enabled ? "Enabled {name}" : "Disabled {name}";
	const failureKey = enabled ? "Failed to enable {name}: {error}" : "Failed to disable {name}: {error}";
	const jsonKey = enabled ? "enabled" : "disabled";

	if (plugins.length === 0) {
		console.error(chalk.red(t("Usage: {app} plugin {action} <plugin> ...", { app: APP_NAME, action })));
		process.exit(1);
	}

	refuseDryRun(flags, action);

	const mktMgr = await makeMarketplaceManager();
	const installedPlugins = new Set((await mktMgr.listInstalledPlugins()).map(p => p.id));

	for (const name of plugins) {
		try {
			await setInstalledPluginEnabled(name, {
				enabled,
				scope: flags.scope,
				marketplaceIds: installedPlugins,
				marketplace: mktMgr,
				npm: manager,
			});
			if (flags.json) {
				console.log(JSON.stringify({ [jsonKey]: name }));
			} else {
				console.log(chalk.green(`${currentTheme().symbols.symbol("status.success")} ${t(successKey, { name })}`));
				if (!enabled)
					console.log(chalk.dim(`  ${t("Running sessions keep {name} until they restart.", { name })}`));
			}
		} catch (err) {
			console.error(
				chalk.red(`${currentTheme().symbols.symbol("status.error")} ${t(failureKey, { name, error: err })}`),
			);
			process.exit(1);
		}
	}
}
