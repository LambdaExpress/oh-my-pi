import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { jsx } from "@oh-my-pi/pi-tui";
import type { CustomMessage, SkillPromptDetails } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { interactiveFixture } from "./helpers/ucodingagen25";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

describe("libkitty end-to-end", () => {
	const fixture = interactiveFixture("pi-libkitty-e2e-", { columns: 120, rows: 32 });

	const buffer = (): string[] => [...fixture.term.scrollback(), ...fixture.term.screen()];
	const viewport = (): string[] => fixture.term.screen();

	async function draft(text: string) {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		void fixture.mode.getUserInput();
		await fixture.term.settle();
		fixture.term.type(text);
		await fixture.term.waitFor(() => viewport().some(row => row.includes(text)));
	}

	it("paints the submitted user message before any model reply", async () => {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		const pending = fixture.mode.getUserInput();
		await fixture.term.settle();

		fixture.term.type("hi there omp");
		await fixture.term.settle();
		fixture.term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there omp");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await fixture.term.waitFor(() => viewport().some(row => row.includes("hi there omp")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there omp"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("paints deferred injection between the prompt and a reply mounted before the prompt event", async () => {
		const { mode, session, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		mode.foldToolRows = true;
		mode.presentInjectNotice([{ kind: "context-file", label: "AGENTS.md", preview: "Project rules" }]);
		await term.settle();
		expect(buffer().join("\n")).not.toContain("AGENTS.md");
		if (!session.model) throw new Error("Expected a fixture model");
		session.requests.begin(session.model);
		try {
			await mode.eventController.runSerialized(async () => {});
			await mode.eventController.dispatchSessionEvent({
				type: "message_start",
				message: {
					role: "user",
					content: [{ type: "text", text: "INJECTION_ORDER_REQUEST" }],
					attribution: "user",
					timestamp: Date.now(),
				},
			});
			const reply = createAssistantMessage("INJECTION_ORDER_ANSWER");
			await mode.eventController.dispatchSessionEvent({ type: "message_start", message: reply });
			await mode.eventController.dispatchSessionEvent({ type: "message_end", message: reply });
			await term.waitFor(() => buffer().some(row => row.includes("INJECTION_ORDER_ANSWER")));
			const text = buffer().join("\n");
			expect(text.indexOf("AGENTS.md")).toBeGreaterThan(text.indexOf("INJECTION_ORDER_REQUEST"));
			expect(text.indexOf("AGENTS.md")).toBeLessThan(text.indexOf("INJECTION_ORDER_ANSWER"));
			expect(text.match(/AGENTS\.md/g)).toHaveLength(1);
		} finally {
			session.requests.release();
		}
	});

	it.each([
		{ streaming: false, persisted: false },
		{ streaming: false, persisted: true },
		{ streaming: true, persisted: false },
		{ streaming: true, persisted: true },
	])(
		"keeps a reply behind settings across a rebuild (streaming: $streaming, persisted: $persisted)",
		async ({ streaming, persisted }) => {
			const { mode, session, term } = fixture;
			await mode.init({ suppressWelcomeIntro: true });
			const request = {
				role: "user",
				content: "SETTINGS_LAGGED_REQUEST",
				timestamp: Date.now(),
			} as const;
			session.sessionManager.appendMessage(request);
			await mode.eventController.dispatchSessionEvent({ type: "message_start", message: request });
			const reply = createAssistantMessage("设置关闭后回复仍然可见");
			await mode.eventController.dispatchSessionEvent({
				type: "message_start",
				message: { ...reply, content: [] },
			});
			await term.settle();
			mode.showSettingsSelector();
			await term.settle();
			expect(mode.shell.overlays.nodes().length).toBeGreaterThan(0);
			// A setting-triggered rebuild can run after engine finality, before UI finality.
			const wasStreaming = session.agent.state.isStreaming;
			session.agent.state.isStreaming = streaming;
			try {
				if (persisted) session.sessionManager.appendMessage(reply);
				mode.rebuildChatFromMessages();
				if (!persisted) session.sessionManager.appendMessage(reply);
				await mode.eventController.dispatchSessionEvent({ type: "message_end", message: reply });
			} finally {
				session.agent.state.isStreaming = wasStreaming;
			}
			await term.settle();
			term.press("escape");
			await term.settle();
			expect(mode.shell.overlays.nodes()).toHaveLength(0);
			expect(term.text().match(/设置关闭后回复仍然可见/g)).toHaveLength(1);
		},
	);

	it("keeps the whole buffer clean across non-overflowing width resizes", async () => {
		fixture.term.resize(140, 40);
		await draft("MARKER_DRAFT");

		fixture.term.resize(120, 40);
		await Bun.sleep(300);
		await fixture.term.settle();
		fixture.term.resize(110, 40);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Content always fit the screen, so the terminal never pushed live rows
		// into scrollback: the entire buffer must hold exactly one copy.
		const rows = buffer();
		const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (drafts.length !== 1) dump("scroll buffer after resizes", rows);
		expect(drafts.length).toBe(1);
		const welcomes = rows.filter(row => row.includes("vtest"));
		expect(welcomes.length).toBe(1);
	});

	it("keeps the screen exact through an overflowing shrink", async () => {
		await draft("MARKER_DRAFT");

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		fixture.term.resize(88, 26);
		await Bun.sleep(300);
		await fixture.term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await draft("MARKER_DRAFT");

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		fixture.term.resize(112, 30);
		await Bun.sleep(30);
		fixture.term.resize(104, 28);
		await Bun.sleep(30);
		fixture.term.resize(96, 24);
		await Bun.sleep(300);
		await fixture.term.settle();
		// Height-only shrink, then a combined grow back out.
		fixture.term.resize(96, 18);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = fixture.mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			fixture.term.resize(120, 32);
			await fixture.term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			fixture.term.type("X");
			await fixture.term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	const assistant = (
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	): AssistantMessage => ({
		...createAssistantMessage(""),
		content,
		stopReason,
		model: "claude-sonnet",
		timestamp: 1,
	});
	const filler = () =>
		Array.from({ length: 12 }, (_, i) => assistant([{ type: "text", text: `Filler answer ${i}.` }]));

	it("replays retired output on Ctrl+O and folds a tight tool run without replacing the editor", async () => {
		fixture.start({ columns: 120, rows: 12 });
		const { mode, term, session } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.toolOutputExpanded = true;
		mode.composer.setText("FOLD_DRAFT");
		const body = [
			...Array.from({ length: 12 }, (_, i) => `preview ${i}`),
			"RETIRED_OUTPUT_HEAD",
			...Array.from({ length: 35 }, (_, i) => `output ${i}`),
			"FOLDED_OUTPUT_TAIL",
		].join("\n");
		const pending = mode.presentToolCall({
			name: "bash",
			id: "fold-bash",
			args: { command: "printf FOLD_COMMAND" },
			tool: undefined,
			cwd: session.sessionManager.getCwd(),
		});
		pending.setArgsComplete("fold-bash");
		pending.setExecutionStarted("fold-bash");
		pending.updateResult({ content: [{ type: "text", text: body }] }, false, "fold-bash");
		const read = mode.presentToolCall({
			name: "read",
			id: "fold-read",
			args: { path: "SECOND_TOOL_TARGET" },
			tool: undefined,
			cwd: session.sessionManager.getCwd(),
		});
		read.updateResult({ content: [{ type: "text", text: "read result" }] }, false, "fold-read");
		mode.present(() => jsx("text", { text: "reply after tools" }));
		for (const reply of filler()) mode.addMessageToChat(reply);
		await term.waitFor(() => term.scrollback().some(row => row.includes("RETIRED_OUTPUT_HEAD")));
		expect(term.scrollback().some(row => row.includes("RETIRED_OUTPUT_HEAD"))).toBe(true);
		term.press("ctrl+o");
		await term.waitFor(() => !term.text().includes("RETIRED_OUTPUT_HEAD"));
		expect(term.text()).not.toContain("RETIRED_OUTPUT_HEAD");
		expect(term.text()).not.toContain("Tool output expansion");
		term.press("alt+shift+o");
		await term.waitFor(() => mode.foldToolRows && !term.text().includes("FOLDED_OUTPUT_TAIL"));
		expect(mode.foldToolRows).toBe(true);
		const tight = () => {
			const rows = term.text().split("\n");
			return rows.flatMap((row, i) =>
				row === "" && /\b(?:bash|read):/i.test(rows[i - 1] ?? "") && /\b(?:bash|read):/i.test(rows[i + 1] ?? "")
					? [i]
					: [],
			);
		};
		expect(tight()).toEqual([]);
		term.resize(96, 12);
		await term.waitFor(() =>
			["FOLD_COMMAND", "SECOND_TOOL_TARGET"].every(
				mark => (term.text().match(new RegExp(mark, "g")) ?? []).length === 1,
			),
		);
		expect(tight()).toEqual([]);
		expect(term.text().match(/FOLD_COMMAND/g)).toHaveLength(1);
		expect(term.text().match(/SECOND_TOOL_TARGET/g)).toHaveLength(1);
		term.type("X");
		await term.waitFor(screen => screen.some(row => row.includes("FOLD_DRAFTX")));
		expect(mode.shell.focused()).toBe(mode.composer.field);
		expect(mode.composer.text()).toBe("FOLD_DRAFTX");
	}, 30_000);

	it("keeps intra-paragraph inline-code growth unique before and after finality and resize", async () => {
		fixture.start({ columns: 72, rows: 10 });
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		mode.composer.setText("STREAM_DRAFT");
		const view = mode.presentAssistant();
		view.transient.set(true);
		const markers = Array.from({ length: 48 }, (_, i) => `mark${String(i).padStart(3, "0")}`);
		for (let count = 1; count <= markers.length; count++) {
			view.message.set(
				assistant([
					{
						type: "text",
						text: markers
							.slice(0, count)
							.map(mark => `${mark} keeps the \`Enter/Exit\` path readable while the paragraph grows.`)
							.join(" "),
					},
				]),
			);
			await term.settle();
		}
		expect(term.scrollback().some(row => row.includes(markers[0]!))).toBe(true);
		for (const mark of markers) expect(term.text().match(new RegExp(mark, "g"))).toHaveLength(1);
		view.transient.set(false);
		view.finalized.set(true);
		await term.settle();
		for (const columns of [48, 120]) {
			term.resize(columns, 12);
			// The resize burst's replay completes after the borrowed viewport, not the first quiet paint.
			await term.waitFor(() => markers.every(mark => (term.text().match(new RegExp(mark, "g")) ?? []).length === 1));
			for (const mark of markers) expect(term.text().match(new RegExp(mark, "g"))).toHaveLength(1);
			expect(term.screen().filter(row => row.includes("STREAM_DRAFT"))).toHaveLength(1);
		}
	}, 30_000);

	it("keeps a pressured multiline tool frame complete exactly once when it settles", async () => {
		fixture.start({ columns: 80, rows: 12 });
		const { mode, term, session } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		mode.toolOutputExpanded = true;
		const markers = Array.from({ length: 24 }, (_, i) => `TOOL_ROW_${String(i).padStart(2, "0")}`);
		const call = mode.presentToolCall({
			name: "bash",
			id: "pressure",
			args: { command: "printf pressure" },
			tool: undefined,
			cwd: session.sessionManager.getCwd(),
		});
		call.setExecutionStarted("pressure");
		call.updateResult({ content: [{ type: "text", text: markers.join("\n") }] }, true, "pressure");
		await term.settle();
		for (const mark of markers)
			expect((term.text().match(new RegExp(mark, "g")) ?? []).length).toBeLessThanOrEqual(1);
		call.updateResult({ content: [{ type: "text", text: markers.join("\n") }] }, false, "pressure");
		for (const reply of filler()) mode.addMessageToChat(reply);
		await term.settle();
		for (const mark of markers) expect(term.text().match(new RegExp(mark, "g"))).toHaveLength(1);
		expect(term.text()).not.toMatch(/[•╭─]\s+bash\s+·/i);
	}, 30_000);

	it("keeps a pending skill unique across a preceding collapse and canonical persistence", async () => {
		const { mode, term, session, dir } = fixture;
		session.settings.set("display.collapseCompletedRuns", true);
		session.settings.set("display.foldToolRows", true);
		await mode.init({ suppressWelcomeIntro: true });
		const first = { role: "user", content: "preceding request", timestamp: 1 } as const;
		const final = assistant([{ type: "text", text: "preceding answer" }]);
		session.sessionManager.appendMessage(first);
		session.sessionManager.appendMessage(final);
		mode.recordCompletedRunCollapse({
			firstMessage: first,
			initialUserMessage: first,
			finalAssistantMessage: final,
			durationMs: 1000,
		});
		const message: CustomMessage<SkillPromptDetails> = {
			role: "custom",
			customType: "skill-prompt",
			content: "Review the request.",
			display: true,
			attribution: "user",
			timestamp: 3,
			details: {
				name: "review",
				path: dir.join("SKILL.md"),
				args: "SKILL_PENDING_VISIBLE",
				prompt: "/skill:review SKILL_PENDING_VISIBLE",
				lineCount: 1,
			},
		};
		const pending = mode.startPendingSubmission({
			text: message.details!.prompt!,
			customType: message.customType,
			display: true,
		});
		mode.renderOptimisticSkillMessage(message);
		mode.rebuildChatFromMessages();
		await term.settle();
		expect(term.text().match(/SKILL_PENDING_VISIBLE/g)).toHaveLength(1);
		const otherDetails = {
			...message.details!,
			args: "OTHER_SKILL_SUBMISSION",
			prompt: "/skill:review OTHER_SKILL_SUBMISSION",
		};
		session.sessionManager.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			otherDetails,
			message.attribution,
			message.timestamp,
		);
		mode.rebuildChatFromMessages();
		await term.settle();
		expect(term.text().match(/SKILL_PENDING_VISIBLE/g)).toHaveLength(1);
		expect(term.text().match(/OTHER_SKILL_SUBMISSION/g)).toHaveLength(1);
		session.sessionManager.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			message.details,
			message.attribution,
			message.timestamp,
		);
		mode.rebuildChatFromMessages();
		await term.settle();
		expect(term.text().match(/SKILL_PENDING_VISIBLE/g)).toHaveLength(1);
		expect(term.text().match(/OTHER_SKILL_SUBMISSION/g)).toHaveLength(1);
		await mode.eventController.handleEvent({ type: "message_start", message });
		mode.finishPendingSubmission(pending);
		mode.rebuildChatFromMessages();
		await term.settle();
		expect(term.text().match(/SKILL_PENDING_VISIBLE/g)).toHaveLength(1);
	});

	it("keeps a live reply and later tool deltas attached through a mid-turn rebuild", async () => {
		const { mode, term, session } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		const wasStreaming = session.agent.state.isStreaming;
		const previousMessage = session.agent.state.streamMessage;
		const active = Object.getOwnPropertyDescriptor(session, "isRunActive");
		session.agent.state.isStreaming = true;
		Object.defineProperty(session, "isRunActive", { configurable: true, get: () => true });
		try {
			const firstTool = {
				type: "toolCall" as const,
				id: "live-tool",
				name: "bash",
				arguments: { command: "echo before" },
			};
			const live = assistant([{ type: "text", text: "LIVE_REPLY_HEAD" }, firstTool], "toolUse");
			session.agent.state.streamMessage = live;
			await mode.eventController.handleEvent({ type: "message_start", message: live });
			await mode.eventController.handleEvent({
				type: "message_update",
				message: live,
				assistantMessageEvent: {
					type: "toolcall_delta",
					contentIndex: 1,
					delta: JSON.stringify(firstTool.arguments),
					partial: live,
				},
			});
			mode.rebuildChatFromMessages();
			const updatedTool = { ...firstTool, arguments: { command: "echo after" } };
			const updated = {
				...live,
				content: [
					{ type: "text" as const, text: "LIVE_REPLY_HEAD" },
					updatedTool,
					{ type: "text" as const, text: "LIVE_REPLY_AFTER" },
				],
			};
			session.agent.state.streamMessage = updated;
			await mode.eventController.handleEvent({
				type: "message_update",
				message: updated,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: updatedTool, partial: updated },
			});
			await term.settle();
			expect(term.text().match(/LIVE_REPLY_AFTER/g)).toHaveLength(1);
			expect(term.text()).toContain("echo after");
			expect(mode.pendingTools.get("live-tool")?.block).toBeDefined();
		} finally {
			session.agent.state.streamMessage = previousMessage;
			session.agent.state.isStreaming = wasStreaming;
			if (active) Object.defineProperty(session, "isRunActive", active);
			else Reflect.deleteProperty(session, "isRunActive");
		}
	});

	it.each(["thinking", "tool activity"])(
		"hides retired %s through the real shortcut and preserves the draft",
		async kind => {
			fixture.start({ columns: 120, rows: 10 });
			const { mode, term } = fixture;
			await mode.init({ suppressWelcomeIntro: true });
			void mode.getUserInput();
			await term.settle();

			const marker = "RETIRED_CONTENT_MARKER";
			if (kind === "thinking") {
				const first = assistant([
					{ type: "thinking", thinking: marker },
					{ type: "text", text: "First visible answer." },
				]);
				mode.noteDisplayableThinkingContent(first);
				mode.addMessageToChat(first);
				for (const reply of filler()) mode.addMessageToChat(reply);
			} else {
				const id = "retired-tool-call";
				const call = assistant(
					[{ type: "toolCall", id, name: "bash", arguments: { command: `printf ${marker}` } }],
					"toolUse",
				);
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: marker }],
					isError: false,
					timestamp: 2,
				};
				mode.renderSessionContext({
					messages: [call, result, ...filler()],
					models: {},
					injectedTtsrRules: [],
					mode: "none",
				});
			}

			// Force the initial content into committed scrollback, not just the live viewport.
			const retired = () => term.scrollback().some(row => row.includes(marker));
			for (let i = 0; i < 20 && !retired(); i++) await term.settle();
			expect(retired()).toBe(true);
			const draft = "LIVE_EDITOR_DRAFT";
			term.type(draft);
			await term.waitFor(() => viewport().some(row => row.includes(draft)));

			if (kind === "thinking") term.press("ctrl+t");
			else {
				for (let turns = 0; turns < 3 && mode.toolActivity !== "hidden"; turns++) {
					const before = mode.toolActivity;
					term.press("ctrl+shift+o");
					await term.waitFor(() => mode.toolActivity !== before);
				}
			}
			const hidden = () => !buffer().some(row => row.includes(marker));
			await term.waitFor(hidden);
			expect(hidden()).toBe(true);
			if (kind === "thinking") {
				expect(buffer().join("\n")).not.toMatch(/Thinking blocks:|思考块：/);
				term.press("ctrl+t");
				await term.waitFor(() => !hidden());
				expect(buffer().join("\n")).not.toMatch(/Thinking blocks:|思考块：/);
			} else {
				expect(mode.toolActivity).toBe("hidden");
			}
			expect(viewport().some(row => row.includes(draft))).toBe(true);
		},
	);

	it("keeps a reply above an open ask form in scrollback or on screen", async () => {
		const markers = Array.from({ length: 30 }, (_, i) => `Reply marker ${i + 1} of 30.`);
		fixture.start({ columns: 100, rows: 30 });
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.addMessageToChat({
			role: "assistant",
			content: [{ type: "text", text: markers.join("\n\n") }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		await term.waitFor(screen => screen.some(row => row.includes(markers.at(-1)!)));

		// A form taller than the rows the reply leaves free.
		const options = Array.from(
			{ length: 8 },
			(_, i) => `<label><input type="radio" name="q" value="${i}"> Option ${i}</label>`,
		);
		const closed = new AbortController();
		void mode.getToolUIContext()!.formDialog!(
			`<form><p>Pick one?</p>${options.join("")}<textarea name="notes"></textarea></form>`,
			{ signal: closed.signal },
		);
		const misplaced = () => {
			const rows = buffer();
			return markers.filter(marker => rows.filter(row => row.includes(marker)).length !== 1);
		};
		try {
			await term.waitFor(screen => screen.some(row => row.includes("Option 7")));
			for (let i = 0; i < 10 && misplaced().length > 0; i++) await term.settle();
			expect(misplaced()).toEqual([]);
			expect(viewport().some(row => row.includes(markers.at(-1)!))).toBe(true);
		} finally {
			closed.abort();
		}
		await term.waitFor(screen => !screen.some(row => row.includes("Option 7")));
		expect(misplaced()).toEqual([]);
	});
});

describe("retry transcript folding", () => {
	const fixture = interactiveFixture("pi-retry-fold-e2e-", { columns: 120, rows: 32 }, ["read"]);

	it("F5 retry folds earlier and resumed tool work while keeping the final answer visible", async () => {
		const { mode, session, term, dir } = fixture;
		session.settings.set("display.collapseCompletedRuns", true);
		const resumedFile = dir.join("second.txt");
		await Bun.write(resumedFile, "SECOND_FILE_CONTENT");
		const initial = { role: "user", content: "check both files", timestamp: 1 } as const;
		const firstAttempt: AssistantMessage = {
			...createAssistantMessage(""),
			content: [
				{ type: "text", text: "BEFORE_F5_PROGRESS" },
				{ type: "toolCall", id: "before-f5", name: "read", arguments: { path: "first.txt" } },
			],
			stopReason: "toolUse",
			timestamp: 2,
		};
		const firstResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "before-f5",
			toolName: "read",
			content: [{ type: "text", text: "first file" }],
			isError: false,
			timestamp: 3,
		};
		const failure: AssistantMessage = {
			...createAssistantMessage(""),
			content: [],
			stopReason: "error",
			errorMessage: "403 openai_error (type=bad_response_status_code param=bad_response_status_code)",
			timestamp: 4,
		};
		const history = [initial, firstAttempt, firstResult, failure];
		for (const message of history) session.sessionManager.appendMessage(message);
		session.agent.replaceMessages(history);
		await session.sessionManager.flush();
		const retryModel = createMockModel({
			responses: [
				{
					content: [
						"AFTER_F5_PROGRESS",
						{ type: "toolCall", id: "after-f5", name: "read", arguments: { path: resumedFile } },
					],
				},
				{ content: ["POST_RETRY_REPLY"] },
			],
		});
		session.agent.streamFn = retryModel.stream;

		await mode.init({ suppressWelcomeIntro: true });
		await mode.renderInitialMessages({ recoverCompletedRuns: true });
		void mode.getUserInput();
		await term.waitFor(() => term.text().includes("403 openai_error"));
		term.feed("\x1b[15~");
		await term.waitFor(() => term.text().includes("POST_RETRY_REPLY"));
		await session.waitForIdle();
		await mode.eventController.runSerialized(async () => {});
		expect(term.text()).toContain("AFTER_F5_PROGRESS");
		expect(retryModel.calls).toHaveLength(2);
		const retriedRead = session.agent.state.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === "after-f5",
		);
		expect(
			retriedRead?.content.some(content => content.type === "text" && content.text.includes("SECOND_FILE_CONTENT")),
		).toBe(true);

		term.feed("\x1bo");
		await term.waitFor(() => {
			const text = term.text();
			return (
				text.includes("2 agent text segments · 2 tool calls") &&
				!text.includes("BEFORE_F5_PROGRESS") &&
				!text.includes("AFTER_F5_PROGRESS") &&
				!text.includes("403 openai_error") &&
				text.includes("POST_RETRY_REPLY")
			);
		});
		expect(term.text().match(/※ collapsed:/g)).toHaveLength(1);

		term.feed("\x1bo");
		await term.waitFor(
			() =>
				term.text().includes("BEFORE_F5_PROGRESS") &&
				term.text().includes("AFTER_F5_PROGRESS") &&
				term.text().includes("403 openai_error"),
		);
		expect(term.text()).toContain("POST_RETRY_REPLY");
	}, 30_000);
});
