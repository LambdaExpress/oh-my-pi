/** @jsxImportSource @oh-my-pi/pi-tui */
/** A transfer's canonical progress, shared with ACP and background job lines. */
import type { ToolPresenter } from "./contract";
import { registerToolPresenter } from "./registry";
import { resultText } from "./default";
import {
	formatSshTransferSummary,
	isSshTransferToolDetails,
	type SshTransferToolDetails,
} from "../../tools/ssh-transfer-summary";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import "../styles/tools/ssh";

export interface SshTransferArgs {
	readonly op?: "upload" | "download";
	readonly host?: string;
	readonly local_path?: string;
	readonly remote_path?: string;
}

export interface SshSafeTerm {
	readonly look: "ssh-transfer" | "ssh-session";
	readonly title: string;
	readonly target?: string;
	readonly lines: readonly string[];
	readonly failed?: boolean;
}

function target(args: SshTransferArgs | undefined): string {
	return sanitizeDisplaySingleLine(
		`${args?.host ? `[${args.host}] ` : ""}${args?.local_path ?? ""} → ${args?.remote_path ?? ""}`,
	);
}

export const sshTransferPresenter: ToolPresenter<SshTransferArgs, SshTransferToolDetails> = {
	merge: true,
	activity(args, state) {
		const details = state?.result?.details;
		return {
			label: "SSH Transfer",
			detail: isSshTransferToolDetails(details)
				? formatSshTransferSummary(details, { compact: true })
				: target(args),
		};
	},
	call(args) {
		const detail = target(args);
		return {
			head: { title: "SSH Transfer", target: detail, targetKind: "text" },
			term: { look: "ssh-transfer", title: "SSH Transfer", target: detail, lines: [] } satisfies SshSafeTerm,
		};
	},
	result(result, _state, args) {
		const details = result.details;
		const lines = isSshTransferToolDetails(details)
			? formatSshTransferSummary(details).split("\n")
			: resultText(result).split("\n");
		return {
			head: { title: "SSH Transfer", target: target(args), targetKind: "text" },
			...(result.isError ? { tone: "error" as const } : {}),
			body: <text text={lines.join("\n")} wrap="word" />,
			term: {
				look: "ssh-transfer",
				title: "SSH Transfer",
				target: target(args),
				lines,
				failed: result.isError,
			} satisfies SshSafeTerm,
		};
	},
};

registerToolPresenter("ssh_transfer", sshTransferPresenter);
