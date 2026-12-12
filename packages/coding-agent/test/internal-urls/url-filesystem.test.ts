import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type LocalProtocolOptions, resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { UrlContainmentError } from "@oh-my-pi/pi-coding-agent/internal-urls/filesystem-resource";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import * as fileTransfer from "@oh-my-pi/pi-coding-agent/ssh/file-transfer";
import { executeShell, ShellFsFileType, ShellFsOp } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

const READ = { read: true, write: false, append: false, truncate: false, create: false, createNew: false };
const CREATE = { read: false, write: true, append: false, truncate: true, create: true, createNew: false };

let tmp: TempDir;
let tempDir: string;
let localOptions: LocalProtocolOptions;
let localRoot: string;

function shellFs(tier: "read" | "write" | "exec" = "exec"): InternalUrlFilesystem {
	return new InternalUrlFilesystem({ context: { localProtocolOptions: localOptions }, tier });
}

/**
 * Create `link` holding the literal `target`, as the native shell's `ln -s` does.
 * Node's `fs.symlink` rewrites `/` to `\` in the target on Windows, mangling a URL.
 */
async function nativeSymlink(target: string, link: string): Promise<void> {
	const result = await executeShell({
		command: `ln -s '${target}' '${path.basename(link)}'`,
		cwd: path.dirname(link),
	});
	if (result.exitCode !== 0) throw new Error(`ln -s ${target} ${link} exited ${result.exitCode}`);
}

beforeEach(async () => {
	tmp = TempDir.createSync("url-fs-");
	tempDir = await fs.realpath(tmp.path());
	localOptions = { getArtifactsDir: () => tempDir, getSessionId: () => "session" };
	localRoot = resolveLocalRoot(localOptions);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await tmp.remove();
});

function openUrl(url: string, open = READ) {
	return shellFs().handle({ op: ShellFsOp.Open, path: url, open });
}

async function ompDocumentUrl(filesystem: InternalUrlFilesystem) {
	const listing = await filesystem.handle({ op: ShellFsOp.ReadDir, path: "omp://" });
	const entry = listing.entries?.find(item => item.fileType === ShellFsFileType.File);
	if (!entry) throw new Error("omp:// listed no documents");
	return `omp://${entry.name}`;
}

