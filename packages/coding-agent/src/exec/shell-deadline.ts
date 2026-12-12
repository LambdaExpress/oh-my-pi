import type { ShellDeadline } from "@oh-my-pi/pi-natives";

/** A command stopped before its next launch or finalization step. */
export class ShellRunStoppedError extends Error {
	constructor(readonly reason: "timeout" | "abort") {
		super(reason === "timeout" ? "Command deadline exceeded" : "Command cancelled");
	}
}

/** Bounds host preparation and finalization with the same pause-aware deadline the native shell uses. */
export class ShellRunDeadline {
	readonly #controller = new AbortController();
	readonly #stopped = Promise.withResolvers<ShellRunStoppedError>();
	readonly #callerSignal: AbortSignal | undefined;
	readonly #onAbort = () => this.#stop("abort");
	#timer: NodeJS.Timeout | undefined;
	#error: ShellRunStoppedError | undefined;

	constructor(
		readonly deadline: ShellDeadline | undefined,
		signal?: AbortSignal,
	) {
		this.#callerSignal = signal;
		if (signal?.aborted) this.#stop("abort");
		else signal?.addEventListener("abort", this.#onAbort, { once: true });
		this.#checkDeadline();
	}

	/** Cancellation for launch work; native execution receives its own remaining budget. */
	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	get remainingMs(): number | undefined {
		return this.deadline?.remainingMs() ?? undefined;
	}

	throwIfStopped(): void {
		if (!this.#error && this.deadline?.remainingMs() === 0) this.#stop("timeout");
		if (this.#error) throw this.#error;
	}

	/** Stop awaiting launch I/O even when its backend ignores cancellation. */
	async wait<T>(work: () => T | PromiseLike<T>): Promise<T> {
		this.throwIfStopped();
		const winner = await Promise.race([
			Promise.resolve(work()).then(value => ({ value })),
			this.#stopped.promise.then(error => ({ error })),
		]);
		if ("error" in winner) throw winner.error;
		this.throwIfStopped();
		return winner.value;
	}

	dispose(): void {
		clearTimeout(this.#timer);
		this.#callerSignal?.removeEventListener("abort", this.#onAbort);
	}

	#checkDeadline(): void {
		if (!this.deadline || this.#error) return;
		const remaining = this.deadline.remainingMs();
		if (remaining === 0) this.#stop("timeout");
		else this.#timer = setTimeout(() => this.#checkDeadline(), remaining ?? 250);
	}

	#stop(reason: "timeout" | "abort"): void {
		if (this.#error) return;
		this.#error = new ShellRunStoppedError(reason);
		this.#controller.abort(this.#error);
		this.#stopped.resolve(this.#error);
	}
}
