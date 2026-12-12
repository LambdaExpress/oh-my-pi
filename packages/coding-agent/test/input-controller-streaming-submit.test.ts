import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { useSessionHarness } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

const image = pngImage("aW1hZ2U=");

/** A streaming session with an image-only draft; the composer stages the chip, which expands to `[Image #1]`. */
async function submit(text: string, hasInterruptibleInput: boolean, reject = false) {
	const t = createInputContext({ session: { isStreaming: true, isRunActive: true, hasInterruptibleInput } });
	t.session.prompt.mockResolvedValue(true);
	t.editor.pendingImages.push(image);
	t.editor.pendingImageLinks.push("local://draft.png");
	if (reject) t.session.prompt.mockRejectedValueOnce(new Error("queue rejected"));
	new InputController(t.ctx).setupEditorSubmitHandler();
	await submitDraft(t.editor, text);
	return t;
}

describe("InputController submit while streaming", () => {
	it("queues the first message of a run without cutting the turn", async () => {
		const t = createInputContext({ session: { isStreaming: true, isRunActive: true, hasInterruptibleInput: false } });
		t.session.prompt.mockResolvedValue(true);
		new InputController(t.ctx).setupEditorSubmitHandler();
		await submitDraft(t.editor, "steer this run");
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).toHaveBeenCalledWith("steer this run", {
			richText: ["steer this run"],
			streamingBehavior: "steer",
			images: undefined,
		});
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.ctx.locallySubmittedUserSignatures.has("steer this run\u00000")).toBe(true);
		expect(t.editor.text()).toBe("");
	});

	it("releases queued messages when Enter submits more text on top of them", async () => {
		const t = createInputContext({ session: { isStreaming: true, isRunActive: true, hasInterruptibleInput: true } });
		t.session.prompt.mockResolvedValue(true);
		new InputController(t.ctx).setupEditorSubmitHandler();
		await submitDraft(t.editor, "second request");
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).toHaveBeenCalledWith("second request", {
			richText: ["second request"],
			streamingBehavior: "steer",
			images: undefined,
		});
		expect(t.session.abort).toHaveBeenCalledWith({
			reason: USER_INTERRUPT_LABEL,
			deliverQueuedMessages: true,
			detachTools: true,
		});
		expect(t.ctx.locallySubmittedUserSignatures.has("second request\u00000")).toBe(true);
		expect(t.editor.text()).toBe("");
	});

	it.each([
		{
			label: "an active stream with admitted input",
			isStreaming: true,
			isRunActive: true,
			hasInterruptibleInput: true,
			isRetrying: false,
			interrupts: true,
		},
		{
			label: "retry backoff with admitted input",
			isStreaming: false,
			isRunActive: true,
			hasInterruptibleInput: true,
			isRetrying: true,
			interrupts: true,
		},
		{
			label: "a vision-backed steer still preparing",
			isStreaming: true,
			isRunActive: true,
			hasInterruptibleInput: false,
			isRetrying: false,
			interrupts: false,
		},
		{
			label: "an idle queue",
			isStreaming: false,
			isRunActive: false,
			hasInterruptibleInput: false,
			isRetrying: false,
			interrupts: false,
		},
	])("empty Enter handles $label without dropping queued input", async ({ label: _label, interrupts, ...session }) => {
		const t = createInputContext({ session: { ...session, queuedMessageCount: 1 } });
		new InputController(t.ctx).setupEditorSubmitHandler();
		await submitDraft(t.editor, "");
		if (interrupts) {
			expect(t.session.abort).toHaveBeenCalledWith({
				reason: USER_INTERRUPT_LABEL,
				deliverQueuedMessages: true,
				detachTools: true,
			});
			expect(t.ctx.updatePendingMessagesDisplay).toHaveBeenCalled();
		} else {
			expect(t.session.abort).not.toHaveBeenCalled();
		}
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.session.clearQueue).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"queues the image-only steer and releases admitted input (interruptible: %p)",
		async interruptible => {
			const t = await submit("[Image #1]", interruptible);
			if (interruptible)
				expect(t.session.abort).toHaveBeenCalledWith({
					reason: USER_INTERRUPT_LABEL,
					deliverQueuedMessages: true,
					detachTools: true,
				});
			else expect(t.session.abort).not.toHaveBeenCalled();
			expect(t.session.prompt).toHaveBeenCalledWith("[Image #1]", {
				streamingBehavior: "steer",
				images: [image],
				richText: [{ type: "image", n: 1, link: "local://draft.png" }],
			});
			expect(t.editor.pendingImages).toEqual([]);
			expect(t.editor.pendingImageLinks).toEqual([]);
			expect(t.ctx.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		},
	);

	it.each([false, true])(
		"restores an image-only steer without aborting when streaming dispatch rejects (interruptible: %p)",
		async interruptible => {
			const t = await submit("[Image #1]", interruptible, true);
			expect(t.session.abort).not.toHaveBeenCalled();
			expect(t.ctx.showError).toHaveBeenCalledWith("queue rejected");
			expect(t.editor.expandedText()).toBe(`<IMG id="1" path="local://draft.png"/>`);
			expect(t.editor.pendingImages).toEqual([image]);
			expect(t.editor.pendingImageLinks).toEqual(["local://draft.png"]);
		},
	);

	it("drops a pending image whose marker was deleted and aborts as an empty submit", async () => {
		const t = await submit("", true);
		expect(t.session.prompt).not.toHaveBeenCalled();
		// An empty Enter interrupts the streaming turn to deliver the queued input.
		expect(t.session.abort).toHaveBeenCalledWith(expect.objectContaining({ deliverQueuedMessages: true }));
		expect(t.editor.pendingImages).toEqual([]);
	});
});

