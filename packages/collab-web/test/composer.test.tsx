import { describe, expect, it } from "bun:test";
import type { KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	Composer,
	type ComposerProps,
	NewSessionComposer,
	shouldSubmitOnEnter,
} from "../src/components/shell/Composer";
import { ModelPicker } from "../src/components/shell/ModelPicker";
import { guestClient } from "./helpers/Ucollabweb1";

function props(uiRequest: ComposerProps["uiRequest"]): ComposerProps {
	return {
		client: guestClient(),
		phase: "live",
		state: { isStreaming: true, queuedMessageCount: 0, cwd: "/work", participants: [] },
		working: true,
		readOnly: false,
		uiRequest,
		models: null,
		queuedMessageCount: 0,
	};
}

function render(uiRequest: ComposerProps["uiRequest"]): string {
	return renderToStaticMarkup(<Composer {...props(uiRequest)} />);
}

function renderComposer(overrides: Partial<ComposerProps> = {}): string {
	return renderToStaticMarkup(<Composer {...props(null)} working={false} {...overrides} />);
}

it("offers host choices and their descriptions to mobile guests", () => {
	const html = render({
		reqId: 1,
		kind: "select",
		title: "Continue?",
		options: ["Yes", { label: "No", description: "Stop here" }],
	});
	for (const label of ["Continue?", "Yes", "Stop here"]) expect(html).toContain(label);
});

describe("Composer session metadata and controls", () => {
	it("renders an enabled first-prompt composer before a session exists", () => {
		const html = renderToStaticMarkup(
			<NewSessionComposer cwd="D:/project/21cp" pending={false} disabled={false} onSubmit={() => {}} />,
		);

		expect(html).toContain('placeholder="prompt the host agent…"');
		expect(html).toContain('aria-label="start a new session and send prompt"');
		expect(html).toContain('class="sh-workspace-project">21cp');
		expect(html).toContain('class="sh-composer-input" placeholder="prompt the host agent…"');
		expect(html).toContain('class="sh-composer-send" disabled=""');
	});

	it("renders the real cwd as plain workspace metadata and keeps model selection in the bottom controls", () => {
		const snap = props(null);
		snap.working = false;
		snap.state = {
			isStreaming: false,
			queuedMessageCount: 0,
			cwd: "/work/oh-my-pi",
			model: { id: "sonnet", name: "Sonnet", provider: "anthropic", contextWindow: 200_000 },
			contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
			participants: [],
		};

		const html = renderToStaticMarkup(<Composer {...snap} />);

		expect(html).toContain('class="sh-composer-card"');
		expect(html).toContain('class="sh-workspace sh-workspace-button" disabled=""');
		expect(html).toContain('title="select project folder"');
		expect(html).toContain('class="sh-workspace-project">oh-my-pi');
		expect(html).toContain('title="switch model"');
		expect(html).toContain('aria-label="context usage 40%"');
		expect(html).not.toContain("<select");
	});

	it("disables prompt entry and sending in read-only and waiting sessions", () => {
		for (const overrides of [{ readOnly: true }, { phase: "waiting" as const }]) {
			const controls = { input: false, send: false };
			new HTMLRewriter()
				.on("textarea.sh-composer-input", {
					element(el) {
						controls.input = el.hasAttribute("disabled");
					},
				})
				.on("button.sh-composer-send", {
					element(el) {
						controls.send = el.hasAttribute("disabled");
					},
				})
				.transform(renderComposer(overrides));

			expect(controls).toEqual({ input: true, send: true });
		}
	});

	it("keeps queue and abort controls observable while the host is working", () => {
		const snap = props(null);
		snap.queuedMessageCount = 2;
		const html = renderToStaticMarkup(<Composer {...snap} />);

		expect(html).toContain("queued");
		expect(html).toContain("×2");
		expect(html).toContain('class="sh-composer-send sh-composer-stop"');
		expect(html).toContain('aria-label="stop the current turn"');
		expect(html).not.toContain('aria-label="send prompt"');
	});

	it("renders host-advertised thinking levels with the configured selector selected", () => {
		const snap = props(null);
		snap.working = false;
		snap.state = {
			isStreaming: false,
			queuedMessageCount: 0,
			cwd: "/work",
			model: { id: "opus", name: "Opus", provider: "anthropic", contextWindow: 200_000 },
			thinkingLevel: "medium",
			configuredThinkingLevel: "auto",
			availableThinkingLevels: ["off", "auto", "low", "medium", "high"],
			participants: [],
		};

		const html = renderToStaticMarkup(<Composer {...snap} />);

		expect(html).toContain('title="change thinking level"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain(">Auto</span>");
		expect(html).not.toContain("<select");
	});

	it("hides unavailable thinking controls and disables them for read-only sessions", () => {
		const unavailable = props(null);
		unavailable.working = false;
		unavailable.state = { ...unavailable.state!, isStreaming: false };
		const readOnly = props(null);
		readOnly.working = false;
		readOnly.readOnly = true;
		readOnly.state = {
			...readOnly.state!,
			isStreaming: false,
			configuredThinkingLevel: "high",
			availableThinkingLevels: ["off", "auto", "low", "high"],
		};

		expect(renderToStaticMarkup(<Composer {...unavailable} />)).not.toContain('title="change thinking level"');
		const readOnlyHtml = renderToStaticMarkup(<Composer {...readOnly} />);
		expect(readOnlyHtml).toContain('title="change thinking level"');
		expect(readOnlyHtml).toContain('class="sh-composer-picker-trigger" disabled=""');
	});
});

describe("ModelPicker model states", () => {
	it("renders the unloaded model state without treating a missing fixture field as an empty list", () => {
		const snap = props(null);
		const html = renderToStaticMarkup(
			<ModelPicker model={snap.state?.model} models={snap.models} onModelList={() => {}} onModelChange={() => {}} />,
		);

		expect(snap.models).toBeNull();
		expect(html).toContain("Select model");
		expect(html).toContain('aria-expanded="false"');
		expect(html).not.toContain("no models available");
	});

	it("renders the selected model from session state", () => {
		const snap = props(null);
		snap.state = {
			...snap.state!,
			model: { id: "opus", name: "Opus", provider: "anthropic", contextWindow: 200_000 },
		};
		snap.models = [snap.state.model!];
		const html = renderToStaticMarkup(
			<ModelPicker model={snap.state.model} models={snap.models} onModelList={() => {}} onModelChange={() => {}} />,
		);

		expect(html).toContain("Opus");
		expect(html).toContain('title="switch model"');
	});
});

/** Each option row's marker, in order ("" for a row without one). */
function markers(html: string): string[] {
	return [...html.matchAll(/<span class="sh-ask-option-marker">([^<]*)<\/span>/g)].map(match => match[1]!);
}

it("fills the radio row the host preselected, as the terminal does", () => {
	const html = render({
		reqId: 3,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "C"],
		initialIndex: 1,
		selectionMarker: "radio",
	});
	expect(markers(html)).toEqual(["○", "◉", "○"]);
	expect(html.match(/sh-ask-option-checked/g)?.length).toBe(1);
});

