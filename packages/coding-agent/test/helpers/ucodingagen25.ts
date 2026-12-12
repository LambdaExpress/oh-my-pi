import { afterEach, beforeEach, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./mode-terminal";

export function interactiveFixture(
	prefix: string,
	dimensions?: { columns: number; rows: number },
	toolNames: string[] = [],
) {
	let dir: TempDir;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let active = false;
	let restoreTheme = currentTheme();
	const retirements: Promise<void>[] = [];
	beforeEach(async () => {
		restoreTheme = currentTheme();
		initTheme();
		resetSettingsForTest();
		dir = TempDir.createSync(prefix);
		await Settings.init({ inMemory: true, cwd: dir.path() });
		auth = await AuthStorage.create(dir.join("testauth.db"));
		const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in registry");
		const sessionSettings = Settings.isolated();
		const toolSession: ToolSession = {
			cwd: dir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: sessionSettings,
			restrictToolNames: true,
		};
		const tools = toolNames.length > 0 ? await createTools(toolSession, toolNames) : [];
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools, messages: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: sessionSettings,
			modelRegistry,
			toolRegistry: toolSession.toolRegistry,
			builtInToolNames: tools.map(tool => tool.name),
		});
		start(dimensions);
	});
	afterEach(async () => {
		vi.useRealTimers();
		try {
			const stopped = await Promise.allSettled([retire(), ...retirements.splice(0)]);
			const errors = stopped.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
			if (errors.length) throw new AggregateError(errors, "Terminal fixture cleanup failed");
		} finally {
			try {
				try {
					await session?.dispose();
				} finally {
					await session?.sessionManager.close();
				}
			} finally {
				vi.restoreAllMocks();
				resetSettingsForTest();
				setCurrentTheme(restoreTheme);
				auth?.close();
				if (dir) closeModelCache(dir.join("models.db"));
				dir?.removeSync();
			}
		}
	});
	function retire(): Promise<void> {
		if (!active) return Promise.resolve();
		active = false;
		const previousMode = mode;
		const previousTerm = term;
		previousMode.stop();
		return previousMode.shell.stop().finally(() => {
			previousTerm.dispose();
			previousMode.shell.transcript.clear();
			previousMode.shell.overlays.closeAll();
			previousMode.shell.surface.dispose();
		});
	}
	function start(size = dimensions) {
		const stopped = retire();
		retirements.push(stopped);
		term = createModeTerminal(size ? { ...size, settings: session.settings } : undefined);
		const startFrame = term.frame.start.bind(term.frame);
		term.frame.start = async options => {
			await stopped;
			return startFrame(options);
		};
		mode = new InteractiveMode(
			session,
			"test",
			size ? () => {} : undefined,
			undefined,
			undefined,
			undefined,
			term.frame,
		);
		active = true;
	}
	return {
		get dir() {
			return dir;
		},
		get session() {
			return session;
		},
		get term() {
			return term;
		},
		get mode() {
			return mode;
		},
		start,
		useWelcomeFrame() {
			retirements.push(retire());
			mode = new InteractiveMode(session, "test");
			active = true;
		},
	};
}

export const hindsightConfig = (overrides: Partial<HindsightConfig> = {}): HindsightConfig => ({
	hindsightApiUrl: "http://localhost:8888",
	hindsightApiToken: null,
	bankId: null,
	bankIdPrefix: "",
	scoping: "global",
	globalScope: false,
	bankMission: "",
	retainMission: null,
	autoRecall: true,
	autoRetain: true,
	retainMode: "full-session",
	retainEveryNTurns: 3,
	retainOverlapTurns: 2,
	retainContext: "omp",
	conversationTags: [],
	recallBudget: "mid",
	recallMaxTokens: 1024,
	recallTypes: ["world", "experience"],
	recallContextTurns: 1,
	recallMaxQueryChars: 800,
	recallPromptPreamble: "preamble",
	debug: false,
	requestTimeoutMs: 30_000,
	reflectTimeoutMs: 30_000,
	recallTimeoutMs: 30_000,
	retainTimeoutMs: 30_000,
	mentalModelsEnabled: false,
	mentalModelAutoSeed: false,
	mentalModelMaxRenderChars: 16_000,
	...overrides,
});
