import { describe, expect, test } from "bun:test";
import { RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import {
	DOWNLOADS_PROTOCOL_VERSION,
	type RelayDownloadItem,
	type RelayToExtMessage,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";

interface CdpMessage {
	id?: number;
	method?: string;
	sessionId?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
}

type Rpc = Extract<RelayToExtMessage, { t: "rpc" }>;

/** Actual bridge with only its two transport boundaries replaced; commands and events traverse normal dispatch. */
function relayFixture(downloadsProtocol = DOWNLOADS_PROTOCOL_VERSION) {
	const bridge = new RelayBridge();
	const commands: Rpc[] = [];
	const messages: CdpMessage[] = [];
	const pending = new Map<number, { resolve(value: CdpMessage): void }>();
	const extension: RelaySocket = {
		send(text) {
			const message = JSON.parse(text) as RelayToExtMessage;
			if (message.t !== "rpc") return;
			commands.push(message);
			if (
				message.op === "allowDownloads" ||
				(message.op === "send" && message.method === "Browser.setDownloadBehavior")
			)
				return;
			queueMicrotask(() =>
				bridge.extMessage(extension, JSON.stringify({ t: "rpcResult", id: message.id, ok: true, result: {} })),
			);
		},
		close() {},
	};
	const downstream: RelaySocket = {
		send(text) {
			const message = JSON.parse(text) as CdpMessage;
			messages.push(message);
			if (message.id !== undefined) {
				pending.get(message.id)?.resolve(message);
				pending.delete(message.id);
			}
		},
		close() {},
	};
	bridge.extConnected(extension);
	bridge.extMessage(
		extension,
		JSON.stringify({
			t: "hello",
			userAgent: "fixture",
			browserVersion: "Chrome/155.0.0.0",
			discardedTabsProtocol: 1,
			downloadsProtocol,
			tabs: [1, 2].map(tabId => ({
				tabId,
				url: `https://example.test/${tabId}`,
				title: "fixture",
				active: tabId === 1,
				discarded: false,
				windowId: 1,
				pinned: false,
				groupId: -1,
			})),
			attachedTabIds: [1, 2],
		}),
	);
	const connection = bridge.cdpConnected(downstream);
	let sequence = 0;
	return {
		bridge,
		commands,
		messages,
		async command(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<CdpMessage> {
			const id = ++sequence;
			const result = Promise.withResolvers<CdpMessage>();
			pending.set(id, result);
			bridge.cdpMessage(connection, JSON.stringify({ id, method, params, sessionId }));
			return await result.promise;
		},
		reply(id: number, outcome: { result: unknown } | { error: string }) {
			bridge.extMessage(extension, JSON.stringify({ t: "rpcResult", id, ok: !("error" in outcome), ...outcome }));
		},
		download(download: RelayDownloadItem, tabId?: number) {
			bridge.extMessage(extension, JSON.stringify({ t: "download", tabId, download }));
		},
		close() {
			bridge.cdpClosed(connection);
			bridge.extClosed(extension);
		},
	};
}

describe("relay native download capability", () => {
	test("arms native chrome.downloads for a claimed tab and waits for Chrome's actual setting", async () => {
		const fixture = relayFixture();
		try {
			const targetId = fixture.bridge.listTargets()[0]!.id;
			const attached = await fixture.command("Target.attachToTarget", { targetId, flatten: true });
			const sessionId = attached.result?.sessionId;
			if (typeof sessionId !== "string") throw new Error("Relay did not attach the page session");
			await fixture.command("OMP.claimTarget", {}, sessionId);
			let replied = false;
			const behavior = fixture.command("OMP.armDownloads", { targetId, armed: true, wait: true, frames: [] });
			void behavior.then(() => {
				replied = true;
			});
			const forwarded = fixture.commands.find(message => message.op === "allowDownloads");
			if (!forwarded || forwarded.op !== "allowDownloads") throw new Error("Download setting was not requested");
			expect(forwarded.url).toBe("https://example.test/1");
			expect(replied).toBe(false);
			const setting = { origin: "https://example.test", setting: "allow", changed: false };
			fixture.reply(forwarded.id, { result: setting });
			expect(await behavior).toMatchObject({ result: { setting } });
			const native: RelayDownloadItem = {
				id: 1,
				url: "blob:https://example.test/native",
				finalUrl: "blob:https://example.test/native",
				referrer: "https://example.test/1",
				filename: "",
				suggestedFilename: "native.toml",
				mime: "application/toml",
				totalBytes: 15,
				fileSize: -1,
				bytesReceived: 0,
				state: "in_progress",
				danger: "safe",
				startTime: "2026-12-03T10:00:00.000Z",
			};
			const completed: RelayDownloadItem = {
				...native,
				state: "complete",
				bytesReceived: 15,
				fileSize: 15,
				filename: "/fixture/native.toml",
			};
			fixture.download(native, 1);
			// Chrome's later item changes carry no tab id; attribution from its creation stays authoritative.
			fixture.download(completed);
			const events = fixture.messages.filter(
				message => message.method === "OMP.download" && message.sessionId === undefined,
			);
			expect(events.map(message => message.params)).toEqual([
				{ targetId, download: native },
				{ targetId, download: completed },
			]);
			fixture.download({ ...native, id: 2, referrer: "https://example.test/2" }, 2);
			expect(
				fixture.messages.filter(message => message.method === "OMP.download" && message.sessionId === undefined),
			).toHaveLength(2);
			expect(fixture.commands.filter(message => message.op === "allowDownloads")).toHaveLength(1);
		} finally {
			fixture.close();
		}
	});

	test("preserves the real debugger failure for a page-session native CDP command", async () => {
		const fixture = relayFixture();
		try {
			const attached = await fixture.command("Target.attachToTarget", {
				targetId: fixture.bridge.listTargets()[0]!.id,
				flatten: true,
			});
			const sessionId = attached.result?.sessionId;
			if (typeof sessionId !== "string") throw new Error("Relay did not attach the page session");
			const behavior = fixture.command(
				"Browser.setDownloadBehavior",
				{ behavior: "default", eventsEnabled: true },
				sessionId,
			);
			const forwarded = fixture.commands.find(
				message => message.op === "send" && message.method === "Browser.setDownloadBehavior",
			);
			if (!forwarded) throw new Error("Browser command was not forwarded");
			fixture.reply(forwarded.id, { error: "Not allowed by chrome.debugger" });
			expect(await behavior).toMatchObject({ error: { message: "Not allowed by chrome.debugger" } });
		} finally {
			fixture.close();
		}
	});

	test("rejects browser-wide CDP tracking without selecting unrelated user tabs", async () => {
		const fixture = relayFixture();
		try {
			const result = await fixture.command("Browser.setDownloadBehavior", {
				behavior: "default",
				eventsEnabled: true,
			});
			expect(result).toMatchObject({
				error: { code: -32601, message: expect.stringContaining("OMP.armDownloads") },
			});
			const unnamed = await fixture.command("OMP.armDownloads", { armed: true, wait: true, frames: [] });
			expect(unnamed.error?.message).toContain("names no tab the relay knows");
			expect(fixture.commands.filter(message => message.op !== "send")).toEqual([]);
			expect(
				fixture.commands.filter(
					message => message.op === "send" && message.method === "Browser.setDownloadBehavior",
				),
			).toEqual([]);
		} finally {
			fixture.close();
		}
	});

	test("rejects a native wait when the extension never advertised chrome.downloads tracking", async () => {
		const fixture = relayFixture(DOWNLOADS_PROTOCOL_VERSION - 1);
		try {
			const targetId = fixture.bridge.listTargets()[0]!.id;
			const attached = await fixture.command("Target.attachToTarget", { targetId, flatten: true });
			const sessionId = attached.result?.sessionId;
			if (typeof sessionId !== "string") throw new Error("Relay did not attach the page session");
			await fixture.command("OMP.claimTarget", {}, sessionId);
			const result = await fixture.command("OMP.armDownloads", { targetId, armed: true, wait: true, frames: [] });
			expect(result.error?.message).toContain("predates download tracking");
			expect(result.result).toBeUndefined();
			expect(fixture.commands.filter(message => message.op === "allowDownloads")).toEqual([]);
		} finally {
			fixture.close();
		}
	});
});
