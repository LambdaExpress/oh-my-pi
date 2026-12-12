/**
 * Minimal context surface {@link CollabHost} needs from its host process.
 *
 * `InteractiveModeContext` satisfies this structurally, so the TUI path is
 * untouched; headless RPC processes keep real session facts without a terminal renderer.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { CollabStatus, ShowStatusOptions } from "../modes/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import type { EventBus } from "../utils/event-bus";
import type { CollabHost } from "./host";

export interface CollabHostContext {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	statusLine: {
		setCollabStatus(status: CollabStatus | null): void;
		facts(): { context: { tokens: number; window: number } };
	};
	collabHost?: CollabHost;
	showStatus(message: string, options?: ShowStatusOptions): void;
	updatePendingMessagesDisplay(): void;
}

/** A headless host has no status-line renderer; context facts still come from its real session. */
export function createHeadlessCollabContext(
	session: AgentSession,
	eventBus?: EventBus,
	subagentEventBus?: EventBus,
): CollabHostContext {
	return {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		eventBus,
		subagentEventBus,
		statusLine: {
			setCollabStatus: () => {},
			facts: () => {
				const usage = session.getContextUsage();
				return { context: { tokens: usage?.tokens ?? 0, window: usage?.contextWindow ?? 0 } };
			},
		},
		showStatus: message => logger.info("collab status", { message }),
		updatePendingMessagesDisplay: () => {},
	};
}
