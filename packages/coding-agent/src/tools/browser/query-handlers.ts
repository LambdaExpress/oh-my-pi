import { sleepLong, untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import type {
	CustomQueryHandler,
	ElementHandle,
	Frame,
	Page,
	default as PuppeteerInstance,
	Puppeteer as PuppeteerClass,
	WaitForSelectorOptions,
} from "puppeteer-core";
import { puppeteerTimeoutError } from "./launch";
import { isNavigatedContextError } from "./navigation";
import { throwIfAborted } from "../tool-errors";
import type { ObservationEntry } from "./tab-protocol";

/** Root node Puppeteer passes to a custom query handler (the document for page-level queries). */
type QueryNode = Parameters<NonNullable<CustomQueryHandler["queryAll"]>>[0];

interface QueryRoot {
	querySelectorAll(selector: string): readonly Element[];
}

// Each handler is serialized with `Function.prototype.toString()` — by Puppeteer's custom query
// handler registry and by the Tern page kit — so it MUST stay self-contained: no references to
// module scope, imports, or other handlers.

/** `text/` handler: smallest elements containing the normalized rendered text. */
export function queryByText(node: QueryNode, selector: string): Element[] {
	const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();
	const exact = /\s+exact\s*$/.test(selector);
	const wanted = normalize(exact ? selector.replace(/\s+exact\s*$/, "") : selector);
	const result: Element[] = [];
	const visit = (root: QueryNode): boolean => {
		const element = root as unknown as Element & { innerText?: string; shadowRoot?: QueryNode };
		if (element.nodeType === 1) {
			if (["HEAD", "SCRIPT", "STYLE", "TEMPLATE"].includes(element.tagName)) return false;
			if (getComputedStyle(element).display === "none") return false;
		}
		let descendantMatches = false;
		for (const child of Array.from(element.children ?? [])) {
			if (visit(child as unknown as QueryNode)) descendantMatches = true;
		}
		if (element.shadowRoot && visit(element.shadowRoot)) descendantMatches = true;
		if (descendantMatches) return true;
		if (element.nodeType !== 1) return false;
		const style = getComputedStyle(element);
		if (style.visibility === "hidden" || style.visibility === "collapse") return false;
		const text =
			element.tagName === "INPUT" || element.tagName === "TEXTAREA"
				? element.value
				: (element.innerText ?? element.textContent ?? "");
		const actual = normalize(text);
		if (exact ? actual !== wanted : !actual.includes(wanted)) return false;
		result.push(element);
		return true;
	};
	visit(node);
	return result;
}

/**
 * `label/` handler: controls whose `<label>` text, `aria-label`, or `aria-labelledby` text contains the
 * query (case-insensitive).
 */
export function queryByLabel(node: QueryNode, selector: string): Element[] {
	const root = node as unknown as QueryRoot;
	const wanted = selector.trim().toLocaleLowerCase();
	const matches = (value: string | null | undefined): boolean =>
		(value ?? "").trim().toLocaleLowerCase().includes(wanted);
	const elements = Array.from(root.querySelectorAll("*"));
	const result: Element[] = [];
	const seen = new Set<Element>();
	const add = (element: Element | null): void => {
		if (element && !seen.has(element)) {
			seen.add(element);
			result.push(element);
		}
	};
	for (const label of root.querySelectorAll("label")) {
		if (!matches(label.textContent)) continue;
		const htmlFor = label.getAttribute("for");
		if (htmlFor) {
			// The tool's DOM type omits the tree-scoped lookup available on real label elements.
			const scopedLabel = label as unknown as { getRootNode(): { getElementById?(id: string): Element | null } };
			const tree = scopedLabel.getRootNode();
			const target = tree.getElementById?.(htmlFor) ?? null;
			if (
				target &&
				(node === target || (node as unknown as { contains(element: Element): boolean }).contains(target))
			) {
				add(target);
			}
		} else {
			const control = label.querySelector(
				"button,input,meter,output,progress,select,textarea",
			) as unknown as Element | null;
			add(control);
		}
	}
	for (const element of elements) {
		if (matches(element.getAttribute("aria-label"))) add(element);
		const labelledBy = element.getAttribute("aria-labelledby");
		if (!labelledBy) continue;
		// ID references stay inside the control's document or shadow root.
		const scopedElement = element as unknown as { getRootNode(): { getElementById?(id: string): Element | null } };
		const tree = scopedElement.getRootNode();
		const labelText = labelledBy
			.split(/\s+/)
			.map(id => tree.getElementById?.(id)?.textContent ?? "")
			.join(" ");
		if (matches(labelText)) add(element);
	}
	return result;
}

/** `placeholder/` handler: elements whose `placeholder` contains the query (case-insensitive). */
export function queryByPlaceholder(node: QueryNode, selector: string): Element[] {
	const wanted = selector.trim().toLocaleLowerCase();
	return Array.from((node as unknown as QueryRoot).querySelectorAll("[placeholder]")).filter(element =>
		(element.getAttribute("placeholder") ?? "").trim().toLocaleLowerCase().includes(wanted),
	);
}

/** `testid/` handler: elements whose `data-testid` equals the trimmed query. */
export function queryByTestId(node: QueryNode, selector: string): Element[] {
	const wanted = selector.trim();
	return Array.from((node as unknown as QueryRoot).querySelectorAll("[data-testid]")).filter(
		element => element.getAttribute("data-testid") === wanted,
	);
}

/** `alt/` handler: elements whose `alt` contains the query (case-insensitive). */
export function queryByAlt(node: QueryNode, selector: string): Element[] {
	const wanted = selector.trim().toLocaleLowerCase();
	return Array.from((node as unknown as QueryRoot).querySelectorAll("[alt]")).filter(element =>
		(element.getAttribute("alt") ?? "").trim().toLocaleLowerCase().includes(wanted),
	);
}

/** `title/` handler: elements whose `title` contains the query (case-insensitive). */
export function queryByTitle(node: QueryNode, selector: string): Element[] {
	const wanted = selector.trim().toLocaleLowerCase();
	return Array.from((node as unknown as QueryRoot).querySelectorAll("[title]")).filter(element =>
		(element.getAttribute("title") ?? "").trim().toLocaleLowerCase().includes(wanted),
	);
}

/** The Tern kit's role and accessible-name rules, from {@link roleRules}. */
export interface RoleRules {
	/** The element's explicit role (its first token; `presentation` as `none`), else its implicit one. */
	role(element: Element): string | null;
	/** The element's accessible name. */
	name(element: Element): string;
	/** The text of the elements its `aria-describedby` names. */
	description(element: Element): string;
	/** The `role/` handler: `role[name="…" exact]` below `node`, open shadow roots included. */
	query(node: QueryNode, selector: string): Element[];
}

/**
 * Role and accessible-name rules computed by hand, for the Tern kit, whose WebKit page offers no accessibility tree
 * to ask; Chromium asks Chrome instead ({@link registerSemanticQueryHandlers}). The kit's `observe()` and its `role/`
 * selector both use them, so a name `observe()` reports selects the same element again. Serialized whole into the kit,
 * so it MUST stay self-contained. Each instance caches roles, so take a fresh one per pass over the page.
 * Script-side default input captions cannot read the engine's UI-localized resource strings; native backends use AX/DOM.
 *
 * The `role/` handler refuses anything else in the selector (a chained `>> role/…`, another attribute) rather than
 * ignoring it, since ignoring it would match the outer element; the grammar is {@link parseRoleSelector}'s, repeated
 * here because this function is serialized whole.
 */
export function roleRules(): RoleRules {
	const normalizeSpace = (value: string): string => value.replace(/\s+/g, " ").trim();
	const hasLandmarkName = (element: Element): boolean =>
		Boolean(
			idrefText(element) ||
			normalizeSpace(element.getAttribute("aria-label") ?? "") ||
			normalizeSpace(element.getAttribute("title") ?? ""),
		);
	const parentAcrossShadowRoot = (element: Element): Element | null => {
		// Page parents and shadow hosts share the queried element's interface.
		const node = element as unknown as { parentElement: Element | null; getRootNode(): { host?: Element } };
		return node.parentElement ?? node.getRootNode().host ?? null;
	};
	const isScoped = (element: Element, includeMain: boolean): boolean => {
		for (let parent = parentAcrossShadowRoot(element); parent; parent = parentAcrossShadowRoot(parent)) {
			const explicit = parent.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase();
			if (!explicit && parent.tagName.toLowerCase() === "section") return true;
			// Browser ancestors have the same element interface as the queried node.
			const ancestor = parent as Element;
			const role = explicit || implicitRole(ancestor);
			if (
				role === "article" ||
				role === "complementary" ||
				role === "navigation" ||
				(includeMain && role === "main")
			) {
				return true;
			}
		}
		return false;
	};
	const computeImplicitRole = (element: Element): string | null => {
		const tag = element.tagName.toLowerCase();
		if ((tag === "a" || tag === "area") && element.hasAttribute("href")) return "link";
		if (tag === "button") return "button";
		if (tag === "textarea") return "textbox";
		if (tag === "select") {
			const select = element as unknown as { multiple: boolean; size: number };
			return select.multiple || select.size > 1 ? "listbox" : "combobox";
		}
		if (tag === "option") return "option";
		if (tag === "img") {
			return element.getAttribute("alt") === "" &&
				!element.hasAttribute("tabindex") &&
				!Array.from(element.attributes).some(attribute => attribute.name.startsWith("aria-")) &&
				!normalizeSpace(element.getAttribute("title") ?? "")
				? "none"
				: "img";
		}
		if (tag === "ul" || tag === "ol" || tag === "menu") return "list";
		if (tag === "li") return "listitem";
		if (tag === "nav") return "navigation";
		if (tag === "main") return "main";
		if (tag === "form") return "form";
		if (tag === "section") return hasLandmarkName(element) ? "region" : "generic";
		if (tag === "aside") return hasLandmarkName(element) || !isScoped(element, false) ? "complementary" : "generic";
		if (tag === "header" || tag === "footer") {
			const scoped = isScoped(element, true);
			return tag === "header" ? (scoped ? "sectionheader" : "banner") : scoped ? "sectionfooter" : "contentinfo";
		}
		switch (tag) {
			case "article":
			case "dialog":
			case "meter":
			case "search":
			case "figure":
			case "blockquote":
			case "code":
			case "strong":
			case "time":
			case "mark":
				return tag;
			case "fieldset":
			case "details":
			case "optgroup":
			case "address":
			case "hgroup":
				return "group";
			case "hr":
				return "separator";
			case "progress":
				return "progressbar";
			case "output":
				return "status";
			case "thead":
			case "tbody":
			case "tfoot":
				return "rowgroup";
			case "dt":
			case "dfn":
				return "term";
			case "dd":
				return "definition";
			case "dl":
				return "descriptionlist";
			case "p":
				return "paragraph";
			case "em":
				return "emphasis";
			case "del":
			case "s":
				return "deletion";
			case "ins":
				return "insertion";
			case "sub":
				return "subscript";
			case "sup":
				return "superscript";
		}
		if (/^h[1-6]$/.test(tag)) return "heading";
		if (tag === "table") return "table";
		if (tag === "tr") return "row";
		if (tag === "th") return element.getAttribute("scope") === "row" ? "rowheader" : "columnheader";
		if (tag === "td") return "cell";
		if (tag === "caption") return "caption";
		if (tag === "summary") return "button";
		if (tag === "a") return "generic";
		if (tag !== "input") {
			// The outermost editable element is a text box; plain containers are generic.
			const editable = element as unknown as { isContentEditable?: boolean };
			const parent = element.parentElement as unknown as { isContentEditable?: boolean } | null;
			if (editable.isContentEditable && !parent?.isContentEditable) return "textbox";
			return ["div", "span", "b", "i", "u", "small", "label"].includes(tag) ? "generic" : null;
		}
		const type = ((element as unknown as { type?: string }).type || "text").toLowerCase();
		if (type === "hidden") return null;
		if (type === "checkbox") return "checkbox";
		if (type === "radio") return "radio";
		if (type === "range") return "slider";
		if (["button", "submit", "reset", "image", "file", "color"].includes(type)) return "button";
		// A field with suggestions (`list`) is a combo box.
		if (element.hasAttribute("list")) return "combobox";
		if (type === "number") return "spinbutton";
		if (type === "search") return "searchbox";
		// Date and time fields too: the kit's observe() lists them as text boxes to fill.
		return "textbox";
	};
	/**
	 * Each element's implicit role, computed once per query: an aside's or header's role depends on its ancestors' roles,
	 * so nested asides would otherwise recompute every ancestor at each level.
	 */
	const roles = new Map<Element, string | null>();
	const implicitRole = (element: Element): string | null => {
		let role = roles.get(element);
		if (role === undefined) {
			role = computeImplicitRole(element);
			roles.set(element, role);
		}
		return role;
	};
	// Roles named by their content, so `title` names them only when the content is empty.
	const namedByContent = (role: string | null): boolean =>
		/^(?:button|cell|checkbox|columnheader|gridcell|heading|link|menuitem|menuitemcheckbox|menuitemradio|option|radio|row|rowheader|switch|tab|term|tooltip|treeitem)$/.test(
			role ?? "",
		);
	/** An image input's name: its alt, value or title, else the kit's fallback submit caption. */
	const imageInputName = (element: Element): string =>
		normalizeSpace(element.getAttribute("alt") ?? "") ||
		normalizeSpace(element.getAttribute("value") ?? "") ||
		normalizeSpace(element.getAttribute("title") ?? "") ||
		"Submit";
	// Text as the accessibility tree reads it (as the Tern kit's `contentText`): hidden subtrees and
	// `visibility: hidden` text skipped, block children spaced apart, a child's `aria-labelledby` text,
	// `aria-label`, an image's `alt` or an embedded control's value in place of its content. `skip` is the
	// element being named, so a label around a field does not repeat the field's own value. `visibility`
	// "any" reads a hidden `aria-labelledby` target or native label whole, `display: none` descendants
	// included, as the accessibility tree does. `followRefs` is off inside a referenced subtree, so
	// `aria-labelledby` chains are not followed (and cannot cycle).
	const contentText = (
		start: Pick<Element, "childNodes"> & { shadowRoot?: Pick<Element, "childNodes"> | null },
		skip: Element | null,
		visibility: unknown,
		followRefs = true,
		visited = new Set<Element>(),
	): string => {
		let text = "";
		const pseudo = (element: Element, kind: string): string => {
			const value = getComputedStyle(element, kind).content;
			if (!value || value === "none" || value === "normal") return "";
			return (value.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g) ?? [])
				.map(quoted =>
					quoted
						.slice(1, -1)
						.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_match, hex: string, escaped: string) =>
							hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : escaped,
						),
				)
				.join("");
		};
		const walk = (element: Pick<Element, "childNodes">, visibility: unknown): void => {
			const own = "nodeType" in element && element.nodeType === 1 ? (element as Element) : undefined;
			if (own && (visibility === "visible" || visibility === "any")) text += pseudo(own, "::before");
			for (const child of Array.from(element.childNodes)) {
				// 3 = Node.TEXT_NODE, 1 = Node.ELEMENT_NODE
				if (child.nodeType === 3 && (visibility === "visible" || visibility === "any")) {
					text += child.nodeValue ?? "";
				}
				if (child.nodeType !== 1 || child === skip) continue;
				const childElement = child as Element;
				const tag = childElement.tagName.toLowerCase();
				if (["script", "style", "template", "noscript"].includes(tag)) continue;
				if (visibility !== "any" && childElement.getAttribute("aria-hidden") === "true") continue;
				const style = getComputedStyle(childElement);
				if (style.display === "none" && visibility !== "any") continue;
				const gap = style.display === "inline" || style.display === "contents" ? "" : " ";
				const shown = visibility === "any" || style.visibility === "visible";
				const label = normalizeSpace(childElement.getAttribute("aria-label") ?? "");
				const labelledBy = followRefs ? idrefText(childElement, visited) : "";
				// Form controls expose `type`, `value` and `selectedOptions`, which the element type here does not declare.
				const control = childElement as unknown as {
					type?: string;
					value?: string;
					selectedOptions?: ArrayLike<{ text: string }>;
				};
				const inputType = tag === "input" ? (control.type ?? "").toLowerCase() : "";
				const value = inputType === "password" ? "•".repeat((control.value ?? "").length) : (control.value ?? "");
				const inputButton = ["button", "submit", "reset"].includes(inputType);
				const childRole = childElement.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase();
				// A range reads its ARIA value text, then value, before the DOM value.
				const range = inputType === "range" || childRole === "slider" || childRole === "spinbutton";
				// A text field's value stands in for it; a checkbox's or radio's `value` ("on" by default) is not
				// text it shows, and an input button is named by its label before its value.
				const valueIsText =
					tag === "textarea" ||
					(tag === "input" &&
						!inputButton &&
						!["checkbox", "radio", "file", "hidden", "image"].includes(inputType));
				text += gap;
				// A nested field contributes its value, not its own label.
				if (range) {
					text += shown
						? childElement.getAttribute("aria-valuetext") || childElement.getAttribute("aria-valuenow") || value
						: "";
				} else if (tag === "select") {
					text += shown ? Array.from(control.selectedOptions ?? [], option => option.text).join(" ") : "";
				} else if (valueIsText) text += shown ? value : "";
				else if (labelledBy) text += shown ? labelledBy : "";
				else if (label) text += shown ? label : "";
				else if (inputType === "image") text += shown ? imageInputName(childElement) : "";
				else if (tag === "img" || tag === "area") {
					text += shown ? (childElement.getAttribute("alt") ?? "") : "";
				} else if (inputButton) {
					// Without a value, a submit or reset button takes the kit's fallback caption.
					const caption =
						normalizeSpace(control.value ?? "") ||
						(inputType === "submit" ? "Submit" : inputType === "reset" ? "Reset" : "");
					text += shown ? caption : "";
				} else if (tag !== "input") {
					// An element with a shadow root shows that tree; a slot shows the nodes assigned to it, else its own.
					const host = childElement as unknown as {
						shadowRoot?: Element | null;
						assignedNodes?: (options: { flatten: boolean }) => Element[];
					};
					const assigned = tag === "slot" ? (host.assignedNodes?.({ flatten: true }) ?? []) : [];
					const slotted = assigned.length > 0 ? ({ childNodes: assigned } as unknown as Element) : null;
					walk(slotted ?? host.shadowRoot ?? childElement, visibility === "any" ? "any" : style.visibility);
				}
				text += gap;
			}
			if (own && (visibility === "visible" || visibility === "any")) text += pseudo(own, "::after");
		};
		walk(start.shadowRoot ?? start, visibility);
		return text;
	};
	/** The host-language name of an element its descendants do not name: an optgroup's label, a fieldset's legend, a table's caption. */
	const nativeName = (element: Element, visited = new Set<Element>()): string => {
		const tag = element.tagName.toLowerCase();
		if (tag === "optgroup") return normalizeSpace(element.getAttribute("label") ?? "");
		if (tag !== "fieldset" && tag !== "table") return "";
		const caption = element.querySelector(
			tag === "fieldset" ? ":scope > legend" : ":scope > caption",
		) as unknown as Element | null;
		if (!caption) return "";
		// The caption or legend is named as an element in its own right: its references, then its label, then its text.
		return (
			idrefText(caption, visited) ||
			normalizeSpace(caption.getAttribute("aria-label") ?? "") ||
			normalizeSpace(contentText(caption, null, "visible", true, visited))
		);
	};
	/**
	 * Text of the elements an `aria-labelledby` (or `attribute`) names (a hidden target read whole), without following
	 * their own references. Each target is read as a node embedded in a label, so a control target gives its value and an
	 * image its alt, as its descendants would.
	 */
	const idrefText = (element: Element, visited = new Set<Element>(), attribute = "aria-labelledby"): string => {
		const labelledBy = element.getAttribute(attribute);
		if (!labelledBy || visited.has(element)) return "";
		visited.add(element);
		try {
			return normalizeSpace(
				labelledBy
					.split(/\s+/)
					.map(id => {
						// An id names an element in the same tree: the shadow root around the element, else the document.
						const node = element as unknown as {
							getRootNode(): { getElementById?: (id: string) => Element | null };
						};
						const tree = node.getRootNode();
						const target = tree.getElementById
							? tree.getElementById(id)
							: element.ownerDocument?.getElementById(id);
						if (!target) return "";
						// Hidden by visibility, `display: none` (its own or an ancestor's, which leaves its own computed display
						// untouched), or a `hidden`/`aria-hidden` ancestor: read the whole subtree. A `display: contents` target
						// has no box of its own, so the nearest ancestor with one decides whether it is rendered.
						const targetStyle = getComputedStyle(target);
						// Browser ancestors have the same element interface as the target.
						let box = target as Element | null;
						while (box && getComputedStyle(box).display === "contents") box = box.parentElement as Element | null;
						const rendered = box as unknown as { checkVisibility?: () => boolean } | null;
						const hidden =
							targetStyle.visibility !== "visible" ||
							targetStyle.display === "none" ||
							(typeof rendered?.checkVisibility === "function" && !rendered.checkVisibility()) ||
							target.closest("[hidden], [aria-hidden='true']") !== null;
						// A table, fieldset or optgroup target is named by its caption, legend or label, not its contents.
						const native = normalizeSpace(target.getAttribute("aria-label") ?? "")
							? ""
							: nativeName(target, visited);
						if (native) return native;
						const text = normalizeSpace(
							contentText(
								{ childNodes: [target] } as unknown as Element,
								null,
								hidden ? "any" : "visible",
								false,
								visited,
							),
						);
						// A target that yields no text is named by its tooltip, as the root of its own name computation.
						return text || normalizeSpace(target.getAttribute("title") ?? "");
					})
					.join(" "),
			);
		} finally {
			visited.delete(element);
		}
	};
	const accessibleName = (element: Element): string => {
		const labelledBy = idrefText(element);
		if (labelledBy) return labelledBy;
		const ariaLabel = normalizeSpace(element.getAttribute("aria-label") ?? "");
		if (ariaLabel) return ariaLabel;
		const native = nativeName(element);
		if (native) return native;
		// Only the form controls a `<label>` can label have `labels`, so an optgroup in a labelled select keeps its own
		// label (or title) and a term inside a label keeps its own text. Every label of a field names it, in order.
		const labels = (element as unknown as { labels?: ArrayLike<Element> | null }).labels;
		if (labels && labels.length > 0) {
			const text = normalizeSpace(Array.from(labels, label => contentText(label, element, "visible")).join(" "));
			if (text) return text;
		}
		const tag = element.tagName.toLowerCase();
		// An `<input>`'s type and value decide its name; other elements have neither.
		const input = tag === "input" ? (element as unknown as { type: string; value: string }) : null;
		const inputType = input?.type.toLowerCase();
		if (inputType === "image") return imageInputName(element);
		if (tag === "img" || tag === "area") {
			const alt = normalizeSpace(element.getAttribute("alt") ?? "");
			if (alt) return alt;
		}
		// Content names only the roles named by it; reading it walks the subtree, so it is read only for those.
		if (namedByContent(roleOf(element))) {
			const content =
				inputType === "button" || inputType === "submit" || inputType === "reset"
					? normalizeSpace(input?.value ?? "") ||
						(inputType === "submit" ? "Submit" : inputType === "reset" ? "Reset" : "")
					: normalizeSpace(contentText(element, null, "visible"));
			if (content) return content;
		}
		return normalizeSpace(
			element.getAttribute("title") ||
				element.getAttribute("placeholder") ||
				element.getAttribute("aria-placeholder") ||
				"",
		);
	};
	const roleOf = (element: Element): string | null => {
		const explicit = element.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase();
		if (explicit) return explicit === "presentation" ? "none" : explicit;
		return implicitRole(element);
	};
	const query = (node: QueryNode, selector: string): Element[] => {
		const parsed =
			/^\s*([a-z][a-z0-9-]*)\s*(?:\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))(?:\s+(exact))?\s*\])?\s*$/i.exec(
				selector,
			);
		if (!parsed) {
			throw new Error(
				`role/ selector ${JSON.stringify(selector)} is not one role with an optional [name="…"] or [name="…" exact] filter. ` +
					"role/ selectors do not chain; to act inside a section, pass the section's selector to observe({ selector }) or ariaSnapshot(selector) and use the id or ref it returns.",
			);
		}
		// The ARIA synonyms: Chrome calls an image "image", and `presentation` is `none`.
		const aliases: Record<string, string> = { image: "img", presentation: "none" };
		const typedRole = parsed[1]!.toLowerCase();
		const wantedRole = aliases[typedRole] ?? typedRole;
		// `[name="Save exact"]` reads " exact" inside the quotes as the flag, as `[name="Save" exact]` does.
		const quoted = parsed[2] ?? parsed[3] ?? parsed[4];
		const flagInQuotes = quoted !== undefined && /\s+exact$/i.test(quoted);
		const nameText = flagInQuotes ? quoted.replace(/\s+exact$/i, "") : quoted;
		const wantedName = nameText === undefined ? undefined : normalizeSpace(nameText).toLocaleLowerCase();
		const exact = flagInQuotes || parsed[5]?.toLowerCase() === "exact";
		const elements: Element[] = [];
		const visit = (scope: QueryRoot): void => {
			for (const element of Array.from(scope.querySelectorAll("*"))) {
				elements.push(element);
				const shadow = (element as unknown as { shadowRoot?: QueryRoot | null }).shadowRoot;
				if (shadow) visit(shadow);
			}
		};
		// A shadow host is searched through its own shadow tree too.
		const rootShadow = (node as unknown as { shadowRoot?: QueryRoot | null }).shadowRoot;
		if (rootShadow) visit(rootShadow);
		visit(node as unknown as QueryRoot);
		return elements.filter(element => {
			const role = roleOf(element);
			if ((role && (aliases[role] ?? role)) !== wantedRole) return false;
			if (wantedName === undefined) return true;
			const name = accessibleName(element).toLocaleLowerCase();
			return exact ? name === wantedName : name.includes(wantedName);
		});
	};
	return {
		role: roleOf,
		name: accessibleName,
		description: element => idrefText(element, new Set(), "aria-describedby"),
		query,
	};
}

