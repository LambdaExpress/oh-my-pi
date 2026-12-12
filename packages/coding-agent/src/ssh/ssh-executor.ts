import { ShellDeadline } from "@oh-my-pi/pi-natives";
import { ptree, untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { Settings } from "../config/settings";
import { ShellRunDeadline, ShellRunStoppedError } from "../exec/shell-deadline";
import { type ArtifactAllocator, OutputSink, type OutputSummary } from "../tools/streaming-output";
import {
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkHeadBytes,
	resolveOutputSinkTailBytes,
	resolveOutputSinkSpillThreshold,
} from "../tools/output-meta";
import {
	buildRemoteCommandInvocation,
	ensureConnection,
	ensureHostInfo,
	type SSHCommandInvocation,
	type SSHConnectionTarget,
} from "./connection-manager";
import { wrapInPosixShell } from "./utils";

export interface SSHExecutorOptions {
	timeout?: number;
	deadline?: ShellDeadline;
	onChunk?: (chunk: string) => void;
	signal?: AbortSignal;
	compatEnabled?: boolean;
	allocateArtifact?: ArtifactAllocator;
	sanitizeOutput?: (text: string) => string;
}

export interface SSHResult extends OutputSummary {
	exitCode: number | undefined;
	cancelled: boolean;
	timedOut?: boolean;
}

export async function executeSSH(
	host: SSHConnectionTarget,
	command: string,
	options?: SSHExecutorOptions,
): Promise<SSHResult> {
	const timeoutMs = options?.timeout === 0 ? undefined : Math.max(1, options?.timeout ?? 60_000);
	const budget = new ShellRunDeadline(
		timeoutMs === undefined ? undefined : (options?.deadline ?? new ShellDeadline(timeoutMs)),
		options?.signal,
	);
	let invocation: SSHCommandInvocation | undefined;
	let sink: OutputSink | undefined;
	try {
		const settings = await budget.wait(() => Settings.init());
		sink = new OutputSink({
			onChunk: options?.onChunk,
			allocateArtifact: options?.allocateArtifact,
			sanitizeOutput: options?.sanitizeOutput,
			spillThreshold: resolveOutputSinkSpillThreshold(settings),
			headBytes: resolveOutputSinkHeadBytes(settings),
			tailBytes: resolveOutputSinkTailBytes(settings),
			artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
			maxColumns: resolveOutputMaxColumns(settings),
		});
		await budget.wait(() => ensureConnection(host));
		let remoteCommand = command;
		if (options?.compatEnabled) {
			const info = await budget.wait(() => ensureHostInfo(host));
			if (!info.compatShell)
				throw new Error(`SSH compat requested without a verified compatible shell: ${host.name}`);
			remoteCommand = wrapInPosixShell(info.compatShell, command);
		}
		await budget.wait(async () => {
			const acquired = await buildRemoteCommandInvocation(host, remoteCommand);
			if (budget.signal.aborted) {
				await acquired.cleanup?.();
				budget.throwIfStopped();
			}
			invocation = acquired;
		});
		budget.throwIfStopped();
		using child = ptree.spawn([invocation!.executable ?? "ssh", ...invocation!.args], {
			signal: budget.signal,
			stdin: "ignore",
			stderr: "full",
			env: invocation!.env,
		});
		const streamAbort = new AbortController();
		const streamOptions = { signal: streamAbort.signal };
		const streams = [child.stdout.pipeTo(sink.createInput(), streamOptions)];
		if (child.stderr) streams.push(child.stderr.pipeTo(sink.createInput(), streamOptions));
		const drained = Promise.all(streams);
		try {
			const [exitCode] = await untilAborted(budget.signal, Promise.all([child.exited, drained]));
			return { exitCode, cancelled: false, ...(await sink.dump()) };
		} catch (error) {
			streamAbort.abort(error);
			child.kill();
			// Keep cleanup ownership, but inherited pipes cannot hold the user-visible result forever.
			await withTimeout(Promise.allSettled([drained, child.exited]), 1_000, "SSH cleanup still in progress").catch(
				() => undefined,
			);
			const reason = budget.signal.reason;
			if (budget.signal.aborted || error instanceof ptree.Exception) {
				const timedOut =
					(reason instanceof ShellRunStoppedError && reason.reason === "timeout") ||
					error instanceof ptree.TimeoutError;
				const message = timedOut
					? `SSH command timed out after ${(timeoutMs ?? 0) / 1000}s`
					: `SSH command aborted: ${error instanceof Error ? error.message : String(error)}`;
				return { exitCode: undefined, cancelled: true, timedOut, ...(await sink.dump(message)) };
			}
			throw error;
		}
	} catch (error) {
		if (error instanceof ShellRunStoppedError) {
			const message =
				error.reason === "timeout"
					? "SSH command timed out during preparation; command was not launched"
					: "SSH command cancelled during preparation; command was not launched";
			if (!sink) throw new Error(message, { cause: error });
			return {
				exitCode: undefined,
				cancelled: true,
				timedOut: error.reason === "timeout",
				...(await sink.dump(message)),
			};
		}
		throw error;
	} finally {
		budget.dispose();
		await sink?.dispose();
		await invocation?.cleanup?.();
	}
}
