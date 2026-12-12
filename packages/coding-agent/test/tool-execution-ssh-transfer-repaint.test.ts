import { describe, expect, it } from "bun:test";
import type { ToolCommandRenderDispatch } from "../src/tools/details/tool-commands";
import type { SshTransferToolDetails } from "../src/tools/ssh-transfer-summary";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";
import { toolCallText } from "./helpers/tool-text";
import { useControllerEnv } from "./helpers/ucodingagen14";

useControllerEnv();

function result(
	percent: number,
	status: SshTransferToolDetails["status"],
	overrides: Partial<SshTransferToolDetails> = {},
) {
	const totalBytes = 1024 * 1024;
	const transferredBytes = (totalBytes * percent) / 100;
	const details: SshTransferToolDetails = {
		operation: "upload",
		host: "fixture",
		localPath: "/tmp/blob.bin",
		remotePath: "/srv/blob.bin",
		status,
		totalBytes,
		transferredBytes,
		percent,
		bytesPerSecond: 256 * 1024,
		averageBytesPerSecond: 256 * 1024,
		elapsedMs: percent * 40,
		...overrides,
	};
	return {
		content: [{ type: "text" as const, text: `${percent}%` }],
		details,
	};
}

/** Nonblank rows of the real ToolBlock terminal look. */
function rows(call: ToolCall, width = 100): string[] {
	return toolCallText(call, width)
		.split("\n")
		.filter(row => row.trim() !== "");
}

