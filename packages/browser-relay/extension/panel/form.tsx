import { type ReactNode, useEffect, useRef, useState } from "react";
import type { PanelFormData, PanelFormRequest } from "./session";

const FORM_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
const FORM_STYLE = "body{margin:0;font:13px/1.5 system-ui;color:CanvasText;background:Canvas}fieldset{margin:10px 0;padding:10px;border:1px solid GrayText;border-radius:6px}input:not([type=radio]):not([type=checkbox]),select,textarea{box-sizing:border-box;max-width:100%;font:inherit}label{cursor:pointer}.omp-form-choice{display:block;margin:6px 0}.omp-form-other{margin-left:6px}";

/** Keep the form's controls native, and turn booldeck cards into genuine yes/no/skip choices. */
export function prepareHostForm(document: Document): HTMLFormElement {
	for (const node of document.querySelectorAll("script,iframe,link,base,template,noscript,button,input[type=file],input[type=button],input[type=submit],input[type=reset],input[type=image]")) node.remove();
	const existing = document.querySelector<HTMLFormElement>("form");
	const form = existing ?? document.createElement("form");
	if (existing) document.body.replaceChildren(form);
	else {
		form.append(...document.body.childNodes);
		document.body.append(form);
	}
	form.removeAttribute("action");
	form.removeAttribute("target");
	let cardIndex = 0;
	for (const deck of form.querySelectorAll("booldeck")) {
		const replacement = document.createDocumentFragment();
		for (const card of deck.querySelectorAll("card")) {
			const name = card.getAttribute("name");
			const fieldset = document.createElement("fieldset");
			const content = card.cloneNode(true) as Element;
			for (const control of content.querySelectorAll("input,select,textarea,card,booldeck")) control.remove();
			fieldset.append(...content.childNodes);
			if (name) {
				const group = `omp-form-card-${++cardIndex}`;
				for (const [value, text] of [
					["true", card.getAttribute("yes") || deck.getAttribute("yes") || "Yes"],
					["false", card.getAttribute("no") || deck.getAttribute("no") || "No"],
					["", "Skip"],
				]) {
					const label = document.createElement("label");
					label.className = "omp-form-choice";
					const input = document.createElement("input");
					input.type = "radio";
					input.name = group;
					input.value = value!;
					input.dataset.boolName = name;
					input.checked = value === "";
					label.append(input, ` ${text}`);
					fieldset.append(label);
				}
			}
			replacement.append(fieldset);
		}
		deck.replaceWith(replacement);
	}
	const labels = new Map<string, string>();
	for (const label of form.querySelectorAll("label[for]")) labels.set(label.getAttribute("for")!, label.textContent ?? "");
	const groups = new Map<string, HTMLInputElement[]>();
	for (const input of form.querySelectorAll<HTMLInputElement>('input[type="radio"],input[type="checkbox"]')) {
		if (!input.name || input.dataset.boolName !== undefined) continue;
		const key = `${input.type}\0${input.name}`;
		const group = groups.get(key);
		if (group) group.push(input);
		else groups.set(key, [input]);
	}
	for (const inputs of groups.values()) {
		const first = inputs[0]!;
		if (inputs.some(input => input.required || input.hasAttribute("required"))) first.dataset.groupRequired = "true";
		if (first.type === "checkbox" && inputs.length > 1) {
			for (const input of inputs) input.required = false;
		}
		if (inputs.length < 2 || inputs.some(input => /^\s*other\b/i.test(input.closest("label")?.textContent ?? labels.get(input.id) ?? input.value))) continue;
		const label = document.createElement("label");
		label.className = "omp-form-choice";
		const choice = document.createElement("input");
		choice.type = first.type;
		choice.name = first.name;
		choice.value = "";
		choice.dataset.other = "true";
		const text = document.createElement("input");
		text.type = "text";
		text.className = "omp-form-other";
		text.placeholder = "Type another answer";
		text.addEventListener("input", () => {
			choice.value = text.value.trim();
			choice.checked = choice.value !== "";
		});
		label.append(choice, " Other ", text);
		(inputs.at(-1)!.closest("label") ?? inputs.at(-1)!).after(label);
	}
	return form;
}

