/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import {
	type Accessor,
	createRoot,
	type JSXNode,
	setNativeRenderingForTest,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../../src/ui/styles/tools/irc";
import { setLocale } from "../../../../src/i18n";
import { type MessageFaceEnv, messageFace } from "../../../../src/modes/interactive/messages";
import type { AsyncNotifyDetails } from "../../../../src/session/transcript/messages";
import { extensionOutput } from "../../../../src/ui/extensions/render-output";
import { printRows } from "../../../../src/ui/print-rows";
import {
	AsyncNotify,
	AsyncResult,
	type AsyncResultDetails,
	IrcMessageBlock,
	LaunchCompletion,
	type LaunchCompletionDetails,
	ParentIrcMessage,
} from "../../../../src/ui/transcript/messages/async-cards";
import type { FramedMessage, FrameRenderer } from "../../../../src/ui/transcript/messages/frame";
import { region, screenSuite, single } from "./harness";

afterAll(() => setSystemTime());

/** The transcript's expansion and tool-activity toggles, driven by the stage labels. */
function toggles() {
	const expanded = signal(false);
	const rowsFolded = signal(false);
	const visible = signal(true);
	return {
		expanded,
		rowsFolded,
		visible,
		apply(label: string): void {
			if (label === "expanded") expanded.set(true);
			else if (label === "collapsed") expanded.set(false);
			else if (label === "tool rows folded") rowsFolded.set(true);
			else if (label === "tool rows unfolded") rowsFolded.set(false);
			else if (label === "tool activity hidden") visible.set(false);
			else if (label === "tool activity shown") visible.set(true);
			else throw new Error(`unknown stage ${label}`);
		},
	};
}

/** The capture's `async-result` renderers, by how the inputs describe them. */
function renderer(doc: string | null): FrameRenderer | undefined {
	if (doc === null) return undefined;
	if (doc.startsWith("returns undefined")) return () => undefined;
	if (doc.startsWith("throws")) {
		return () => {
			throw new Error("boom");
		};
	}
	if (doc.startsWith("always")) {
		const same = <text spans={[{ t: "custom same" }]} wrap="word" />;
		return () => same;
	}
	if (doc.startsWith("returns a rows object")) {
		return expanded =>
			extensionOutput({
				render: () => [`rows ${expanded ? "expanded" : "collapsed"}`],
			});
	}
	const flip = doc.startsWith("undefined while collapsed");
	return expanded =>
		flip && !expanded ? undefined : (
			<text spans={[{ t: `custom ${expanded ? "expanded" : "collapsed"}`, s: "accent" }]} wrap="word" />
		);
}

screenSuite("async-result", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: FramedMessage & { details?: unknown };
		renderer: string | null;
	};
	const t = toggles();
	return {
		node: region(
			<AsyncResult
				message={inputs.message}
				expanded={t.expanded}
				rowsFolded={t.rowsFolded}
				visible={t.visible}
				renderer={renderer(inputs.renderer)}
				onToggle={open => t.expanded.set(open)}
			/>,
		),
		apply: t.apply,
	};
});

screenSuite("async-notify", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { details?: AsyncNotifyDetails };
	};
	const t = toggles();
	return { node: single(<AsyncNotify details={inputs.message.details} visible={t.visible} />), apply: t.apply };
});

screenSuite("launch-completion", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { details?: LaunchCompletionDetails; content: unknown };
	};
	const t = toggles();
	return {
		node: single(
			<LaunchCompletion details={inputs.message.details} content={inputs.message.content} visible={t.visible} />,
		),
		apply: t.apply,
	};
});

screenSuite("irc-message", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { customType: string; details?: unknown; timestamp: number };
		nowMs: number;
	};
	setSystemTime(new Date(inputs.nowMs));
	const t = toggles();
	return {
		node: single(
			<IrcMessageBlock
				message={inputs.message}
				expanded={t.expanded}
				rowsFolded={t.rowsFolded}
				visible={t.visible}
			/>,
		),
		apply: t.apply,
	};
});

