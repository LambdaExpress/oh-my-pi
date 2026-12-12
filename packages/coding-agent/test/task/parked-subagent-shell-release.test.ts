/**
 * Persistent bash shells live in a process-global map keyed by the agent
 * session. Disposing a session (a subagent parking) must drop its shells:
 * otherwise every subagent ever spawned keeps a native shell for the life of
 * the process, and a revived subagent silently inherits the old shell state.
 */
import { expect, it } from "bun:test";
import { getCustomApi, registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { getProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { createMockModel, MOCK_API } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "ParkedShell";
const MOCK_API_SOURCE = "test/parked-subagent-shell-release";
const CHECK_PROMPT = "check the shell";

const workspace = useMockWorkspace("omp-parked-shell-", MOCK_API_SOURCE);

it("releases a parked subagent's persistent shell so a revive starts a fresh one", async () => {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");
	const previousMockApi = getCustomApi(MOCK_API);

	let checked: string | undefined;
	let exportIssued = false;
	let initialYieldIssued = false;
	let checkIssued = false;
	let checkReported = false;
	let scriptError: string | undefined;
	const requestTrace: Array<{
		tools: string[];
		checkIndex: number;
		bashResults: number;
		input: unknown;
		signalAborted?: boolean;
		signalReason?: string;
	}> = [];
	const diagnostic = () =>
		JSON.stringify({ checked, exportIssued, initialYieldIssued, checkIssued, checkReported, requestTrace }, null, 2);
	const failScript = (message: string): never => {
		scriptError = message;
		throw new Error(`${message}\n${diagnostic()}`);
	};
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	// First prompt: export a marker into the persistent shell, then yield. After the revive,
	// CHECK_PROMPT is a direct operator turn: inspect the fresh shell, then finish in prose.
	const mock = createMockModel({
		handler: (context, options) => {
			const checkIndex = context.messages.findLastIndex(
				message => message.role === "user" && JSON.stringify(message.content).includes(CHECK_PROMPT),
			);
			const tools = (context.tools ?? []).map(tool => tool.name);
			if (checkIndex < 0 && !tools.includes("yield") && !tools.includes("bash")) {
				return { content: ["label"] };
			}
			const bashResults = context.messages
				.slice(Math.max(checkIndex, 0))
				.filter(message => message.role === "toolResult" && message.toolName === "bash");
			const signal = options?.signal;
			const request = {
				tools,
				checkIndex,
				bashResults: bashResults.length,
				input: context.messages.findLast(message => message.role === "user")?.content,
				signalAborted: signal?.aborted,
				signalReason: signal?.aborted ? String(signal.reason) : undefined,
			};
			requestTrace.push(request);
			if (checkIndex < 0 && initialYieldIssued)
				failScript("The completed initial task was replayed before the shell check");
			if (checkIndex >= 0 && checkReported) failScript("The completed shell-check report was resampled");
			if (bashResults.length === 0) {
				if (checkIndex >= 0) {
					if (checkIssued) failScript("The fresh shell command has no paired result");
					checkIssued = true;
				} else {
					if (exportIssued) failScript("The initial export has no paired result");
					exportIssued = true;
				}
				const command = checkIndex >= 0 ? "printenv PARK_MARK || echo mark-unset" : "export PARK_MARK=kept";
				return { content: [{ type: "toolCall", name: "bash", arguments: { command } }] };
			}
			const bash = bashResults[0];
			if (!bash || bash.role !== "toolResult")
				return failScript("The shell result disappeared from the request context");
			if (bash.isError) return failScript(`Persistent shell command failed: ${JSON.stringify(bash.content)}`);
			if (checkIndex >= 0) {
				checked = JSON.stringify(bash.content);
				checkReported = true;
				return { content: ["Fresh shell state inspected."] };
			}
			initialYieldIssued = true;
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		},
	});
	const previousProviderHooks = getProviderHooks(mock.provider);
	// The spawned daemon cannot inherit the workspace's in-process homedir spy.
	const daemon = await IsolatedDaemon.create();
	try {
		setProviderHooks(mock.provider, undefined);
		modelRegistry.registerProvider(mock.provider, {
			api: mock.api,
			baseUrl: mock.baseUrl,
			apiKey: "test-key",
			streamSimple: mock.stream,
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
		registerCustomApi(mock.api, mock.stream, MOCK_API_SOURCE);
		const result = await runSubprocess({
			outputSchema: {},
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read", "bash"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode, JSON.stringify({ result, requestTrace }, null, 2)).toBe(0);
		expect(JSON.parse(result.output)).toBe("done");
		expect(exportIssued, diagnostic()).toBe(true);
		expect(initialYieldIssued, diagnostic()).toBe(true);

		const scopeId = AgentRegistry.global().get(AGENT_ID)?.scopeId;
		await AgentLifecycleManager.global().park(AGENT_ID);
		const parkedRef = AgentRegistry.global().get(AGENT_ID);
		if (!parkedRef) throw new Error("The parked shell agent lost its registry identity");
		const parkedStatus = parkedRef.status;
		const parkedSessionIsNull = parkedRef.session === null;
		expect(parkedStatus).toBe("parked");
		expect(parkedSessionIsNull).toBe(true);
		const revived = await AgentLifecycleManager.global().ensureLive(AGENT_ID);
		if (!isLocalAgentSession(revived))
			throw new Error("The naturally placed shell fixture revived on another thread");
		expect(AgentRegistry.global().get(AGENT_ID) === parkedRef).toBe(true);
		expect(AgentRegistry.global().get(AGENT_ID)?.session === revived).toBe(true);
		expect(AgentRegistry.global().get(AGENT_ID)?.scopeId).toBe(scopeId);
		await revived.prompt(CHECK_PROMPT);
		expect(scriptError, diagnostic()).toBeUndefined();
		expect(checkIssued, diagnostic()).toBe(true);
		expect(checkReported, diagnostic()).toBe(true);
		expect(revived.isStreaming, diagnostic()).toBe(false);
		expect(revived.getLastAssistantMessage()?.stopReason, diagnostic()).toBe("stop");
		if (checked === undefined) throw new Error(`Revived shell check produced no result\n${diagnostic()}`);
		expect(checked).toContain("mark-unset");
		expect(checked).not.toContain("kept");
	} finally {
		try {
			const ref = AgentRegistry.global().get(AGENT_ID);
			if (ref) await AgentLifecycleManager.global().release(AGENT_ID, ref);
		} finally {
			try {
				modelRegistry.unregisterProvider(mock.provider);
				unregisterCustomApis(MOCK_API_SOURCE);
				if (previousMockApi) {
					registerCustomApi(
						MOCK_API,
						previousMockApi.streamSimple,
						previousMockApi.sourceId,
						previousMockApi.stream,
					);
				}
				setProviderHooks(mock.provider, previousProviderHooks);
				mock.reset();
				authStorage.close();
			} finally {
				await daemon.dispose();
			}
		}
	}
}, 20_000);
