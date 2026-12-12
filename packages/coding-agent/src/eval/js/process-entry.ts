import { writeSync } from "node:fs";
import { type RejectionInterceptor, WorkerCore } from "./worker-core";
import type { WorkerInbound, WorkerOutbound } from "./worker-protocol";

/** A non-text IPC frame cannot overtake text already written to the independent outbox. */
export type JsProcessMessage = Exclude<WorkerOutbound, { type: "text" }> & { textSequence: number };

/** One framework text frame, synchronously written to reserved fd 4; user subprocesses must not inherit it. */
interface JsProcessTextFrame {
	sequence: number;
	message: Extract<WorkerOutbound, { type: "text" }>;
}

/** Start the JavaScript evaluator inside a subprocess IPC transport. */
export function startJsEvalProcess(
	transport: {
		send(message: WorkerOutbound): void;
		onMessage(handler: (message: WorkerInbound) => void): () => void;
	},
	interceptUnhandledRejections: RejectionInterceptor,
): void {
	let textSequence = 0;
	new WorkerCore(
		{
			send(message) {
				if (message.type !== "text") {
					const frame: JsProcessMessage = { ...message, textSequence };
					transport.send(frame);
					return;
				}
				const frame: JsProcessTextFrame = { sequence: textSequence + 1, message };
				const bytes = Buffer.from(`${JSON.stringify(frame)}\n`);
				for (let offset = 0; offset < bytes.length;) {
					const written = writeSync(4, bytes, offset, bytes.length - offset);
					if (written === 0) throw new Error("JS eval output pipe closed during a text write");
					offset += written;
				}
				textSequence++;
			},
			onMessage: handler => transport.onMessage(handler),
			// The parent owns process lifetime and kills the subprocess after the
			// WorkerCore `closed` acknowledgement has crossed IPC.
			close: () => {},
		},
		{
			mode: "isolated",
			// The subprocess inherits the agent's cwd (or the package root under
			// the `bun test` fallback of `resolveWorkerSpawnCmd`); mirror the
			// session cwd so cell code using relative paths or spawning children
			// resolves against the session's project. Worker threads cannot pass
			// this — `process.chdir` is unavailable there.
			chdir: cwd => process.chdir(cwd),
			interceptUnhandledRejections,
		},
	);
}
