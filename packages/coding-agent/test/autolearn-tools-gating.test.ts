import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getManagedSkillsDir, getProjectManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { ManageSkillTool } from "@oh-my-pi/pi-coding-agent/tools/manage-skill";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

function makeSession(settingsOverrides: Record<string, unknown> = {}, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settingsOverrides),
		...extra,
	};
}

describe("autolearn tool gating", () => {
	const home = withManagedSkills();
	const autolearnTools = new Set(["learn", "manage_skill"]);
	const both = ["learn", "manage_skill"];
	const cases: { name: string; memory?: string; depth?: number; names?: string[]; expected: string[] }[] = [
		{ name: "disabled", expected: [] },
		{ name: "no memory", memory: "off", expected: ["manage_skill"] },
		{ name: "mnemopi", memory: "mnemopi", expected: both },
		{ name: "local", memory: "local", expected: both },
		{ name: "narrow main session", memory: "mnemopi", names: ["read"], expected: both },
		{ name: "narrow without memory", memory: "off", names: ["read"], expected: ["manage_skill"] },
		{ name: "narrow with local memory", memory: "local", names: ["read"], expected: both },
		{ name: "subagent discovery", memory: "mnemopi", depth: 1, expected: [] },
		{ name: "subagent whitelist", memory: "mnemopi", depth: 1, names: ["read"], expected: [] },
		{ name: "explicit subagent tools", memory: "mnemopi", depth: 1, names: both, expected: both },
	];
	it.each(cases)("offers the right tools for $name", async ({ memory, names, depth, expected }) => {
		const settings = memory ? { "autolearn.enabled": true, "memory.backend": memory } : {};
		const tools = await createTools(makeSession(settings, { cwd: home(), taskDepth: depth }), names);
		const available = tools
			.filter(tool => autolearnTools.has(tool.name))
			.sort((a, b) => a.name.localeCompare(b.name));
		expect(available.map(tool => tool.name)).toEqual(expected);
		for (const tool of available) expect(tool.loadMode).toBe("essential");
	});
});

function withManagedSkills(resetSkills = false): () => string {
	let home: string;
	let originalAgentDir: string;
	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-autolearn-"));
		spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
	});
	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		if (resetSkills) resetActiveSkillsForTests();
		await removeWithRetries(home);
	});
	return () => home;
}

describe("manage_skill execute", () => {
	const home = withManagedSkills(true);

	const tool = () => ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }, { cwd: home() }))!;

	it("create writes the managed SKILL.md; delete removes it", async () => {
		const file = path.join(getManagedSkillsDir(), "demo", "SKILL.md");
		await tool().execute("1", {
			action: "create",
			scope: "user",
			name: "demo",
			description: "When to demo.",
			body: "# Demo",
		});
		expect(await Bun.file(file).exists()).toBe(true);

		await tool().execute("2", { action: "delete", scope: "user", name: "demo" });
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("writes a project managed skill below the repository from a nested cwd", async () => {
		const root = path.join(home(), "repo");
		const cwd = path.join(root, "packages", "coding-agent");
		await fs.mkdir(path.join(root, ".git"), { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		const projectTool = ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }, { cwd }))!;
		await projectTool.execute("project", {
			action: "create",
			scope: "project",
			name: "repo-skill",
			description: "Repo skill.",
			body: "# Repo skill",
		});
		expect(await Bun.file(path.join(getProjectManagedSkillsDir(root), "repo-skill", "SKILL.md")).exists()).toBe(true);
		expect(await Bun.file(path.join(getManagedSkillsDir(), "repo-skill", "SKILL.md")).exists()).toBe(false);
	});

	it("rejects create without a body and delete of a missing skill", async () => {
		await expect(
			tool().execute("3", { action: "create", scope: "user", name: "nobody", description: "d" }),
		).rejects.toThrow(/requires/);
		await expect(tool().execute("4", { action: "delete", scope: "user", name: "absent" })).rejects.toThrow(
			/does not exist/,
		);
	});

	it("schema rejects create/update without description+body but allows delete", () => {
		const schema = tool().parameters;
		expect(schema({ action: "create", scope: "user", name: "x" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "update", scope: "user", name: "x", description: "d" }) instanceof type.errors).toBe(
			true,
		);
		expect(
			schema({ action: "create", scope: "user", name: "x", description: "d", body: "b" }) instanceof type.errors,
		).toBe(false);
		expect(schema({ action: "delete", scope: "user", name: "x" }) instanceof type.errors).toBe(false);
	});

	it("refuses to create a managed skill an authored skill of the same name would shadow", async () => {
		const authored: Skill = {
			name: "demo",
			description: "An authored demo skill.",
			filePath: path.join(home(), "authored", "demo", "SKILL.md"),
			baseDir: path.join(home(), "authored", "demo"),
			source: "native:user",
			_source: {
				provider: "native",
				providerName: "Pi",
				path: path.join(home(), "authored", "demo", "SKILL.md"),
				level: "user",
			},
		};
		setActiveSkills([authored]);

		const result = await tool().execute("c", {
			action: "create",
			scope: "user",
			name: "demo",
			description: "When to demo.",
			body: "# Demo",
		});

		// Reported as an error, not a false "Created".
		expect(result.isError).toBe(true);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(text).toMatch(/authored skill/i);
		expect(text).not.toContain("Created");
		// Nothing was written, so the managed skill can never surface.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "demo", "SKILL.md")).exists()).toBe(false);
	});
});