/** Semantic selector prefixes (`label/`, …) and their self-contained `queryAll` handlers; `role/` is separate. */
export const SEMANTIC_QUERY_HANDLERS = {
	label: queryByLabel,
	placeholder: queryByPlaceholder,
	testid: queryByTestId,
	alt: queryByAlt,
	title: queryByTitle,
} as const satisfies Record<string, (node: QueryNode, selector: string) => Element[]>;

/** A parsed `role/` selector; the name filter is whitespace-collapsed and lower-cased, as names are compared. */
export interface RoleQuery {
	role: string;
	name?: string;
	exact: boolean;
}

/** Parse a `role/` selector body with the grammar {@link roleRules} reads in the Tern kit, refusing what it refuses. */
export function parseRoleSelector(selector: string): RoleQuery {
	const parsed =
		/^\s*([a-z][a-z0-9-]*)\s*(?:\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))(?:\s+(exact))?\s*\])?\s*$/i.exec(
			selector,
		);
	if (!parsed) {
		throw new Error(
			`role/ selector ${JSON.stringify(selector)} is not one role with an optional [name="…"] or [name="…" exact] filter. ` +
				"role/ selectors do not chain; to act inside a section, pass the section's selector to observe({ selector }) or ariaSnapshot(selector) and use the id or ref it returns.",
		);
	}
	// `[name="Save exact"]` reads " exact" inside the quotes as the flag, as `[name="Save" exact]` does.
	const quoted = parsed[2] ?? parsed[3] ?? parsed[4];
	const flagInQuotes = quoted !== undefined && /\s+exact$/i.test(quoted);
	const name = flagInQuotes ? quoted.replace(/\s+exact$/i, "") : quoted;
	return {
		role: parsed[1]!.toLowerCase(),
		name: name === undefined ? undefined : name.replace(/\s+/g, " ").trim().toLowerCase(),
		exact: flagInQuotes || parsed[5] !== undefined,
	};
}