describe("image-only Enter delivers real admitted input", () => {
	const harness = useSessionHarness();

	it("sends the earlier steer and image exactly once in the actual continuation request", async () => {
		const started = Promise.withResolvers<void>();
		const { session, sessionManager, settings, mock } = harness.create({
			mock: {
				responses: [
					() => {
						started.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
					{ content: ["Image instructions completed"] },
				],
			},
		});
		session.setSteeringMode("all", false);
		settings.set("images.noAutoResize", true);
		const running = session.prompt("start this work");
		try {
			await started.promise;
			await session.steer("preserve the earlier admitted instruction");
			expect(session.hasInterruptibleInput).toBe(true);
			const ctx = createInteractiveModeContext({ session, sessionManager, settings });
			const attached = pngImage(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
			);
			ctx.composer.pendingImages.push(attached);
			ctx.composer.pendingImageLinks.push("local://queued-image.png");
			new InputController(ctx).setupEditorSubmitHandler();
			const abort = vi.spyOn(session, "abort");
			await submitDraft(ctx.composer, "[Image #1]");
			await running;
			await session.waitForIdle();

			expect(abort).toHaveBeenCalledWith({
				reason: USER_INTERRUPT_LABEL,
				deliverQueuedMessages: true,
				detachTools: true,
			});
			expect(mock.calls).toHaveLength(2);
			const continuation = mock.calls[1]!.context.messages;
			expect(JSON.stringify(continuation)).toContain("preserve the earlier admitted instruction");
			const imageBlocks = continuation
				.flatMap(message => (typeof message.content === "string" ? [] : message.content))
				.filter(block => block.type === "image");
			expect(imageBlocks).toHaveLength(1);
			expect(imageBlocks[0]).toMatchObject({ data: attached.data, mimeType: attached.mimeType });
			expect(
				JSON.stringify(sessionManager.getBranch()).match(/preserve the earlier admitted instruction/g),
			).toHaveLength(1);
			expect(ctx.composer.pendingImages).toEqual([]);
		} finally {
			await session.abort();
			await running.catch(() => {});
		}
	});
});
