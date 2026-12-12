import { describe, expect, it } from "bun:test";
import { JobLines, JobLinesModel, jobLines } from "../../../src/ui/dock/jobs";
import { printRows } from "../../../src/ui/print-rows";
import type { AsyncJobSnapshotItem } from "../../../src/session/agent-session-types";
import type { SshTransferToolDetails } from "../../../src/tools/ssh-transfer-summary";

const SCOPE = "transfer-scope";

function details(
	status: SshTransferToolDetails["status"],
	percent = status === "completed" ? 100 : 25,
): SshTransferToolDetails {
	return {
		operation: "download",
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
		async: {
			state: status === "running" ? "running" : status === "completed" ? "completed" : "failed",
			jobId: "job-1",
			type: "ssh_transfer",
		},
	};
}

function job(
	status: AsyncJobSnapshotItem["status"],
	options: { percent?: number; settled?: boolean; transferStatus?: SshTransferToolDetails["status"] } = {},
): AsyncJobSnapshotItem {
	return {
		id: "job-1",
		type: "ssh_transfer",
		status,
		label: "download blob",
		startTime: 100,
		toolCallId: "tool-1",
		progress: {
			text: "transfer progress",
			details: { ...details(options.transferStatus ?? status, options.percent) },
			updatedAt: 200,
		},
		...(options.settled ? { settledAt: 300 } : {}),
	};
}

function text(model: JobLinesModel): string {
	return Bun.stripANSI(printRows(() => JobLines({ model, now: () => 3000 }), 120).join("\n"));
}

describe("SSH transfer job lines", () => {
	it("updates one row through progress and removes its consumed terminal result", () => {
		const model = new JobLinesModel();
		model.updateTransfer(job("running"), SCOPE);
		expect(text(model)).toContain("25.0%");
		model.updateTransfer(job("running", { percent: 75 }), SCOPE);
		expect(text(model)).toContain("75.0%");
		expect(text(model)).not.toContain("25.0%");
		model.updateTransfer(job("completed", { settled: true }), SCOPE);
		expect(text(model)).toContain("100.0%");
		expect(model.lines().map(line => line.id)).toEqual(["job-1"]);
		expect(model.lines()[0]?.status).toBe("success");
		model.markTransfersPersisted(["job-1"]);
		expect(model.lines()).toEqual([]);
	});

	it("keeps cancellation visible until physical cleanup settles", () => {
		const model = new JobLinesModel();
		model.updateTransfer(job("cancelled", { transferStatus: "running" }), SCOPE);
		model.markTransfersPersisted(["job-1"]);
		expect(model.lines().map(line => [line.id, line.status, line.stoppedMs])).toEqual([
			["job-1", undefined, undefined],
		]);
		model.updateTransfer(job("cancelled", { settled: true, transferStatus: "cancelled" }), SCOPE);
		expect(model.lines()[0]?.status).toBe("aborted");
		model.markTransfersPersisted(["job-1"]);
		expect(model.lines()).toEqual([]);
	});

	it("does not reintroduce a delivered transfer from a later manager snapshot", () => {
		const model = new JobLinesModel();
		const terminal = job("completed", { settled: true });
		model.updateTransfer(terminal, SCOPE);
		model.markTransfersPersisted([terminal.id]);
		const running = { ...job("running"), id: "running-job", toolCallId: "running-call" };
		const pending = { ...terminal, id: "pending-job", toolCallId: "pending-call" };
		model.setLines(
			jobLines([terminal, running, pending], () => undefined),
			SCOPE,
		);
		expect(model.lines().map(line => line.id)).toEqual(["running-job", "pending-job"]);
		model.markTransfersPersisted([running.id, pending.id]);
		expect(model.lines().map(line => line.id)).toEqual(["running-job"]);
	});

	it("fences persisted IDs when the viewed runtime scope changes", () => {
		const model = new JobLinesModel();
		model.updateTransfer(job("completed", { settled: true }), SCOPE);
		model.markTransfersPersisted(["job-1"]);
		model.updateTransfer(job("running"), "new-scope");
		expect(model.lines().map(line => [line.id, line.status])).toEqual([["job-1", undefined]]);
		expect(text(model)).toContain("25.0%");
	});

	it("ignores agent jobs while retaining transfer progress", () => {
		const model = new JobLinesModel();
		model.updateTransfer(
			{
				id: "agent-job",
				type: "task",
				status: "running",
				label: "Running agent",
				startTime: 50,
				toolCallId: "agent-call",
			},
			SCOPE,
		);
		model.updateTransfer(job("running"), SCOPE);
		expect(model.lines().map(line => line.id)).toEqual(["job-1"]);
		expect(text(model)).not.toContain("Running agent");
	});
});