/** Wait between Chromium `role/` polls. */
const ROLE_POLL_MS = 100;

/**
 * Elements Chrome can give each role without a `role` attribute (HTML-AAM's implicit roles, as Chrome spells them).
 * It only narrows which elements Chrome is asked about, so it errs wide: a tag listed for a role it does not get costs
 * a lookup, a missing one loses a match. A role not listed (`alert`, `tab`, a misspelling) comes only from a `role`
 * attribute or a custom element's ElementInternals, so only those elements are asked about.
 */
const ROLE_TAGS: Record<string, string> = {
	abbr: "abbr",
	article: "article",
	audio: "audio",
	banner: "header",
	blockquote: "blockquote",
	button: "button, input, summary",
	canvas: "canvas",
	caption: "caption",
	cell: "td, th",
	checkbox: "input",
	code: "code",
	colorwell: "input",
	columnheader: "th, td",
	combobox: "input, select",
	complementary: "aside",
	contentinfo: "footer",
	date: "input",
	datetime: "input",
	definition: "dd",
	deletion: "del, s",
	descriptionlist: "dl",
	dialog: "dialog",
	disclosuretriangle: "summary",
	embeddedobject: "embed",
	emphasis: "em",
	figcaption: "figcaption",
	figure: "figure",
	form: "form",
	generic: "*",
	"graphics-document": "svg",
	"graphics-object": "svg *",
	"graphics-symbol": "svg *",
	gridcell: "td, th",
	group: "address, details, fieldset, hgroup, optgroup, svg g",
	heading: "h1, h2, h3, h4, h5, h6",
	iframe: "iframe",
	image: "img, svg, image",
	inputtime: "input",
	insertion: "ins",
	labeltext: "label",
	layouttable: "table",
	layouttablecell: "td, th",
	layouttablerow: "tr",
	legend: "legend",
	linebreak: "br",
	link: "a, area",
	list: "ul, ol, menu",
	listbox: "select, datalist",
	listitem: "li",
	main: "main",
	mark: "mark",
	math: "math",
	meter: "meter",
	navigation: "nav",
	none: "img",
	option: "option",
	paragraph: "p",
	pluginobject: "object",
	progressbar: "progress",
	radio: "input",
	region: "section",
	row: "tr",
	rowgroup: "thead, tbody, tfoot",
	rowheader: "th, td",
	ruby: "ruby",
	search: "search",
	searchbox: "input",
	sectionfooter: "footer",
	sectionheader: "header",
	separator: "hr",
	slider: "input",
	spinbutton: "input",
	status: "output",
	strong: "strong",
	subscript: "sub",
	superscript: "sup",
	svgroot: "svg",
	switch: "input",
	table: "table",
	term: "dfn, dt",
	textbox: "input, textarea",
	time: "time",
	video: "video",
};

