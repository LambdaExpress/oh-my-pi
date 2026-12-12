import type { EditStore } from "@oh-my-pi/pi-natives";
import type { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { DiagnosticsLedger } from "../lsp/diagnostics-ledger";
import type { ConflictHistory } from "./conflict-detect";
import type { ToolSession } from "./index";
import type { ReadSummaryAttempt } from "./read-summary";

/**
 * State a conversation accumulates through its tools, each field created on first use by its accessor.
 * A derived session (an advisor's) sets its own `state` so it never shares this with its source.
 */
export class ToolConversationState {
	/** Native snapshots, clipboard registers, and no-op guard shared by edit calls. */
	editStore?: EditStore;
	/** Unresolved merge conflict regions surfaced by `read`; `write conflict://N` splices entry N. */
	conflictHistory?: ConflictHistory;
	/** Post-edit LSP diagnostics already surfaced to the model for each file. */
	diagnosticsLedger?: DiagnosticsLedger;
	/** Per read selector: hash of the last output and how often it repeated. */
	repeatReads?: Map<string, { hash: bigint; count: number }>;
	/** Memoized structural summary attempts, including explicit declaration-view failures. */
	summaryParses?: LRUCache<string, ReadSummaryAttempt>;
}

/** The session's conversation state, created on first use. */
export function getToolConversationState(session: ToolSession): ToolConversationState {
	session.state ??= new ToolConversationState();
	return session.state;
}
