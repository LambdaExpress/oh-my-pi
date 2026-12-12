import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resolveAutoBackgroundWaitMs } from "@oh-my-pi/pi-coding-agent/async/auto-background";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/**
 * Runs `omp -p` against a scripted OpenAI-compatible server: the first request answers with one
 * foreground `bash` call that outlives the auto-background threshold, every later one with text.
 * Returns the bash tool result the model received.
 */
async function runSlowBashCall(
	settings: object,
	extraArgs: string[],
): Promise<{ exitCode: number; toolResult: string | undefined; stderr: string }> {
	using tempDir = TempDir.createSync("omp-print-auto-bg-");
	const timeoutSeconds = 1.3;
	// Outlive promotion, not the command deadline: launch preparation shares that budget.
	const sleepSeconds = (resolveAutoBackgroundWaitMs(timeoutSeconds * 1000) + 100) / 1000;
	let toolResult: string | undefined;
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages } = (await request.json()) as { messages: Array<{ role: string; content: unknown }> };
			const tool = messages.find(message => message.role === "tool");
			let body: string;
			if (tool) {
				toolResult ??= typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
				body = chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop");
			} else {
				const call = {
					index: 0,
					id: "call_1",
					type: "function",
					function: {
						name: "bash",
						arguments: JSON.stringify({
							command: `sleep ${sleepSeconds} && echo slow-finished`,
							timeout: timeoutSeconds,
						}),
					},
				};
				body = chunk({ role: "assistant", tool_calls: [call] }, null) + chunk({}, "tool_calls");
			}
			return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	});
	let daemon: IsolatedDaemon | undefined;
	try {
		// Start the private touch daemon before the short command deadline begins.
		daemon = await IsolatedDaemon.create();
		const client = await daemonClient();
		daemon.track(client.welcome.daemon.pid);
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 },
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
				...settings,
			}),
		);
		const proc = Bun.spawn(
			[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", ...extraArgs, "run it"],
			{
				cwd: tempDir.path(),
				env: {
					PATH: process.env.PATH,
					HOME: tempDir.join("home"),
					USERPROFILE: tempDir.join("home"),
					OMP_DAEMON_DIR: daemon.dir,
					TMPDIR: process.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		try {
			const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
			return { exitCode, toolResult, stderr };
		} finally {
			proc.kill();
			await proc.exited;
		}
	} finally {
		server.stop(true);
		await daemon?.dispose();
	}
}

describe("print mode bash auto-background", () => {
	test("keeps a slow foreground call in the foreground when async.printWake is off", async () => {
		const { exitCode, toolResult, stderr } = await runSlowBashCall({ async: { printWake: false } }, []);
		expect(exitCode, stderr).toBe(0);
		expect(toolResult, stderr).toContain("slow-finished");
		expect(toolResult).not.toContain("backgrounded");
	}, 60_000);

	// Print mode waits for the job result, so it backgrounds by default; --wait-async overrides printWake: false.
	test.each([
		{ name: "by default", settings: {}, extraArgs: [] },
		{
			name: "with --wait-async over async.printWake: false",
			settings: { async: { printWake: false } },
			extraArgs: ["--wait-async"],
		},
	])(
		"auto-backgrounds $name",
		async ({ settings, extraArgs }) => {
			const { exitCode, toolResult, stderr } = await runSlowBashCall(settings, [...extraArgs, "--max-time", "30s"]);
			expect(exitCode, stderr).toBe(0);
			expect(toolResult, stderr).toContain("[backgrounded as sleep");
		},
		60_000,
	);
});
