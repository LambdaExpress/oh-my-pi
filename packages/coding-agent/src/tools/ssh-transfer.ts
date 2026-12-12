import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter, sessionResolveContext } from "../internal-urls";
import { splitUrlScheme } from "../internal-urls/url-scheme";
import sshTransferDescriptionBase from "../prompts/tools/ssh-transfer.md" with { type: "text" };
import type { SSHConnectionTarget } from "../ssh/connection-manager";
import {
	executeSshFileTransfer,
	prepareSshFileTransfer,
	SshFileTransferCancelledError,
	SshFileTransferPreparationError,
	type SshFileTransferPlan,
	type SshFileTransferProgress,
} from "../ssh/file-transfer";
import type { ToolSession } from ".";
import { truncateForPrompt } from "./approval";
import { expandPath, isFilesystemSourcePath, isInternalUrlPath, resolveToCwd } from "./path-utils";
import { enforcePlanModeWrite } from "./plan-mode-guard";
import {
	formatSshTransferSummary,
	type SshTransferOperation,
	type SshTransferStatus,
	type SshTransferToolDetails,
} from "./ssh-transfer-summary";
import { formatSshHostsDescription, getOpenSshConfigFingerprint, loadSshHosts } from "./ssh-hosts";
import { ToolError } from "./tool-errors";

const sshTransferSchema = type({
	op: type("'upload' | 'download'").describe("transfer operation"),
	host: type("string").describe("available SSH or local WSL target name"),
	local_path: type("string").describe("local file path or file-backed internal URL; download URLs must be mutable"),
	remote_path: type("string").describe("absolute remote file path"),
	"overwrite?": type("boolean").describe("replace an existing file; defaults to false"),
	"async?": type("boolean").describe("run in background; defaults to false"),
});

type SshTransferParams = typeof sshTransferSchema.infer;

function transferPercent(transferredBytes: number, totalBytes: number, status: SshTransferStatus): number {
	if (totalBytes === 0) return status === "completed" ? 100 : 0;
	const raw = (transferredBytes * 100) / totalBytes;
	return Math.min(100, Math.max(0, Math.round(raw * 10) / 10));
}

function detailsFromProgress(
	operation: SshTransferOperation,
	host: string,
	localPath: string,
	remotePath: string,
	status: SshTransferStatus,
	progress: SshFileTransferProgress,
	error?: string,
): SshTransferToolDetails {
	return {
		operation,
		host,
		localPath,
		remotePath,
		status,
		totalBytes: progress.totalBytes,
		transferredBytes: progress.transferredBytes,
		percent: transferPercent(progress.transferredBytes, progress.totalBytes, status),
		bytesPerSecond: progress.bytesPerSecond,
		averageBytesPerSecond: progress.averageBytesPerSecond,
		elapsedMs: progress.elapsedMs,
		...(error === undefined ? {} : { error }),
	};
}

function toolResultFromDetails(details: SshTransferToolDetails): AgentToolResult<SshTransferToolDetails> {
	return {
		content: [{ type: "text", text: formatSshTransferSummary(details) }],
		details,
		...(details.status === "failed" || details.status === "cancelled" ? { isError: true } : {}),
	};
}

function emptyProgress(totalBytes = 0): SshFileTransferProgress {
	return {
		transferredBytes: 0,
		totalBytes,
		bytesPerSecond: 0,
		averageBytesPerSecond: 0,
		elapsedMs: 0,
	};
}

