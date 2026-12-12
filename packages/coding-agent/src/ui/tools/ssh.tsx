/** @jsxImportSource @oh-my-pi/pi-tui */
/** SSH uses the shared shell run view; its host and full command remain literal tool data. */
import type { ToolPresenter, ToolView } from "./contract";
import { type BashDetails, shellPresenter } from "./bash";
import { registerToolPresenter } from "./registry";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";

export interface SshArgs {
	readonly host?: string;
	readonly command?: string;
}

const shell = shellPresenter<SshArgs>({ title: () => "SSH", command: args => args?.command, header: true });
function withHost(view: ToolView | undefined, args: SshArgs | undefined): ToolView | undefined {
	if (!view || !args?.host) return view;
	const host = `[${sanitizeDisplaySingleLine(args.host)}]`;
	return {
		...view,
		head: {
			...view.head,
			title: "SSH",
			target: host,
			targetKind: "text",
			...(args.command ? { meta: [args.command] } : {}),
		},
		term: { ...view.term, intent: host },
	};
}

export const sshPresenter: ToolPresenter<SshArgs, BashDetails> = {
	...shell,
	call: (args, state) => withHost(shell.call?.(args, state), args),
	result: (result, state, args) => withHost(shell.result?.(result, state, args), args),
	activity: args => ({
		label: "SSH",
		detail: args?.host ? `[${args.host}] ${args.command ?? ""}` : (args?.command ?? ""),
	}),
};

registerToolPresenter("ssh", sshPresenter);
