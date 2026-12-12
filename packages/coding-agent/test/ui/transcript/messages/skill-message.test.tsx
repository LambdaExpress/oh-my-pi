/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { signal } from "@oh-my-pi/pi-tui";
import { printRows } from "../../../../src/ui/print-rows";
import "../../../../src/ui/styles/messages";
import { SkillMessage, type SkillMessageProps } from "../../../../src/ui/transcript/messages/skill-message";
import { screenSuite, single } from "./harness";

screenSuite("skill-message", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { content: SkillMessageProps["content"]; details?: SkillMessageProps["details"] };
		imageLinks: string[];
	};
	const expanded = signal(false);
	return {
		node: single(
			<SkillMessage
				content={inputs.message.content}
				details={inputs.message.details}
				imageLinks={inputs.imageLinks}
				expanded={expanded}
			/>,
		),
		apply(label) {
			// `pending` holds an optimistic row live; it expands first and changes nothing visible.
			if (label === "expanded" || label === "pending") expanded.set(true);
			else if (label === "collapsed") expanded.set(false);
			else throw new Error(`unknown stage ${label}`);
		},
	};
});

describe("skill injection node disclosure", () => {
	const skillPath = path.join(os.homedir(), ".agent/skills/atomic-commit/SKILL.md");
	const skillUri = url.pathToFileURL(skillPath).href;

	function paint(details: SkillMessageProps["details"], content = "Use the atomic-commit workflow.", expanded = false, rowsFolded = false) {
		const raw = printRows(() => <SkillMessage content={content} details={details} expanded={expanded} rowsFolded={rowsFolded} />, 100, { hyperlinks: true });
		return { raw: raw.join("\n"), text: raw.map(Bun.stripANSI).join("\n"), rows: raw.map(Bun.stripANSI).filter(row => row.trim()) };
	}

	it("links the invoked skill and retains its multiline arguments", () => {
		const details = { name: "atomic-commit", path: skillPath, lineCount: 88, args: "stage all\n- then split\n- then push", prompt: "/skill:atomic-commit stage all\n- then split\n- then push" };
		const shown = paint(details);
		expect(shown.text).toContain("atomic-commit");
		expect(shown.text).not.toContain("/skill:");
		expect(shown.raw).toContain(skillUri);
		expect(shown.text).not.toContain("SKILL.md");
		const head = shown.rows.findIndex(row => row.includes("atomic-commit"));
		const args = shown.rows.findIndex(row => row.includes("stage all"));
		expect(args).toBeGreaterThan(head);
		expect(shown.rows.find(row => row.includes("stage all"))).not.toContain("then split");
		expect(shown.text).toContain("then split");
		expect(shown.text).toContain("then push");
		expect(details.prompt).toBe("/skill:atomic-commit stage all\n- then split\n- then push");
	});

	it("keeps a mid-prompt invocation inline without a leading injection banner", () => {
		const shown = paint({ name: "atomic-commit", path: skillPath, lineCount: 88, prompt: "fix the auth bug /skill:atomic-commit then" });
		expect(shown.text).toContain("fix the auth bug");
		expect(shown.text).toContain("atomic-commit");
		expect(shown.text).not.toContain("/skill:");
		expect(shown.raw).toContain(skillUri);
		expect(shown.text).not.toContain("88 lines");
	});

	it("labels only the invoked skill and leaves the dispatcher-ignored token literal", () => {
		const shown = paint({ name: "atomic-commit", path: skillPath, lineCount: 88, prompt: "/skill:atomic-commit then /skill:other" });
		expect(shown.text).toContain("atomic-commit");
		expect(shown.text).toContain("/skill:other");
	});

	it("renders an older recording without a stored draft without losing the skill or arguments", () => {
		const shown = paint({ name: "atomic-commit", path: skillPath, lineCount: 1, args: "stage all" });
		expect(shown.text).toContain("atomic-commit");
		expect(shown.text).toContain("stage all");
		expect(shown.raw).toContain(skillUri);
	});

	it("reveals the injected model prompt only when expanded", () => {
		const details = { name: "atomic-commit", path: skillPath, lineCount: 88 };
		const body = "Step one: stage hunks.";
		expect(paint(details, body).text).not.toContain(body);
		const expanded = paint(details, body, true);
		expect(expanded.text).toContain(body);
	});

	it("folds into one Inject row and expanding restores the unchanged skill prompt", () => {
		const details = { name: "atomic-commit", path: skillPath, lineCount: 88, args: "stage all\nthen split" };
		const folded = paint(details, "Retained model prompt.", false, true);
		expect(folded.rows).toHaveLength(1);
		expect(folded.text).toContain("Inject:");
		expect(folded.text).toContain("atomic-commit");
		expect(folded.text).toContain("stage all");
		expect(folded.text).toContain("then split");
		expect(folded.text).not.toContain("Retained model prompt.");
		expect(paint(details, "Retained model prompt.", true, true).text).toContain("Retained model prompt.");
		expect(details.args).toBe("stage all\nthen split");
	});
});
