import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { EditSession, type EditVirtualResource } from "@oh-my-pi/pi-natives";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, type EditToolDetails } from "@oh-my-pi/pi-coding-agent/edit";
import { remoteVirtualUrl, removeRemoteMirror } from "@oh-my-pi/pi-coding-agent/edit/remote-mirror";
import {
	InternalUrlRouter,
	type RemoteEditLocation,
	resolveLocalUrlToPath,
	SshProtocolHandler,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { posixCksum } from "@oh-my-pi/pi-coding-agent/internal-urls/remote-edit";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { SSHConnectionTarget } from "@oh-my-pi/pi-coding-agent/ssh/connection-manager";
import * as fileTransfer from "@oh-my-pi/pi-coding-agent/ssh/file-transfer";
import type { SSHHost } from "@oh-my-pi/pi-coding-agent/ssh/host-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type Mutation = { op: "write"; key: string; content: string } | { op: "delete"; key: string };

interface RemoteStore {
	handler: SshProtocolHandler;
	files: Map<string, string>;
	mutations: Mutation[];
	moves: Array<{ from: string; to: string; content: string | undefined }>;
	targets: SSHConnectionTarget[];
	locations: RemoteEditLocation[];
	reads: Array<{ key: string; forEdit: boolean }>;
	beforeUpdate?: () => void;
	beforeWrite?: () => void;
}

const mirrors = new Map<string, RemoteEditLocation>();

/** Keep the real SSH handler, mirror, and CAS consumer; replace only remote transport I/O. */
function installRemoteStore(files: Readonly<Record<string, string>>): RemoteStore {
	const handler = new SshProtocolHandler();
	const store: RemoteStore = {
		handler,
		files: new Map(Object.entries(files)),
		mutations: [],
		moves: [],
		targets: [],
		locations: [],
		reads: [],
	};
	const key = (target: SSHConnectionTarget, remotePath: string): string => {
		store.targets.push(target);
		return `ssh://${encodeURIComponent(target.name)}${remotePath.split("/").map(encodeURIComponent).join("/")}`;
	};
	const read = (target: SSHConnectionTarget, remotePath: string, maxBytes: number, forEdit: boolean) => {
		const url = key(target, remotePath);
		store.reads.push({ key: url, forEdit });
		const text = store.files.get(url);
		if (text === undefined) throw new fileTransfer.RemoteEditPathError("missing");
		const bytes = new TextEncoder().encode(text);
		return { bytes: bytes.subarray(0, maxBytes), truncated: bytes.length > maxBytes };
	};
	vi.spyOn(fileTransfer, "statRemotePath").mockImplementation(async (target, remotePath, options) => {
		options?.signal?.throwIfAborted();
		return store.files.has(key(target, remotePath)) ? "file" : "missing";
	});
	vi.spyOn(fileTransfer, "readRemoteFile").mockImplementation(async (target, remotePath, options) => {
		options.signal?.throwIfAborted();
		return read(target, remotePath, options.maxBytes, false);
	});
	vi.spyOn(fileTransfer, "readRemoteFileForEdit").mockImplementation(async (target, remotePath, options) => {
		options.signal?.throwIfAborted();
		return read(target, remotePath, options.maxBytes, true);
	});
	vi.spyOn(fileTransfer, "updateRemoteFileIfUnchanged").mockImplementation(
		async (target, remotePath, bytes, checksum, options) => {
			const beforeUpdate = store.beforeUpdate;
			store.beforeUpdate = undefined;
			beforeUpdate?.();
			options.signal?.throwIfAborted();
			const url = key(target, remotePath);
			const previous = store.files.get(url);
			if (previous === undefined) throw new fileTransfer.RemoteEditPathError("missing");
			if (posixCksum(new TextEncoder().encode(previous)) !== checksum)
				throw new fileTransfer.RemoteFileChangedError(remotePath);
			const content = new TextDecoder().decode(bytes);
			store.files.set(url, content);
			store.mutations.push({ op: "write", key: url, content });
		},
	);
	vi.spyOn(fileTransfer, "writeRemoteFile").mockImplementation(async (target, remotePath, bytes, options) => {
		const beforeWrite = store.beforeWrite;
		store.beforeWrite = undefined;
		beforeWrite?.();
		options?.signal?.throwIfAborted();
		const url = key(target, remotePath);
		if (options?.exclusive && store.files.has(url))
			throw Object.assign(new Error(`File already exists: ${url}`), { code: "EEXIST" });
		const content = new TextDecoder().decode(bytes);
		store.files.set(url, content);
		store.mutations.push({ op: "write", key: url, content });
	});
	vi.spyOn(fileTransfer, "deleteRemoteFile").mockImplementation(async (target, remotePath, options) => {
		options?.signal?.throwIfAborted();
		const url = key(target, remotePath);
		if (!store.files.delete(url)) throw new fileTransfer.RemoteEditPathError("missing");
		store.mutations.push({ op: "delete", key: url });
	});
	vi.spyOn(fileTransfer, "moveRemoteFile").mockImplementation(async (target, fromPath, toPath, options) => {
		options?.signal?.throwIfAborted();
		const from = key(target, fromPath);
		const to = key(target, toPath);
		const content = store.files.get(from);
		if (content === undefined) throw new fileTransfer.RemoteEditPathError("missing");
		store.files.set(to, content);
		store.files.delete(from);
	});
	const remember = (location: RemoteEditLocation): void => {
		store.locations.push(location);
		mirrors.set(`${location.target}\n${location.path}`, location);
	};
	const locate = handler.edit.locate;
	vi.spyOn(handler.edit, "locate").mockImplementation(async (url, context, options) => {
		const location = await locate(url, context, options);
		if (location) remember(location);
		return location;
	});
	const fetch = handler.edit.fetch;
	vi.spyOn(handler.edit, "fetch").mockImplementation(async (url, context) => {
		const source = await fetch(url, context);
		remember(source);
		return source;
	});
	const move = handler.move.bind(handler);
	vi.spyOn(handler, "move").mockImplementation(async (from, to, content, context) => {
		store.moves.push({ from: from.href, to: to.href, content });
		await move(from, to, content, context);
	});
	InternalUrlRouter.instance().register(handler);
	return store;
}

interface SessionOptions {
	bridge?: ClientBridge;
	sshHosts?: readonly SSHHost[];
	enableLsp?: boolean;
}

function createSession(cwd: string, options: SessionOptions = {}): ToolSession {
	const getArtifactsDir = () => path.join(cwd, "artifacts");
	const getSessionId = () => "session-a";
	return {
		cwd,
		hasUI: false,
		enableLsp: options.enableLsp ?? false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir,
		getSessionId,
		localProtocolOptions: { getArtifactsDir, getSessionId },
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated({
			"edit.mode": "hashline",
			"edit.enforceSeenLines": false,
			"read.summarize.enabled": false,
			"lsp.diagnosticsOnEdit": true,
			"lsp.formatOnWrite": true,
		}),
		getClientBridge: options.bridge ? () => options.bridge : undefined,
		getSessionSshHosts: async () => options.sshHosts ?? [],
	};
}

function makeBridge() {
	const write = vi.fn(async () => {});
	return { bridge: { capabilities: { writeTextFile: true }, writeTextFile: write }, write };
}

function details(result: { details?: unknown }): EditToolDetails {
	return result.details as EditToolDetails;
}

const SOURCE = "ssh://icaro/tmp/a.ts";
const DESTINATION = "ssh://icaro/tmp/b.ts";

/** Use read's real remote snapshot and provenance instead of inventing an old canonical key. */
async function readTag(session: ToolSession): Promise<string> {
	const result = await new ReadTool(session).execute("read-remote-tag", { path: SOURCE });
	const text = result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
	const tag = /\[ssh:\/\/icaro\/tmp\/a\.ts#([0-9A-F]{4})\]/.exec(text)?.[1];
	if (!tag) throw new Error(`Remote read did not publish an editable tag: ${text}`);
	return tag;
}

let tmpDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	InternalUrlRouter.resetForTests();
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-edit-ssh-"));
	await Settings.init({ inMemory: true, cwd: tmpDir });
});

