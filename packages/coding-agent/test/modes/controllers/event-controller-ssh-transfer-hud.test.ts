import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { EventController } from "../../../src/modes/controllers/event-controller";
import type { AsyncJobSnapshotItem } from "../../../src/session/agent-session-types";
import type { SshTransferToolDetails } from "../../../src/tools/ssh-transfer-summary";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { feed, toolStart } from "../../helpers/tcodingagen17";
import { blockText } from "../../helpers/transcript-text";

function transferDetails(
	status: SshTransferToolDetails["status"],
	percent = status === "completed" ? 100 : 25,
): SshTransferToolDetails {
	return {
		operation: "upload",
		host: "fixture",
		localPath: "/tmp/blob.bin",
		remotePath: "/srv/blob.bin",
		status,
		totalBytes: 1024 * 1024,
		transferredBytes: (1024 * 1024 * percent) / 100,
		percent,
		bytesPerSecond: 128 * 1024,
		averageBytesPerSecond: 128 * 1024,
		elapsedMs: 2000,
		async: { state: status === "completed" ? "completed" : "running", jobId: "bg_1", type: "ssh_transfer" },
	};
}

function transferJob(
	status: AsyncJobSnapshotItem["status"],
	options: { percent?: number; settled?: boolean } = {},
): AsyncJobSnapshotItem {
	return {
		id: "bg_1",
		type: "ssh_transfer",
		status,
		label: "upload blob",
		startTime: 100,
		toolCallId: "tool-1",
		progress: {
			text: "transfer progress",
			details: { ...transferDetails(status === "running" ? "running" : "completed", options.percent) },
			updatedAt: 200,
		},
		...(options.settled ? { settledAt: 300 } : {}),
	};
}

function consumedResult(toolName: string, status: AsyncJobSnapshotItem["status"]) {
	return {
		type: "tool_execution_end",
		toolCallId: "consumer-1",
		toolName,
		isError: false,
		result: {
			content: [{ type: "text", text: "jobs observed" }],
			details: { jobs: [{ id: "bg_1", type: "ssh_transfer", status }] },
		},
	};
}

describe("EventController SSH transfer job lines", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		initTheme();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	function fixture() {
		const ctx = createInteractiveModeContext({ session: { isStreaming: true } });
		return { ctx, controller: new EventController(ctx), jobs: ctx.hud.jobs, scope: ctx.session.getAgentScopeId() };
	}

	it("repaints the same transcript card as its background transfer advances", async () => {
		const { ctx, controller, jobs } = fixture();
		await feed(
			controller,
			toolStart("tool-1", "ssh_transfer", {
				op: "upload",
				host: "fixture",
				local_path: "/tmp/blob.bin",
				remote_path: "/srv/blob.bin",
				async: true,
			}),
		);
		const card = ctx.pendingTools.get("tool-1");
		if (!card) throw new Error("SSH transfer card was not created");
		const block = ctx.shell.transcript.blocks().find(candidate => {
			const entry = ctx.transcriptEntry(candidate);
			return entry?.kind === "tool" && entry.tool === card;
		});
		if (!block) throw new Error("SSH transfer has no owned transcript block");
		try {
			await feed(controller, {
				type: "tool_execution_end",
				toolCallId: "tool-1",
				toolName: "ssh_transfer",
				isError: false,
				result: { content: [{ type: "text", text: "started" }], details: transferDetails("running", 0) },
			});
			await feed(controller, { type: "async_job_update", job: transferJob("running", { percent: 75 }) });
			expect(blockText(block)).toContain("75.0%");
			expect(blockText(block)).not.toContain("0.0%");
			expect(jobs.lines().map(line => line.id)).toEqual(["bg_1"]);
			expect(jobs.lines()[0]?.tail).toContain("75.0%");
			await feed(controller, {
				type: "async_job_update",
				job: transferJob("completed", { percent: 100, settled: true }),
			});
			expect(blockText(block)).toContain("100.0%");
			expect(blockText(block)).not.toContain("75.0%");
			expect(jobs.lines()[0]?.status).toBe("success");
			expect(
				ctx.shell.transcript.blocks().filter(candidate => {
					const entry = ctx.transcriptEntry(candidate);
					return entry?.kind === "tool" && entry.tool === card;
				}),
			).toEqual([block]);
		} finally {
			card.seal();
		}
	});

	it("keeps a running wait snapshot and clears a settled jobs response", async () => {
		const { controller, jobs, scope } = fixture();
		jobs.updateTransfer(transferJob("running"), scope);
		await feed(controller, consumedResult("wait", "running"));
		expect(jobs.lines().map(line => line.id)).toEqual(["bg_1"]);
		jobs.updateTransfer(transferJob("completed", { settled: true }), scope);
		await feed(controller, consumedResult("jobs", "completed"));
		expect(jobs.lines()).toEqual([]);
	});

	it("clears the settled result delivered by a nested mounted jobs command", async () => {
		const { controller, jobs, scope } = fixture();
		jobs.updateTransfer(transferJob("completed", { settled: true }), scope);
		await feed(controller, {
			type: "tool_execution_end",
			toolCallId: "shell-consumer",
			toolName: "bash",
			isError: false,
			result: {
				content: [{ type: "text", text: "jobs observed" }],
				details: {
					toolCommands: [
						{
							tool: "jobs",
							mode: "execute",
							inner: { jobs: [{ id: "bg_1", type: "ssh_transfer", status: "completed" }] },
						},
					],
				},
			},
		});
		expect(jobs.lines()).toEqual([]);
	});

	it("clears the settled transfer when an async-result follow-up arrives", async () => {
		const { controller, jobs, scope } = fixture();
		jobs.updateTransfer(transferJob("completed", { settled: true }), scope);
		await feed(controller, {
			type: "message_start",
			message: {
				role: "custom",
				customType: "async-result",
				content: [],
				display: true,
				attribution: "agent",
				details: { jobs: [{ jobId: "bg_1", status: "completed", settledAt: 300 }] },
				timestamp: 400,
			},
		});
		expect(jobs.lines()).toEqual([]);
	});
});
