import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { InferConnection } from "@oh-my-pi/pi-coding-agent/daemon/modules/infer";
import { GLOBAL_SCOPE } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { MnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { waitFor } from "./fixtures/daemon-harness";
import { EmbeddingDaemonFixture } from "./helpers/t-agent-session-memory";

const MODEL = "fast-bge-base-en-v1.5";
const PEER = "fast-bge-small-en-v1.5";
const clients: MnemopiEmbedClient[] = [];
let fixture: EmbeddingDaemonFixture;
beforeEach(async () => {
	fixture = await EmbeddingDaemonFixture.create();
	fixture.configure(MODEL);
	fixture.configure(PEER);
});
afterEach(async () => {
	try {
		for (const client of clients.splice(0)) await client.terminate();
	} finally {
		vi.restoreAllMocks();
		await fixture.dispose();
	}
});
const client = () => {
	const created = new MnemopiEmbedClient();
	clients.push(created);
	return created;
};
const observed = (pending: Promise<number[][]>) =>
	pending.catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));

describe("Mnemopi daemon embedding lifecycle", () => {
	it("isolates a timed-out model connection from a peer model's in-flight embedding", async () => {
		fixture.configure(MODEL, { holdInit: true });
		const embeddings = client();
		const peerText = "hold:peer recall";
		const peer = observed(embeddings.embed(PEER, fixture.cacheDir, [peerText], undefined));
		await fixture.waitForRequest(PEER, "embed", peerText);
		let fire: (() => void) | undefined;
		const timeout = 60_000;
		const realSetTimeout = globalThis.setTimeout;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: (...args: unknown[]) => void,
			ms?: number,
			...args: unknown[]
		) => {
			if (ms === timeout) fire = () => fn(...args);
			return realSetTimeout(fn, ms, ...args);
		}) as typeof setTimeout);
		try {
			const loading = embeddings.load(MODEL, fixture.cacheDir, timeout);
			await fixture.waitForRequest(MODEL, "init");
			if (!fire) throw new Error("The model load did not arm its timeout");
			fire();
			expect(await loading).toContain(`within ${timeout}ms`);
			await fixture.release(PEER, peerText);
			expect(await peer).toEqual([[peerText.length, 1]]);
		} finally {
			timer.mockRestore();
		}
	}, 60_000);

	it("keeps a replacement usable while an old close drains and its queued close callback arrives", async () => {
		const embeddings = client();
		expect(await embeddings.embed(MODEL, fixture.cacheDir, ["first recall"], undefined)).toEqual([[12, 1]]);
		type Connection = InferConnection<{ id: string }, { type: string; id?: string }>;
		let old: Connection | undefined;
		const reached = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const realClose = InferConnection.prototype.close;
		const close = vi.spyOn(InferConnection.prototype, "close").mockImplementation(function (this: Connection) {
			if (!old) {
				old = this;
				reached.resolve();
			}
			return this === old ? finish.promise : realClose.call(this);
		});
		try {
			const closing = embeddings.terminate();
			await reached.promise;
			const text = "hold:replacement recall";
			const replacement = observed(embeddings.embed(MODEL, fixture.cacheDir, [text], undefined));
			await fixture.waitForRequest(MODEL, "embed", text);
			fixture.tunnels(MODEL)[0]!.close();
			await fixture.waitForClose(MODEL, 1);
			finish.resolve();
			await closing;
			await realClose.call(old!);
			await fixture.release(MODEL, text);
			expect(await replacement).toEqual([[text.length, 1]]);
		} finally {
			finish.resolve();
			close.mockRestore();
			if (old) await realClose.call(old);
		}
	}, 60_000);

	it("rejects an in-flight embed when its worker dies and self-initializes a fresh worker on the next embed", async () => {
		const embeddings = client();
		const text = "hold:worker crash";
		const pending = observed(embeddings.embed(MODEL, fixture.cacheDir, [text], undefined));
		const before = await fixture.waitForRequest(MODEL, "embed", text);
		if (before.pid === undefined) throw new Error("The fixture worker did not report its process id");
		process.kill(before.pid, "SIGKILL");
		const failed = await pending;
		expect(failed).toBeInstanceOf(Error);
		if (failed instanceof Error) expect(failed.message).toContain("exited");

		expect(await embeddings.embed(MODEL, fixture.cacheDir, ["after crash"], 2)).toEqual([[11, 2]]);
		const after = await fixture.waitForRequest(MODEL, "embed", "after crash");
		expect(after.pid).not.toBe(before.pid);
		expect(after.request).toMatchObject({ model: MODEL, cacheDir: fixture.cacheDir, texts: ["after crash"] });
	}, 60_000);

	it("closes clients independently, carries model and cache on each embed, idles and reopens lazily", async () => {
		fixture.configure(MODEL, { idleMs: 200 });
		const primary = client();
		const peer = client();
		const a = "hold:primary recall";
		const b = "hold:peer recall";
		const first = observed(primary.embed(MODEL, fixture.cacheDir, [a], undefined));
		const second = observed(peer.embed(MODEL, fixture.cacheDir, [b], undefined));
		const request = await fixture.waitForRequest(MODEL, "embed", b);
		const unit = await fixture.unit(MODEL);
		expect(request.request).toMatchObject({ model: MODEL, cacheDir: fixture.cacheDir, texts: [b] });
		expect(unit?.scope).toEqual(GLOBAL_SCOPE);

		await primary.terminate();
		expect(await first).toBeInstanceOf(Error);
		expect((await fixture.unit(MODEL))?.id).toBe(unit?.id);
		await fixture.release(MODEL, b);
		expect(await second).toEqual([[b.length, 1]]);
		await waitFor(async () => !(await fixture.unit(MODEL)), "unleased embedding unit to idle-stop");
		expect(await primary.embed(MODEL, fixture.cacheDir, ["reopened"], 2)).toEqual([[8, 2]]);
		expect((await fixture.unit(MODEL))?.id).not.toBe(unit?.id);
	}, 60_000);
});
