import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	MnemopiEmbedClient,
	mnemopiEmbedClient,
	shutdownMnemopiEmbedClient,
} from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EmbeddingDaemonFixture } from "./helpers/t-agent-session-memory";

const MODEL = "fast-bge-base-en-v1.5";
it("session disposal preserves shared embeddings and process shutdown releases only its own lease", async () => {
	const fixture = await EmbeddingDaemonFixture.create();
	fixture.configure(MODEL);
	const sessions: AgentSession[] = [];
	const auth = await AuthStorage.create(":memory:");
	const peer = new MnemopiEmbedClient();
	const embed = (client: MnemopiEmbedClient, text: string) =>
		client
			.embed(MODEL, fixture.cacheDir, [text], undefined)
			.catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
	try {
		const registry = new ModelRegistry(auth, `${fixture.cacheDir}/models.yml`);
		for (const [agentId, memoryTaskDepth] of [
			["Main", 0],
			["Worker", 1],
		] as const) {
			sessions.push(
				new AgentSession({
					agent: new Agent({ initialState: { systemPrompt: [], messages: [], tools: [] } }),
					sessionManager: SessionManager.inMemory(fixture.cacheDir),
					settings: Settings.isolated({ "memory.backend": "off", "compaction.enabled": false }),
					modelRegistry: registry,
					agentId,
					memoryTaskDepth,
				}),
			);
		}
		expect(await mnemopiEmbedClient.load(MODEL, fixture.cacheDir)).toBeUndefined();
		expect(await peer.load(MODEL, fixture.cacheDir)).toBeUndefined();
		const unit = await fixture.unit(MODEL);
		const parentText = "hold:parent recall";
		const peerText = "hold:other process recall";
		const parentEmbedding = embed(mnemopiEmbedClient, parentText);
		const peerEmbedding = embed(peer, peerText);
		await fixture.waitForRequest(MODEL, "embed", parentText);
		await fixture.waitForRequest(MODEL, "embed", peerText);

		await sessions[1]!.dispose();
		await fixture.release(MODEL, parentText);
		expect(await parentEmbedding).toEqual([[parentText.length, 1]]);
		const continuedText = "hold:recall while Main is disposed";
		const continued = embed(mnemopiEmbedClient, continuedText);
		await fixture.waitForRequest(MODEL, "embed", continuedText);
		await sessions[0]!.dispose();
		await fixture.release(MODEL, continuedText);
		expect(await continued).toEqual([[continuedText.length, 1]]);

		const cancelledText = "hold:process shutdown";
		const cancelled = embed(mnemopiEmbedClient, cancelledText);
		await fixture.waitForRequest(MODEL, "embed", cancelledText);
		await shutdownMnemopiEmbedClient();
		expect(await cancelled).toBeInstanceOf(Error);
		await fixture.release(MODEL, peerText);
		expect(await peerEmbedding).toEqual([[peerText.length, 1]]);
		expect((await fixture.unit(MODEL))?.id).toBe(unit?.id);
		expect(await mnemopiEmbedClient.load(MODEL, fixture.cacheDir)).toBeUndefined();
		expect(await embed(mnemopiEmbedClient, "reattach")).toEqual([[8, 1]]);
	} finally {
		try {
			for (const session of sessions) await session.dispose();
		} finally {
			await shutdownMnemopiEmbedClient();
			await peer.terminate();
			auth.close();
			await fixture.dispose();
		}
	}
}, 60_000);
