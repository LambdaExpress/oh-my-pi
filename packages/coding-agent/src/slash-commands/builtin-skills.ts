import { errorMessage } from "@oh-my-pi/pi-utils";
import {
	deleteManagedSkill,
	getManagedSkillsDir,
	listManagedSkills,
	type ManagedSkillEntry,
} from "../autolearn/managed-skills";
import { subcommands } from "./helpers/spec-handlers";
import type { InteractiveModeContext } from "../modes/types";
import { SkillshareClient } from "../skillshare/client";
import {
	formatInstalledSkills,
	formatScriptApproval,
	formatSkillChanges,
	formatSkillSearch,
	installSkillPackages,
	listInstalledSkills,
	type SkillChange,
	type SkillInstallHooks,
	updateSkillPackages,
} from "../skillshare/installer";
import { shortenPath } from "../utils/render-utils";
import { t } from "../i18n";
import { clearSubmittedText } from "./helpers/draft";
import { parseSubcommand } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";

const USAGE = [
	"Skill registry (skills.omp.sh) commands:",
	"  /skills search <query>                        Search the registry",
	"  /skills install <@scope/name[@range]>… [-g]   Install into this project (-g: user-global)",
	"  /skills installed                             List installed registry skills",
	"  /skills update [@scope/name…] [-g]            Update within the ranges in skills.json",
	"",
	"Learned (auto-learn managed) skills:",
	"  /skills learned                               Review learned skills and their provenance",
	"  /skills forget <name>                         Delete a learned skill",
].join("\n");

/** Render the `/skills learned` review listing: each managed skill with its provenance. */
function formatManagedSkills(entries: readonly ManagedSkillEntry[]): string {
	const root = shortenPath(getManagedSkillsDir());
	if (entries.length === 0) return t("No learned skills in {path}.", { path: root });
	const lines = [t("Learned skills ({path}):", { path: root })];
	for (const entry of entries) {
		lines.push(`  ${entry.name} — ${entry.description || t("(no description)")}`);
		const provenance = entry.provenance;
		if (!provenance) {
			lines.push(`    ${t("no provenance recorded")}`);
			continue;
		}
		const details = [
			t("updated {date} via {generator}", {
				date: provenance.updated.slice(0, 10),
				generator: provenance.generator,
			}),
		];
		if (provenance.created) details.push(t("created {date}", { date: provenance.created.slice(0, 10) }));
		details.push(
			t(provenance.sessions.length === 1 ? "{count} session" : "{count} sessions", {
				count: provenance.sessions.length,
			}),
		);
		lines.push(`    ${details.join(" · ")}`);
		if (provenance.projects.length > 0) {
			lines.push(
				`    ${t("projects: {paths}", { paths: provenance.projects.map(project => shortenPath(project)).join(", ") })}`,
			);
		}
		const latestSession = provenance.sessions.at(-1);
		if (latestSession) lines.push(`    ${t("latest session: {id}", { id: latestSession })}`);
	}
	return lines.join("\n");
}

/** Split `<name…> [--global|-g]`; unknown flags are errors. */
function parseTargets(rest: string): { names: string[]; global: boolean } | { error: string } {
	const names: string[] = [];
	let global = false;
	for (const token of rest.split(/\s+/)) {
		if (!token) continue;
		if (token === "--global" || token === "-g") global = true;
		else if (token.startsWith("-"))
			return { error: `${t("Unknown option: {option}", { option: token })}\n\n${t(USAGE)}` };
		else names.push(token);
	}
	return { names, global };
}

async function withClient<T>(run: (client: SkillshareClient) => Promise<T>): Promise<T> {
	const client = await SkillshareClient.create();
	try {
		return await run(client);
	} finally {
		client.close();
	}
}

function tuiHooks(ctx: InteractiveModeContext): SkillInstallHooks {
	return {
		warn: message => ctx.showWarning(message),
		confirmScripts: request => ctx.showHookConfirm(t("Install skill with scripts?"), formatScriptApproval(request)),
	};
}

async function reportChanges(ctx: InteractiveModeContext, changes: SkillChange[]): Promise<void> {
	if (changes.length === 0) {
		ctx.showStatus(t("Registry skills are already up to date."));
		return;
	}
	await ctx.refreshSkillState();
	ctx.showStatus(formatSkillChanges(changes));
}

export const BUILTIN_SKILLS_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "skills",
		icon: "skill",
		description: "Search, install, and update registry skills; review learned skills",
		subcommands: subcommands({
			search: ["Search the skill registry", "<query>"],
			install: ["Install registry skills", "<@scope/name[@range]>… [--global]"],
			installed: "List installed registry skills",
			update: ["Update registry skills within their ranges", "[@scope/name…] [--global]"],
			learned: "Review learned (auto-learn) skills and their provenance",
			forget: ["Delete a learned skill", "<name>"],
		}),
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			clearSubmittedText(runtime);
			const { verb, rest } = parseSubcommand(command.args);
			const cwd = ctx.sessionManager.getCwd();
			try {
				switch (verb) {
					case "search": {
						if (!rest) {
							ctx.showError(t("Usage: /skills search <query>"));
							return;
						}
						const response = await withClient(client => client.search(rest));
						ctx.showStatus(formatSkillSearch(response));
						return;
					}
					case "install": {
						const targets = parseTargets(rest);
						if ("error" in targets) {
							ctx.showError(targets.error);
							return;
						}
						if (targets.names.length === 0) {
							ctx.showError(t("Usage: /skills install <@scope/name[@range]>… [--global]"));
							return;
						}
						ctx.showStatus(t("Installing {names}…", { names: targets.names.join(", ") }), { dim: true });
						const changes = await withClient(client =>
							installSkillPackages(
								client,
								{ specs: targets.names, global: targets.global, yes: false, cwd },
								tuiHooks(ctx),
							),
						);
						await reportChanges(ctx, changes);
						return;
					}
					case "installed": {
						ctx.showStatus(formatInstalledSkills(await listInstalledSkills(cwd)));
						return;
					}
					case "update": {
						const targets = parseTargets(rest);
						if ("error" in targets) {
							ctx.showError(targets.error);
							return;
						}
						ctx.showStatus(t("Checking the registry for updates…"), { dim: true });
						const changes = await withClient(client =>
							updateSkillPackages(client, { names: targets.names, global: targets.global, cwd }, tuiHooks(ctx)),
						);
						await reportChanges(ctx, changes);
						return;
					}
					case "learned": {
						ctx.showStatus(formatManagedSkills(await listManagedSkills()));
						return;
					}
					case "forget": {
						if (!rest || /\s/.test(rest)) {
							ctx.showError(t("Usage: /skills forget <name>"));
							return;
						}
						await deleteManagedSkill(rest);
						await ctx.refreshSkillState();
						ctx.showStatus(t('Forgot learned skill "{name}".', { name: rest }));
						return;
					}
					case "":
					case "help":
						ctx.showStatus(t(USAGE));
						return;
					default:
						ctx.showError(`${t("Unknown /skills subcommand: {verb}", { verb })}\n\n${t(USAGE)}`);
						return;
				}
			} catch (error) {
				ctx.showError(t("Skills: {error}", { error: errorMessage(error) }));
			}
		},
	},
];
