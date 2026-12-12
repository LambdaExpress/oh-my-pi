import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { getAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { shortenPath } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

let tempDir: TempDir;
const taskAgent = testAgent();

function createSession(options: {
	manager: AsyncJobManager;
	settings?: Record<string, unknown>;
	spawns?: string | null;
	cwd?: string;
}): ToolSession {
	return {
		cwd: options.cwd ?? tempDir.path(),
		hasUI: false,
		settings: Settings.isolated(options.settings),
		getSessionFile: () => null,
		getSessionSpawns: () => (options.spawns === undefined ? "*" : options.spawns),
		asyncJobManager: options.manager,
	} satisfies ToolSession;
}

describe("task async preflight", () => {
	const manager = useJobManagers();
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-task-preflight-");
	});
	afterEach(async () => {
		await tempDir.remove();
	});

	it.each([
		{
			name: "Unknown",
			params: { agent: "missing", name: "Unknown", task: "Work." },
			expectation: 'Unknown agent "missing"',
		},
		{
			name: "Disabled",
			params: { agent: "task", name: "Disabled", task: "Work." },
			settings: { "task.disabledAgents": ["task"] },
			expectation: 'Agent "task" is disabled',
		},
		{
			name: "Disallowed",
			params: { agent: "task", name: "Disallowed", task: "Work." },
			spawns: "scout",
			expectation: "Cannot spawn 'task'",
		},
	])(
		"returns $name policy errors before registering an async job",
		async ({ name, params, settings, spawns, expectation }) => {
			mockDiscovery([taskAgent]);
			const jobs = manager();
			const tool = await TaskTool.create(createSession({ manager: jobs, settings, spawns, cwd: tempDir.path() }));

			const result = await tool.execute("preflight", params as TaskParams);

			expect(taskText(result)).toContain(expectation);
			expect(result.isError).toBe(true);
			expect(jobs.getJob(name)).toBeUndefined();
		},
	);

	it.each([false, true])("rejects invalid batches before dispatching (managed=%s)", async managed => {
		mockDiscovery([taskAgent]);
		const dispatch = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("unexpected"));
		const jobs = manager();
		const register = vi.spyOn(jobs, "register");
		const session: ToolSession = createSession({ manager: jobs, settings: { "task.batch": true } });
		if (!managed) session.asyncJobManager = undefined;
		const tool = await TaskTool.create(session);
		const result = await tool.execute("batch-preflight", {
			context: "Shared context.",
			tasks: [
				{ name: "Invalid", agent: "missing", task: "Invalid work." },
				{ name: "AlsoInvalid", agent: "also-missing", task: "More invalid work." },
				{ name: "Valid", agent: "task", task: "Valid work." },
			],
		});

		const text = taskText(result);
		expect(result.isError).toBe(true);
		expect(text).toContain('Task Invalid failed preflight: Unknown agent "missing"');
		expect(text).toContain('Task AlsoInvalid failed preflight: Unknown agent "also-missing"');
		expect(register).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	});

	it.each([false, true])("treats a blank per-call model as omitted (batch=%s)", async batch => {
		mockDiscovery([{ ...taskAgent, blocking: true }]);
		const runSubprocess = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("BlankModel"));
		const tool = await TaskTool.create(createSession({ manager: manager(), settings: { "task.batch": batch } }));

		const result = await tool.execute(
			"blank-model",
			(batch
				? {
						context: "Shared context.",
						tasks: [{ name: "BlankModel", agent: "task", task: "Do work.", model: "" }],
					}
				: { name: "BlankModel", agent: "task", task: "Do work.", model: "" }) as TaskParams,
		);

		expect(result.isError).toBeFalsy();
		expect(runSubprocess).toHaveBeenCalledTimes(1);
		// A blank selector is absence: the task uses its configured model, not a per-call route.
		expect(runSubprocess.mock.calls[0]?.[0]?.perCallModelGrants).toBeUndefined();
	});

	it("names the searched agent directories, home-shortened, when the agent is unknown", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unknown-agent-"));
		try {
			const projectDir = path.join(home, "project");
			await fs.mkdir(path.join(projectDir, ".omp", "agents"), { recursive: true });
			vi.spyOn(os, "homedir").mockReturnValue(home);
			const tool = await TaskTool.create(createSession({ manager: manager(), cwd: projectDir }));

			const result = await tool.execute("unknown", {
				agent: "missing",
				name: "Unknown",
				task: "Work.",
			} as TaskParams);

			const text = taskText(result);
			expect(text).toContain("~/project/.omp/agents");
			expect(text).toContain(shortenPath(path.join(getAgentDir(), "agents")));
			expect(text).not.toContain(home);
		} finally {
			vi.restoreAllMocks();
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});