/** Chrome's MathML roles (`MathMLFraction`, …) belong to the elements of a `<math>` tree. */
const MATHML_TAGS = "math, math *";

/** The role a selector names by its other ARIA spelling: Chrome calls an image "image", and `presentation` is `none`. */
const ROLE_SPELLINGS: Record<string, string> = { img: "image", presentation: "none" };

/** The `role` attribute values that give a role with two spellings. */
const ROLE_TOKENS: Record<string, readonly string[]> = { image: ["img", "image"], none: ["none", "presentation"] };

/**
 * Roles Chrome also reports under its own name: a table without data-table markup is a layout table to Chrome, and
 * still a table to HTML-AAM and to whoever reads the page.
 */
const ROLE_REPORTED_AS: Record<string, readonly string[]> = {
	table: ["layouttable"],
	row: ["layouttablerow"],
	cell: ["layouttablecell"],
};

/** Why Chrome leaves a presentational element out of the tree; `role/none` matches those elements. */
const PRESENTATIONAL_REASONS: Record<string, true> = { presentationalRole: true, emptyAlt: true };

/** `table[key]`, for a key typed into a selector: never a property every object inherits, such as `constructor`. */
function lookup<T>(table: Record<string, T>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * The elements below `root` that match `selector`, plus every custom element (its ElementInternals can give it any
 * role, which the page cannot read back), in document order, each followed by the candidates inside its open shadow
 * root. A shadow host root is searched through its own shadow tree too. Runs in the page.
 * Only autonomous custom elements can attach ElementInternals; customized built-ins cannot supply roles this way.
 */
function collectCandidates(root: unknown, selector: string, includeDocument: boolean): unknown[] {
	// A document, element or shadow root of this page; the tool's TypeScript config has no DOM library to name them.
	type Scope = {
		nodeType: number;
		querySelectorAll(selector: string): Iterable<Candidate>;
		shadowRoot?: Scope | null;
	};
	type Candidate = Scope & { localName: string; matches(selector: string): boolean };
	const found: Scope[] = [];
	const visit = (scope: Scope): void => {
		for (const element of scope.querySelectorAll("*")) {
			if (element.localName.includes("-") || element.matches(selector)) found.push(element);
			if (element.shadowRoot) visit(element.shadowRoot);
		}
	};
	const scope = root as Scope;
	if (includeDocument && scope.nodeType === 9) found.push(scope);
	if (scope.shadowRoot) visit(scope.shadowRoot);
	visit(scope);
	return found;
}

/** Elements Chrome is asked about in the first round trip while a `queryOne` looks for its first match. */
const ROLE_PROBE_FIRST = 32;
/** Most elements Chrome is asked about in one round trip; a `queryOne`'s rounds double up to it. */
const ROLE_PROBE_MAX = 512;

/**
 * Chromium's `role/` resolution: the elements below `root` whose role and accessible name Chrome computes as the
 * selector asks. Each candidate's own accessibility node is read with `Accessibility.getPartialAXTree`, which answers
 * at once even in a background tab. It searches the page and its open shadow roots, and leaves out what the tree
 * leaves out: hidden and `aria-hidden` elements. Stops after `limit` matches.
 */
async function queryRoleInAXTree(root: ElementHandle, query: RoleQuery, limit: number): Promise<ElementHandle[]> {
	const role = lookup(ROLE_SPELLINGS, query.role) ?? query.role;
	const reported = [role, ...(lookup(ROLE_REPORTED_AS, role) ?? [])];
	const tags = lookup(ROLE_TAGS, role) ?? (role.startsWith("mathml") ? MATHML_TAGS : undefined);
	const tokens = (lookup(ROLE_TOKENS, role) ?? [role]).map(token => `[role~=${JSON.stringify(token)} i]`).join(", ");
	const selector = tags ? `${tags}, ${tokens}` : tokens;
	const list = await root.realm.evaluateHandle(collectCandidates, root, selector, role === "rootwebarea");
	const client = root.frame.client;
	const matches: ElementHandle[] = [];
	try {
		const count = await list.evaluate(found => found.length);
		let batch = limit === 1 ? ROLE_PROBE_FIRST : ROLE_PROBE_MAX;
		for (
			let next = 0;
			next < count && matches.length < limit;
			next += batch, batch = Math.min(batch * 2, ROLE_PROBE_MAX)
		) {
			const slice = await list.evaluateHandle((found, start, end) => found.slice(start, end), next, next + batch);
			const probed: ElementHandle[] = [];
			try {
				for (const property of (await slice.getProperties()).values()) {
					const element = property.asElement();
					if (element) probed.push(element);
					else await property.dispose();
				}
			} finally {
				await slice.dispose();
			}
			let probeFailed = false;
			const nodes = await Promise.all(
				probed.map(candidate =>
					client
						.send("Accessibility.getPartialAXTree", {
							objectId: candidate.remoteObject().objectId,
							fetchRelatives: false,
						})
						// A candidate the page removed meanwhile matches nothing.
						.then(
							({ nodes }) => nodes[0],
							() => {
								probeFailed = true;
								return undefined;
							},
						),
				),
			);
			if (probeFailed) {
				try {
					// A removed candidate may be skipped, but a replaced document must reach the navigation retry.
					await root.evaluate(() => undefined);
				} catch (error) {
					await Promise.all(probed.map(candidate => candidate.dispose()));
					throw error;
				}
			}
			const rejected: ElementHandle[] = [];
			for (const [index, candidate] of probed.entries()) {
				const node = nodes[index];
				let matched =
					matches.length < limit &&
					node !== undefined &&
					// Chrome spells roles outside ARIA in CamelCase (`DescriptionList`), as `observe()` shows them.
					reported.includes(String(node.role?.value ?? "").toLowerCase()) &&
					(!node.ignored ||
						(role === "none" &&
							(node.ignoredReasons ?? []).every(reason => lookup(PRESENTATIONAL_REASONS, reason.name))));
				if (matched && query.name !== undefined) {
					const name = String(node!.name?.value ?? "")
						.replace(/\s+/g, " ")
						.trim()
						.toLowerCase();
					matched = query.exact ? name === query.name : name.includes(query.name);
				}
				(matched ? matches : rejected).push(candidate);
			}
			await Promise.all(rejected.map(candidate => candidate.dispose()));
		}
	} catch (error) {
		await Promise.all(matches.map(match => match.dispose()));
		throw error;
	} finally {
		await list.dispose();
	}
	return matches;
}

/**
 * Puppeteer's `waitFor` for Chromium `role/` selectors, polling the accessibility tree from Node: the first match, once
 * visible if `visible` is set; with `hidden`, null once there is no match or the first is hidden. Like Puppeteer's own,
 * the handle comes back in the frame's isolated realm.
 */
async function waitForRole(
	elementOrFrame: ElementHandle | Frame,
	selector: string,
	options: WaitForSelectorOptions,
): Promise<ElementHandle | null> {
	const query = parseRoleSelector(selector);
	const { visible = false, hidden = false, signal } = options;
	const frame = "frame" in elementOrFrame ? elementOrFrame.frame : elementOrFrame;
	const realm = frame.isolatedRealm();
	const timeout = options.timeout ?? frame.page().getDefaultTimeout();
	const deadline = timeout > 0 ? Date.now() + timeout : Number.POSITIVE_INFINITY;
	const timeoutError = puppeteerTimeoutError(`Waiting for selector \`${selector}\` failed`);
	timeoutError.cause = puppeteerTimeoutError(`Waiting failed: ${timeout}ms exceeded`);
	const pending = (async () => {
		const element = "frame" in elementOrFrame ? await realm.adoptHandle(elementOrFrame) : null;
		try {
			while (true) {
				signal?.throwIfAborted();
				let found: ElementHandle | undefined;
				try {
					// A navigation replaces the document, so read it anew on each poll.
					const root = element ?? ((await realm.evaluateHandle(() => document)) as unknown as ElementHandle);
					try {
						[found] = await queryRoleInAXTree(root, query, 1);
					} finally {
						if (root !== element) await root.dispose();
					}
					const documentRoot =
						found &&
						query.role === "rootwebarea" &&
						(visible || hidden) &&
						(await found.evaluate(node => node.nodeType === 9));
					if (found && !hidden && (!visible || documentRoot || (await found.isVisible()))) return found;
					if (hidden && (!found || (!documentRoot && (await found.isHidden())))) {
						await found?.dispose();
						return null;
					}
				} catch (error) {
					await found?.dispose();
					// A replaced document leaves nothing to report until the next poll.
					if (element || !isNavigatedContextError(error)) throw error;
				}
				await found?.dispose();
				const remaining = deadline - Date.now();
				if (remaining <= 0) throw timeoutError;
				await sleepLong(Math.min(ROLE_POLL_MS, remaining), signal);
			}
		} finally {
			await element?.dispose();
		}
	})();
	let found: ElementHandle | null | undefined;
	try {
		found = await (timeout > 0 ? withTimeout(pending, timeout, timeoutError, signal) : untilAborted(signal, pending));
		signal?.throwIfAborted();
		if (Date.now() >= deadline) throw timeoutError;
		return found;
	} catch (error) {
		if (found) await found.dispose();
		// CDP cannot cancel an in-flight probe; release any handle it returns after this wait has ended.
		else void pending.then(late => late?.dispose()).catch(() => {});
		throw error;
	}
}

/** Puppeteer's handler registry (`@internal` upstream, stripped from published types), as far as it is used here. */
interface QueryHandlerRegistry {
	get(name: string): object | undefined;
}

/**
 * Register the browser tool's semantic selector prefixes on a worker-local Puppeteer instance. `role/` resolves in
 * Node through Chrome's accessibility tree ({@link queryRoleInAXTree}); {@link roleRules} serves only the Tern kit.
 */
export function registerSemanticQueryHandlers(puppeteer: typeof PuppeteerInstance): void {
	const Puppeteer = puppeteer.constructor as typeof PuppeteerClass;
	const registered = new Set(Puppeteer.customQueryHandlerNames());
	const handlers = { text: queryByText, ...SEMANTIC_QUERY_HANDLERS };
	for (const name in handlers) {
		const queryAll = handlers[name as keyof typeof handlers];
		if (!registered.has(name)) Puppeteer.registerCustomQueryHandler(name, { queryAll });
	}
	if (registered.has("role")) return;
	// The page-side half runs only inside a P-selector (`::-p-role(…)`), which cannot reach the accessibility tree.
	Puppeteer.registerCustomQueryHandler("role", {
		queryAll: () => {
			throw new Error('role/ selectors must be the whole selector, as in role/button[name="Save"]');
		},
	});
	// Registration builds a QueryHandler class whose static methods resolve `role/…` for $, $$ and waitForSelector.
	const registry = Reflect.get(Puppeteer, "customQueryHandlers") as QueryHandlerRegistry;
	Object.assign(registry.get("role")!, {
		async *queryAll(root: ElementHandle, selector: string) {
			yield* await queryRoleInAXTree(root, parseRoleSelector(selector), Number.POSITIVE_INFINITY);
		},
		async queryOne(root: ElementHandle, selector: string) {
			return (await queryRoleInAXTree(root, parseRoleSelector(selector), 1))[0] ?? null;
		},
		waitFor: waitForRole,
	});
}

/**
 * Check rendered geometry synchronously, including clipping and occlusion, without
 * waiting for IntersectionObserver in an inactive browser window. Offscreen controls
 * remain observable unless viewportOnly is requested, so they can be scrolled to.
 */
export function isObservationElementVisible(
	element: Element,
	options: { viewportOnly: boolean; interactive: boolean },
): boolean {
	if (!element.isConnected) return false;
	const style = getComputedStyle(element);
	if (style.visibility === "hidden" || style.visibility === "collapse") return false;
	if (options.interactive && style.pointerEvents === "none") return false;
	const box = element.getBoundingClientRect();
	if (box.width <= 0 || box.height <= 0) return false;
	const checkable = element.matches('input[type="checkbox"], input[type="radio"]');
	let left = Math.max(0, box.left);
	let right = Math.min(innerWidth, box.right);
	let top = Math.max(0, box.top);
	let bottom = Math.min(innerHeight, box.bottom);
	const parent = (node: Element): Element | null =>
		(node.parentElement ??
			(node as unknown as { getRootNode(): { host?: Element } }).getRootNode().host ??
			null) as Element | null;
	for (let current: Element | null = element; current; current = parent(current)) {
		const currentStyle = getComputedStyle(current);
		if (
			currentStyle.display === "none" ||
			(Number(currentStyle.opacity) === 0 && !(current === element && checkable)) ||
			current.hasAttribute("inert")
		) {
			return false;
		}
		if (current === element) continue;
		const clip = current.getBoundingClientRect();
		if (["auto", "scroll", "hidden", "clip"].includes(String(currentStyle.overflowX))) {
			left = Math.max(left, clip.left);
			right = Math.min(right, clip.right);
		}
		if (["auto", "scroll", "hidden", "clip"].includes(String(currentStyle.overflowY))) {
			top = Math.max(top, clip.top);
			bottom = Math.min(bottom, clip.bottom);
		}
	}
	if (right <= left || bottom <= top) return !options.viewportOnly;
	if (!options.interactive) return true;
	const contains = (ancestor: Element, descendant: Element): boolean => {
		for (let current: Element | null = descendant; current; current = parent(current)) {
			if (current === ancestor) return true;
		}
		return false;
	};
	const labels = checkable
		? Array.from((element as Element & { labels?: ArrayLike<Element> | null }).labels ?? [])
		: [];
	const interactiveContent =
		'a[href], area[href], button, details, embed, iframe, input:not([type="hidden"]), label, select, textarea, summary, audio[controls], video[controls], [contenteditable=""], [contenteditable="true"]';
	const insetX = Math.min(1, (right - left) / 2);
	const insetY = Math.min(1, (bottom - top) / 2);
	for (const [x, y] of [
		[(left + right) / 2, (top + bottom) / 2],
		[left + insetX, top + insetY],
		[right - insetX, top + insetY],
		[left + insetX, bottom - insetY],
		[right - insetX, bottom - insetY],
	]) {
		let hit = document.elementFromPoint(x!, y!);
		for (let depth = 0; hit && depth < 16; depth++) {
			const shadow = (hit as unknown as { shadowRoot?: { elementFromPoint(x: number, y: number): Element | null } })
				.shadowRoot;
			const nested = shadow?.elementFromPoint(x!, y!);
			if (!nested || nested === hit) break;
			hit = nested;
		}
		if (hit && contains(element, hit)) return true;
		// A custom control may be transparent beneath the box its label draws.
		// Links and other controls inside that label do not forward clicks to it.
		for (let current = hit; current; current = parent(current)) {
			if (labels.includes(current)) return true;
			if (current.matches(interactiveContent)) break;
		}
	}
	return false;
}

/** Supplement AX omissions with rendered DOM controls. The caller owns the returned handles. */
export async function collectDomObservationCandidates(
	root: Page | Frame | ElementHandle,
	options: {
		viewportOnly: boolean;
		seenBackendNodeIds: Set<number>;
		/** Every examined control, including ones the visibility filter rejects. */
		inspectedBackendNodeIds?: Set<number>;
		signal?: AbortSignal;
	},
): Promise<Array<{ handle: ElementHandle; backendNodeId: number; entry: Omit<ObservationEntry, "id"> }>> {
	const selector =
		"button,a[href],input:not([type=hidden]),textarea,select,[contenteditable],[role=button],[role=link]," +
		"[role=textbox],[role=combobox],[role=listbox],[role=option],[role=checkbox],[role=radio],[role=switch]," +
		"[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=slider],[role=spinbutton]," +
		"[role=searchbox],[role=treeitem]";
	const handles = (await untilAborted(options.signal, () => root.$$(`pierce/${selector}`))) as ElementHandle[];
	const candidates: Array<{ handle: ElementHandle; backendNodeId: number; entry: Omit<ObservationEntry, "id"> }> = [];
	const retained = new Set<ElementHandle>();
	try {
		if ("asElement" in root) {
			const proxy = await untilAborted(options.signal, () =>
				root.evaluateHandle((element, query) => (element.matches(query) ? element : null), selector),
			);
			const element = proxy.asElement();
			if (element) handles.unshift(element);
			else await proxy.dispose();
		}
		for (const handle of handles) {
			throwIfAborted(options.signal);
			try {
				const backendNodeId = await untilAborted(options.signal, () => handle.backendNodeId());
				options.inspectedBackendNodeIds?.add(backendNodeId);
				if (options.seenBackendNodeIds.has(backendNodeId)) continue;
				const visible = await untilAborted(options.signal, () =>
					handle.evaluate(isObservationElementVisible, { viewportOnly: options.viewportOnly, interactive: true }),
				);
				if (!visible) continue;
				const entry = await untilAborted(options.signal, () =>
					handle.evaluate(el => {
						const element = el as Element & {
							innerText?: string;
							type?: string;
							labels?: ArrayLike<{ textContent: string | null }>;
							readOnly?: boolean;
							required?: boolean;
							multiple?: boolean;
							size?: number;
							isContentEditable?: boolean;
						};
						const normalize = (text: string | null | undefined): string =>
							(text ?? "").replace(/\s+/g, " ").trim();
						const tag = element.tagName.toLowerCase();
						const type = element.type?.toLowerCase() ?? "text";
						let role = element.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase();
						if (!role) {
							if (tag === "button") role = "button";
							else if (tag === "a") role = "link";
							else if (tag === "select")
								role = element.multiple || (element.size ?? 0) > 1 ? "listbox" : "combobox";
							else if (tag === "textarea" || element.isContentEditable) role = "textbox";
							else if (tag === "input") {
								if (["button", "submit", "reset", "image"].includes(type)) role = "button";
								else if (type === "checkbox" || type === "radio") role = type;
								else if (type === "range") role = "slider";
								else if (type === "number") role = "spinbutton";
								else if (type === "search") role = "searchbox";
								else role = "textbox";
							}
						}
						if (!role || role === "none" || role === "presentation") return null;
						// The control's tree, not another document's coincidentally matching ID.
						const scopedElement = element as unknown as {
							getRootNode(): { getElementById?(id: string): Element | null };
						};
						const tree = scopedElement.getRootNode();
						const idref = (attribute: string): string =>
							normalize(
								(element.getAttribute(attribute) ?? "")
									.split(/\s+/)
									.map(id => tree.getElementById?.(id)?.textContent ?? "")
									.join(" "),
							);
						const name =
							idref("aria-labelledby") ||
							normalize(element.getAttribute("aria-label")) ||
							normalize(
								Array.from(element.labels ?? [])
									.map(label => label.textContent ?? "")
									.join(" "),
							) ||
							normalize(
								tag === "input"
									? role === "button"
										? element.value
										: element.getAttribute("alt")
									: (element.innerText ?? element.textContent),
							) ||
							normalize(element.getAttribute("title")) ||
							normalize(element.getAttribute("placeholder"));
						const states: string[] = [];
						if (element.matches(":disabled") || element.getAttribute("aria-disabled") === "true")
							states.push("disabled");
						for (const state of ["checked", "pressed", "selected", "expanded"]) {
							const value = element.getAttribute(`aria-${state}`);
							if (value !== null) states.push(`${state}=${value}`);
							else if (state === "checked" && tag === "input" && (type === "checkbox" || type === "radio")) {
								states.push(`checked=${element.checked}`);
							}
						}
						if (element.readOnly || element.getAttribute("aria-readonly") === "true") states.push("readonly");
						if (element.required || element.getAttribute("aria-required") === "true") states.push("required");
						if (element.multiple || element.getAttribute("aria-multiselectable") === "true")
							states.push("multiselectable");
						if (tag === "textarea" || element.getAttribute("aria-multiline") === "true") states.push("multiline");
						if (element.matches(":focus")) states.push("focused");
						return {
							role,
							name: name || undefined,
							value:
								type !== "password" &&
								["textbox", "searchbox", "combobox", "spinbutton", "slider"].includes(role)
									? element.isContentEditable
										? element.innerText
										: element.value
									: undefined,
							description:
								idref("aria-describedby") || normalize(element.getAttribute("aria-description")) || undefined,
							keyshortcuts: element.getAttribute("aria-keyshortcuts") || undefined,
							states,
						};
					}),
				);
				if (!entry) continue;
				options.seenBackendNodeIds.add(backendNodeId);
				candidates.push({ handle, backendNodeId, entry });
				retained.add(handle);
			} catch (error) {
				// DOM churn can invalidate a single candidate; cancellation still aborts the observation.
				throwIfAborted(options.signal);
				const connected = await untilAborted(options.signal, () =>
					handle.evaluate(element => element.isConnected),
				).catch(() => false);
				throwIfAborted(options.signal);
				if (connected) throw error;
			}
		}
		return candidates;
	} catch (error) {
		retained.clear();
		throw error;
	} finally {
		await Promise.all(
			handles.filter(handle => !retained.has(handle)).map(handle => handle.dispose().catch(() => undefined)),
		);
	}
}
