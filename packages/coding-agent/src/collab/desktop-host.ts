import { logger } from "@oh-my-pi/pi-utils";
import type { ExtensionUIContext } from "../extensibility/extensions/types";
import type { CreateAgentSessionOptions } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { SessionManager } from "../session/session-manager";
import { EventBus } from "../utils/event-bus";
import { ControlHost } from "./control-host";
import { CollabHost } from "./host";
import { createHeadlessCollabContext } from "./host-context";
import { startLocalServer } from "./local-server";
import { parseCollabLink } from "./protocol";
import { SessionRegistry } from "./session-registry";
import { createCollabToolUIContext } from "./ui-context";
import { resolveCollabWebDistDir } from "./web-assets";

export interface DesktopHostLinks {
	controlLink: string;
	sessionLink: string;
}

export interface DesktopHost extends DesktopHostLinks {
	wrapToolUIContext(base: ExtensionUIContext): ExtensionUIContext;
	/** Open guest mutation gates after the RPC engine's startup hooks finish. */
	startupComplete(): void;
	/** Close the owned rooms and secondary sessions; the RPC engine owns the primary session. */
	stop(): Promise<void>;
}

export interface DesktopHostOptions {
	sessionOptions: CreateAgentSessionOptions;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
}

/** Attach the local desktop control plane to the RPC engine's existing AgentSession. */
export async function startDesktopHost(session: AgentSession, options: DesktopHostOptions): Promise<DesktopHost> {
	const server = startLocalServer({ webDistDir: await resolveCollabWebDistDir() });
	try {
		// The control sidebar must offer an actual resumable session, not an allocated lazy path.
		await session.sessionManager.ensureOnDisk();
		const bus = options.eventBus ?? new EventBus();
		const ctx = createHeadlessCollabContext(session, bus, options.subagentEventBus);
		let ready = false;
		const host = new CollabHost(ctx, { guestActionsReady: () => ready });
		const registry = new SessionRegistry({
			relayUrl: server.relayUrl,
			webLinkBase: server.webLinkBase,
			baseSessionOptions: options.sessionOptions,
			sessionDir:
				options.sessionOptions.sessionManager?.getSessionDir() ??
				SessionManager.getDefaultSessionDir(session.sessionManager.getCwd(), session.settings.getAgentDir()),
			agentDir: session.settings.getAgentDir(),
		});
		const control = new ControlHost(registry);
		let stopping: Promise<void> | undefined;
		const stop = (): Promise<void> => {
			stopping ??= (async () => {
				ready = false;
				const stopSessions = registry.stopAll();
				// Observe a failure until its ordered await below; the same error is still reported and rethrown.
				void stopSessions.catch(() => {});
				let failed = false;
				let failure: unknown;
				try {
					await control.stop("desktop host shutdown");
				} catch (error) {
					failed = true;
					failure = error;
					logger.warn("desktop control host shutdown failed", { error: String(error) });
				}
				try {
					await stopSessions;
				} catch (error) {
					if (!failed) failure = error;
					failed = true;
					logger.warn("desktop session shutdown failed", { error: String(error) });
				}
				try {
					await host.stop("desktop host shutdown");
				} catch (error) {
					if (!failed) failure = error;
					failed = true;
					logger.warn("desktop collab host shutdown failed", { error: String(error) });
				} finally {
					await server.stop();
				}
				if (failed) throw failure;
			})();
			return stopping;
		};
		try {
			await host.start(server.relayUrl, server.webLinkBase);
			ctx.collabHost = host;
			const parsed = parseCollabLink(host.link);
			if ("error" in parsed) throw new Error(parsed.error);
			registry.registerInitial({
				id: session.sessionManager.getSessionId(),
				agentId: `session-${session.sessionManager.getSessionId()}`,
				roomId: parsed.roomId,
				createdAt: new Date().toISOString(),
				session,
				sessionManager: session.sessionManager,
				eventBus: bus,
				collabHost: host,
				streaming: session.isStreaming,
				state: "running",
			});
			await control.start(server.relayUrl, server.webLinkBase);
			return {
				controlLink: control.webLink,
				sessionLink: host.webLink,
				wrapToolUIContext: base => createCollabToolUIContext(base, host, session),
				startupComplete: () => {
					if (!stopping) ready = true;
				},
				stop,
			};
		} catch (error) {
			await stop().catch(cleanupError =>
				logger.warn("desktop startup cleanup failed", { error: String(cleanupError) }),
			);
			throw error;
		}
	} catch (error) {
		await server.stop();
		throw error;
	}
}
