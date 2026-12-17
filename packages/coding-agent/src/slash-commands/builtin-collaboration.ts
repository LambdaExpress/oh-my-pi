import * as fs from "node:fs/promises";
import { clearSubmittedText } from "./helpers/draft";
import { APP_NAME, errorMessage, formatAge } from "@oh-my-pi/pi-utils";
import { formatKeyHint } from "../ui/keys/hints";
import { CollabGuestLink } from "../collab/guest";
import type { CollabHost } from "../collab/host";
import { type CollabHostSnapshot, listCollabHosts } from "../collab/registry";
import { settings } from "../config/settings";
import { parseExportArgs } from "../export/html/args";
import { shareSession } from "../export/share";
import { t } from "../i18n";
import type { InteractiveModeContext } from "../modes/types";
import { feedback } from "../modes/view-model/chrome/status-notice";
import type { AgentSession } from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { extractLastCodeBlock, extractLastCommand, extractLastLink } from "../modes/view-model/overlays/copy-targets";
import { applyBrowserModeChange } from "../tools/browser";
import { sanitizeDisplayWarnings, shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { openPath } from "../utils/open";
import { copyToClipboard } from "../utils/clipboard";
import { CollabQrCode } from "../ui/transcript/figures/collab";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import { clearThen, inlineChoice, subcommands, thenClear } from "./helpers/spec-handlers";
import { formatDumpArchiveReport } from "../session/session-dump-format";
import type { SlashCommandSpec } from "./types";

import { cfgBrowserEnabled, cfgBrowserHeadless } from "../tools/browser/settings";
import { cfgShareRedactSecrets, cfgShareServerUrl, cfgShareStore } from "../commands/settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

/** Scheme-less display form of a collab browser deep link, OSC 8 linked to it. */
function collabBrowserLink(webLink: string, label?: string): string {
	const display = currentTheme().fg("accent", `\x1b[4m${label ?? webLink.replace(/^https?:\/\//, "")}\x1b[24m`);
	if (/[\x00-\x1f\x7f]/.test(webLink)) return display;
	return `\x1b]8;;${webLink}\x07${display}\x1b]8;;\x07`;
}

function bullet(): string {
	return currentTheme().fg("accent", currentTheme().symbols.symbol("format.bullet"));
}

/** Show the join hint printed by /collab (compact terminal link + clickable browser deep link) and its QR code. */
function showCollabLink(ctx: InteractiveModeContext, host: CollabHost, heading: string, view: boolean): void {
	const theme = currentTheme();
	const link = view ? host.viewLink : host.link;
	const webLink = view ? host.webViewLink : host.webLink;
	const hint = [
		// Keep the URL on the first row: under transcript pressure the status
		// block is clipped to rendered[0], which used to drop the join link.
		`${collabBrowserLink(webLink, t("Join in browser"))}  ${theme.fg("success", heading)}`,
		` ${bullet()} ${theme.fg("muted", view ? t("Watch from another terminal:") : t("Join from another terminal:"))} ${APP_NAME} join "${link}"`,
		` ${bullet()} ${theme.fg("muted", t("or any web browser:"))} ${collabBrowserLink(webLink)}`,
		theme.fg(
			"dim",
			view
				? t("Anyone with this link can watch the session but cannot prompt the agent.")
				: t("Anyone with the link can read the session and prompt the agent. Read-only link: /collab view"),
		),
	].join("\n");
	ctx.showStatus(hint, { dim: false });
	try {
		ctx.present(() => CollabQrCode({ url: webLink }));
	} catch (err) {
		ctx.showError(t("Failed to render collab QR code: {error}", { error: errorMessage(err) }));
	}
}

/** `/collab list` rows: registry strings come from other processes, so each is sanitized and width-bounded. */
function formatCollabHosts(hosts: CollabHostSnapshot[]): string {
	const theme = currentTheme();
	const lines = [
		theme.fg(
			"success",
			t(hosts.length === 1 ? "{count} active local Collab host" : "{count} active local Collab hosts", {
				count: hosts.length,
			}),
		),
	];
	for (const host of hosts) {
		const name = host.sessionName ? sanitizeDisplayLine(host.sessionName) : "";
		const sessionId = sanitizeDisplayLine(host.sessionId);
		const session = truncateToWidth(name ? `${name} (${sessionId})` : sessionId, TRUNCATE_LENGTHS.LONG);
		const guests = host.participants - 1;
		const room = [
			`gen ${host.generation}`,
			host.model ? sanitizeDisplayLine(`${host.model.provider}/${host.model.id}`) : t("no model"),
			t("started {age}", { age: formatAge(Math.round((Date.now() - host.startedAt) / 1000)) || t("just now") }),
		].join(", ");
		const detail = [
			`pid ${host.pid}`,
			t(guests === 1 ? "{count} guest" : "{count} guests", { count: guests }),
			t(host.access),
			host.relayConnected ? t("relay connected") : t("relay reconnecting"),
			...(host.inputRequired ? [t("input required")] : []),
			...(host.busy === null ? [] : [host.busy ? t("working") : t("idle")]),
			truncateToWidth(sanitizeDisplayLine(shortenPath(host.cwd)), TRUNCATE_LENGTHS.TITLE),
		].join(", ");
		lines.push(
			truncateToWidth(` ${bullet()} ${session} ${theme.fg("muted", `— ${room}`)}`, TRUNCATE_LENGTHS.LINE),
			truncateToWidth(`   ${theme.fg("muted", detail)}`, TRUNCATE_LENGTHS.LINE),
			`   ${theme.fg("dim", `${APP_NAME} collab link ${host.instanceId}${host.access === "view" ? " --view" : ""}`)}`,
		);
	}
	return lines.join("\n");
}

/** `/advisor`, bare/`toggle`/`on`/`off`: apply the switch and return the reply; `warn` receives config warnings. */
async function toggleAdvisor(
	verb: string,
	session: AgentSession,
	warn: (text: string) => Promise<void> | void,
): Promise<string> {
	if (verb === "off" || (verb !== "on" && session.isAdvisorEnabled())) {
		session.setAdvisorEnabled(false);
		return t("Advisor disabled.");
	}
	let active: boolean;
	if (session.isAdvisorEnabled()) {
		active = session.setAdvisorEnabled(true);
	} else {
		const { warnings } = await session.reloadAdvisorConfigs();
		active = session.setAdvisorEnabled(true);
		if (warnings.length > 0) await warn(`WATCHDOG.yml: ${sanitizeDisplayWarnings(warnings).join("; ")}`);
	}
	return active
		? t("Advisor enabled.")
		: t("Advisor setting enabled, but no model is assigned to the 'advisor' role.");
}

const ADVISOR_TOGGLES = ["", "toggle", "on", "off"];
const ADVISOR_USAGE = "Usage: /advisor [on|off|status|dump [raw]|configure]";

/** Next `browser.headless` value for a `/browser` argument, or `undefined` for an unknown one. */
function nextBrowserHeadless(arg: string, current: boolean): boolean | undefined {
	if (!arg) return !current;
	if (arg === "headless" || arg === "hidden") return true;
	if (arg === "visible" || arg === "show" || arg === "headful") return false;
}

/** What `/copy <arg>` copies from the conversation, a "nothing to copy" message, or `undefined` for an unknown target. */
function copyTarget(arg: string, ctx: InteractiveModeContext): { text: string; status: string } | string | undefined {
	const messages = ctx.viewSession.messages;
	switch (arg) {
		case "code": {
			const block = extractLastCodeBlock(messages);
			return block ? { text: block.code, status: t("Copied code block to clipboard") } : t("No code block to copy.");
		}
		case "cmd":
		case "command": {
			const command = extractLastCommand(messages);
			if (!command) return t("No command to copy.");
			return {
				text: command.code,
				status: t("Copied {kind} to clipboard", { kind: command.kind === "bash" ? "bash command" : "eval code" }),
			};
		}
		case "link":
		case "url": {
			const link = extractLastLink(messages);
			return link ? { text: link.href, status: t("Copied link to clipboard") } : t("No link to copy.");
		}
	}
}

export const BUILTIN_COLLABORATION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "advisor",
		inline: true,
		icon: "advisor",
		description: "Toggle the advisor (a second model that reviews each turn and injects notes)",
		acpDescription: "Toggle advisor",
		acpInputHint: "[on|off|status|dump [raw]|configure]",
		subcommands: subcommands({
			on: inlineChoice("Enable the advisor"),
			off: inlineChoice("Disable the advisor"),
			status: inlineChoice("Show advisor status"),
			dump: inlineChoice("Copy the advisor's transcript to clipboard", "[raw]"),
			configure: inlineChoice("Open the advisor configuration editor (TUI)"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const session = runtime.ctx.viewSession;
			if (!isLocalAgentSession(session)) return undefined;
			const stats = session.getAdvisorStats();
			if (stats.active && stats.advisors.length > 1) {
				return t("Advisor: on ({count} advisors)", { count: stats.advisors.length });
			}
			if (stats.active && stats.model) {
				return t("Advisor: on ({model})", { model: `${stats.model.provider}/${stats.model.id}` });
			}
			if (stats.configured) return t("Advisor: configured, no model");
			return t("Advisor: off");
		},
		handle: async (command, runtime) => {
			const { session } = runtime;
			const { verb, rest } = parseSubcommand(command.args);
			if (ADVISOR_TOGGLES.includes(verb)) {
				await runtime.output(await toggleAdvisor(verb, session, text => runtime.output(text)));
			} else if (verb === "status") await runtime.output(session.formatAdvisorStatus());
			else if (verb === "dump") {
				const text = session.formatAdvisorHistoryAsText({ compact: rest.toLowerCase() !== "raw" });
				await runtime.output(text ?? t("Advisor is not active for this session."));
			} else if (verb === "configure") {
				await runtime.output(
					t("/advisor configure opens an interactive editor and is only available in the interactive TUI."),
				);
			} else return usage(t(ADVISOR_USAGE), runtime);
		},
		handleTui: thenClear(async (ctx, command) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (ADVISOR_TOGGLES.includes(verb)) {
				const session = ctx.commandSession();
				if (!session) return;
				ctx.showStatus(await toggleAdvisor(verb, session, text => ctx.showWarning(text)));
				ctx.statusLine.refresh();
			} else if (verb === "status") await ctx.handleAdvisorStatusCommand();
			else if (verb === "dump") await ctx.handleAdvisorDumpCommand(rest.toLowerCase() === "raw");
			else if (verb === "configure") ctx.showAdvisorConfigure();
			else ctx.showStatus(t(ADVISOR_USAGE));
		}),
	},
	{
		name: "export",
		icon: "export",
		description: "Export session to HTML file",
		inlineHint: "[--themes] [path]",
		allowArgs: true,
		handle: async (command, runtime) => {
			try {
				const { outputPath, useUserThemes } = parseExportArgs(command.args);
				if (outputPath === "--copy" || outputPath === "clipboard" || outputPath === "copy") {
					return usage(t("Use /dump to copy the session to clipboard."), runtime);
				}
				const filePath = await runtime.session.exportToHtml(outputPath, useUserThemes);
				await runtime.output(t("Session exported to: {path}", { path: filePath }));
			} catch (err) {
				return usage(t("Failed to export session: {error}", { error: errorMessage(err) }), runtime);
			}
		},
		handleTui: thenClear((ctx, command) => ctx.handleExportCommand(command.text)),
	},
	{
		name: "trace",
		icon: "stats",
		description: "Open this session's trace in the stats dashboard",
		handle: async (_command, runtime) => {
			const sessionFile = runtime.session.sessionFile;
			if (!sessionFile) {
				await runtime.output(t("No session file yet — send a message first."));
				return;
			}
			try {
				// Lazy: the stats dashboard (server + sqlite) loads on demand only,
				// matching src/cli/stats-cli.ts, to keep CLI startup fast.
				const { formatStatsDashboardUrl, startServer } = await import("@oh-my-pi/omp-stats");
				const { hostname, port } = await startServer();
				await runtime.output(
					`${formatStatsDashboardUrl(hostname, port)}/#/traces?s=${encodeURIComponent(sessionFile)}`,
				);
			} catch (err) {
				return usage(t("Failed to open trace: {error}", { error: errorMessage(err) }), runtime);
			}
		},
		handleTui: thenClear(ctx => ctx.handleTraceCommand()),
	},
	{
		name: "dump",
		icon: "clipboard",
		description: "Copy session transcript to clipboard (and write LLM request JSON to tmp)",
		acpDescription: "Return full transcript as plain text, with LLM request JSON path",
		acpInputHint: "[all|anon]",
		subcommands: subcommands({
			all: "Write a zip with the main transcript, LLM request JSON, and one file per subagent",
			anon: "Write a zip of anonymized session JSONL (contents redacted, metadata kept) plus subagents",
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { session } = runtime;
			const { verb } = parseSubcommand(command.args);
			if (verb === "all" || verb === "anon") {
				const archive =
					verb === "all"
						? await session.dumpSessionArchiveToTmpDir()
						: await session.dumpAnonymizedArchiveToTmpDir();
				await runtime.output(archive ? formatDumpArchiveReport(archive).join("\n") : t("No messages to dump yet."));
				return;
			}
			if (verb) return usage(t("Usage: /dump [all|anon]"), runtime);
			const text = session.formatSessionAsText();
			if (!text) {
				await runtime.output(t("No messages to dump yet."));
				return;
			}
			// The sidecar is best-effort; the transcript is output regardless.
			const sidecarPath = await session.dumpLlmRequestToTmpDir().catch(() => undefined);
			const lines = [text];
			if (sidecarPath) {
				lines.push(
					"",
					t("LLM request JSON: {path}", { path: sidecarPath }),
					t("This file persists on disk and may contain raw context/secrets — treat accordingly."),
				);
			}
			await runtime.output(lines.join("\n"));
		},
		handleTui: thenClear(async (ctx, command) => {
			const { verb } = parseSubcommand(command.args);
			if (verb === "all") await ctx.handleDumpAllCommand();
			else if (verb === "anon") await ctx.handleDumpAnonCommand();
			else if (verb) ctx.showStatus(t("Usage: /dump [all|anon]"));
			else await ctx.handleDumpCommand();
		}),
	},
	{
		name: "share",
		icon: "share",
		description: "Share session via an encrypted link (share server or secret gist)",
		handle: async (_command, runtime) => {
			try {
				const result = await shareSession(runtime.sessionManager, {
					serverUrl: cfgShareServerUrl.get(runtime.settings),
					store: cfgShareStore.get(runtime.settings),
					state: runtime.session.state,
					obfuscator: cfgShareRedactSecrets.get(runtime.settings) ? runtime.session.obfuscator : undefined,
				});
				const lines = [t("Share URL: {url}", { url: result.url })];
				if (result.gistUrl) lines.push(t("Gist: {url}", { url: result.gistUrl }));
				if (result.truncated) lines.push(t("Note: large content was trimmed to fit the share size limit."));
				await runtime.output(lines.join("\n"));
			} catch (err) {
				return usage(t("Failed to share session: {error}", { error: errorMessage(err) }), runtime);
			}
		},
		handleTui: thenClear(ctx => ctx.handleShareCommand()),
	},
	{
		name: "collab",
		icon: "broadcast",
		description: "Share this session live via a relay",
		inlineHint: "[start|view|list|stop|status] [relayUrl]",
		subcommands: subcommands({
			view: "Share a read-only link (guests can watch, not prompt)",
			list: "List active local Collab hosts (no links; use `omp collab link`)",
			status: "Show link + participants",
			stop: "Stop sharing",
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const host = runtime.ctx.collabController.host;
			if (host) {
				return t("Collab: hosting ({count} guests)", {
					count: Math.max(0, host.participants.length - 1),
				});
			}
			if (runtime.ctx.collabGuest?.readOnly) return t("Collab: read-only guest");
			if (runtime.ctx.collabGuest) return t("Collab: guest");
			return t("Collab: off");
		},
		handleTui: clearThen(async (ctx, command) => {
			const args = command.args.trim();
			const { verb, rest } = parseSubcommand(args);
			if (verb === "stop") {
				await ctx.collabController.stop("host stopped");
				ctx.showStatus(t("Collab stopped"));
				return;
			}
			if (verb === "status") {
				const host = ctx.collabController.host;
				if (host) {
					const names = host.participants.map(p =>
						p.role === "host" ? `${p.name} (host)` : p.readOnly ? `${p.name} (view-only)` : p.name,
					);
					const link = host.access === "view" ? host.webViewLink : host.webLink;
					ctx.showStatus(
						t("Collab: {names} — {link}", {
							names: names.join(", "),
							link: collabBrowserLink(link),
						}),
					);
				} else if (ctx.collabGuest) {
					ctx.showStatus(
						ctx.collabGuest.readOnly
							? t("In a collab session as a read-only guest (/leave to exit)")
							: t("In a collab session as a guest (/leave to exit)"),
					);
				} else {
					ctx.showStatus(t("Not in a collab session"));
				}
				return;
			}
			if (verb === "list") {
				// Same registry as `omp collab list`: metadata only, never a link. A
				// link is a deliberate per-host act (`omp collab link <id> [--view]`),
				// so a listing can be shown or logged without granting anything.
				if (rest.trim()) {
					ctx.showError(
						t("Usage: /collab list — for links or JSON use `{app} collab link|list`", { app: APP_NAME }),
					);
					return;
				}
				let hosts: CollabHostSnapshot[];
				try {
					hosts = await listCollabHosts();
				} catch (err) {
					const message = sanitizeDisplayLine(
						t("Failed to list collab hosts: {error}", { error: errorMessage(err) }),
					);
					ctx.showError(truncateToWidth(message, TRUNCATE_LENGTHS.LINE));
					return;
				}
				if (hosts.length === 0) ctx.showStatus(t("No active Collab hosts"));
				else ctx.showStatus(formatCollabHosts(hosts), { dim: false });
				return;
			}
			if (ctx.collabGuest) {
				ctx.showError(t("Already in a collab session as a guest (/leave first)"));
				return;
			}
			const view = verb === "view";
			const existing = ctx.collabController.host;
			let host: CollabHost;
			try {
				host = await ctx.collabController.start({
					access: view ? "view" : "control",
					relay: verb === "start" || view ? rest : args,
				});
			} catch (err) {
				ctx.showError(t("Failed to start collab session: {error}", { error: errorMessage(err) }));
				return;
			}
			let heading = existing ? t("Collab session restarted with control access") : t("Collab session started!");
			if (host === existing) heading = view ? t("Read-only collab session active") : t("Collab session active");
			showCollabLink(ctx, host, heading, view);
		}),
	},
	{
		name: "join",
		icon: "signIn",
		description: "Join a shared collab session",
		inlineHint: "<link>",
		allowArgs: true,
		handleTui: clearThen(async (ctx, command) => {
			const link = command.args.trim();
			if (!link) {
				ctx.showError(t("Usage: /join <link>"));
				return;
			}
			if (ctx.collabGuest) {
				ctx.showError(t("Already in a collab session (/leave first)"));
				return;
			}
			try {
				// Stop stale/ending ownership and cancel pending starts, not a live room.
				if (!ctx.collabController.host) await ctx.collabController.stop("joining another session");
				// Recheck after teardown: a concurrent manual start may have won.
				if (ctx.collabController.host) {
					ctx.showError(t("Stop hosting first (/collab stop)"));
					return;
				}
				await new CollabGuestLink(ctx).join(link);
			} catch (err) {
				ctx.showError(t("Failed to join collab session: {error}", { error: errorMessage(err) }));
			}
		}),
	},
	{
		name: "leave",
		icon: "signOut",
		description: "Leave the collab session",
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.collabController.host) return t("Leave collab: hosting");
			if (runtime.ctx.collabGuest) return t("Leave collab: guest");
			return t("Leave collab: not in collab");
		},
		handleTui: clearThen(async ctx => {
			if (ctx.collabGuest) {
				await ctx.collabGuest.leave("left");
				return;
			}
			const wasHosting = ctx.collabController.host !== undefined;
			await ctx.collabController.stop("host stopped");
			ctx.showStatus(wasHosting ? t("Collab stopped") : t("Not in a collab session"));
		}),
	},
	{
		name: "browser",
		icon: "globe",
		description: "Toggle browser eval-prelude headless vs visible mode",
		acpInputHint: "[headless|visible]",
		subcommands: subcommands({
			headless: "Switch to headless mode",
			visible: "Switch to visible mode",
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgBrowserEnabled.get(runtime.ctx.settings)) return t("Browser: disabled");
			return cfgBrowserHeadless.get(runtime.ctx.settings) ? t("Browser: headless") : t("Browser: visible");
		},
		handle: async (command, runtime) => {
			if (!cfgBrowserEnabled.get(runtime.settings)) {
				return usage(t("Browser capability is disabled (enable in settings)."), runtime);
			}
			const next = nextBrowserHeadless(command.args.toLowerCase(), cfgBrowserHeadless.get(runtime.settings));
			if (next === undefined) return usage(t("Usage: /browser [headless|visible]"), runtime);
			cfgBrowserHeadless.set(runtime.settings, next);
			try {
				await applyBrowserModeChange(next);
			} catch (err) {
				// Setting was already mutated; surface the failure so the
				// user knows the browser is in an inconsistent state.
				await runtime.output(
					t("Browser mode set to {mode}, but applying it failed: {error}", {
						mode: next ? "headless" : "visible",
						error: errorMessage(err),
					}),
				);
				return commandConsumed({ failed: true });
			}
			await runtime.output(t("Browser mode: {mode}", { mode: next ? "headless" : "visible" }));
		},
		handleTui: thenClear(async (ctx, command) => {
			if (!cfgBrowserEnabled.get(settings)) {
				ctx.showWarning(t("Browser capability is disabled (enable in settings)"));
				return;
			}
			const next = nextBrowserHeadless(command.args.toLowerCase(), cfgBrowserHeadless.get(settings));
			if (next === undefined) {
				ctx.showStatus(t("Usage: /browser [headless|visible]"));
				return;
			}
			cfgBrowserHeadless.set(settings, next);
			try {
				await applyBrowserModeChange(next);
			} catch (error) {
				ctx.showWarning(t("Failed to apply the browser mode: {error}", { error: errorMessage(error) }));
				return;
			}
			ctx.showStatus(t("Browser mode: {mode}", { mode: next ? "headless" : "visible" }));
		}),
	},
	{
		name: "copy",
		icon: "copy",
		description: "Pick text or code from the conversation to copy",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			const arg = command.args.trim().toLowerCase();
			if (!arg) {
				clearSubmittedText(runtime);
				await ctx.showCopySelector();
				return;
			}
			if (arg === "local") {
				// Created first, so the copied path is one to cd into or drop files in.
				const localRoot = ctx.session.localRoot;
				await fs.mkdir(localRoot, { recursive: true });
				await copyToClipboard(localRoot);
				ctx.showStatus(t("Copied {path} to clipboard", { path: shortenPath(localRoot) }), feedback.receipt);
			} else {
				const target = copyTarget(arg, ctx);
				if (typeof target === "object") {
					await copyToClipboard(target.text);
					ctx.showStatus(target.status, feedback.receipt);
				} else ctx.showStatus(target ?? t("Usage: /copy [code|cmd|link|local]"));
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "open",
		icon: "globe",
		description: "Open the last link from the conversation in your browser (or pick one with /copy)",
		allowArgs: true,
		handleTui: thenClear((ctx, command) => {
			const arg = command.args.trim().toLowerCase();
			if (arg && arg !== "link" && arg !== "url") {
				ctx.showStatus(
					t("Usage: /open [link]  (pick a specific link: /copy, {right} blocks, {open})", {
						right: formatKeyHint("right"),
						open: formatKeyHint("o"),
					}),
				);
				return;
			}
			const link = extractLastLink(ctx.viewSession.messages);
			if (!link) {
				ctx.showStatus(t("No link to open."));
				return;
			}
			openPath(link.href);
			ctx.showStatus(t("Opening {url}", { url: link.href }));
		}),
	},
];
