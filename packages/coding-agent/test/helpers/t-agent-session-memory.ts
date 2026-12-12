import { isEnoent } from "@oh-my-pi/pi-utils";
import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { InferConnection, type InferParams } from "@oh-my-pi/pi-coding-agent/daemon/modules/infer";
import type { DaemonClient, DaemonTunnel, UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import type { MnemopiEmbedModelId } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-protocol";
import { mnemopiEmbedUnitKey } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

interface EmbeddingObservation {
	type: string;
	id?: string;
	pid?: number;
	error?: string;
	request?: { type: string; model: string; cacheDir: string; texts?: string[] };
}

/** A real private daemon and production embedding tunnels, with only their worker executable replaced. */
export class EmbeddingDaemonFixture {
	readonly cacheDir: string;
	readonly #params = new Map<string, InferParams>();
	readonly #unitKeys = new Map<string, string>();
	readonly #tunnels = new Map<string, DaemonTunnel[]>();
	readonly #closed = new Map<string, number>();
	#restoreOpen?: () => void;
	#restoreAttach?: () => void;

	private constructor(
		readonly daemon: IsolatedDaemon,
		readonly client: DaemonClient,
	) {
		this.cacheDir = path.join(daemon.dir, "cache");
	}

	static async create(): Promise<EmbeddingDaemonFixture> {
		const daemon = await IsolatedDaemon.create();
		try {
			const client = await daemonClient();
			daemon.track(client.welcome.daemon.pid);
			const fixture = new EmbeddingDaemonFixture(daemon, client);
			await fs.mkdir(fixture.cacheDir);
			fixture.#install();
			return fixture;
		} catch (error) {
			await daemon.dispose();
			throw error;
		}
	}

	configure(model: MnemopiEmbedModelId, options: { holdInit?: boolean; idleMs?: number } = {}): void {
		const fixtures = path.join(import.meta.dir, "..", "fixtures");
		this.#params.set(mnemopiEmbedUnitKey(model, this.cacheDir), {
			worker: "embed",
			label: `fixture embed ${model}`,
			application: process.execPath,
			args: [path.join(fixtures, "fake-jsonl-worker.ts")],
			cwd: fixtures,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? os.tmpdir(),
				FAKE_INFER_HOLD_INIT: options.holdInit ? "1" : "0",
				FAKE_INFER_OBSERVATIONS: path.join(
					this.cacheDir,
					`requests-${Bun.hash.crc32(mnemopiEmbedUnitKey(model, this.cacheDir)).toString(16)}.jsonl`,
				),
			},
			idleMs: options.idleMs,
		});
	}

	async unit(model: MnemopiEmbedModelId): Promise<UnitSnapshot | undefined> {
		const key = mnemopiEmbedUnitKey(model, this.cacheDir);
		return (await this.client.request({ op: "list", kind: "infer" })).units.find(unit => unit.key === key);
	}

	tunnels(model: MnemopiEmbedModelId): readonly DaemonTunnel[] {
		return this.#tunnels.get(mnemopiEmbedUnitKey(model, this.cacheDir)) ?? [];
	}

	waitForRequest(model: MnemopiEmbedModelId, type: "init" | "embed", text?: string): Promise<EmbeddingObservation> {
		const key = mnemopiEmbedUnitKey(model, this.cacheDir);
		const file = this.#params.get(key)?.env.FAKE_INFER_OBSERVATIONS;
		if (!file) throw new Error(`No request observation file configured for ${model}`);
		return waitFor(async () => {
			let data: string;
			try {
				data = await fs.readFile(file, "utf8");
			} catch (error) {
				if (isEnoent(error)) return undefined;
				throw error;
			}
			const lines = data.split("\n");
			lines.pop();
			const observed = lines
				.map(line => JSON.parse(line) as EmbeddingObservation)
				.find(
					message => message.request?.type === type && (text === undefined || message.request.texts?.[0] === text),
				);
			if (observed?.pid !== undefined) this.daemon.track(observed.pid);
			return observed;
		}, `${type} request for ${model}`);
	}

	async waitForClose(model: MnemopiEmbedModelId, count: number): Promise<void> {
		const key = mnemopiEmbedUnitKey(model, this.cacheDir);
		await waitFor(() => (this.#closed.get(key) ?? 0) >= count, `closed embedding tunnel for ${model}`);
	}

	async release(model: MnemopiEmbedModelId, text: string): Promise<void> {
		const key = mnemopiEmbedUnitKey(model, this.cacheDir);
		const params = this.#params.get(key);
		if (!params) throw new Error(`No fixture worker configured for ${model}`);
		const answer = Promise.withResolvers<void>();
		const connection = new InferConnection<{ type: "release-embed"; id: string; text: string }, EmbeddingObservation>(
			async () => ({ key, params }),
			message => {
				if (message.type === "pong") answer.resolve();
				else if (message.type === "error") answer.reject(new Error(message.error));
			},
			answer.reject,
		);
		try {
			connection.send({ type: "release-embed", id: "release", text });
			await answer.promise;
		} finally {
			await connection.close();
		}
	}

	async dispose(): Promise<void> {
		for (const tunnels of this.#tunnels.values()) for (const tunnel of tunnels) tunnel.close();
		this.#restoreAttach?.();
		this.#restoreOpen?.();
		await this.daemon.dispose();
	}

	#install(): void {
		const open = this.client.open.bind(this.client);
		const opening = spyOn(this.client, "open").mockImplementation(async request => {
			const params = request.kind === "infer" ? this.#params.get(request.key ?? "") : undefined;
			const result = await open(params ? { ...request, params, label: params.label } : request);
			if (params) this.#unitKeys.set(result.unit.id, request.key!);
			return result;
		});
		this.#restoreOpen = () => opening.mockRestore();
		const attach = this.client.attach.bind(this.client);
		const attaching = spyOn(this.client, "attach").mockImplementation(async (...args) => {
			const tunnel = await attach(...args);
			const key = typeof args[0] === "string" ? this.#unitKeys.get(args[0]) : undefined;
			if (!key) return tunnel;
			const tunnels = this.#tunnels.get(key) ?? [];
			tunnels.push(tunnel);
			this.#tunnels.set(key, tunnels);
			const start = tunnel.start.bind(tunnel);
			tunnel.start = (onData, onClose) =>
				start(onData, reason => {
					this.#closed.set(key, (this.#closed.get(key) ?? 0) + 1);
					onClose(reason);
				});
			return tunnel;
		});
		this.#restoreAttach = () => attaching.mockRestore();
	}
}