describe("ToolCall SSH transfer repaint", () => {
	it("replaces 25% with 75% and then the final frame on the same mounted terminal", () => {
		const ctx = createInteractiveModeContext();
		const call = ctx.presentToolCall({
			id: "tool-1",
			name: "ssh_transfer",
			args: { op: "upload", host: "fixture", local_path: "/tmp/blob.bin", remote_path: "/srv/blob.bin" },
			tool: undefined,
			cwd: process.cwd(),
		});
		const term = attachTerminal(ctx, { columns: 100, rows: 40 });
		try {
			call.setArgsComplete("tool-1");
			call.setExecutionStarted("tool-1");
			call.updateResult(result(25, "running"), true, "tool-1");
			term.render();
			expect(term.screen().join("\n")).toContain("25.0%");

			call.updateResult(result(75, "running"), true, "tool-1");
			term.render();
			const second = term.screen().join("\n");
			expect(second).toContain("75.0%");
			expect(second).not.toContain("25.0%");

			call.updateResult(result(100, "completed"), false, "tool-1");
			term.render();
			const final = term.screen().join("\n");
			expect(final).toContain("100.0%");
			expect(final).not.toContain("75.0%");
		} finally {
			term.dispose();
			ctx.shell.transcript.clear();
			ctx.shell.overlays.closeAll();
			ctx.shell.surface.dispose();
		}
	});

	it("keeps the upload filename and advancing progress bar on one folded row", () => {
		const call = new ToolCall({
			id: "upload",
			name: "ssh_transfer",
			args: {
				op: "upload",
				host: "fixture",
				local_path: "C:\\build\\output\\archives\\upload.zip",
				remote_path: "/srv/renamed.zip",
			},
		});
		call.setRowsFolded(true);
		try {
			const pending = rows(call);
			expect(pending).toHaveLength(1);
			expect(pending[0]).toContain("fixture");
			expect(pending[0]).toContain("upload.zip");
			call.setExecutionStarted();

			call.updateResult(result(25, "running", { localPath: "C:\\build\\output\\archives\\upload.zip" }), true);
			const first = rows(call);
			expect(first).toHaveLength(1);
			expect(first[0]).toContain("25.0%");
			expect(first[0]).toContain("██░░░░░░░░");
			expect(first[0]).toContain("upload.zip");

			call.updateResult(result(75, "running", { localPath: "C:\\build\\output\\archives\\upload.zip" }), true);
			const second = rows(call);
			expect(second).toHaveLength(1);
			expect(second[0]).toContain("75.0%");
			expect(second[0]).toContain("███████░░░");
			expect(second[0]).not.toContain("25.0%");

			call.updateResult(result(100, "completed", { localPath: "C:\\build\\output\\archives\\upload.zip" }), false);
			const completed = rows(call);
			expect(completed).toHaveLength(1);
			expect(completed[0]).toContain("100.0%");
			expect(completed[0]).toContain("██████████");
			expect(completed[0]).toContain("upload.zip");
		} finally {
			call.dispose();
		}
	});

	it("keeps a mounted download's raw payload and advancing progress in the native card", async () => {
		const args = {
			op: "download" as const,
			host: "fixture",
			local_path: "C:\\downloads\\saved.bin",
			remote_path: `/srv/${"long-directory/".repeat(10)}download.tar`,
		};
		const call = new ToolCall({
			id: "download",
			name: "bash",
			args: { command: 'ssh_transfer --op download --host fixture --local-path "$LOCAL" --remote-path "$REMOTE"' },
			shellVisualization: false,
		});
		call.setExpanded(true);
		const direct = new ToolCall({ id: "direct-download", name: "ssh_transfer", args });
		direct.setRowsFolded(true);
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => ToolBlock({ call }));
		try {
			expect(call.status()).toBe("pending");
			expect(JSON.stringify(ui.tree(ui.node("tool").id))).not.toMatch(/50\.0%|█|░/);
			call.setExecutionStarted();
			direct.setExecutionStarted();
			const snapshot = result(50, "running", {
				operation: "download",
				localPath: args.local_path,
				remotePath: args.remote_path,
				async: { state: "running", jobId: "download-job", type: "ssh_transfer" },
			});
			const dispatch: ToolCommandRenderDispatch = {
				tool: "ssh_transfer",
				mode: "execute",
				exitCode: 1,
				args,
				inner: snapshot.details,
			};
			const original = structuredClone({ args, snapshot });
			call.updateResult(
				{
					content: snapshot.content,
					details: { toolCommands: [dispatch] },
				},
				true,
			);
			const liveNative = JSON.stringify(ui.tree(ui.node("col", "tool-command-0").id));
			expect(liveNative).toContain("download.tar");
			expect(liveNative).toContain("50.0%");
			expect(liveNative).not.toContain("exit 1");
			direct.updateResult(snapshot, true);
			const live = rows(direct, 80);
			expect(live).toHaveLength(1);
			expect(live[0]).toContain("fixture");
			expect(live[0]).toContain("50.0%");
			expect(live[0]).toContain("█████░░░░░");
			expect(live[0]).toContain("download.tar");
			expect(live[0]).not.toContain("saved.bin");
			expect(Bun.stringWidth(live[0]!)).toBeLessThanOrEqual(80);

			const final = result(100, "completed", {
				operation: "download",
				localPath: args.local_path,
				remotePath: args.remote_path,
			});
			call.updateResult(
				{
					content: final.content,
					details: { exitCode: 0, toolCommands: [{ ...dispatch, exitCode: 0, inner: final.details }] },
				},
				false,
			);
			const completedNative = JSON.stringify(ui.tree(ui.node("col", "tool-command-0").id));
			expect(completedNative).toContain("100.0%");
			expect(completedNative).not.toContain("50.0%");
			direct.updateResult(final, false);
			const completed = rows(direct, 80);
			expect(completed).toHaveLength(1);
			expect(completed[0]).toContain("100.0%");
			expect({ args, snapshot }).toEqual(original);
		} finally {
			call.dispose();
			direct.dispose();
		}
	});

	it("keeps a mounted SSH transfer help request free of invented transfer progress", () => {
		const call = new ToolCall({
			id: "docs",
			name: "bash",
			args: { command: "ssh_transfer --help" },
			shellVisualization: false,
		});
		call.setExpanded(true);
		try {
			call.setExecutionStarted();
			call.updateResult(
				{
					content: [{ type: "text", text: "Upload or download a file" }],
					details: {
						exitCode: 0,
						toolCommands: [
							{ tool: "ssh_transfer", mode: "help", exitCode: 0 } satisfies ToolCommandRenderDispatch,
						],
					},
				},
				false,
			);
			const rendered = toolCallText(call);
			expect(rendered).toContain("--help");
			expect(rendered).not.toMatch(/%|█|░/);
		} finally {
			call.dispose();
		}
	});

	it("keeps an unknown mounted command's failure raw without inventing a transfer", () => {
		const call = new ToolCall({
			id: "unknown",
			name: "bash",
			args: { command: "missing_transfer" },
			shellVisualization: false,
		});
		call.setExpanded(true);
		try {
			call.setExecutionStarted();
			call.updateResult(
				{
					content: [{ type: "text", text: "UNKNOWN_TRANSFER_FAILURE" }],
					details: {
						exitCode: 1,
						toolCommands: [
							{ tool: "missing_transfer", mode: "execute", exitCode: 1 } satisfies ToolCommandRenderDispatch,
						],
					},
					isError: true,
				},
				false,
			);
			const rendered = toolCallText(call);
			expect(call.status()).toBe("error");
			expect(rendered).toContain("UNKNOWN_TRANSFER_FAILURE");
			expect(rendered).not.toMatch(/%|█|░/);
		} finally {
			call.dispose();
		}
	});
});