it("leaves action rows after markableCount without a marker", () => {
	const radio = render({
		reqId: 4,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "Other (type your own)", "Discuss in chat"],
		initialIndex: 0,
		selectionMarker: "radio",
		markableCount: 2,
	});
	expect(markers(radio)).toEqual(["◉", "○", "", ""]);
	const checkbox = render({
		reqId: 5,
		kind: "select",
		title: "Pick some",
		options: ["A", "B", "Next"],
		selectionMarker: "checkbox",
		checkedIndices: [1],
		markableCount: 2,
	});
	expect(markers(checkbox)).toEqual(["☐", "☑", ""]);
});

it("preserves a whitespace-only host editor draft and keeps submit enabled", () => {
	const html = render({ reqId: 2, kind: "editor", title: "Other", prefill: "   " });
	expect(html).toContain("Other");
	expect(html).toContain(">   </textarea>");
	expect(html).toContain("Submit");
	let enabled = false;
	new HTMLRewriter()
		.on('button[title="submit response"]:not([disabled])', {
			element() {
				enabled = true;
			},
		})
		.transform(html);
	expect(enabled).toBe(true);
});

it("does not mark trailing form actions as checkbox options", () => {
	const html = render({
		reqId: 3,
		kind: "select",
		title: "Choices",
		options: ["A", "B", "Done"],
		selectionMarker: "checkbox",
		markableCount: 2,
	});
	expect(html.split("☐")).toHaveLength(3);
	expect(html).toContain("Done");
});

it.each([
	["Enter", false, false, false, true],
	["Enter", true, false, false, false],
	["Enter", false, true, false, false],
	["Enter", false, false, true, false],
	["a", false, false, false, false],
])("submits %s with Shift=%s, native IME=%s, WebKit IME=%s: %s", (key, shiftKey, isComposing, webkit, submit) => {
	const event = { key, shiftKey, nativeEvent: { isComposing } } as KeyboardEvent<HTMLTextAreaElement>;
	expect(shouldSubmitOnEnter(event, webkit)).toBe(submit);
});
