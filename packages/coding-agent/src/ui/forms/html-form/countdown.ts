/**
 * The idle countdown of an ask dialog (the HTML form, the swipe deck): any key or pointer action restarts it,
 * and when it runs out the dialog sends what it holds.
 */
import { effect, signal, untrack } from "@oh-my-pi/pi-tui";

/** A running {@link idleCountdown}. */
export interface IdleCountdown {
	/** Milliseconds left (reactive, read against `now`); undefined without a timeout and once it ran out. */
	remaining(): number | undefined;
	/** Start the full `timeout` over: the user is still there. */
	restart(): void;
}

/**
 * Count `timeout` ms down on the clock `now`; `expire` runs once when it reaches zero. Without a timeout it
 * never runs out. Call inside a reactive owner: the expiry watch lives as long as it.
 */
export function idleCountdown(
	timeout: number | undefined,
	now: () => number,
	expire: () => void,
	paused?: () => boolean,
): IdleCountdown {
	const deadline = signal(timeout === undefined ? undefined : untrack(now) + timeout);
	const expired = signal(false);
	const pausedAt = signal<number | undefined>(undefined);
	const remaining = (): number | undefined => {
		const end = deadline();
		return end === undefined || expired() ? undefined : Math.max(0, end - (pausedAt() ?? now()));
	};
	effect(() => {
		const at = now();
		if (paused?.()) {
			if (pausedAt.peek() === undefined) pausedAt.set(at);
			return;
		}
		const start = pausedAt.peek();
		if (start !== undefined) {
			const end = deadline.peek();
			if (end !== undefined) deadline.set(end + Math.max(0, at - start));
			pausedAt.set(undefined);
		}
		const left = remaining();
		if (left !== undefined && left <= 0)
			untrack(() => {
				expired.set(true);
				expire();
			});
	});
	return {
		remaining,
		restart: () => {
			if (timeout === undefined || untrack(expired)) return;
			const at = untrack(now);
			deadline.set(at + timeout);
			if (paused && untrack(paused)) pausedAt.set(at);
		},
	};
}
