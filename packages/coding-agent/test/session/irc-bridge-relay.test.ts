import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
afterEach(() => AgentRegistry.resetGlobalForTests());

/** A bridge for a recipient that is idle (woken) or streaming (steered; registered as Main's running `Child`). */
function makeBridge(streaming: boolean) {
	const woken: AgentMessage[][] = [];
	const steered: AgentMessage[] = [];
	const observed: AgentSessionEvent[] = [];
	const host = {
		agent: { steer: (message: AgentMessage) => steered.push(message) } as unknown as Agent,
		isDisposed: () => false,
		isStreaming: () => streaming,
		planModeEnabled: () => false,
		emitSessionEvent: async (event: AgentSessionEvent) => observed.push(event),
		wakeForIrc: (records: AgentMessage[]) => woken.push(records),
	} as unknown as IrcBridgeHost;
	const session = {} as AgentSession;
	if (streaming)
		AgentRegistry.global().register({ id: "Child", displayName: "task", kind: "sub", parentId: "Main", session });
	return { bridge: new IrcBridge(host), woken, steered, observed };
}

it.each([
	// A relay must not promise the peer a relay back that will never come.
	[{ wakeRelay: true }, "No one replies on your behalf"],
	[{}, "is delivered to"],
])("wakes with %p marked and carded accordingly", async (extra, cardText) => {
	const { bridge, woken } = makeBridge(false);
	expect(await bridge.deliver({ id: "i", from: "B", to: "A", body: "hi", ts: 1, ...extra })).toBe("woken");
	const record = woken[0][0] as CustomMessage;
	expect(record.details).toMatchObject({ from: "B", ...extra });
	if (!("wakeRelay" in extra)) expect(record.details).not.toHaveProperty("wakeRelay");
	expect(record.content).toContain(cardText);
});

describe("IrcBridge with a streaming recipient", () => {
	it("queues peer and broadcast legs past a stop boundary; only a parent's direct message steers", async () => {
		const { bridge, steered } = makeBridge(true);
		bridge.queueAside([
			{
				role: "custom",
				customType: "note",
				content: "aside",
				display: false,
				details: { from: "Peer" },
				timestamp: 1,
			},
		]);
		// A queued aside is not a sender's question still waiting for a turn.
		expect(bridge.hasQueuedFrom("Peer")).toBe(false);
		await bridge.deliver({ id: "b1", from: "Peer", to: "Child", body: "everyone", ts: 2, broadcast: true });
		expect(steered).toHaveLength(0);
		expect(bridge.hasInterrupts()).toBe(false);
		await bridge.deliver({ id: "p1", from: "Peer", to: "Child", body: "q", ts: 3 });
		expect(bridge.hasQueuedFrom("Peer")).toBe(true);

		await bridge.deliver({ id: "b2", from: "Main", to: "Child", body: "everyone", ts: 4, broadcast: true });
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body: "you", ts: 5 });
		// Only the direct message is a parent request; the parent's broadcast still ends a wait.
		expect(steered.map(message => bridge.isParentSteer(message))).toEqual([true]);
		expect(bridge.hasInterrupts()).toBe(true);
		// The recipient's own descendants are drained at a stop boundary: its run may wait on them.
		for (const [id, parentId, ts] of [
			["Child.Kid", "Child", 6],
			["Child.Kid.Grand", "Child.Kid", 7],
		] as const) {
			AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId, session: null });
			await bridge.deliver({ id, from: id, to: "Child", body: "q", ts });
		}
		expect(bridge.drainPending({ keepPeerMessages: true }).map(record => record.timestamp)).toEqual([6, 7, 1]);
		const rest = bridge.drainPending().map(record => (record as CustomMessage).details);
		expect(rest).toMatchObject([{ id: "b1", broadcast: true }, { id: "p1" }, { id: "b2", broadcast: true }]);
	});

	it("shows a parent steer as one IRC card, live and on replay, without exposing its model envelope", async () => {
		const { bridge, steered, observed } = makeBridge(true);
		const body = 'Check the build <irc from="peer">';
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body, ts: 1 });
		const [observation] = observed;
		const [steer] = steered;
		if (observation?.type !== "irc_message" || steer?.role !== "user") throw new Error("Missing parent IRC steer");
		expect(steer.content).toContain("[Wait interrupted by message]");
		expect(steer.content).toContain("&lt;irc");

		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		try {
			// The live observation defers to the steer it is later consumed as.
			await controller.handleEvent(observation);
			expect(ctx.shell.transcript.blocks()).toHaveLength(0);
			await controller.handleEvent({ type: "message_start", message: steer });
			const blocks = ctx.shell.transcript.blocks();
			expect(blocks).toHaveLength(1);
			// A rebuilt transcript replays the stored steer through the same message path.
			for (const block of [blocks[0], helpers.addMessageToChat(steer)[0]]) {
				const card = JSON.stringify(describeTree(block.node, corpusEnvironment("dark"), 120));
				expect(card).toContain('"role":"omp.irc.incoming"');
				expect(card).toContain("Main");
				expect(card).toContain(JSON.stringify(body).slice(1, -1));
				expect(card).not.toContain("[Wait interrupted by message]");
			}
		} finally {
			controller.dispose();
		}
	});
});

