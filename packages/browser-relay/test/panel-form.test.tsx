import { expect, it } from "bun:test";
import { Event as DomEvent, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { renderToStaticMarkup } from "react-dom/server";
import { collectHostFormData, HostForm, prepareHostForm } from "../extension/panel/form";

/** The shared DOM parser supplies structure; hydrate the native control state this test changes. */
function documentOf(html: string): Document {
	const document = parseHTML(`<html><head></head><body>${html}</body></html>`).document as unknown as Document;
	for (const input of document.querySelectorAll<HTMLInputElement>("input")) {
		input.value = input.getAttribute("value") ?? "";
		input.checked = input.hasAttribute("checked");
		input.disabled = input.hasAttribute("disabled");
	}
	for (const textarea of document.querySelectorAll<HTMLTextAreaElement>("textarea")) textarea.value = textarea.textContent ?? "";
	for (const select of document.querySelectorAll<HTMLSelectElement>("select")) {
		const options = [...select.querySelectorAll<HTMLOptionElement>("option")];
		for (const option of options) {
			option.value = option.getAttribute("value") ?? option.textContent ?? "";
			option.selected = option.hasAttribute("selected");
			option.disabled = option.hasAttribute("disabled");
		}
		Object.defineProperty(select, "options", { value: options });
		select.multiple = select.hasAttribute("multiple");
	}
	return document;
}

it("submits native text, numeric, checkbox and select values without changing whitespace", () => {
	const form = prepareHostForm(documentOf(`
		<form>
			<input type="hidden" name="metadata" value="kept">
			<input name="project" value="demo">
			<input type="number" name="retries" value="2">
			<textarea name="notes">   </textarea>
			<label><input type="checkbox" name="features" value="a" checked>A</label>
			<label><input type="checkbox" name="features" value="b" checked disabled>B</label>
			<select name="targets" multiple><option value="x" selected>X</option><option value="y" selected>Y</option></select>
		</form>
	`));
	expect(collectHostFormData(form)).toEqual({ metadata: "kept", project: "demo", retries: 2, notes: "   ", features: ["a"], targets: ["x", "y"] });
});

it("presents booldeck verdicts as actual yes/no/skip controls and omits skipped cards", () => {
	const form = prepareHostForm(documentOf('<form><booldeck yes="Ship" no="Revise"><card name="first"><p>Ready?</p></card><card name="second"><p>Optional?</p></card></booldeck></form>'));
	expect(form.querySelectorAll("booldeck,card")).toHaveLength(0);
	expect(form.querySelectorAll('input[data-bool-name="first"]')).toHaveLength(3);
	for (const input of form.querySelectorAll<HTMLInputElement>('input[data-bool-name="first"]')) input.checked = input.value === "false";
	expect(collectHostFormData(form)).toEqual({ first: false });
	expect(form.textContent).toContain("Ship");
	expect(form.textContent).toContain("Revise");
});

it("adds the parsed-form Other answer and keeps arbitrary names prototype-safe", () => {
	const form = prepareHostForm(documentOf('<form><input name="__proto__" value="ordinary"><label><input type="radio" name="choice" value="a">A</label><label><input type="radio" name="choice" value="b">B</label></form>'));
	const other = form.querySelector<HTMLInputElement>(".omp-form-other")!;
	other.value = "custom choice";
	other.dispatchEvent(new DomEvent("input", { bubbles: true }) as unknown as Event);
	const data = collectHostFormData(form);
	expect(Object.getPrototypeOf(data)).toBeNull();
	expect(data.__proto__).toBe("ordinary");
	expect(data.choice).toBe("custom choice");
});

it("isolates host markup without script or network authority and waits for the real form to mount", async () => {
	const html = renderToStaticMarkup(<HostForm request={{ kind: "form", reqId: 1, title: "Question", html: '<form><input name="answer"></form>' }} onSubmit={() => {}} onCancel={() => {}} />);
	const iframe = Promise.withResolvers<{ sandbox: string | null; source: string | null }>();
	const response = new HTMLRewriter().on("iframe", { element(element) {
		iframe.resolve({ sandbox: element.getAttribute("sandbox"), source: element.getAttribute("srcdoc") });
	} }).transform(new Response(html));
	await response.text();
	const { sandbox, source } = await iframe.promise;
	expect(sandbox).toBe("allow-same-origin");
	expect(source).toContain("default-src 'none'");
	expect(source).toContain("form-action 'none'");
	expect(html).toContain('disabled=""');
});