function approvalDetails(args: unknown): string[] {
	const op = args && typeof args === "object" && "op" in args && typeof args.op === "string" ? args.op : "(missing)";
	const host =
		args && typeof args === "object" && "host" in args && typeof args.host === "string" ? args.host : "(missing)";
	const localPath =
		args && typeof args === "object" && "local_path" in args && typeof args.local_path === "string"
			? args.local_path
			: "(missing)";
	const remotePath =
		args && typeof args === "object" && "remote_path" in args && typeof args.remote_path === "string"
			? args.remote_path
			: "(missing)";
	const overwrite =
		args && typeof args === "object" && "overwrite" in args && args.overwrite === true ? "true" : "false";
	const asyncRequested = args && typeof args === "object" && "async" in args && args.async === true ? "true" : "false";
	return [
		`Direction: ${truncateForPrompt(op)}`,
		`Host: ${truncateForPrompt(host)}`,
		`Local: ${truncateForPrompt(localPath)}`,
		`Remote: ${truncateForPrompt(remotePath)}`,
		`Overwrite: ${overwrite}`,
		`Background: ${asyncRequested}`,
	];
}

export class SshTransferTool implements AgentTool<typeof sshTransferSchema, SshTransferToolDetails> {
	readonly name = "ssh_transfer";
	readonly label = "SSH Transfer";
	readonly summary = "Upload or download one file over SSH";
	readonly approval = "exec" as const;
	readonly loadMode = "discoverable" as const;
	readonly concurrency = "exclusive" as const;
	readonly strict = true;
	readonly interruptible = true;
	readonly abortSettleTimeoutMs = 12_000;
	readonly parameters = sshTransferSchema;
	readonly formatApprovalDetails = approvalDetails;
	readonly #allowedHosts: Set<string>;
	readonly #lastSnapshots = new Map<string, SshTransferToolDetails>();
	readonly #baseDescription: string;
	#openSshConfigFingerprint: string | undefined;
	#refreshPromise: Promise<void> | undefined;
	readonly hostNames: string[];
	readonly hostsByName: Map<string, SSHConnectionTarget>;
	description: string;

	constructor(
		private readonly session: ToolSession,
		hostNames: string[],
		hostsByName: Map<string, SSHConnectionTarget>,
		description: string,
		openSshConfigFingerprint?: string,
	) {
		this.hostNames = hostNames;
		this.hostsByName = hostsByName;
		this.description = description;
		this.#baseDescription = prompt.render(sshTransferDescriptionBase);
		this.#openSshConfigFingerprint = openSshConfigFingerprint;
		this.#allowedHosts = new Set(hostNames);
	}

