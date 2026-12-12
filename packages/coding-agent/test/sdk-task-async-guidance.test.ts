import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	getCustomApi,
	type RegisteredCustomApi,
	registerCustomApi,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai/api-registry";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { createMockModel, MOCK_API, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { currentThreadId } from "@oh-my-pi/pi-coding-agent/thread/identity";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const MOCK_API_SOURCE = "test/sdk-task-async-guidance";
const releases: Array<() => void> = [];
let kit: LeanSessionKit;
let previousMockApi: RegisteredCustomApi | undefined;
let previousMockProviderHooks: ProviderHooks | undefined;

const taskWrapper: ExtensionFactory = pi => {
	const parameters = type({ name: "string", task: "string" });
	pi.registerTool({
		name: "task",
		label: "Delegated inspection",
		description: "Inspect the named target through a native worker.",
		parameters,
		async execute(_id, args, _signal, _onUpdate, ctx) {
			if (!ctx.invokeTool) throw new Error("Native Task delegation is unavailable");
			return ctx.invokeTool(parameters.assert(args));
		},
	});
};

beforeEach(() => {
	kit = new LeanSessionKit("pi-task-guidance-", { keys: ["mock"] });
	previousMockApi = getCustomApi(MOCK_API);
	previousMockProviderHooks = getProviderHooks("mock");
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	const disposing = kit.disposeSessions();
	for (const release of releases.splice(0)) release();
	try {
		await disposing;
	} finally {
		try {
			kit.modelRegistry.unregisterProvider("mock");
			await kit[Symbol.asyncDispose]();
		} finally {
			unregisterCustomApis(MOCK_API_SOURCE);
			if (previousMockApi) {
				registerCustomApi(MOCK_API, previousMockApi.streamSimple, previousMockApi.sourceId, previousMockApi.stream);
			}
			setProviderHooks("mock", previousMockProviderHooks);
			vi.restoreAllMocks();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	}
});

const taskResults = (messages: AgentMessage[]) =>
	messages.filter(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "task",
	);

async function harness(
	options: Partial<CreateAgentSessionOptions> = {},
	inline = "off",
	discover: typeof discoveryModule.discoverAgents = async () => ({
		agents: [
			{
				name: "task",
				description: "Task worker",
				systemPrompt: "Worker",
				source: "bundled",
				model: ["mock/mock-model"],
			},
		],
		projectAgentsDir: null,
	}),
	script: Pick<MockModelOptions, "responses"> = {},
) {
	const firstGate = Promise.withResolvers<void>();
	const thirdGate = Promise.withResolvers<void>();
	releases.push(firstGate.resolve, thirdGate.resolve);
	vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(discover);
	const mock = createMockModel({
		responses: [
			{
				content: ["first", "second"].map(id => ({
					type: "toolCall" as const,
					id,
					name: "task",
					arguments: { agent: "task", name: id, task: "Inspect" },
				})),
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" },
		],
		...script,
	});
	let childCalls = 0;
	const children = createMockModel({
		id: mock.id,
		provider: mock.provider,
		handler: async (_context, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("Expected a native worker request abort signal");
			childCalls++;
			if (childCalls > 3) throw new Error("A native worker repeated its inspection");
			await untilAborted(signal, childCalls <= 2 ? firstGate.promise : thirdGate.promise);
			return { content: ["Inspection finished"] };
		},
	});
	setProviderHooks(mock.provider, undefined);
	kit.modelRegistry.registerProvider(mock.provider, {
		api: mock.api,
		baseUrl: mock.baseUrl,
		apiKey: "test-key",
		streamSimple: children.stream,
		models: [
			{
				id: mock.id,
				name: mock.name,
				reasoning: mock.reasoning,
				input: mock.input,
				cost: mock.cost,
				contextWindow: mock.contextWindow,
				maxTokens: mock.maxTokens,
			},
		],
	});
	// This is an SDK caller registration, not a loaded extension source to prune at startup.
	registerCustomApi(mock.api, children.stream, MOCK_API_SOURCE);
	const apiBeforeStartup = getCustomApi(mock.api);
	const session = await kit.start({
		model: mock,
		cacheWarming: "off",
		disableModelFallback: true,
		settings: Settings.isolated({
			"task.batch": false,
			inlineToolDescriptors: inline,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"memory.backend": "off",
			"advisor.enabled": false,
			"task.enableLsp": false,
		}),
		toolNames: ["task", "wait"],
		...options,
	});
	const manager = session.asyncJobManager;
	if (!manager) throw new Error("The SDK task fixture has no native job manager");
	const ownerId = session.getAgentId();
	if (!ownerId) throw new Error("The SDK task fixture has no owning agent identity");
	const scopeId = session.getAgentScopeId();
	const apiAfterStartup = getCustomApi(mock.api);
	const requests: Array<Pick<Context, "messages">> = [];
	session.agent.streamFn = (model, context, streamOptions) => {
		requests.push({
			messages: structuredClone(context.messages),
		});
		return mock.stream(model, context, streamOptions);
	};
	const diagnostic = () =>
		JSON.stringify(
			{
				callerThread: currentThreadId(),
				provider: mock.provider,
				api: mock.api,
				apiBeforeStartup: { present: apiBeforeStartup !== undefined, source: apiBeforeStartup?.sourceId },
				apiAfterStartup: { present: apiAfterStartup !== undefined, source: apiAfterStartup?.sourceId },
				apiNow: { present: getCustomApi(mock.api) !== undefined, source: getCustomApi(mock.api)?.sourceId },
				providerHookNow: getProviderHooks(mock.provider)?.stream !== undefined,
				childRequests: children.calls.length,
				jobs: manager.getAllJobs({ ownerId, scopeId }).map(job => {
					const ref = AgentRegistry.global().get(job.agentId ?? job.id);
					const child = ref?.session;
					const model = child?.model;
					return {
						id: job.id,
						status: job.status,
						error: job.errorText,
						result: job.resultText,
						owner: job.ownerId,
						scope: job.scopeId,
						refScope: ref?.scopeId,
						parent: ref?.parentSessionKey,
						thread: child
							? isLocalAgentSession(child)
								? currentThreadId()
								: Reflect.get(child, "home")
							: undefined,
						model: model
							? { provider: model.provider, id: model.id, api: model.api, transport: model.transport }
							: undefined,
					};
				}),
				toolResults: taskResults(session.messages).map(result => ({
					id: result.toolCallId,
					isError: result.isError,
					text: result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
				})),
			},
			null,
			2,
		);
	if (!apiAfterStartup) throw new Error(`SDK startup removed the fixture transport: ${diagnostic()}`);
	const waitForJobs = (ids: readonly string[], prompt: Promise<boolean>): Promise<AsyncJob[]> => {
		const ready = Promise.withResolvers<AsyncJob[]>();
		let settled = false;
		const reject = (reason: string) => {
			if (settled) return;
			settled = true;
			ready.reject(new Error(`${reason}\n${diagnostic()}`));
		};
		const inspect = () => {
			if (settled) return;
			const jobs = manager.getAllJobs({ ownerId, scopeId }).filter(job => ids.includes(job.id));
			if (jobs.some(job => job.status !== "running")) {
				reject("A native task settled before its live session became observable");
				return;
			}
			const live = jobs.filter(job => {
				const ref = AgentRegistry.global().get(job.agentId ?? job.id);
				if (!ref?.session) return false;
				if (ref.scopeId !== scopeId || ref.parentSessionKey !== session.instanceKey) {
					reject("A native child has the wrong scope or parent identity");
					return false;
				}
				return true;
			});
			if (!settled && live.length === ids.length) {
				settled = true;
				ready.resolve(live);
			}
		};
		const stopJobs = manager.onJobsChanged(inspect, ids);
		const stopRegistry = AgentRegistry.global().onChange(event => {
			if (ids.includes(event.ref.id)) inspect();
		});
		inspect();
		void prompt.then(
			() => {
				inspect();
				if (!settled && ids.some(id => !manager.getJob(id)))
					reject("The prompt ended without registering its native tasks");
			},
			error => reject(`Parent prompt failed: ${String(error)}`),
		);
		return ready.promise.finally(() => {
			stopJobs();
			stopRegistry();
		});
	};
	const completeJobs = async (jobs: readonly AsyncJob[]) => {
		await Promise.all(
			jobs.map(async job => {
				await job.promise;
				expect(job.status, diagnostic()).toBe("completed");
			}),
		);
	};
	return {
		session,
		manager,
		requests,
		mock,
		children,
		diagnostic,
		waitForJobs,
		completeJobs,
		releaseFirstWorkers: firstGate.resolve,
		releaseThirdWorker: thirdGate.resolve,
	};
}

it("overlaps task agent discovery with session startup and advertises the resumed project's agents", async () => {
	const project = kit.dir.join("project");
	const sessionManager = SessionManager.inMemory(project);
	const extensionRoots: EffectiveExtensionRoots = {
		explicit: ["./extension"],
		mode: "merge",
		configured: ["./configured-extension"],
		configuredLevel: "project",
	};
	const discovered: discoveryModule.DiscoveryResult = {
		agents: [{ name: "task", description: "Resumed project worker", systemPrompt: "Worker", source: "project" }],
		projectAgentsDir: null,
	};
	const scan = Promise.withResolvers<discoveryModule.DiscoveryResult>();
	releases.push(() => scan.resolve(discovered));
	const startupEvents: Array<string | { cwd: string; effectiveRoots?: EffectiveExtensionRoots }> = [];
	const setAdditionalDirectories = sessionManager.setAdditionalDirectories.bind(sessionManager);
	vi.spyOn(sessionManager, "setAdditionalDirectories").mockImplementation(directories => {
		startupEvents.push("workspace directories");
		scan.resolve(discovered);
		return setAdditionalDirectories(directories);
	});

	const { session } = await harness(
		{
			sessionManager,
			additionalDirectories: [path.join(project, "workspace")],
			extensionRoots: () => extensionRoots,
			toolNames: ["TASK", "wait"],
		},
		"off",
		(cwd, _home, effectiveRoots) => {
			startupEvents.push({ cwd, effectiveRoots });
			return scan.promise;
		},
	);

	expect(startupEvents).toEqual([{ cwd: project, effectiveRoots: extensionRoots }, "workspace directories"]);
	expect(session.getToolByName("task")?.description).toContain("Resumed project worker");
});

describe("SDK async task guidance", () => {
	it("preserves the native lifecycle contract through a wrapper with its own input schema", async () => {
		const { session, requests, children, diagnostic, waitForJobs, completeJobs, releaseFirstWorkers } = await harness(
			{
				systemPrompt: "Inspect the requested files.",
				extensions: [taskWrapper],
			},
		);
		const prompt = session.prompt("Delegate two independent inspections");
		try {
			const jobs = await waitForJobs(["first", "second"], prompt);
			expect(jobs.map(job => job.id).toSorted()).toEqual(["first", "second"]);
			releaseFirstWorkers();
			await Promise.all([prompt, completeJobs(jobs)]);
			expect(children.calls, diagnostic()).toHaveLength(2);
			const results = taskResults(requests[1]?.messages ?? []);
			expect(results.map(result => result.toolCallId)).toEqual(["first", "second"]);
			expect(results.every(result => result.isError === false)).toBe(true);
		} finally {
			releaseFirstWorkers();
			await session.abort();
			await Promise.allSettled([prompt]);
		}
	});

	it.each(["off", "on"])("keeps native task jobs session-scoped across repeated prompts (inline=%s)", async inline => {
		const {
			session,
			manager,
			requests,
			mock,
			children,
			diagnostic,
			waitForJobs,
			completeJobs,
			releaseFirstWorkers,
			releaseThirdWorker,
		} = await harness({}, inline);
		const firstPrompt = session.prompt("Delegate two independent inspections");
		try {
			const firstJobs = await waitForJobs(["first", "second"], firstPrompt);
			expect(firstJobs.map(job => job.id).toSorted()).toEqual(["first", "second"]);
			releaseFirstWorkers();
			await Promise.all([firstPrompt, completeJobs(firstJobs)]);
		} finally {
			releaseFirstWorkers();
			await session.abort();
			await Promise.allSettled([firstPrompt]);
		}
		expect(taskResults(requests[1]?.messages ?? []).map(result => result.toolCallId)).toEqual(["first", "second"]);
		mock.push(() => ({
			content: [{ type: "toolCall", id: "third", name: "task", arguments: { name: "third", task: "Inspect" } }],
			stopReason: "toolUse",
		}));
		mock.push(() => ({ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" }));
		const thirdPrompt = session.prompt("Inspect one more file");
		try {
			const thirdJobs = await waitForJobs(["third"], thirdPrompt);
			expect(thirdJobs.map(job => job.id)).toEqual(["third"]);
			expect(manager.getJob("first")).toMatchObject({ status: "completed" });
			expect(manager.getJob("second")).toMatchObject({ status: "completed" });
			releaseThirdWorker();
			await Promise.all([thirdPrompt, completeJobs(thirdJobs)]);
			const results = taskResults(requests[3]?.messages ?? []);
			expect(results.map(result => result.toolCallId)).toEqual(["first", "second", "third"]);
			expect(results.every(result => result.isError === false)).toBe(true);
			expect(mock.calls).toHaveLength(4);
			expect(children.calls, diagnostic()).toHaveLength(3);
		} finally {
			releaseThirdWorker();
			await session.abort();
			await Promise.allSettled([thirdPrompt]);
		}
	});

	it("rejects invalid wrapper input before native dispatch or job registration", async () => {
		const { session, manager, children } = await harness({ extensions: [taskWrapper] }, "off", undefined, {
			responses: [
				{
					content: [
						{ type: "toolCall", id: "invalid-input", name: "task", arguments: { name: "invalid", task: null } },
					],
				},
				{ content: ["Rejected invalid inspection"] },
			],
		});
		await session.prompt("Reject malformed inspection input");
		const results = taskResults(session.messages);
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ toolCallId: "invalid-input", isError: true });
		expect(children.calls).toHaveLength(0);
		expect(manager.getAllJobs()).toEqual([]);
	});
});
