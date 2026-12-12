import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch; every primary and side request uses the isolated mock API.
// A `session_before_compact` hook supplies the summary, so a manual compaction commits without a
// summarizer call.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("rpc-progress", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = Settings.isolated({
	"compaction.enabled": false,
	"compaction.keepRecentTokens": 1,
	"compaction.methodOrder": ["soft"],
	"retry.enabled": false,
	"memory.backend": "off",
	"models.offline": true,
});
const source = "rpc-progress-events-fixture";
const mock = createMockModel({ provider: "rpc-progress", id: "fixture", handler: { content: ["pong"] } });
registerMockApi(source);
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry,
	settings,
	model: mock,
	getApiKey: () => "test-key",
	toolNames: [],
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
	cacheWarming: "off",
	extensions: [
		pi => {
			pi.on("session_before_compact", async event => ({
				compaction: {
					summary: "compacted by the test hook",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
		},
	],
});
session.addDisposer(() => {
	unregisterCustomApis(source);
	authStorage.close();
});
await runRpcMode(session);