describe("InternalUrlFilesystem local://", () => {
	it("resolves a path authority's parent segments within its shared scheme root", async () => {
		await fs.mkdir(localRoot, { recursive: true });
		await fs.writeFile(path.join(localRoot, "bar"), "sandbox\n");

		await expect(
			shellFs("read").handle({ op: ShellFsOp.Open, path: "local://foo/../bar", open: READ }),
		).resolves.toEqual({ local: path.join(localRoot, "bar") });
	});

	it("creates write targets in the session root, which exists like a mount point", async () => {
		const response = await openUrl("local://out.txt", CREATE);

		expect(response).toEqual({ local: path.join(localRoot, "out.txt") });
		expect((await fs.stat(localRoot)).isDirectory()).toBe(true);
	});

	it("addresses entry names that need percent-encoding, as the first segment and below", async () => {
		// `?` and `:` are illegal in Windows file names; the rest still needs encoding.
		const [name, encoded] =
			process.platform === "win32"
				? ["we ird #%41 a@b", "we%20ird%20%23%2541%20a@b"]
				: ["we?ird #%41 a@b:1", "we%3Fird%20%23%2541%20a@b:1"];
		await Bun.write(path.join(localRoot, name, name), "x");

		await expect(shellFs().handle({ op: ShellFsOp.Metadata, path: `local://${encoded}` })).resolves.toEqual({
			local: path.join(localRoot, name),
		});
		await expect(
			shellFs().handle({ op: ShellFsOp.RemoveFile, path: `local://${encoded}/${encoded}` }),
		).resolves.toEqual({ local: path.join(localRoot, name, name) });
	});

	it("reports a missing file as ENOENT instead of creating it", async () => {
		const response = await openUrl("local://missing.txt");

		expect(response.error?.code).toBe("ENOENT");
		await expect(fs.stat(path.join(localRoot, "missing.txt"))).rejects.toThrow();
	});

	it("keeps an existing entry whose name ends like a read selector", async () => {
		// `:` is illegal in Windows file names.
		if (process.platform === "win32") return;
		await Bun.write(path.join(localRoot, "notes.md"), "one\ntwo\n");
		await Bun.write(path.join(localRoot, "notes.md:1"), "literal\n");

		await expect(openUrl("local://notes.md:1")).resolves.toEqual({
			local: path.join(localRoot, "notes.md:1"),
		});
	});

	it("follows a symlink whose literal target is a URL while readlink keeps the link itself", async () => {
		await Bun.write(path.join(localRoot, "source.txt"), "source\n");
		const link = await shellFs().handle({
			op: ShellFsOp.Symlink,
			path: "local://link",
			target: "local://source.txt",
		});
		expect(link).toEqual({ local: path.join(localRoot, "link") });
		// What the native side does with that redirect: the link stores the URL verbatim.
		await nativeSymlink("local://source.txt", path.join(localRoot, "link"));

		await expect(openUrl("local://link")).resolves.toEqual({
			local: path.join(localRoot, "source.txt"),
		});
		await expect(shellFs().handle({ op: ShellFsOp.ReadLink, path: "local://link" })).resolves.toEqual({
			local: path.join(localRoot, "link"),
		});
		await expect(shellFs().handle({ op: ShellFsOp.Canonicalize, path: "local://link" })).resolves.toEqual({
			path: "local://source.txt",
		});
	});

	it("applies the link target's write policy when writing through a URL symlink", async () => {
		await fs.mkdir(localRoot, { recursive: true });
		await nativeSymlink("omp://README.md", path.join(localRoot, "doc"));

		const response = await openUrl("local://doc", CREATE);

		expect(response.error?.code).toBe("EROFS");
	});

	it("backs URLs onto host paths, including would-be paths of missing entries, without creating them", async () => {
		await fs.mkdir(path.join(localRoot, "dir"), { recursive: true });

		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: "local://dir" })).resolves.toEqual({
			path: path.join(localRoot, "dir"),
		});
		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: "local://dir/new/file.txt" })).resolves.toEqual({
			path: path.join(localRoot, "dir", "new", "file.txt"),
		});
		await expect(fs.stat(path.join(localRoot, "dir", "new"))).rejects.toThrow();
		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: "omp://" })).resolves.toEqual({});
	});

	it("refuses renames that leave the URL namespace", async () => {
		await Bun.write(path.join(localRoot, "a.txt"), "a");

		const response = await shellFs().handle({
			op: ShellFsOp.Rename,
			path: "local://a.txt",
			target: path.join(tempDir, "a.txt"),
		});

		expect(response.error?.code).toBe("EXDEV");
	});
});

describe("InternalUrlFilesystem read selectors", () => {
	/** Bytes a command reading `url` receives, or the errno its open fails with. */
	async function readUrl(url: string): Promise<string> {
		const filesystem = shellFs();
		const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
		if (opened.error) return opened.error.code;
		if (opened.local !== undefined) return fs.readFile(opened.local, "utf-8");
		const handle = opened.handle;
		if (handle === undefined) throw new Error(`open ${url} returned neither a path nor a handle`);
		const read = await filesystem.handle({ op: ShellFsOp.Read, handle, offset: 0n, length: 1 << 20 });
		await filesystem.handle({ op: ShellFsOp.Close, handle });
		return Buffer.from(read.data ?? []).toString("utf-8");
	}

	beforeEach(async () => {
		await Bun.write(path.join(localRoot, "7.log"), '{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}');
	});

	it("opens the backing file itself for :raw, so external programs receive its path too", async () => {
		const url = "local://7.log:raw";
		const backing = path.join(localRoot, "7.log");
		await expect(openUrl(url)).resolves.toEqual({ local: backing });
		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: url })).resolves.toEqual({ path: backing });
	});

	it.each([
		["2", '{"n":2}\n'],
		["raw:2-3", '{"n":2}\n{"n":3}\n'],
		["2-3:raw", '{"n":2}\n{"n":3}\n'],
		["1,3", '{"n":1}\n{"n":3}\n'],
		["2+2", '{"n":2}\n{"n":3}\n'],
		["3-", '{"n":3}\n{"n":4}'],
		["-2", '{"n":3}\n{"n":4}'],
		["1,-1", '{"n":1}\n{"n":4}'],
	])("serves exact bytes and line terminators for selector %s", async (selector, expected) => {
		expect(await readUrl(`local://7.log:${selector}`)).toBe(expected);
	});

	it("reports the selected bytes as the file's size and refuses to write through a line selector", async () => {
		const filesystem = shellFs();

		await expect(filesystem.handle({ op: ShellFsOp.Metadata, path: "local://7.log:2-3" })).resolves.toEqual({
			metadata: { fileType: ShellFsFileType.File, size: 16, mode: 0o444 },
		});
		const removed = await filesystem.handle({ op: ShellFsOp.RemoveFile, path: "local://7.log:2-3" });
		expect(removed.error?.code).toBe("EROFS");
	});

	it("selects nothing past the end and keeps missing resources missing", async () => {
		expect(await readUrl("local://7.log:9-12")).toBe("");
		for (const url of ["local://404.log:raw", "local://404.log:1-2"]) {
			expect(await readUrl(url)).toBe("ENOENT");
		}
	});

	it("rejects a malformed selector instead of reading the whole resource", async () => {
		expect(await readUrl("local://7.log:0")).toBe("EINVAL");
		expect(await readUrl("local://7.log:3-1")).toBe("EINVAL");
	});

	it("selects lines of local:// files and of rendered resources", async () => {
		await Bun.write(path.join(localRoot, "rows.jsonl"), "a\nb\nc\n");
		const url = await ompDocumentUrl(shellFs());
		const whole = await readUrl(url);

		expect(await readUrl("local://rows.jsonl:raw:2")).toBe("b\n");
		expect(await readUrl("local://rows.jsonl:-1")).toBe("c\n");
		expect(await readUrl(`${url}:1`)).toBe(whole.slice(0, whole.indexOf("\n") + 1));
	});
});

