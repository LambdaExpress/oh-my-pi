/** @jsxImportSource @oh-my-pi/pi-tui */
/** SSH alias management renders a safe allowlist, never an argument or result object containing a password. */
import type { ToolPresenter } from "./contract";
import { registerToolPresenter } from "./registry";
import { resultText } from "./default";
import type { SshSessionHostView, SshSessionToolDetails } from "../../tools/ssh-session";
import type { SshSafeTerm } from "./ssh-transfer";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import "../styles/tools/ssh";

export interface SshSessionArgs {
	readonly op?: string;
	readonly name?: string;
	readonly host?: string;
	readonly username?: string | null;
	readonly port?: number | null;
	readonly password?: string | null;
}

function hostLine(host: Pick<SshSessionHostView, "name" | "host" | "username" | "port">): string {
	return sanitizeDisplaySingleLine(
		`${host.name}: ${host.username ? `${host.username}@` : ""}${host.host}${host.port ? `:${host.port}` : ""}`,
	);
}
function safeLines(args: SshSessionArgs | undefined): string[] {
	return args?.host
		? [
				hostLine({
					name: args.name ?? "",
					host: args.host,
					username: args.username ?? undefined,
					port: args.port ?? undefined,
				}),
			]
		: [];
}

export const sshSessionPresenter: ToolPresenter<SshSessionArgs, SshSessionToolDetails> = {
	merge: true,
	call(args) {
		const target = sanitizeDisplaySingleLine([args?.op, args?.name].filter(Boolean).join(" "));
		const lines = safeLines(args);
		return {
			head: { title: "SSH Session", target, targetKind: "text" },
			body: <text text={lines.join("\n")} wrap="word" />,
			term: { look: "ssh-session", title: "SSH Session", target, lines } satisfies SshSafeTerm,
		};
	},
	result(result, _state, args) {
		const lines = result.details?.host
			? [hostLine(result.details.host)]
			: result.details?.hosts
				? result.details.hosts.map(hostLine)
				: safeLines(args);
		if (result.isError) {
			const text = resultText(result);
			lines.push(
				typeof args?.password === "string" && args.password.length > 0
					? text.replaceAll(args.password, "[redacted]")
					: text,
			);
		}
		const target = sanitizeDisplaySingleLine([result.details?.op ?? args?.op, args?.name].filter(Boolean).join(" "));
		return {
			head: { title: "SSH Session", target, targetKind: "text" },
			...(result.isError ? { tone: "error" as const } : {}),
			body: <text text={lines.join("\n")} wrap="word" />,
			term: {
				look: "ssh-session",
				title: "SSH Session",
				target,
				lines,
				failed: result.isError,
			} satisfies SshSafeTerm,
		};
	},
};

registerToolPresenter("ssh_session", sshSessionPresenter);
