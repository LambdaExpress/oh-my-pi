/**
 * End-to-end contract: a host started with both link variants marks view-link
 * guests read-only in `welcome` and refuses their mutating frames, while
 * full-link guests keep prompt/abort/agent-cmd capability and receive host UI
 * requests. Each case drives a real session over the in-memory relay.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { createHeadlessCollabContext } from "@oh-my-pi/pi-coding-agent/collab/host-context";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { defer, joinRawGuest, joinWelcomed, RELAY_URL, runDeferred } from "../helpers/tcodingagen21";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "../helpers/t-agent-session-7";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const prompts: { from?: string }[] = [];
const counts = { aborts: 0, resumes: 0 };
let prompted = Promise.withResolvers<{ from?: string }>();
let host: CollabHost;
let scopeId: string;

beforeAll(async () => {
	installInMemoryRelay();
});

beforeEach(async () => {
	const dir = harnessDir();
	onDispose(() => {
		closeModelCache(dir.join("models.db"));
		AgentStorage.close(dir.join("agent.db"));
	});
	const { session } = createTestSession({ mock: { handler: { content: ["Done"] } } });
	scopeId = session.getAgentScopeId();
	const prompt = session.promptCustomMessage.bind(session);
	vi.spyOn(session, "promptCustomMessage").mockImplementation(async (...args) => {
		const details = args[0].details;
		const from =
			details && typeof details === "object" && "from" in details && typeof details.from === "string"
				? details.from
				: undefined;
		prompts.push({ from });
		prompted.resolve({ from });
		return prompt(...args);
	});
	const abort = session.abort.bind(session);
	vi.spyOn(session, "abort").mockImplementation(async (...args) => {
		counts.aborts++;
		await abort(...args);
	});
	const resume = session.resume.bind(session);
	vi.spyOn(session, "resume").mockImplementation(async () => {
		counts.resumes++;
		await resume();
	});
	host = new CollabHost(createHeadlessCollabContext(session));
	await host.start(RELAY_URL);
});

afterEach(async () => {
	await runDeferred();
	await host.stop("test done");
	vi.restoreAllMocks();
	await disposeTestSessions();
	prompts.length = 0;
	counts.aborts = 0;
	counts.resumes = 0;
	prompted = Promise.withResolvers();
});

afterAll(async () => {
	uninstallInMemoryRelay();
});

describe("collab read-only links", () => {
	it.each([
		["a view link", undefined],
		["a forged write token", Buffer.alloc(16, 0xab).toString("base64url")],
	])("welcomes %s guest read-only and refuses its mutating frames", async (_, forged) => {
		expect(host.viewLink).not.toBe(host.link);
		const guest = await joinRawGuest(host.viewLink, { name: "viewer", writeToken: forged });
		expect((await guest.expect("welcome")).readOnly).toBe(true);

		guest.send({ t: "prompt", text: "do something" });
		expect((await guest.expect("error")).message).toContain("read-only");
		for (const frame of [
			{ t: "abort" },
			{ t: "resume" },
			{ t: "deliver-queue" },
			{ t: "agent-cmd", cmd: "kill", agentId: "nope" },
		] as const) {
			guest.send(frame);
			await guest.expect("error");
		}
		expect(prompts).toHaveLength(0);
		expect(counts).toEqual({ aborts: 0, resumes: 0 });
		expect(host.participants.find(p => p.name === "viewer")?.readOnly).toBe(true);
	});

	it("keeps full write capability for guests holding the write token", async () => {
		const guest = await joinRawGuest(host.link, { name: "writer" });
		expect((await guest.expect("welcome")).readOnly).toBeUndefined();
		guest.send({ t: "prompt", text: "real prompt" });
		expect(await prompted.promise).toEqual({ from: "writer" });
		expect(prompts).toHaveLength(1);
		expect(host.participants.find(p => p.name === "writer")?.readOnly).toBeUndefined();
	});

	it("keeps a remotely killed subagent tombstoned", async () => {
		const guest = await joinWelcomed(host.link, { name: "writer-kill" });
		const id = "Remote-Killed-Sub";
		const registry = AgentRegistry.global();
		const dir = await TempDir.create("pi-collab-killed-");
		defer(() => dir.remove());
		const { session } = createTestSession({ config: { agentId: id, agentKind: "sub", agentScopeId: scopeId } });
		const disposed = Promise.withResolvers<void>();
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args) => {
			await dispose(...args);
			disposed.resolve();
		});
		const ref = registry.register({
			id,
			displayName: "remote kill",
			kind: "sub",
			// Same tree as the harness session: the scope gate in host.ts
			// rejects agent-cmd for refs registered under another scope.
			scopeId,
			session,
			sessionFile: dir.join("Remote-Killed-Sub.jsonl"),
			status: "running",
		});
		defer(() => registry.unregister(id, ref));
		const killed = Promise.withResolvers<void>();
		defer(
			registry.onChange(event => {
				if (event.ref === ref && event.type === "status_changed" && event.ref.status === "aborted")
					killed.resolve();
			}),
		);
		guest.send({ t: "agent-cmd", cmd: "kill", agentId: id });
		await killed.promise;
		await disposed.promise;
		expect(session.isDisposed).toBe(true);
		expect(registry.get(id)).toMatchObject({ status: "aborted", session: null });
	});

	it.each(["advisor", "sub", "foreign-sub"] as const)(
		"gates %s transcripts requested by a view-link guest",
		async kind => {
			await using dir = TempDir.createSync("pi-collab-transcript-");
			const id = `transcript-${kind}-${crypto.randomUUID()}`;
			const text = `${JSON.stringify({ type: "message", content: id })}\n`;
			const file = dir.join("session.jsonl");
			await Bun.write(file, text);
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id,
				displayName: id,
				kind: kind === "advisor" ? "advisor" : "sub",
				scopeId: kind === "foreign-sub" ? "another-session" : scopeId,
				session: null,
				sessionFile: file,
			});
			try {
				const guest = await joinWelcomed(host.viewLink, { name: `reader-${kind}` });
				guest.send({ t: "fetch-transcript", reqId: 1, agentId: id, fromByte: 0 });
				const reply = await guest.expect("transcript");
				if (kind === "sub") {
					expect(reply).toEqual({
						t: "transcript",
						reqId: 1,
						text,
						newSize: Buffer.byteLength(text),
						file: expect.any(Object),
					});
					expect(reply.error).toBeUndefined();
				} else {
					expect(reply).toMatchObject({ reqId: 1, text: "", newSize: 0 });
					expect(reply.error).toBeDefined();
					guest.send({ t: "fetch-transcript", reqId: 2, agentId: `missing-${id}`, fromByte: 0 });
					expect(await guest.expect("transcript")).toEqual({ ...reply, reqId: 2 });
				}
			} finally {
				registry.unregister(id, ref);
			}
		},
	);

	it("routes host UI to writers and acknowledges a late or duplicate response only to its sender", async () => {
		const answerer = await joinWelcomed(host.link, { name: "writer-answer" });
		const pending = host.requestGuestUi({ kind: "select", title: "Settle once?", options: ["Yes"] });
		if (!pending) throw new Error("expected writable guest UI request");
		const { request } = await answerer.expect("ui-request");
		expect(request).toMatchObject({ kind: "select", title: "Settle once?", options: ["Yes"] });
		const { reqId } = request;
		answerer.send({ t: "ui-response", reqId, value: "Yes" });
		expect(await pending).toEqual({ kind: "answered", value: "Yes" });
		expect(await answerer.next()).toEqual({ t: "ui-request-end", reqId });

		// A writer reconnecting after settlement never saw the end frame and resends its answer.
		const late = await joinWelcomed(host.link, { name: "writer-late" });
		late.send({ t: "ui-response", reqId, value: "Yes" });
		late.barrier();
		expect(await late.next()).toEqual({ t: "ui-request-end", reqId });
		await late.expect("error");
		answerer.barrier();
		await answerer.expect("error");
	});

	it("retains host UI through a writer disconnect and replays it only to writable guests", async () => {
		const abort = new AbortController();
		defer(() => abort.abort());
		const pending = host.requestGuestUi(
			{ kind: "select", title: "Retained before join?", options: ["Yes"] },
			abort.signal,
		);
		if (!pending) throw new Error("expected retained UI request");

		const viewer = await joinRawGuest(host.viewLink, { name: "retained-viewer" });
		expect((await viewer.expect("welcome")).readOnly).toBe(true);
		// The reply orders after every frame emitted during hello: a leaked ask would precede it.
		viewer.send({ t: "prompt", text: "read-only barrier" });
		await viewer.expect("error");

		const writer = await joinWelcomed(host.link, { name: "retained-writer-first" });
		writer.barrier();
		const request = await writer.expect("ui-request");
		expect(request.request).toMatchObject({ title: "Retained before join?", options: ["Yes"] });
		await writer.expect("error");
		writer.close();

		const replacement = await joinWelcomed(host.link, { name: "retained-writer-replacement" });
		replacement.barrier();
		expect(await replacement.next()).toEqual(request);
		await replacement.expect("error");
		replacement.send({ t: "ui-response", reqId: request.request.reqId, value: "Yes" });
		expect(await pending).toEqual({ kind: "answered", value: "Yes" });
		expect(await replacement.next()).toEqual({ t: "ui-request-end", reqId: request.request.reqId });
	});

	it("rejects a pre-aborted request without consuming a request ID", async () => {
		const aborts = [new AbortController(), new AbortController()];
		const preAborted = new AbortController();
		preAborted.abort();
		const first = host.requestGuestUi({ kind: "editor", title: "First" }, aborts[0]!.signal);
		expect(host.requestGuestUi({ kind: "editor", title: "Rejected" }, preAborted.signal)).toBeNull();
		const second = host.requestGuestUi({ kind: "editor", title: "Second" }, aborts[1]!.signal);
		defer(() => {
			for (const abort of aborts) abort.abort();
			return Promise.all([first, second]);
		});

		const writer = await joinWelcomed(host.link, { name: "pre-abort-writer" });
		writer.barrier();
		const firstFrame = await writer.expect("ui-request");
		const secondFrame = await writer.expect("ui-request");
		expect(secondFrame.request.reqId).toBe(firstFrame.request.reqId + 1);
	});

	it("caps retained host UI at 64 and reuses an aborted slot without consuming an ID", async () => {
		const aborts = Array.from({ length: 65 }, () => new AbortController());
		const pending = aborts.slice(0, 64).map((abort, index) => {
			const request = host.requestGuestUi({ kind: "editor", title: `Pending ${index}` }, abort.signal);
			if (!request) throw new Error(`request ${index} was rejected before the cap`);
			return request;
		});
		defer(() => {
			for (const abort of aborts) abort.abort();
			return Promise.all(pending);
		});
		expect(host.requestGuestUi({ kind: "editor", title: "Overflow" })).toBeNull();
		aborts[0]!.abort();
		expect(await pending[0]).toEqual({ kind: "unavailable" });
		const replacement = host.requestGuestUi({ kind: "editor", title: "Replacement" }, aborts[64]!.signal);
		if (!replacement) throw new Error("expected replacement after releasing one request");
		pending.push(replacement);

		const writer = await joinWelcomed(host.link, { name: "cap-writer" });
		writer.barrier();
		const ids: number[] = [];
		for (let index = 0; index < 64; index++) ids.push((await writer.expect("ui-request")).request.reqId);
		expect(ids).toEqual(Array.from({ length: 64 }, (_, index) => ids[0]! + index));
		await writer.expect("error");
	});
});
