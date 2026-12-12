import { errorMessage } from "@oh-my-pi/pi-utils";
import { t } from "../../i18n";
import type { TodoItem, TodoPhase } from "../../tools/details/todo";
import {
	applyOpsToPhases,
	getLatestTodoPhasesFromEntries,
	markdownToPhases,
	phasesToMarkdown,
	resolveTodoMarkdownPath,
} from "../../tools/todo";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { commandConsumed, parseSubcommand, usage } from "./parse";

type TodoMutationVerb = "done" | "drop" | "rm";

interface TodoTaskMatch {
	task: TodoItem;
	phase: TodoPhase;
}

export function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inQuote = false;
	for (let index = 0; index < input.length; index++) {
		const ch = input[index];
		if (ch === "\\" && index + 1 < input.length) {
			current += input[++index];
			continue;
		}
		if (ch === '"') {
			inQuote = !inQuote;
			continue;
		}
		if (!inQuote && /\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

export function titleCaseWords(text: string): string {
	return text
		.split(/\s+/)
		.filter(Boolean)
		.map(word => word[0].toUpperCase() + word.slice(1))
		.join(" ");
}

/** Capitalize first letter only — keeps acronyms / casing in the rest of the sentence intact. */
export function titleCaseSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return trimmed;
	return trimmed[0].toUpperCase() + trimmed.slice(1);
}

export function findPhaseFuzzy(phases: TodoPhase[], query: string): TodoPhase | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	const exact = phases.find(phase => phase.name.toLowerCase() === normalizedQuery);
	if (exact) return exact;
	const prefixMatches = phases.filter(phase => phase.name.toLowerCase().startsWith(normalizedQuery));
	if (prefixMatches.length === 1) return prefixMatches[0];
	const substringMatches = phases.filter(phase => phase.name.toLowerCase().includes(normalizedQuery));
	if (substringMatches.length === 1) return substringMatches[0];
	return undefined;
}

export function findTaskFuzzy(phases: TodoPhase[], query: string): TodoTaskMatch | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	const all = phases.flatMap(phase => phase.tasks.map(task => ({ task, phase })));
	const exact = all.find(match => match.task.content.toLowerCase() === normalizedQuery);
	if (exact) return exact;
	const matches = all.filter(match => match.task.content.toLowerCase().includes(normalizedQuery));
	if (matches.length === 1) return matches[0];
	const active = matches.filter(match => match.task.status === "in_progress" || match.task.status === "pending");
	if (active.length === 1) return active[0];
	return undefined;
}

function currentPhases(runtime: SlashCommandRuntime): TodoPhase[] {
	const fromEntries = getLatestTodoPhasesFromEntries(runtime.sessionManager.getBranch());
	return fromEntries.length > 0 ? fromEntries : runtime.session.getTodoPhases();
}

const TODO_HELP_TEXT = [
	"Usage: /todo <verb> [args]",
	"  /todo                              Show current todos",
	"  /todo edit                         (TUI only) open in $EDITOR",
	"  /todo copy                         Print todos as Markdown",
	"  /todo expand                       (TUI only) expand the sticky HUD",
	"  /todo collapse                     (TUI only) collapse the sticky HUD",
	"  /todo export [<path>]              Write todos to file (default: TODO.md)",
	"  /todo import [<path>]              Replace todos from file (default: TODO.md)",
	"  /todo append [<phase>] <task...>   Append a task",
	"  /todo start  <task>                Mark task in_progress (fuzzy match)",
	"  /todo done   [<task|phase>]        Mark task/phase/all completed",
	"  /todo drop   [<task|phase>]        Mark task/phase/all abandoned",
	"  /todo rm     [<task|phase>]        Remove task/phase/all",
];

async function handleTodoExportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const phases = currentPhases(runtime);
	if (phases.length === 0) {
		await runtime.output(t("No todos to export."));
		return;
	}
	let target: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		await Bun.write(target, phasesToMarkdown(phases));
	} catch (err) {
		return usage(t("Failed to write todos: {error}", { error: errorMessage(err) }), runtime);
	}
	await runtime.output(t("Wrote todos to {path}", { path: target }));
	return commandConsumed();
}

async function handleTodoImportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	let target: string;
	let content: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		content = await Bun.file(target).text();
	} catch (err) {
		return usage(t("Failed to read todos: {error}", { error: errorMessage(err) }), runtime);
	}
	const { phases, errors } = markdownToPhases(content);
	if (errors.length > 0)
		return usage(
			t("Could not parse {source}:\n  {errors}", { source: target, errors: errors.join("\n  ") }),
			runtime,
		);
	runtime.session.commitTodoPhases(phases);
	const taskCount = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
	await runtime.output(
		t("Imported {count} phase(s), {countTasks} task(s) from {source}.", {
			count: phases.length,
			countTasks: taskCount,
			source: target,
		}),
	);
	return commandConsumed();
}