screenSuite("parent-irc", corpusCase => {
	const inputs = corpusCase.inputs as {
		parentIrc: { from: string; body: string };
		timestamp: number;
		nowMs: number;
	};
	setSystemTime(new Date(inputs.nowMs));
	const t = toggles();
	return {
		node: region(
			<ParentIrcMessage
				parentIrc={inputs.parentIrc}
				timestamp={inputs.timestamp}
				expanded={t.expanded}
				rowsFolded={t.rowsFolded}
			/>,
		),
		apply: t.apply,
	};
});

function resultMessage(details: AsyncResultDetails) {
	return {
		role: "custom" as const,
		customType: "async-result",
		content: "Retained background result.",
		display: true,
		timestamp: 0,
		details,
	};
}

function rowsOf(view: () => JSXNode, width = 320): string[] {
	return printRows(view, width).map(Bun.stripANSI);
}

describe("folded background deliveries", () => {
	it("keeps every outcome and its capture hints on its own row without blank separators", () => {
		const message = resultMessage({
			jobs: [
				{ jobId: "ReviewDocs", type: "task", status: "completed", label: "Review documentation" },
				{
					jobId: "bg_17",
					type: "bash",
					status: "failed",
					intent: "Check services",
					exitCode: 17,
					durationMs: 1000,
					meta: {
						artifactError: "write",
						minimized: { filter: "pytest", inputBytes: 1200, outputBytes: 100, artifactId: "17" },
					},
				},
				{ jobId: "bg_18", type: "bash", status: "cancelled", durationMs: 2000 },
			],
			meta: { artifactError: "flush" },
		});
		const rows = rowsOf(() => <AsyncResult message={message} expanded={false} rowsFolded visible />);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toContain("Background job completed: [task] ReviewDocs");
		expect(rows[0]).toContain("Review documentation");
		for (const detail of [
			"Background job failed:",
			"[bash] bg_17",
			"Check services",
			"exit 17",
			"1.0s",
			"Minimized: pytest",
			"artifact write failed",
		])
			expect(rows[1]).toContain(detail);
		expect(rows[2]).toContain("Background job cancelled:");
		expect(rows[2]).toContain("artifact flush failed");
		expect(rows[1]).not.toContain("artifact flush failed");
		expect(rowsOf(() => <AsyncResult message={message} expanded={false} rowsFolded visible />, 40)).toHaveLength(3);
	});

	it.each(["failed", "cancelled"])(
		"retains an older inline %s job's metadata and restores its full notices",
		status => {
			const message = resultMessage({
				jobId: "bg_old",
				type: "bash",
				status,
				intent: "Inspect output",
				exitCode: 9,
				durationMs: 2000,
				meta: {
					artifactError: "end",
					minimized: { filter: "git", inputBytes: 1200, outputBytes: 100, artifactId: "old" },
				},
			});
			const folded = rowsOf(() => <AsyncResult message={message} expanded={false} rowsFolded visible />);
			expect(folded).toHaveLength(1);
			for (const detail of [
				status,
				"bg_old",
				"Inspect output",
				"exit 9",
				"2.0s",
				"Minimized: git",
				"artifact end failed",
			])
				expect(folded[0]).toContain(detail);
			const full = rowsOf(() => <AsyncResult message={message} expanded rowsFolded visible />);
			expect(full.length).toBeGreaterThan(1);
			expect(full.join("\n")).toContain("Minimized: git");
			expect(full.join("\n")).toContain("artifact end failed");
		},
	);

	it("shows task-only native deliveries when folded but retains their normal receipt ownership", () => {
		const message = resultMessage({ jobs: [{ jobId: "ReviewDocs", type: "task", status: "completed" }] });
		setNativeRenderingForTest(true);
		try {
			const folded = rowsOf(() => <AsyncResult message={message} expanded={false} rowsFolded visible />);
			expect(folded).toHaveLength(1);
			expect(folded[0]).toContain("ReviewDocs");
			expect(rowsOf(() => <AsyncResult message={message} expanded={false} rowsFolded={false} visible />)).toEqual(
				[],
			);
		} finally {
			setNativeRenderingForTest(false);
		}
	});

	it("restores a registered renderer on live expansion and preserves its normal activity visibility", () => {
		createRoot(dispose => {
			try {
				const t = toggles();
				t.rowsFolded.set(true);
				const node = region(
					<AsyncResult
						message={resultMessage({ jobId: "bg_custom", type: "bash" })}
						expanded={t.expanded}
						rowsFolded={t.rowsFolded}
						visible={t.visible}
						renderer={open => (
							<text text={open ? "Full task result\nSecond result line" : "Renderer preview"} wrap="word" />
						)}
					/>,
				);
				const paint = () => paintNode(staticEnvironment(currentTheme()), node(), 120).rows.map(Bun.stripANSI);
				expect(paint()).toHaveLength(1);
				expect(paint()[0]).toContain("bg_custom");
				t.expanded.set(true);
				expect(paint().join("\n")).toContain("Full task result");
				expect(paint().join("\n")).toContain("Second result line");
				t.rowsFolded.set(false);
				t.expanded.set(false);
				t.visible.set(false);
				expect(paint().join("\n")).toContain("Renderer preview");
			} finally {
				dispose();
			}
		});
	});
});