describe("InternalUrlFilesystem cancellation", () => {
	it("refuses new work after the run is cancelled but still serves the shell's cleanup", async () => {
		const controller = new AbortController();
		const filesystem = new InternalUrlFilesystem({
			context: { localProtocolOptions: localOptions, signal: controller.signal },
			tier: "exec",
		});
		await fs.mkdir(localRoot, { recursive: true });
		controller.abort();

		const work = await filesystem.handle({ op: ShellFsOp.Open, path: "local://t.tmp", open: CREATE });
		const cleanup = await filesystem.handle({ op: ShellFsOp.RemoveFile, path: "local://t.tmp", cleanup: true });

		expect(work.error?.code).toBe("ECANCELED");
		expect(cleanup).toEqual({ local: path.join(localRoot, "t.tmp") });
	});
});

describe("InternalUrlFilesystem policy", () => {
	it("refuses shell writes to handler-written schemes", async () => {
		const response = await openUrl("agent://Worker", CREATE);

		expect(response.error?.code).toBe("EROFS");
	});

	it("refuses schemes whose read tier exceeds the command's approval tier", async () => {
		const router = InternalUrlRouter.instance();
		let resolved = false;
		router.register({
			scheme: "exec-only-fixture",
			spec: { backing: "remote", selectors: "none", immutable: true, readTier: "exec" },
			async resolve() {
				resolved = true;
				throw new Error("Unapproved resolver must not run");
			},
		});
		try {
			const response = await shellFs("write").handle({
				op: ShellFsOp.Metadata,
				path: "exec-only-fixture://host/file",
			});
			expect(response.error?.code).toBe("EACCES");
			expect(resolved).toBe(false);
		} finally {
			router.unregister("exec-only-fixture");
		}
	});

	it("prunes typed descendant containment refusals but retains root, permission, and physical errors", async () => {
		const router = InternalUrlRouter.instance();
		router.register({
			scheme: "contained-path-fixture",
			spec: { backing: "file", selectors: "none", immutable: true },
			async locate(url) {
				if (url.pathname === "/escape") throw new UrlContainmentError("fixture link leaves its root");
				if (url.pathname === "/denied") {
					throw Object.assign(new Error("fixture permission denied"), { code: "EACCES" });
				}
				if (url.pathname === "/broken") {
					throw Object.assign(new Error("fixture physical I/O failure"), { code: "EIO" });
				}
				return localRoot;
			},
			async resolve(url) {
				return { url: url.href, content: "fixture\n", contentType: "text/plain" };
			},
		});
		try {
			const filesystem = shellFs("read");
			const escaped = filesystem.searchFilesystem(["contained-path-fixture://root"]);
			const escapedResponse = await escaped.filesystem.handler(null, {
				op: ShellFsOp.Metadata,
				path: "contained-path-fixture://root/escape",
			});
			expect(escapedResponse.error?.code).toBe("EACCES");
			expect(escaped.failure()).toBeUndefined();
			const root = filesystem.searchFilesystem(["contained-path-fixture://root/escape"]);
			await root.filesystem.handler(null, { op: ShellFsOp.Metadata, path: "contained-path-fixture://root/escape" });
			expect(root.failure()).toContain("fixture link leaves its root");
			for (const [entry, code] of [
				["denied", "EACCES"],
				["broken", "EIO"],
			] as const) {
				const tracked = filesystem.searchFilesystem(["contained-path-fixture://root"]);
				const response = await tracked.filesystem.handler(null, {
					op: ShellFsOp.Metadata,
					path: `contained-path-fixture://root/${entry}`,
				});
				expect(response.error?.code).toBe(code);
				expect(tracked.failure()).toContain(`contained-path-fixture://root/${entry}`);
			}
		} finally {
			router.unregister("contained-path-fixture");
		}
	});
});