async function handleTodoAppendCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const tokens = tokenize(restArgs);
	if (tokens.length === 0) return usage(t("Usage: /todo append [<phase>] <task...>"), runtime);
	const phaseName = tokens.length === 1 ? undefined : tokens[0];
	const content = titleCaseSentence(tokens.length === 1 ? tokens[0]! : tokens.slice(1).join(" "));
	const next = currentPhases(runtime).map(phase => ({ ...phase, tasks: phase.tasks.slice() }));
	let targetPhase = phaseName ? findPhaseFuzzy(next, phaseName) : next.at(-1);
	if (!targetPhase) {
		targetPhase = { name: phaseName ? titleCaseWords(phaseName) : "Todos", tasks: [] };
		next.push(targetPhase);
	}
	targetPhase.tasks.push({ content, status: "pending" });
	runtime.session.commitTodoPhases(next);
	await runtime.output(t("Appended to {phase}: {task}", { phase: targetPhase.name, task: content }));
}

async function handleTodoStartCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!restArgs) return usage(t("Usage: /todo start <task>"), runtime);
	const current = currentPhases(runtime);
	const hit = findTaskFuzzy(current, tokenize(restArgs).join(" ") || restArgs);
	if (!hit)
		return usage(t('No task matched "{query}". Use /todo to list current tasks.', { query: restArgs }), runtime);
	runtime.session.commitTodoPhases(applyOpsToPhases(current, [{ op: "start", task: hit.task.content }]).phases);
	await runtime.output(t("Started: {task}", { task: hit.task.content }));
}

const MUTATION_LABELS: Record<TodoMutationVerb, { all: string; task: string; phase: (name: string) => string }> = {
	done: {
		all: "Marked all tasks completed.",
		task: "Marked completed",
		phase: name => t("Marked phase {name} completed.", { name }),
	},
	drop: {
		all: "Marked all tasks abandoned.",
		task: "Marked abandoned",
		phase: name => t("Marked phase {name} abandoned.", { name }),
	},
	rm: { all: "Cleared all todos.", task: "Removed", phase: name => t("Removed phase: {name}", { name }) },
};

async function handleTodoMutationCommand(
	verb: TodoMutationVerb,
	restArgs: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const current = currentPhases(runtime);
	const labels = MUTATION_LABELS[verb];
	const target = restArgs.trim();
	const commit = async (phases: TodoPhase[], message: string): Promise<undefined> => {
		runtime.session.commitTodoPhases(phases);
		await runtime.output(message);
	};
	if (!target) {
		return commit(verb === "rm" ? [] : applyOpsToPhases(current, [{ op: verb }]).phases, t(labels.all));
	}
	const taskHit = findTaskFuzzy(current, target);
	if (taskHit) {
		const { phases } = applyOpsToPhases(current, [{ op: verb, task: taskHit.task.content }]);
		return commit(phases, t("{label}: {task}", { label: t(labels.task), task: taskHit.task.content }));
	}
	const phaseHit = findPhaseFuzzy(current, target);
	if (phaseHit) {
		const { phases } = applyOpsToPhases(current, [{ op: verb, phase: phaseHit.name }]);
		return commit(phases, labels.phase(phaseHit.name));
	}
	return usage(t('No task or phase matched "{query}".', { query: target }), runtime);
}

async function dispatchTodo(trimmed: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!trimmed) {
		const phases = currentPhases(runtime);
		await runtime.output(
			phases.length === 0
				? t("No todos. Use /todo append <task> to start one.")
				: phasesToMarkdown(phases).trimEnd(),
		);
		return;
	}
	const { verb, rest } = parseSubcommand(trimmed);
	switch (verb) {
		case "copy": {
			const phases = currentPhases(runtime);
			const markdown = phases.length === 0 ? "" : phasesToMarkdown(phases).trimEnd();
			await runtime.output(
				t("Copy not available in ACP mode; printing instead:\n\n{markdown}", {
					markdown: markdown || t("No todos."),
				}),
			);
			return;
		}
		case "export":
			return handleTodoExportCommand(rest, runtime);
		case "import":
			return handleTodoImportCommand(rest, runtime);
		case "append":
			return handleTodoAppendCommand(rest, runtime);
		case "start":
			return handleTodoStartCommand(rest, runtime);
		case "done":
		case "drop":
		case "rm":
			return handleTodoMutationCommand(verb, rest, runtime);
		case "edit":
			return usage(
				t("/todo edit requires the TUI editor; use /todo export then /todo import for non-interactive edits."),
				runtime,
			);
		case "expand":
		case "collapse":
			return usage(
				t("/todo {verb} controls the interactive HUD and is unavailable in this mode.", { verb }),
				runtime,
			);
		case "help":
		case "?":
			await runtime.output(TODO_HELP_TEXT.map(line => t(line)).join("\n"));
			return;
		default:
			return usage(t("Unknown /todo subcommand. Use append, start, done, drop, rm, copy, export, import."), runtime);
	}
}

/** ACP/text-mode `/todo` handler. Shared by both dispatchers via the spec. */
export async function handleTodoAcp(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	return (await dispatchTodo(command.args.trim(), runtime)) ?? commandConsumed();
}
