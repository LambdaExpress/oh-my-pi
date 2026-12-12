import { afterEach, expect, it, vi } from "bun:test";
import { decideTranscriptPoll } from "../src/lib/transcript-poll";
import { CollabSocket } from "../src/lib/socket";
import { guestClient, userEntry } from "./helpers/Ucollabweb1";

const ERROR = "transcript entry exceeds transcript fetch cap";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("discards replies to expired transcript requests and surfaces a subsequent terminal error", async () => {
	vi.useFakeTimers();
	const client = guestClient();
	const first = client.fetchTranscript("agent-1", 128);
	vi.advanceTimersByTime(10_000);
	expect(await first).toBeNull();
	const second = client.fetchTranscript("agent-1", 128);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text: "late", newSize: 132 });
	client.applyFrameForTest({ t: "transcript", reqId: 2, text: "", newSize: 128, error: ERROR });
	const terminal = await second;
	expect(terminal).toEqual({ kind: "error", message: ERROR });
	expect(decideTranscriptPoll(terminal, "partial-line", 128)).toEqual({ action: "stop", message: ERROR });
});

it("returns null if the host ends the session mid-fetch, so polling can retry from the same cursor", async () => {
	const client = guestClient();
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "bye", reason: "host left" });
	const transient = await pending;
	expect(transient).toBeNull();
	expect(decideTranscriptPoll(transient, "partial-line", 0)).toEqual({ action: "retry" });
});

it("returns rows and advances the cursor, ignoring headers and carrying split JSONL rows", async () => {
	const client = guestClient();
	const first = userEntry("m1", "hi");
	const second = userEntry("m2", "again");
	const split = JSON.stringify(second);
	const carry = split.slice(0, 12);
	const text = `{"type":"session","id":"s1"}\n${JSON.stringify(first)}\n${carry}`;
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text, newSize: text.length });
	const rows = await pending;
	expect(rows).toEqual({ kind: "rows", text, newSize: text.length });
	const firstPoll = decideTranscriptPoll(rows, "", 0);
	expect(firstPoll).toEqual({ action: "advance", newSize: text.length, carry, fresh: [first] });
	if (firstPoll.action !== "advance") throw new Error("expected cursor to advance");
	const nextText = `${split.slice(carry.length)}\n`;
	const newSize = firstPoll.newSize + nextText.length;
	expect(decideTranscriptPoll({ kind: "rows", text: nextText, newSize }, firstPoll.carry, firstPoll.newSize)).toEqual({
		action: "advance",
		newSize,
		carry: "",
		fresh: [second],
	});
});

it("sends and preserves file identity with a record-boundary continuation", async () => {
	const sent: Parameters<CollabSocket["send"]>[0][] = [];
	vi.spyOn(CollabSocket.prototype, "send").mockImplementation(frame => sent.push(frame));
	const client = guestClient();
	const file = { dev: "1", ino: "2", birthtimeNs: "3" };
	const pending = client.fetchTranscript("child", 128, { atRecordStart: true, file });
	expect(sent).toEqual([
		{ t: "fetch-transcript", reqId: 1, agentId: "child", fromByte: 128, atRecordStart: true, file },
	]);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text: "", newSize: 128, file });
	const reply = await pending;
	expect(reply).toEqual({ kind: "rows", text: "", newSize: 128, file });
	expect(decideTranscriptPoll(reply, "", 128)).toEqual({
		action: "advance",
		newSize: 128,
		carry: "",
		fresh: [],
		file,
	});
});

it("discards partial rows when the host reports a rewritten or truncated file", () => {
	expect(decideTranscriptPoll({ kind: "rows", text: "", newSize: 0 }, "old-partial", 128)).toEqual({
		action: "reset",
	});
	expect(decideTranscriptPoll({ kind: "rows", text: "", newSize: 64 }, "old-partial", 128)).toEqual({
		action: "reset",
	});
	expect(decideTranscriptPoll({ kind: "error", message: ERROR }, "old-partial", 128)).toEqual({
		action: "stop",
		message: ERROR,
	});
});