describe("InternalUrlFilesystem host authorities", () => {
	it("preserves the authority and lets the remote filesystem resolve absolute parent and symlink paths", async () => {
		const stat = vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("directory");
		const filesystem = new InternalUrlFilesystem({ context: { sshHosts: [] }, tier: "read" });

		for (const [url, remote] of [
			["ssh://fixture/", "/"],
			["ssh://fixture/../../etc", "/../../etc"],
			["ssh://fixture/a/../../../", "/a/../../../"],
			["ssh://fixture/linked/../etc", "/linked/../etc"],
			["ssh://fixture//etc///", "//etc///"],
		] as const) {
			const response = await filesystem.handle({ op: ShellFsOp.Metadata, path: url });
			expect(response.metadata?.fileType).toBe(ShellFsFileType.Dir);
			expect(stat.mock.calls.at(-1)?.[0]).toMatchObject({ name: "fixture", host: "fixture" });
			expect(stat.mock.calls.at(-1)?.[1]).toBe(remote);
		}
	});

	it("does not repair missing hosts or missing absolute paths into valid remote reads", async () => {
		const stat = vi.spyOn(fileTransfer, "statRemotePath");
		const filesystem = new InternalUrlFilesystem({ context: { sshHosts: [] }, tier: "read" });

		for (const url of [
			"ssh://fixture",
			"ssh:///etc/hosts",
			"ssh://fixture/etc/unknown%ZZ",
			"ssh://fixture:0/etc/unknown",
			"ssh://fixture/etc/unknown?draft",
		]) {
			const response = await filesystem.handle({ op: ShellFsOp.Metadata, path: url });
			expect(response.error?.code).toBe("EINVAL");
		}
		expect(stat).not.toHaveBeenCalled();
	});

	it("keeps user/port authorities and encoded path segments distinct without normalizing remote parents", async () => {
		const stat = vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("directory");
		const filesystem = new InternalUrlFilesystem({ context: { sshHosts: [] }, tier: "read" });
		const response = await filesystem.handle({
			op: ShellFsOp.Metadata,
			path: "ssh://reader@fixture:2222/../tmp/space%20%23%25",
		});

		expect(response.metadata?.fileType).toBe(ShellFsFileType.Dir);
		expect(stat.mock.calls[0]?.[0]).toMatchObject({ host: "fixture", username: "reader", port: 2222 });
		expect(stat.mock.calls[0]?.[1]).toBe("/../tmp/space #%");
	});

	it("resolves a mutable session authority again for each filesystem operation", async () => {
		const stat = vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("directory");
		const host = {
			name: "fixture",
			host: "192.0.2.10",
			_source: {
				provider: "ssh-session",
				providerName: "Session SSH",
				level: "session" as const,
				path: "session://fixture/revision",
			},
		};
		const filesystem = new InternalUrlFilesystem({ context: { sshHosts: [host] }, tier: "read" });
		const request = { op: ShellFsOp.Metadata, path: "ssh://fixture/linked/../etc" };
		expect((await filesystem.handle(request)).error).toBeUndefined();
		host.host = "192.0.2.11";
		expect((await filesystem.handle(request)).error).toBeUndefined();
		expect(stat.mock.calls.map(call => call[0].host)).toEqual(["192.0.2.10", "192.0.2.11"]);
		expect(stat.mock.calls.map(call => call[1])).toEqual(["/linked/../etc", "/linked/../etc"]);
	});

	it("keeps transfer failures as EIO even when the diagnostic or filename looks missing", async () => {
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("file");
		const error = new Error("SSH connection reset reading /unknown/unavailable/not found.log");
		vi.spyOn(fileTransfer, "readRemoteFile").mockRejectedValue(error);
		const response = await new InternalUrlFilesystem({ context: { sshHosts: [] }, tier: "read" }).handle({
			op: ShellFsOp.Open,
			path: "ssh://fixture/unknown/unavailable/not%20found.log",
			open: READ,
		});

		expect(response.error).toEqual({ code: "EIO", message: error.message });
	});

	it("keeps directory transfer failures distinct from an absent optional probe", async () => {
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("directory");
		const error = new Error("SSH connection reset listing /unknown/unavailable/not found");
		vi.spyOn(fileTransfer, "listRemoteDir").mockRejectedValue(error);
		const response = await new InternalUrlFilesystem({ context: { sshHosts: [] }, tier: "read" }).handle({
			op: ShellFsOp.ReadDir,
			path: "ssh://fixture/unknown/unavailable/not%20found",
		});

		expect(response.error).toEqual({ code: "EIO", message: error.message });
	});

	it("preserves structured filesystem errors and marks only a real remote miss as ENOENT", async () => {
		const stat = vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("missing");
		const read = vi.spyOn(fileTransfer, "readRemoteFile");
		const filesystem = new InternalUrlFilesystem({ context: { sshHosts: [] }, tier: "read" });
		const request = { op: ShellFsOp.Open, path: "ssh://fixture/missing", open: READ };
		expect((await filesystem.handle(request)).error?.code).toBe("ENOENT");
		expect(read).not.toHaveBeenCalled();

		stat.mockRejectedValue(Object.assign(new Error("Structured refusal"), { code: "EACCES" }));
		expect((await filesystem.handle(request)).error?.code).toBe("EACCES");
	});
});