/** Values follow the RPC form grammar: numeric controls, arrays for multi-choice, booleans for cards. */
export function collectHostFormData(form: HTMLFormElement): PanelFormData {
	const data: PanelFormData = Object.create(null);
	const groups = new Map<string, HTMLInputElement[]>();
	for (const control of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input,select,textarea")) {
		if (!control.name) continue;
		if (control.localName === "input") {
			const input = control as HTMLInputElement;
			const cardName = input.dataset.boolName;
			if (cardName !== undefined) {
				if (input.checked && input.value !== "") data[cardName] = input.value === "true";
				continue;
			}
			if (input.type === "radio" || input.type === "checkbox") {
				const key = `${input.type}\0${input.name}`;
				const group = groups.get(key);
				if (group) group.push(input);
				else groups.set(key, [input]);
				continue;
			}
		}
		if (control.localName === "select") {
			const select = control as HTMLSelectElement;
			const values = [...select.options].filter(option => option.selected && !option.disabled).map(option => option.value);
			if (select.multiple && select.options.length > 1) data[select.name] = values;
			else if (values[0] !== undefined) data[select.name] = values[0];
		} else {
			const input = control as HTMLInputElement | HTMLTextAreaElement;
			const numeric = input.localName === "input" && (input.type === "number" || input.type === "range") && input.value.trim() !== "";
			const value = numeric ? Number(input.value) : input.value;
			data[input.name] = typeof value === "number" && !Number.isFinite(value) ? input.value : value;
		}
	}
	for (const inputs of groups.values()) {
		const first = inputs[0]!;
		const values = inputs.filter(input => input.checked && !input.disabled && !(input.dataset.other === "true" && input.value === "")).map(input => input.value);
		if (first.dataset.groupRequired === "true") first.setCustomValidity(values.length > 0 ? "" : "Select at least one option");
		if (first.type === "checkbox" && inputs.length > 1) data[first.name] = values;
		else if (values[0] !== undefined) data[first.name] = values[0];
	}
	return data;
}

/** Scriptless, network-isolated native form; only an explicit user submit or cancel answers RPC. */
export function HostForm(props: { request: PanelFormRequest; onSubmit(data: PanelFormData): void; onCancel(): void }): ReactNode {
	const frame = useRef<HTMLIFrameElement | null>(null);
	const cleanup = useRef<(() => void) | null>(null);
	const [ready, setReady] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => () => cleanup.current?.(), []);
	const onLoad = (): void => {
		cleanup.current?.();
		setReady(false);
		const document = frame.current?.contentDocument;
		if (!document) {
			setError("Could not open the isolated host form");
			return;
		}
		let form: HTMLFormElement;
		try {
			form = prepareHostForm(document);
		} catch (error) {
			setError(`Could not prepare the host form: ${String(error)}`);
			return;
		}
		const choices = [...form.querySelectorAll<HTMLInputElement>('input[type="radio"],input[type="checkbox"]')];
		const requiredChoices = choices.filter(input => input.dataset.groupRequired === "true");
		const requiredText = [...form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input[required]:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]),textarea[required]')];
		const submit = (event: Event): void => {
			event.preventDefault();
			const data = collectHostFormData(form);
			const missingChoice = requiredChoices.find(required => !choices.some(input => input.name === required.name && input.type === required.type && input.checked && !input.disabled && !(input.dataset.other === "true" && input.value === "")));
			if (missingChoice) {
				setError(`Select an option for ${missingChoice.name}`);
				return;
			}
			const missingText = requiredText.find(input => input.value.trim() === "");
			if (missingText) {
				setError(`Enter an answer for ${missingText.name}`);
				return;
			}
			setError(null);
			if (form.reportValidity()) props.onSubmit(data);
		};
		const click = (event: Event): void => {
			if ((event.target as Element | null)?.closest("a")) event.preventDefault();
		};
		const input = (): void => {
			for (const choice of requiredChoices) choice.setCustomValidity("");
		};
		form.addEventListener("submit", submit);
		form.addEventListener("input", input);
		document.addEventListener("click", click);
		setError(null);
		setReady(true);
		cleanup.current = () => {
			form.removeEventListener("submit", submit);
			form.removeEventListener("input", input);
			document.removeEventListener("click", click);
		};
	};
	return (
		<div className="pn-ask">
			<div className="sh-ask-title">{props.request.title}</div>
			{error && <div role="alert">{error}</div>}
			<iframe
				ref={frame}
				title={props.request.title}
				sandbox="allow-same-origin"
				srcDoc={`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${FORM_CSP}"><style>${FORM_STYLE}</style></head><body>${props.request.html}</body></html>`}
				onLoad={onLoad}
				style={{ width: "100%", height: 340, border: 0 }}
			/>
			<div className="pn-ask-actions">
				<button type="button" className="sh-btn" onClick={props.onCancel}>Cancel</button>
				<button type="button" className="sh-btn sh-btn-primary" disabled={!ready} onClick={() => frame.current?.contentDocument?.querySelector("form")?.requestSubmit()}>Submit</button>
			</div>
		</div>
	);
}
