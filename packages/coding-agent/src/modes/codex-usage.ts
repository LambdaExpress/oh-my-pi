import type { UsageReport } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import type { AuthStorage } from "../session/auth-storage";
import { readCodexAppUsage } from "../session/codex-app-usage";

/** Share a read-only snapshot between the local dashboard and its status lines.
 * Never put Codex usage in the SIWC routing, reset automation or quota caches. */
class CodexUsage {
	readonly report = signal<UsageReport | undefined>(undefined);
	#pending?: Promise<UsageReport | undefined>;

	constructor(readonly storage: AuthStorage) {}

	read(): Promise<UsageReport | undefined> {
		return (this.#pending ??= readCodexAppUsage(this.storage)
			.then(snapshot => {
				this.report.set(snapshot?.report);
				return snapshot?.report;
			})
			.finally(() => {
				this.#pending = undefined;
			}));
	}
}

const snapshots = new WeakMap<AuthStorage, CodexUsage>();

export function codexUsage(storage: AuthStorage): CodexUsage {
	let snapshot = snapshots.get(storage);
	if (!snapshot) {
		snapshot = new CodexUsage(storage);
		snapshots.set(storage, snapshot);
	}
	return snapshot;
}