describe("InternalUrlFilesystem rendered resources", () => {
	it("serves omp:// as a read-only tree whose files hold the rendered bytes", async () => {
		const filesystem = shellFs();
		const url = await ompDocumentUrl(filesystem);

		const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
		const handle = opened.handle;
		if (handle === undefined) throw new Error(`open ${url} returned no handle`);
		const metadata = await filesystem.handle({ op: ShellFsOp.FileMetadata, handle });
		const read = await filesystem.handle({ op: ShellFsOp.Read, handle, offset: 0n, length: 1 << 20 });
		const rendered = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: CREATE });
		await filesystem.handle({ op: ShellFsOp.Close, handle });

		expect(metadata.metadata).toEqual({
			fileType: ShellFsFileType.File,
			size: read.data?.length ?? -1,
			mode: 0o444,
		});
		expect(read.data?.length).toBeGreaterThan(0);
		expect(rendered.error?.code).toBe("EROFS");
	});
});

describe("URL filesystem capability boundaries", () => {
	it("refuses an exec-only scheme at read tier before resolving it", async () => {
		const router = InternalUrlRouter.instance();
		const resolve = vi.fn(async () => {
			throw new Error("must not resolve");
		});
		router.register({
			scheme: "exec-only",
			spec: { backing: "remote", selectors: "none", immutable: true, readTier: "exec" },
			resolve,
		});
		try {
			const result = await shellFs("read").handle({ op: ShellFsOp.Open, path: "exec-only://h/x", open: READ });
			expect(result.error).toBeDefined();
			expect(resolve).not.toHaveBeenCalled();
		} finally {
			router.unregister("exec-only");
		}
	});
	it("allows fixed SSH reads but refuses remote mutation before transfer at read tier", async () => {
		const read = vi
			.spyOn(fileTransfer, "readRemoteFile")
			.mockResolvedValue({ bytes: new TextEncoder().encode("remote evidence\n"), truncated: false });
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("file");
		const write = vi.spyOn(fileTransfer, "writeRemoteFile");
		const fs = shellFs("read"),
			opened = await fs.handle({ op: ShellFsOp.Open, path: "ssh://fixture/tmp/evidence.txt", open: READ });
		expect(opened.error).toBeUndefined();
		expect(read).toHaveBeenCalled();
		if (opened.handle !== undefined) await fs.handle({ op: ShellFsOp.Close, handle: opened.handle });
		const denied = await fs.handle({ op: ShellFsOp.Open, path: "ssh://fixture/tmp/evidence.txt", open: CREATE });
		expect(denied.error).toBeDefined();
		expect(write).not.toHaveBeenCalled();
	});
});
