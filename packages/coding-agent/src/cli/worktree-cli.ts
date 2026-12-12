/** CLI presentation and explicit-path Git worktree creation. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Settings } from "../config/settings";
import { t } from "../i18n";
import { cfgIsolationBackend, cfgWorktreeClone } from "../task/settings";
import { formatIsolationBackend, parseIsolationBackend } from "../task/worktree";
import type { ManagedWorktree } from "../worktree/backend";
import { managedWorktrees } from "../worktree/worktrees";

export interface AddWorktreeOptions {
	cwd?: string;
	path: string;
	commit?: string;
	branch?: string;
	forceBranch?: string;
	detach: boolean;
	quiet: boolean;
}

export interface ListWorktreesOptions {
	json: boolean;
}

export interface ClearWorktreesOptions {
	/** Remove all managed entries, including live Git and ovnfs worktrees. */
	all: boolean;
	/** Print what would be removed without touching the filesystem. */
	dryRun: boolean;
	json: boolean;
}
export async function addWorktree(options: AddWorktreeOptions): Promise<void> {
	if (options.branch && options.forceBranch) {
		throw new Error(t("fatal: options '-b' and '-B' cannot be used together"));
	}
	const cwd = path.resolve(options.cwd ?? process.cwd());
	// The bash tool routes `git worktree add` here, so discovery stops at a bare repository (or a
	// `.git` dir) as git does; worktrees from it get a plain checkout, having no work tree to clone.
	const repository = vcs.requireGit(cwd, { gitDirs: true });
	const worktreePath = path.resolve(cwd, options.path);
	try {
		const stat = await fs.stat(worktreePath);
		const nonEmpty = !stat.isDirectory() || (await fs.readdir(worktreePath)).length > 0;
		if (nonEmpty) throw new Error(t("fatal: '{path}' already exists", { path: options.path }));
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	const settings = await Settings.init({ cwd });
	let ref: string;
	let detach = false;
	let createdBranch: string | undefined;
	if (options.branch || options.forceBranch) {
		const branch = options.branch ?? options.forceBranch;
		if (!branch) throw new Error(t("branch name is required"));
		await repository.createBranch(branch, options.commit ?? "HEAD", Boolean(options.forceBranch));
		ref = branch;
		createdBranch = branch;
	} else if (options.detach) {
		ref = options.commit ?? "HEAD";
		detach = true;
	} else if (options.commit) {
		ref = options.commit;
		detach = !(await repository.refExists(`refs/heads/${options.commit}`));
	} else {
		const branch = path.basename(worktreePath);
		if (!(await repository.refExists(`refs/heads/${branch}`))) {
			await repository.createBranch(branch, "HEAD", false);
			createdBranch = branch;
		}
		ref = branch;
	}

	const commit = await repository.commitDetails(ref);
	const shortSha = commit.sha.slice(0, 7);
	const subject = commit.message.split("\n", 1)[0];
	if (!options.quiet) {
		const preparation = createdBranch
			? t("new branch '{branch}'", { branch: createdBranch })
			: detach
				? t("detached HEAD {sha}", { sha: shortSha })
				: t("checking out '{ref}'", { ref });
		console.log(t("Preparing worktree ({preparation})", { preparation }));
	}
	const result = await repository.worktreeAdd(worktreePath, ref, {
		detach,
		clone: cfgWorktreeClone.get(settings),
		backend: parseIsolationBackend(cfgIsolationBackend.get(settings)),
	});
	if (!options.quiet) {
		console.log(t("HEAD is now at {sha} {subject}", { sha: shortSha, subject }));
		if (result.clonedWith != null) {
			console.log(
				t("Cloned from {repo} via {backend}, leaving out .git, other worktrees, and untracked .env files", {
					repo: repository.info().repoRoot,
					backend: formatIsolationBackend(result.clonedWith),
				}),
			);
		}
	}
	if (result.cloneError) {
		console.error(
			chalk.dim(t("warning: worktree clone fell back to plain checkout: {error}", { error: result.cloneError })),
		);
	}
	const hook = await vcs.runPostCheckoutHook(worktreePath, commit.sha);
	process.stderr.write(hook.stdout);
	process.stderr.write(hook.stderr);
	if (hook.exitCode !== 0) process.exitCode = hook.exitCode;
}

export async function listWorktrees(options: ListWorktreesOptions): Promise<void> {
	const entries = await managedWorktrees();
	if (options.json) {
		console.log(JSON.stringify(entries, null, 2));
		return;
	}
	if (entries.length === 0) {
		console.log(chalk.dim(t("No agent-managed worktrees found.")));
		return;
	}
	let live = 0;
	let orphaned = 0;
	for (const entry of entries) {
		const tag = entry.orphanReason ? chalk.yellow(t("orphaned")) : chalk.green(t("live").padEnd(8));
		const detail = formatEntryDetail(entry);
		console.log(`${tag}  ${entry.path}`);
		if (detail) console.log(`          ${chalk.dim(detail)}`);
		if (entry.orphanReason) orphaned += 1;
		else live += 1;
	}
	console.log(
		chalk.dim(
			`\n${t("{live} live · {orphaned} orphaned · {total} total", { live, orphaned, total: entries.length })}`,
		),
	);
}

export async function clearWorktrees(options: ClearWorktreesOptions): Promise<{ removed: number; failed: number }> {
	const entries = await managedWorktrees();
	const targets = options.all ? entries : entries.filter(entry => entry.orphanReason !== undefined);

	if (targets.length === 0) {
		if (options.json) {
			console.log(JSON.stringify({ removed: 0, kept: entries.length }));
		} else {
			console.log(chalk.dim(t(options.all ? "No worktrees to remove." : "No orphaned worktrees to remove.")));
		}
		return { removed: 0, failed: 0 };
	}

	if (options.dryRun) {
		if (options.json) {
			console.log(JSON.stringify({ wouldRemove: targets.map(t => t.path) }, null, 2));
		} else {
			for (const target of targets) {
				console.log(`${chalk.yellow(t("would remove"))}  ${target.path}`);
			}
			console.log(
				chalk.dim(
					`\n${t("{count} dir{s} would be removed.", {
						count: targets.length,
						s: targets.length === 1 ? "" : "s",
					})}`,
				),
			);
		}
		return { removed: 0, failed: 0 };
	}

	const results: { path: string; ok: boolean; error?: string }[] = [];
	for (const target of targets) {
		try {
			await target.remove();
			results.push({ path: target.path, ok: true });
		} catch (err) {
			results.push({ path: target.path, ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	}

	const succeeded = results.filter(r => r.ok).length;
	const failed = results.length - succeeded;

	if (options.json) {
		console.log(JSON.stringify({ removed: succeeded, failed, results }, null, 2));
		return { removed: succeeded, failed };
	}

	for (const result of results) {
		if (result.ok) {
			console.log(`${chalk.green(t("removed"))}  ${result.path}`);
		} else {
			console.log(`${chalk.red(t("failed").padEnd(7))}  ${result.path}`);
			if (result.error) console.log(`          ${chalk.dim(result.error)}`);
		}
	}
	const removedLabel = t("{count} removed", { count: succeeded });
	const failedSuffix = failed > 0 ? ` · ${chalk.red(t("{count} failed", { count: failed }))}` : "";
	console.log(chalk.dim(`\n${removedLabel}${failedSuffix}`));
	return { removed: succeeded, failed };
}

function formatEntryDetail(entry: ManagedWorktree): string {
	const parts: string[] = [];
	if (entry.kind === "pr-checkout") {
		const repo = entry.parentRepo ? path.basename(entry.parentRepo) : t("unknown repo");
		const branch = entry.branch ?? t("unknown branch");
		parts.push(`${repo} · ${branch}`);
	} else if (entry.kind === "ovnfs") {
		parts.push(`ovnfs · ${entry.parentRepo ?? t("unknown source")}${entry.branch ? ` · ${entry.branch}` : ""}`);
	} else if (entry.kind === "task-isolation") {
		parts.push(t("task-isolation sandbox"));
	} else if (entry.kind === "empty") {
		parts.push(t("legacy project shell"));
	} else {
		parts.push(t("unrecognized contents"));
	}
	if (entry.orphanReason) parts.push(t(entry.orphanReason));
	return parts.join(" — ");
}