	async #refreshHostsIfChanged(): Promise<void> {
		// Directly constructed tools (for example SDK embedders/tests) do not
		// carry discovery state and intentionally retain their supplied snapshot.
		if (this.#openSshConfigFingerprint === undefined) return;
		if (this.#refreshPromise) return this.#refreshPromise;

		const refresh = (async () => {
			const currentFingerprint = await getOpenSshConfigFingerprint();
			if (currentFingerprint === this.#openSshConfigFingerprint) return;

			const loaded = await loadSshHosts(this.session);
			this.hostNames.splice(0, this.hostNames.length, ...loaded.hostNames);
			this.hostsByName.clear();
			for (const [name, host] of loaded.hostsByName) this.hostsByName.set(name, host);
			this.#allowedHosts.clear();
			for (const name of loaded.hostNames) this.#allowedHosts.add(name);
			this.#openSshConfigFingerprint = loaded.openSshConfigFingerprint;
			const hosts = loaded.hostNames.flatMap(name => {
				const host = loaded.hostsByName.get(name);
				return host ? [host] : [];
			});
			this.description = formatSshHostsDescription(this.#baseDescription, hosts);
		})();
		this.#refreshPromise = refresh;
		try {
			await refresh;
		} finally {
			if (this.#refreshPromise === refresh) this.#refreshPromise = undefined;
		}
	}

	createAbortedResult(toolCallId: string, params: SshTransferParams): AgentToolResult<SshTransferToolDetails> {
		const previous = this.#lastSnapshots.get(toolCallId);
		const localInput = params.local_path.trim() || "(unknown local path)";
		const localPath =
			previous?.localPath ??
			(isInternalUrlPath(localInput) ? localInput : resolveToCwd(localInput, this.session.cwd));
		const details: SshTransferToolDetails = {
			...(previous ??
				detailsFromProgress(
					params.op,
					params.host,
					localPath,
					params.remote_path.trim() || "(unknown remote path)",
					"cancelled",
					emptyProgress(),
				)),
			status: "cancelled",
			error: "Cleanup deadline exceeded after 12 seconds; transfer cleanup did not settle and a staged file may remain.",
		};
		this.#lastSnapshots.set(toolCallId, details);
		return toolResultFromDetails(details);
	}

	async execute(
		toolCallId: string,
		params: SshTransferParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<SshTransferToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<SshTransferToolDetails>> {
		const overwrite = params.overwrite === true;
		const asyncRequested = params.async === true;
		const localInput = params.local_path.trim();
		const remotePath = params.remote_path.trim();
		await this.#refreshHostsIfChanged();
		if (!this.#allowedHosts.has(params.host)) {
			throw new ToolError(`Unknown SSH host: ${params.host}. Available hosts: ${this.hostNames.join(", ")}`);
		}
		const hostConfig = this.hostsByName.get(params.host);
		if (!hostConfig) throw new ToolError(`SSH host not loaded: ${params.host}`);
		if (localInput.length === 0 || remotePath.length === 0) {
			throw new ToolError("SSH transfer paths must not be empty.");
		}
		if (isInternalUrlPath(remotePath)) {
			throw new ToolError("SSH transfer remote_path accepts filesystem paths, not internal URLs.");
		}
		let localPath: string;
		const router = InternalUrlRouter.instance();
		const normalizedLocal = router.normalize(expandPath(localInput));
		// Unregistered URI schemes must not fall through to filesystem writes or SSH preflight.
		if (
			router.canHandle(normalizedLocal) ||
			(splitUrlScheme(normalizedLocal) !== undefined && !isFilesystemSourcePath(normalizedLocal))
		) {
			const localUrl = router.peelWriteSelector(normalizedLocal, "ssh_transfer");
			const target = router.writeTarget(localUrl);
			if (target?.spec.backing !== "file") {
				throw new ToolError("SSH transfer local_path must name a local file-backed URL or filesystem path.");
			}
			if (params.op === "download" && !router.fileWritable(localUrl)) {
				throw new ToolError("SSH transfer download local_path must name a mutable file-backed URL.");
			}
			localPath = await router.requireLocal(localUrl, "transfer", sessionResolveContext(this.session, { signal }), {
				create: params.op === "download",
			});
		} else {
			localPath = resolveToCwd(localInput, this.session.cwd);
		}
		await enforcePlanModeWrite(this.session, params.op === "upload" ? remotePath : localPath, { op: "create" });

		let plan: SshFileTransferPlan;
		const preparationStartedAt = Date.now();
		try {
			plan = await prepareSshFileTransfer({
				operation: params.op,
				target: hostConfig,
				localPath,
				remotePath,
				overwrite,
				signal,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const status: SshTransferStatus = signal?.aborted ? "cancelled" : "failed";
			const details = detailsFromProgress(
				params.op,
				params.host,
				localPath,
				remotePath,
				status,
				{
					...emptyProgress(error instanceof SshFileTransferPreparationError ? error.totalBytes : undefined),
					elapsedMs: Math.max(0, Date.now() - preparationStartedAt),
				},
				message,
			);
			this.#lastSnapshots.set(toolCallId, details);
			return toolResultFromDetails(details);
		}

		if (asyncRequested) {
			const manager = this.session.asyncJobManager;
			if (!manager) throw new ToolError("Async job manager unavailable for this session.");
			const jobId = manager.register(
				"ssh_transfer",
				`${params.op} ${localPath} ${remotePath}`,
				async ({ jobId: runningJobId, signal: jobSignal, reportProgress }) => {
					const asyncState = { state: "running" as const, jobId: runningJobId, type: "ssh_transfer" as const };
					let lastProgress = emptyProgress(plan.totalBytes);
					try {
						const progress = await executeSshFileTransfer(plan, {
							signal: jobSignal,
							onProgress: update => {
								lastProgress = update;
								const details = {
									...detailsFromProgress(params.op, params.host, localPath, remotePath, "running", update),
									async: asyncState,
								};
								void reportProgress(formatSshTransferSummary(details), { ...details });
							},
						});
						const details: SshTransferToolDetails = {
							...detailsFromProgress(params.op, params.host, localPath, remotePath, "completed", progress),
							async: { state: "completed", jobId: runningJobId, type: "ssh_transfer" },
						};
						const text = formatSshTransferSummary(details);
						await reportProgress(text, { ...details });
						return text;
					} catch (error) {
						const cancelled = jobSignal.aborted || error instanceof SshFileTransferCancelledError;
						const message = error instanceof Error ? error.message : String(error);
						const details: SshTransferToolDetails = {
							...detailsFromProgress(
								params.op,
								params.host,
								localPath,
								remotePath,
								cancelled ? "cancelled" : "failed",
								lastProgress,
								message,
							),
							async: { state: "failed", jobId: runningJobId, type: "ssh_transfer" },
						};
						const text = formatSshTransferSummary(details);
						await reportProgress(text, { ...details });
						throw new Error(text, { cause: error });
					}
				},
				{
					input: `${params.op} ${localPath} ${remotePath}`,
					toolCallId,
					ownerId: this.session.getAgentId?.() ?? undefined,
					scopeId: this.session.getAgentScopeId?.() ?? undefined,
				},
			);
			const details: SshTransferToolDetails = {
				...detailsFromProgress(
					params.op,
					params.host,
					localPath,
					remotePath,
					"running",
					emptyProgress(plan.totalBytes),
				),
				async: { state: "running", jobId, type: "ssh_transfer" },
			};
			this.#lastSnapshots.set(toolCallId, details);
			return {
				content: [
					{
						type: "text",
						text: `${formatSshTransferSummary(details)}\nResult will be delivered automatically. Read proc://${jobId} to inspect it; write proc://${jobId}/kill to cancel it.`,
					},
				],
				details,
			};
		}

		let lastProgress = emptyProgress(plan.totalBytes);
		try {
			const progress = await executeSshFileTransfer(plan, {
				signal,
				onProgress: update => {
					lastProgress = update;
					const details = detailsFromProgress(params.op, params.host, localPath, remotePath, "running", update);
					this.#lastSnapshots.set(toolCallId, details);
					onUpdate?.(toolResultFromDetails(details));
				},
			});
			const details = detailsFromProgress(params.op, params.host, localPath, remotePath, "completed", progress);
			this.#lastSnapshots.set(toolCallId, details);
			return toolResultFromDetails(details);
		} catch (error) {
			const cancelled = signal?.aborted || error instanceof SshFileTransferCancelledError;
			const message = error instanceof Error ? error.message : String(error);
			const details = detailsFromProgress(
				params.op,
				params.host,
				localPath,
				remotePath,
				cancelled ? "cancelled" : "failed",
				lastProgress,
				message,
			);
			this.#lastSnapshots.set(toolCallId, details);
			return toolResultFromDetails(details);
		}
	}
}

export async function loadSshTransferTool(session: ToolSession): Promise<SshTransferTool | null> {
	const { hostNames, hostsByName, openSshConfigFingerprint } = await loadSshHosts(session);
	if (hostNames.length === 0) return null;
	const descriptionHosts = hostNames.flatMap(name => {
		const host = hostsByName.get(name);
		return host ? [host] : [];
	});
	const description = formatSshHostsDescription(prompt.render(sshTransferDescriptionBase), descriptionHosts);
	return new SshTransferTool(session, hostNames, hostsByName, description, openSshConfigFingerprint);
}