describe("folded IRC traffic", () => {
	const body = "First body line\nSecond body line\nThird body line\nFourth body line";
	it.each([
		{
			customType: "irc:incoming",
			details: { from: "4242", fromLabel: "Lead", message: body },
			facts: ["Lead"],
			direction: "nav.back",
		},
		{
			customType: "irc:autoreply",
			details: { to: "Reviewer", body, replyTo: "thread" },
			facts: ["Reviewer", "auto", "reply"],
			direction: "nav.selected",
		},
		{
			customType: "irc:relay",
			details: { from: "Author", to: "Reviewer", body },
			facts: ["Author", "Reviewer"],
			direction: "nav.selected",
		},
		{
			customType: "irc:workpool",
			details: { pool: "docs", to: "Reviewer", mode: "fanout", body },
			facts: ["Pool docs", "Reviewer", "fanout"],
			direction: "nav.selected",
		},
	])(
		"folds $customType with its direction, destination and body while expansion restores the card",
		({ customType, details, facts, direction }) => {
			const message = { customType, details, timestamp: 0 };
			const view = (expanded: boolean, rowsFolded: boolean) => (
				<IrcMessageBlock message={message} expanded={expanded} rowsFolded={rowsFolded} visible />
			);
			const folded = rowsOf(() => view(false, true));
			expect(folded).toHaveLength(1);
			for (const fact of [
				"IRC:",
				...facts,
				currentTheme().symbols.symbol(direction),
				"First body line",
				"Second body line",
				"Third body line",
				"Fourth body line",
			])
				expect(folded[0]).toContain(fact);
			expect(rowsOf(() => view(false, true), 32)).toHaveLength(1);
			for (const expanded of [false, true]) {
				const full = rowsOf(() => view(expanded, expanded));
				expect(full.length).toBeGreaterThan(1);
				expect(full.join("\n")).toContain("Second body line");
				if (expanded) expect(full.join("\n")).toContain("Fourth body line");
				else expect(full.join("\n")).not.toContain("Fourth body line");
			}
		},
	);

	it("sanitizes model-controlled names and bodies without altering the expanded body", () => {
		const message = {
			customType: "irc:relay",
			details: { from: "Author\nInjected\u001b[31m\u0007", to: "Reviewer", body },
			timestamp: 0,
		};
		const folded = rowsOf(() => <IrcMessageBlock message={message} expanded={false} rowsFolded visible />);
		expect(folded).toHaveLength(1);
		expect(folded[0]).not.toContain("\u0007");
		expect(folded[0]).not.toContain("\n");
		const expanded = rowsOf(() => <IrcMessageBlock message={message} expanded rowsFolded visible />).join("\n");
		expect(expanded).toContain("First body line");
		expect(expanded).toContain("Third body line");
	});
});

