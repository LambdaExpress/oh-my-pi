import { expect, it } from "bun:test";
import { startLocalRelay } from "../../../collab-web/scripts/local-relay";
import { generateRoomKey, importRoomKey, open } from "../../src/collab/crypto";
import { COLLAB_PROTO, unpackEnvelope } from "../../src/collab/protocol";
import { CollabSocket } from "../../src/collab/relay-client";

it("serves a joining guest, stops serving it on departure, and serves the next one", async () => {
	const relay = startLocalRelay();
	const key = await importRoomKey(generateRoomKey());
	const wsUrl = `${relay.url}/r/servinglifecycle`;
	const host = new CollabSocket({ wsUrl, role: "host", key });
	const ready = Promise.withResolvers<void>();
	const peers: number[] = [];
	const greeted: Promise<void>[] = [];
	host.onOpen = ready.resolve;
	host.onFrame = (frame, peer) => {
		if (frame.t !== "hello") return;
		peers.push(peer);
		host.send({ t: "error", message: `served ${peer}` }, peer);
	};

	function joinGuest(name: string): CollabSocket {
		const guest = new CollabSocket({ wsUrl, role: "guest", key });
		const seen = Promise.withResolvers<void>();
		guest.onOpen = () => guest.send({ t: "hello", proto: COLLAB_PROTO, name });
		guest.onFrame = frame => {
			if (frame.t === "error") seen.resolve();
		};
		greeted.push(seen.promise);
		guest.connect();
		return guest;
	}

	const settle = async (predicate: () => boolean, message: string): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error(message);
			await Bun.sleep(5);
		}
	};

	let first: CollabSocket | undefined;
	let second: CollabSocket | undefined;
	try {
		host.connect();
		await ready.promise;

		first = joinGuest("first");
		await greeted[0];
		const firstPeer = peers[0]!;
		// The happy path must not depend on any admission signal: a guest that has
		// only said hello is served, and its targeted frame arrived above.
		expect(firstPeer).toBeGreaterThan(0);
		expect(host.isServing(firstPeer)).toBe(true);

		first.close();
		await settle(() => !host.isServing(firstPeer), "host kept serving a departed peer");

		second = joinGuest("second");
		await greeted[1];
		const secondPeer = peers[1]!;
		expect(secondPeer).not.toBe(firstPeer);
		expect(host.isServing(secondPeer)).toBe(true);
		expect(host.isServing(firstPeer)).toBe(false);
	} finally {
		second?.close();
		first?.close();
		host.close();
		relay.stop();
	}
}, 10000);

it("completes a native host close after its final frame without a guest application acknowledgement", async () => {
	const relay = startLocalRelay();
	const key = await importRoomKey(generateRoomKey());
	const wsUrl = `${relay.url}/r/servinglifecycle`;
	const host = new CollabSocket({ wsUrl, role: "host", key });
	let guest: WebSocket | undefined;
	const ready = Promise.withResolvers<void>();
	host.onOpen = ready.resolve;
	try {
		host.connect();
		await ready.promise;
		const opened = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<CloseEvent>();
		const received: Array<string | ArrayBuffer> = [];
		guest = new WebSocket(`${wsUrl}?role=guest`);
		guest.binaryType = "arraybuffer";
		guest.onopen = () => opened.resolve();
		guest.onmessage = event => received.push(event.data as string | ArrayBuffer);
		guest.onclose = event => closed.resolve(event);
		await opened.promise;
		const goodbye = { t: "bye", reason: "native close completion" } as const;
		host.send(goodbye);
		await host.flush();
		const [, close] = await Promise.all([host.closeAndWait(), closed.promise]);
		expect(received).toHaveLength(2);
		const first = received[0]!;
		if (typeof first === "string") throw new Error("Expected the final binary envelope before the closure");
		const envelope = unpackEnvelope(new Uint8Array(first));
		if (!envelope) throw new Error("Expected a valid final host envelope");
		expect(await open(key, envelope.payload)).toEqual(goodbye);
		expect(JSON.parse(received[1] as string)).toEqual({ t: "room-closed" });
		expect(close.code).toBe(4001);
	} finally {
		guest?.close();
		try {
			await host.closeAndWait();
		} finally {
			relay.stop();
		}
	}
}, 10000);

it("completes a CONNECTING cancellation without an open or duplicate close notification", async () => {
	const relay = startLocalRelay();
	const key = await importRoomKey(generateRoomKey());
	const host = new CollabSocket({ wsUrl: `${relay.url}/r/servinglifecycle`, role: "host", key });
	const events: string[] = [];
	host.onOpen = () => events.push("open");
	host.onClose = (_reason, willReconnect) => events.push(willReconnect ? "reconnect" : "close");
	try {
		host.connect();
		await host.closeAndWait();
		expect(events).toEqual(["close"]);
		await host.closeAndWait();
		expect(events).toEqual(["close"]);
	} finally {
		try {
			await host.closeAndWait();
		} finally {
			relay.stop();
		}
	}
}, 10000);