describe("IRC wake-turn relay", () => {
	it("delivers an idle peer's final answer once without relaying the recipient's consumption back", async () => {
		await using tempDir = await TempDir.create("@omp-irc-relay-consumer-");
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "off",
			"contextPromotion.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
			"advisor.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"power.sleepPrevention": "off",
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "local-relay-fixture-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled session fixture model");
		const sessions: AgentSession[] = [];
		const ids: string[] = [];
		const makeSession = (answer: string) => {
			const id = `RelayPeer${Snowflake.next()}`;
			const mock = createMockModel({ responses: [{ content: [answer] }] });
			const inputs: string[][] = [];
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Consume peer findings"], tools: [] },
					convertToLlm,
					streamFn: (activeModel, context, options) => {
						inputs.push(
							context.messages.map(message => {
								if (message.role === "assistant") {
									return message.content
										.filter(part => part.type === "text")
										.map(part => part.text)
										.join("");
								}
								return typeof message.content === "string"
									? message.content
									: message.content
											.filter(part => part.type === "text")
											.map(part => part.text)
											.join("");
							}),
						);
						return mock.stream(activeModel, context, options);
					},
				}),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings,
				modelRegistry,
				agentId: id,
				agentKind: "sub",
			});
			const ref = registry.register({ id, displayName: "task", kind: "sub", session, status: "idle" });
			session.addDisposer(session.subscribeRunState(state => registry.setStatus(id, state, ref)));
			attachIrcWakeTurnMonitor(session, {
				id,
				agent: { name: "task", description: "relay consumer", systemPrompt: "test", source: "bundled" },
			});
			sessions.push(session);
			ids.push(id);
			return { id, session, inputs };
		};
		try {
			const sender = makeSession("The answer was consumed; no reply is needed.");
			const recipient = makeSession("The constraint evidence is complete.");
			const receipt = await bus.send({
				from: sender.id,
				to: recipient.id,
				body: "Report the completed constraint evidence.",
			});
			expect(receipt.outcome).toBe("woken");
			await recipient.session.waitForIdle();
			await recipient.session.waitForIrcReplies();
			await sender.session.waitForIdle();
			await sender.session.waitForIrcReplies();

			expect(recipient.inputs).toHaveLength(1);
			expect(recipient.inputs[0]!.join("\n").split("Report the completed constraint evidence.")).toHaveLength(2);
			expect(sender.inputs).toHaveLength(1);
			expect(sender.inputs[0]!.join("\n").split("The constraint evidence is complete.")).toHaveLength(2);
			expect(recipient.session.getLastAssistantText()).toBe("The constraint evidence is complete.");
			expect(sender.session.getLastAssistantText()).toBe("The answer was consumed; no reply is needed.");
			const answer = sender.session.messages.find(
				message => message.role === "custom" && message.customType === "irc:incoming",
			);
			expect(answer?.role === "custom" && answer.details).toMatchObject({ from: recipient.id, wakeRelay: true });
			expect(bus.inbox(sender.id)).toEqual([]);
			expect(bus.inbox(recipient.id)).toEqual([]);
			expect(sender.session.queuedIrcSenders()).toEqual([]);
			expect(recipient.session.queuedIrcSenders()).toEqual([]);
			expect(sender.session.hasQueuedIrcFrom(recipient.id)).toBe(false);
			expect(recipient.session.hasQueuedIrcFrom(sender.id)).toBe(false);
		} finally {
			for (const session of sessions) await session.dispose();
			for (const id of ids) registry.unregister(id);
			authStorage.close();
		}
	});
});