describe("learn execute", () => {
	const home = withManagedSkills();
	let remembered: string[];
	beforeEach(() => {
		remembered = [];
	});

	function learnSession(
		onRemember = (memory: string) => {
			remembered.push(memory);
			return "mem-id";
		},
		extra: Partial<ToolSession> = {},
	): ToolSession {
		const cwd = extra.cwd ?? home();
		const fakeState = {
			sessionId: "sess-1",
			session: { sessionManager: { getCwd: () => cwd } },
			rememberScoped: onRemember,
		};
		return makeSession(
			{ "autolearn.enabled": true, "memory.backend": "mnemopi" },
			{ cwd, getMnemopiSessionState: () => fakeState as unknown as MnemopiSessionState, ...extra },
		);
	}

	const skill = {
		action: "create",
		scope: "user",
		name: "worker-host",
		description: "Debug stderr",
		body: "# Host",
	} as const;
	const lesson = { memory: "Inspect stderr on the host.", skill };
	const skillFile = (name: string) => Bun.file(path.join(getManagedSkillsDir(), name, "SKILL.md"));

	it("stores a lesson to memory without writing a skill when no skill payload", async () => {
		await new LearnTool(learnSession()).execute("1", { memory: "Prefer Bun.file over readFileSync." });
		expect(remembered).toEqual(["Prefer Bun.file over readFileSync."]);
		// No managed skills written.
		expect(await fs.readdir(getManagedSkillsDir()).catch(() => [])).toHaveLength(0);
	});

	it("also mints a managed skill when skill payload is supplied", async () => {
		const result = await new LearnTool(learnSession()).execute("l2", lesson);
		expect(remembered).toEqual([lesson.memory]);
		expect(await skillFile(skill.name).exists()).toBe(true);
		expect(result.details).toEqual({ skill: skill.name, scope: "user", action: "create" });
	});

	it("stores a lesson and writes its project skill below the nested cwd's repository", async () => {
		const root = path.join(home(), "repo");
		const cwd = path.join(root, "packages", "coding-agent");
		await fs.mkdir(path.join(root, ".git"), { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		const result = await new LearnTool(learnSession(undefined, { cwd })).execute("project-skill", {
			memory: "Use the repo release smoke probe.",
			skill: {
				action: "create",
				scope: "project",
				name: "repo-release",
				description: "Repo release workflow.",
				body: "# Repo release",
			},
		});
		expect(remembered).toEqual(["Use the repo release smoke probe."]);
		expect(result.content[0]).toEqual({
			type: "text",
			text: 'Lesson stored. Created project managed skill "repo-release".',
		});
		expect(await Bun.file(path.join(getProjectManagedSkillsDir(root), "repo-release", "SKILL.md")).exists()).toBe(
			true,
		);
		expect(await Bun.file(path.join(getManagedSkillsDir(), "repo-release", "SKILL.md")).exists()).toBe(false);
	});

	it("reports both committed writes when refreshing session skills fails", async () => {
		const session = learnSession();
		session.refreshSkills = async () => {
			throw new Error("prompt rebuild failed");
		};
		await expect(new LearnTool(session).execute("l-refresh-err", lesson)).rejects.toThrow(
			/Lesson stored\. Created managed skill "worker-host", but refreshing session skills failed: prompt rebuild failed/,
		);
		expect(remembered).toEqual([lesson.memory]);
		expect(await skillFile(skill.name).exists()).toBe(true);
	});

	type QueuedItem = { content: string; context?: string };
	function hindsightSession(queued: QueuedItem[]): ToolSession {
		const state = {
			isGlobalRetainAvailable: () => false,
			enqueueRetain: async (_id: string, items: QueuedItem[]) => {
				queued.push(...items);
			},
		};
		return makeSession(
			{ "autolearn.enabled": true, "memory.backend": "hindsight" },
			{
				cwd: home(),
				getHindsightSessionState: () => state as unknown as HindsightSessionState,
			},
		);
	}

	it("does not advertise a global lesson without the Hindsight state's global destination", () => {
		const queued: QueuedItem[] = [];
		const tool = new LearnTool(hindsightSession(queued));
		expect(tool.parameters.toJsonSchema()).not.toHaveProperty("properties.scope");
		expect(queued).toEqual([]);
	});

	it("reports Hindsight lessons as queued rather than stored", async () => {
		const queued: QueuedItem[] = [];
		const result = await new LearnTool(hindsightSession(queued)).execute("hindsight-1", {
			memory: "Queue this lesson.",
			context: "from review",
		});
		expect(queued.map(({ content, context }) => ({ content, context }))).toEqual([
			{ content: "Queue this lesson.", context: "from review" },
		]);
		expect(result.content[0]).toEqual({ type: "text", text: "Lesson queued for retention." });
	});

	it.each(["mnemopi", "hindsight"])(
		"reports the committed %s memory when the skill name is invalid",
		async backend => {
			const queued: QueuedItem[] = [];
			const tool = new LearnTool(backend === "hindsight" ? hindsightSession(queued) : learnSession());
			const outcome = backend === "hindsight" ? "queued for retention" : "stored";
			await expect(
				tool.execute("partial", { memory: "lesson", skill: { ...skill, name: "../evil" } }),
			).rejects.toThrow(`Lesson ${outcome}, but the managed skill could not be written`);
			expect(backend === "hindsight" ? queued.map(item => item.content) : remembered).toEqual(["lesson"]);
		},
	);

	it("fails the lesson with the write error and skips the skill when the mnemopi write fails", async () => {
		const session = learnSession(() => {
			throw new Error("database or disk is full");
		});
		await expect(
			new LearnTool(session).execute("5", {
				memory: "lesson",
				skill: { action: "create", scope: "user", name: "should-not-exist", description: "d", body: "b" },
			}),
		).rejects.toThrow("Mnemopi did not store the lesson: database or disk is full");
		// A failed lesson must not leave a minted skill behind.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "should-not-exist", "SKILL.md")).exists()).toBe(false);
	});
});
