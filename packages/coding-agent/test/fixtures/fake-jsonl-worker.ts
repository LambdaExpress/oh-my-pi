/**
 * Fake infer worker for `test/daemon/infer-module.test.ts`: speaks the
 * LF-delimited JSON stdio protocol the daemon `infer` module routes.
 *
 * - `ping` -> `pong`
 * - `echo { text, delayMs? }` -> `text { text }` after `delayMs`
 * - `steps { count }` -> `count` x `progress { step }`, then `text { text: "done" }`
 * - `env { name }` -> `text { value }` with the variable as this process sees it (null when unset)
 * - `pid` -> `text { pid }`
 * - `hang` -> one `progress`, never a terminal reply
 *
 * Exits when stdin closes.
 */
import * as fs from "node:fs";

interface Request {
	type: string;
	id: string;
	text?: string;
	delayMs?: number;
	count?: number;
	name?: string;
	model?: string;
	cacheDir?: string;
	texts?: string[];
	batchSize?: number;
}

function send(message: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

const heldEmbeddings = new Map<string, Request>();

function observe(request: Request): void {
	const file = process.env.FAKE_INFER_OBSERVATIONS;
	if (file) fs.appendFileSync(file, `${JSON.stringify({ type: "request", request, pid: process.pid })}\n`);
}

function vectors(request: Request): void {
	if (
		!request.texts ||
		!request.texts.every(text => typeof text === "string") ||
		typeof request.model !== "string" ||
		typeof request.cacheDir !== "string"
	) {
		send({ type: "error", id: request.id, error: "invalid embedding request" });
		return;
	}
	send({
		type: "vectors",
		id: request.id,
		vectors: request.texts.map(text => [text.length, request.batchSize ?? 1]),
		pid: process.pid,
	});
}

function handle(request: Request): void {
	const { id } = request;
	switch (request.type) {
		case "init":
			if (typeof request.model !== "string" || typeof request.cacheDir !== "string") {
				send({ type: "error", id, error: "invalid embedding init" });
				return;
			}
			observe(request);
			if (process.env.FAKE_INFER_HOLD_INIT !== "1") send({ type: "ready", id, pid: process.pid });
			return;
		case "embed":
			observe(request);
			if (request.texts?.[0]?.startsWith("hold:")) heldEmbeddings.set(id, request);
			else vectors(request);
			return;
		case "release-embed": {
			const held = [...heldEmbeddings].find(([, pending]) => pending.texts?.[0] === request.text);
			if (!held) {
				send({ type: "error", id, error: "no matching held embedding" });
				return;
			}
			heldEmbeddings.delete(held[0]);
			vectors(held[1]);
			send({ type: "pong", id });
			return;
		}
		case "ping":
			send({ type: "pong", id });
			return;
		case "echo":
			setTimeout(() => send({ type: "text", id, text: request.text }), request.delayMs ?? 0);
			return;
		case "steps":
			for (let step = 0; step < (request.count ?? 0); step++) send({ type: "progress", id, step });
			send({ type: "text", id, text: "done" });
			return;
		case "env":
			send({ type: "text", id, value: process.env[request.name ?? ""] ?? null });
			return;
		case "pid":
			send({ type: "text", id, pid: process.pid });
			return;
		case "hang":
			send({ type: "progress", id, step: 0 });
			return;
		default:
			send({ type: "error", id, error: `unknown request ${request.type}` });
	}
}

const decoder = new TextDecoder();
let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
	buffered += decoder.decode(chunk, { stream: true });
	let newline = buffered.indexOf("\n");
	while (newline >= 0) {
		const line = buffered.slice(0, newline).trim();
		buffered = buffered.slice(newline + 1);
		if (line) handle(JSON.parse(line) as Request);
		newline = buffered.indexOf("\n");
	}
}
process.exit(0);