afterEach(async () => {
	for (const location of mirrors.values()) await removeRemoteMirror(location);
	mirrors.clear();
	vi.restoreAllMocks();
	InternalUrlRouter.resetForTests();
	resetSettingsForTest();
	await removeWithRetries(tmpDir);
});

describe("EditTool ssh:// targets", () => {
	it("preloads and replaces a remote resource without local ACP or LSP routing", async () => {
		const remote = installRemoteStore({ [SOURCE]: "hello old\n" });
		const { bridge, write: bridgeWrite } = makeBridge();
		const getServers = spyOn(lspConfig, "getServersForFile").mockImplementation(() => {
			throw new Error("remote edits must not consult local LSP routing");
		});
		const preload = spyOn(EditSession.prototype, "preloadVirtualResource");
		const result = await new EditTool(createSession(tmpDir, { bridge, enableLsp: true }), "replace").execute(
			"replace",
			{ path: SOURCE, old_string: "old", new_string: "new" },
		);
		expect(result.isError).not.toBe(true);
		expect(remote.files.get(SOURCE)).toBe("hello new\n");
		expect(details(result)).toMatchObject({ path: SOURCE, oldText: "hello old\n", newText: "hello new\n" });
		const source = remote.locations.find(location => location.url === SOURCE);
		if (!source) throw new Error("The SSH consumer did not resolve its fetched destination");
		expect(preload).toHaveBeenCalledWith({
			canonicalUrl: remoteVirtualUrl(source, SOURCE),
			displayUrl: SOURCE,
			content: "hello old\n",
		} satisfies EditVirtualResource);
		expect(bridgeWrite).not.toHaveBeenCalled();
		expect(getServers).not.toHaveBeenCalled();
	});

	it("applies patch mode through the remote protocol handler", async () => {
		const remote = installRemoteStore({ [SOURCE]: "old\n" });
		const result = await new EditTool(createSession(tmpDir), "patch").execute("patch", {
			path: SOURCE,
			edits: [{ op: "update", diff: "@@\n-old\n+new" }],
		});
		expect(result.isError).not.toBe(true);
		expect(remote.files.get(SOURCE)).toBe("new\n");
		expect(details(result).diff).toContain("+1|new");
		expect(remote.mutations).toEqual([{ op: "write", key: SOURCE, content: "new\n" }]);
	});

	it("applies a read-tagged hashline update to the same remote resource", async () => {
		const remote = installRemoteStore({ [SOURCE]: "one\ntwo\n" });
		const session = createSession(tmpDir);
		const tag = await readTag(session);
		const result = await new EditTool(session, "hashline").execute("hashline", {
			input: `[${SOURCE}#${tag}]\nPUT 2.=2:\n+TWO`,
		});
		expect(result.isError).not.toBe(true);
		expect(remote.files.get(SOURCE)).toBe("one\nTWO\n");
		expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("\n")).toContain(`[${SOURCE}#`);
	});

	it("REM deletes the remote resource and invalidates its retained snapshot", async () => {
		const original = "alpha\nbeta\n";
		const remote = installRemoteStore({ [SOURCE]: original });
		const session = createSession(tmpDir);
		const tag = await readTag(session);
		const removed = await new EditTool(session, "hashline").execute("remove", { input: `[${SOURCE}#${tag}]\nREM` });
		expect(removed.isError).not.toBe(true);
		expect(remote.files.has(SOURCE)).toBe(false);
		expect(remote.mutations).toEqual([{ op: "delete", key: SOURCE }]);
		remote.files.set(SOURCE, `inserted\n${original}`);
		remote.mutations.length = 0;
		const stale = await new EditTool(session, "hashline").execute("stale-after-remove", {
			input: `[${SOURCE}#${tag}]\nPUT 2.=2:\n+BETA`,
		});
		expect(stale.isError).toBe(true);
		expect(remote.files.get(SOURCE)).toBe(`inserted\n${original}`);
		expect(remote.mutations).toEqual([]);
	});

	it("MV writes the edited destination before deleting the source", async () => {
		const remote = installRemoteStore({ [SOURCE]: "old\n" });
		const session = createSession(tmpDir);
		const tag = await readTag(session);
		const result = await new EditTool(session, "hashline").execute("move", {
			input: `[${SOURCE}#${tag}]\nPUT 1.=1:\n+new\nMV ${DESTINATION}`,
		});
		expect(result.isError).not.toBe(true);
		expect(remote.files.has(SOURCE)).toBe(false);
		expect(remote.files.get(DESTINATION)).toBe("new\n");
		expect(remote.moves).toEqual([{ from: SOURCE, to: DESTINATION, content: "new\n" }]);
		expect(remote.mutations).toEqual([
			{ op: "write", key: DESTINATION, content: "new\n" },
			{ op: "delete", key: SOURCE },
		]);
		expect(details(result)).toMatchObject({ path: DESTINATION, sourcePath: SOURCE, move: DESTINATION });
	});

	it("defers an unfetched remote preview, then commits its real diff during execution", async () => {
		const remote = installRemoteStore({ [SOURCE]: "old\n" });
		const tool = new EditTool(createSession(tmpDir), "replace");
		const finalPreview = Promise.withResolvers<{
			files: Array<{ path: string; diff?: string; notice?: string }>;
			streaming: boolean;
		}>();
		const args = { path: SOURCE, old_string: "old", new_string: "new" };
		const stream = tool.openArgStream({
			toolCallId: "preview",
			toolName: "edit",
			emit: update => {
				if (update && typeof update === "object" && "streaming" in update && update.streaming === false)
					finalPreview.resolve(update as never);
			},
		});
		stream.push(JSON.stringify(args));
		stream.end(args);
		const preview = await finalPreview.promise;
		expect(preview.streaming).toBe(false);
		expect(preview.files[0]).toMatchObject({ path: SOURCE });
		expect(preview.files[0]?.notice).toMatch(/fetched.*execut|fetched.*runs/i);
		expect(remote.reads.filter(read => read.forEdit)).toEqual([]);
		const result = await tool.execute("preview", args);
		expect(result.isError).not.toBe(true);
		expect(remote.files.get(SOURCE)).toBe("new\n");
		expect(details(result).diff).toContain("+1|new");
	});

	it("rejects a changed remote file without clobbering the concurrent writer", async () => {
		const remote = installRemoteStore({ [SOURCE]: "old\n" });
		remote.beforeUpdate = () => remote.files.set(SOURCE, "concurrent writer\n");
		const result = await new EditTool(createSession(tmpDir), "replace").execute("remote-cas", {
			path: SOURCE,
			old_string: "old",
			new_string: "new",
		});
		expect(result.isError).toBe(true);
		expect(result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n")).toMatch(
			/changed.*remote|remote.*changed/i,
		);
		expect(remote.files.get(SOURCE)).toBe("concurrent writer\n");
		expect(remote.mutations).toEqual([]);
	});

	it("does not clobber a remote file created after Add File preflight", async () => {
		const remote = installRemoteStore({});
		remote.beforeWrite = () => remote.files.set(SOURCE, "concurrent create\n");
		const input = `*** Begin Patch\n*** Add File: ${SOURCE}\n+new\n*** End Patch`;
		const result = await new EditTool(createSession(tmpDir), "apply_patch").execute("exclusive-create", { input });
		expect(result.isError).toBe(true);
		expect(remote.files.get(SOURCE)).toBe("concurrent create\n");
		expect(remote.mutations).toEqual([]);
	});

	it("rejects cross-authority and remote-to-local moves before any mutation", async () => {
		const session = createSession(tmpDir);
		const localPath = path.join(tmpDir, "local.ts");
		const sandboxPath = resolveLocalUrlToPath("local://local.ts", session.localProtocolOptions!);
		for (const [name, destination, refusal] of [
			["cross-authority", "ssh://other/tmp/b.ts", /same protocol authority and resolved destination/],
			["remote-to-local", localPath, /Remote\/local edit moves are not supported/],
			["remote-to-sandbox", "local://local.ts", /Remote\/local edit moves are not supported/],
			["remote-to-sandbox-alias", "local:/local.ts", /Remote\/local edit moves are not supported/],
		] as const) {
			const safe = "ssh://icaro/tmp/safe.ts";
			const remote = installRemoteStore({ [safe]: "safe old\n", [SOURCE]: "old\n" });
			const input = [
				"*** Begin Patch",
				`*** Update File: ${safe}`,
				"@@",
				"-safe old",
				"+safe new",
				`*** Update File: ${SOURCE}`,
				`*** Move to: ${destination}`,
				"@@",
				"-old",
				"+new",
				"*** End Patch",
			].join("\n");
			await expect(new EditTool(session, "apply_patch").execute(name, { input })).rejects.toThrow(refusal);
			expect(remote.files.get(safe)).toBe("safe old\n");
			expect(remote.files.get(SOURCE)).toBe("old\n");
			expect(remote.mutations).toEqual([]);
			expect(remote.moves).toEqual([]);
			expect(await Bun.file(localPath).exists()).toBe(false);
			expect(await Bun.file(sandboxPath).exists()).toBe(false);
		}
	});

	it("keeps session-alias credentials out of resolved mirror identities and tool output", async () => {
		const password = "edit-session-password-sentinel";
		const host: SSHHost = {
			name: "icaro",
			connectionId: "session-revision",
			host: "192.0.2.70",
			username: "deploy",
			password,
			_source: {
				provider: "ssh-session",
				providerName: "Session SSH",
				level: "session",
				path: "session://session-a/revision-a",
			},
		};
		const remote = installRemoteStore({ [SOURCE]: "old\n" });
		const result = await new EditTool(createSession(tmpDir, { sshHosts: [host] }), "replace").execute("alias", {
			path: SOURCE,
			old_string: "old",
			new_string: "new",
		});
		expect(result.isError).not.toBe(true);
		expect(remote.targets.some(target => target.password === password)).toBe(true);
		expect(remote.locations.map(location => location.url)).toContain(SOURCE);
		expect(
			remote.locations.every(
				location => !JSON.stringify(location).includes(password) && !remoteVirtualUrl(location).includes(password),
			),
		).toBe(true);
		expect(JSON.stringify(result)).not.toContain(password);
	});
});