it("keeps live and rebuilt folded message faces consistent and never hides consumed parent steers", () => {
	createRoot(dispose => {
		try {
			const t = toggles();
			t.rowsFolded.set(true);
			const env: MessageFaceEnv = {
				expanded: t.expanded,
				rowsFolded: t.rowsFolded,
				activityVisible: t.visible,
				advisorCollapsedLines: () => 3,
				renderer: () => undefined,
				onRenderError: (_type, error) => {
					throw error;
				},
				imageLinks: () => undefined,
				audioFile: () => undefined,
				skillPath: () => undefined,
				actions: () => false,
				hour12: () => undefined,
				promptZones: () => true,
				magicKeywords: () => [],
				onUserAction: () => {
					throw new Error("Unexpected prompt action");
				},
			};
			const body = "Parent instruction\nKeep the full second line";
			const incoming = {
				role: "custom" as const,
				customType: "irc:incoming",
				details: { from: "Lead", message: body },
				content: body,
				display: true,
				timestamp: 0,
			};
			const parent = { role: "user" as const, content: body, parentIrc: { from: "Lead", body }, timestamp: 0 };
			const background = resultMessage({ jobs: [{ jobId: "bg_live", type: "bash", status: "failed" }] });
			const traffic = region(messageFace(incoming, env)!.face());
			const steer = region(messageFace(parent, env)!.face());
			const delivery = region(messageFace(background, env)!.face());
			const paint = (node: Accessor<UiNode>) =>
				paintNode(staticEnvironment(currentTheme()), node(), 120).rows.map(Bun.stripANSI);
			for (const node of [traffic, steer, delivery]) expect(paint(node)).toHaveLength(1);
			expect(paint(delivery)[0]).toContain("Background job failed:");
			const rebuiltTraffic = region(messageFace(incoming, env)!.face());
			const rebuiltDelivery = region(messageFace(background, env)!.face());
			expect(paint(rebuiltTraffic)).toEqual(paint(traffic));
			expect(paint(rebuiltDelivery)).toEqual(paint(delivery));
			t.visible.set(false);
			expect(paint(traffic)).toEqual([]);
			expect(paint(delivery)).toEqual([]);
			expect(paint(steer)).toHaveLength(1);
			expect(paint(steer)[0]).toContain("Parent instruction");
			t.expanded.set(true);
			expect(paint(steer).length).toBeGreaterThan(1);
			expect(paint(steer).join("\n")).toContain("Keep the full second line");
			t.visible.set(true);
			t.rowsFolded.set(false);
			t.expanded.set(false);
			expect(paint(traffic).length).toBeGreaterThan(1);
		} finally {
			dispose();
		}
	});
});

it("localizes fixed completion and output notices without translating captured output", () => {
	setLocale("zh-CN");
	try {
		const result = rowsOf(() => (
			<AsyncResult
				message={resultMessage({ jobId: "bg_locale", type: "bash", status: "failed" })}
				expanded={false}
				visible
			/>
		)).join("\n");
		expect(result).toContain("后台任务失败");
		const details: LaunchCompletionDetails = {
			daemons: [
				{
					name: "docs",
					id: "docs_service",
					state: "failed",
					createdAt: 0,
					startedAt: 0,
					exitedAt: 1000,
					exitCode: 7,
					persist: false,
					detached: false,
				},
			],
		};
		const completion = rowsOf(() => <LaunchCompletion details={details} content="" visible />).join("\n");
		expect(completion).toContain("受监督进程失败");
		expect(completion).toContain("退出码 7");
		const output: AsyncNotifyDetails = {
			reports: [
				{
					id: "bg_locale",
					type: "bash",
					pattern: ".*",
					lines: ["Background job completed"],
					omitted: 2,
					running: false,
					stopped: true,
				},
				{
					id: "docs",
					type: "service",
					pattern: ".*",
					lines: ["Supervised process completed"],
					omitted: 0,
					running: false,
					stopped: false,
				},
			],
		};
		const notice = rowsOf(() => <AsyncNotify details={output} visible />).join("\n");
		for (const fixed of [
			"后台任务输出",
			"受监督进程输出",
			"3 行",
			"1 行",
			"… 还有 2 项",
			"匹配过于频繁：已关闭此项通知",
		])
			expect(notice).toContain(fixed);
		expect(notice).toContain("Background job completed");
		expect(notice).toContain("Supervised process completed");
		expect(rowsOf(() => <LaunchCompletion content="Supervised process completed" visible />).join("\n")).toContain(
			"Supervised process completed",
		);
	} finally {
		setLocale(null);
	}
});
