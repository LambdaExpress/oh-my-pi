import type { CollabUiRequestDraft } from "@oh-my-pi/pi-wire";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "../extensibility/extensions/types";
import type { AgentSession } from "../session/agent-session";
import { approvalAnswerForChoice, approvalChoiceLabels } from "../tools/approval";
import type { CollabHost } from "./host";

/** Real guest dialogs layered over the host's existing non-terminal UI capabilities. */
export function createCollabToolUIContext(
	base: ExtensionUIContext,
	host: CollabHost,
	session: AgentSession,
): ExtensionUIContext {
	const request = async (
		draft: CollabUiRequestDraft,
		options?: ExtensionUIDialogOptions,
	): Promise<string | undefined> => {
		if (options?.signal?.aborted) throw new DOMException("Collab dialog aborted", "AbortError");
		const timeout = options?.timeout;
		const timeoutController = timeout === undefined ? undefined : new AbortController();
		const signal = timeoutController
			? options?.signal
				? AbortSignal.any([options.signal, timeoutController.signal])
				: timeoutController.signal
			: options?.signal;
		let timedOut = false;
		let timer: Timer | undefined;
		const armTimeout = (): void => {
			if (timeout === undefined) return;
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				try {
					options?.onTimeout?.();
				} finally {
					timeoutController?.abort();
				}
			}, timeout);
		};
		const resets = options?.timeoutResetOnInput === true && !(draft.kind === "select" && draft.approval);
		armTimeout();
		try {
			const pending = host.requestGuestUi(draft, signal, {
				retainOnReconnect: true,
				ask: draft.kind !== "select" || !draft.approval,
				onActivity: resets
					? () => {
							armTimeout();
							options?.onTimeoutReset?.();
						}
					: undefined,
			});
			if (!pending) throw new Error("Collab UI is unavailable for this session");
			const result = await pending;
			if (result.kind === "answered") return result.value;
			if (timedOut) return undefined;
			if (signal?.aborted) throw new DOMException("Collab dialog aborted", "AbortError");
			throw new Error("Collab UI disconnected before a guest answered");
		} finally {
			clearTimeout(timer);
		}
	};

	const methods = {
		// HTML ask uses its existing parsed field-by-field implementation on this surface.
		formDialog: undefined,
		declinableFormDialog: undefined,
		askDialog: undefined,
		supportsEditor: false,
		timeoutStartsOnPresentation: false,
		select: (title, options, dialogOptions) =>
			request(
				{
					kind: "select",
					title,
					options,
					initialIndex: dialogOptions?.initialIndex,
					selectionMarker: dialogOptions?.selectionMarker,
					checkedIndices: dialogOptions?.checkedIndices ? [...dialogOptions.checkedIndices] : undefined,
					markableCount: dialogOptions?.markableCount,
					helpText: dialogOptions?.helpText,
				},
				dialogOptions,
			),
		input: (title, placeholder, dialogOptions) => {
			if (dialogOptions?.secret) throw new Error("Collab input does not support secret masking");
			return request({ kind: "editor", title: placeholder ? `${title}\n${placeholder}` : title }, dialogOptions);
		},
		editor: (title, prefill, dialogOptions) => request({ kind: "editor", title, prefill }, dialogOptions),
		confirm: async (title, message, dialogOptions) =>
			(await request(
				{ kind: "select", title: `${title}\n\n${message}`, options: ["Yes", "No"], approval: true },
				dialogOptions,
			)) === "Yes",
		approve: async (prompt, dialogOptions) =>
			approvalAnswerForChoice(
				prompt,
				await request(
					{ kind: "select", title: prompt.full, options: approvalChoiceLabels(prompt), approval: true },
					dialogOptions,
				),
			),
		notify: (message, level = "info") => session.emitNotice(level, message, "collab"),
		custom: async () => {
			throw new Error("Custom terminal UI is not supported by collaboration");
		},
	} satisfies Pick<
		ExtensionUIContext,
		| "select"
		| "input"
		| "editor"
		| "confirm"
		| "approve"
		| "notify"
		| "custom"
		| "formDialog"
		| "declinableFormDialog"
		| "askDialog"
		| "supportsEditor"
		| "timeoutStartsOnPresentation"
	>;
	const delegatedMethods = new Map<PropertyKey, unknown>();
	return new Proxy(base, {
		get(target, property) {
			if (Object.hasOwn(methods, property)) return Reflect.get(methods, property, methods);
			const cached = delegatedMethods.get(property);
			if (cached) return cached;
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const delegated: unknown = value.bind(target);
			delegatedMethods.set(property, delegated);
			return delegated;
		},
	});
}
