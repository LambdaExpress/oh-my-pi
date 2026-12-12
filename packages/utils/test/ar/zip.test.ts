import { describe, expect, test } from "bun:test";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { openArchive, readArchiveEntries } from "../../src/ar/open";
import { ArchiveReader } from "../../src/ar/reader";
import { encodeZip, readZip, sniffZip } from "../../src/ar/zip";
import {
	countingSource,
	expectLimitFailures,
	findEntry,
	indexOfBytes,
	indexWith,
	memberText,
	readMember,
} from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();
const entries = (input: string | Uint8Array) => indexWith(readZip, input);

describe("ZIP fixtures", () => {
	test("indexes the central directory with bounded ranged reads and extracts stored and deflated members", async () => {
		const bytes = await fixture("zip-basic.zip");
		expect(sniffZip(bytes)).toBe(true);
		const source = countingSource(bytes);
		const index = await readZip(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(source.reads.length).toBeLessThanOrEqual(3);
		expect(index.map(entry => entry.path).sort()).toEqual(["nested/repeated.txt", "plain.txt"]);
		expect(new ArchiveReader("zip", index).listDirectory().map(entry => [entry.name, entry.isDirectory])).toEqual([
			["nested", true],
			["plain.txt", false],
		]);
		expect(await memberText(index, "plain.txt")).toBe("stored payload\n");
		expect(await memberText(index, "nested/repeated.txt")).toContain("compress me");
		expect(findEntry(index, "plain.txt").mtimeMs).toBeNumber();
	});

	test.each([
		["zip-bzip2.zip", "BZIP2 (12)"],
		["zip-lzma.zip", "LZMA (14)"],
		["zip-zstd.zip", "deprecated Zstandard (20)"],
		["zip-zstd93.zip", "Zstandard (93)"],
		["zip-xz.zip", "XZ (95)"],
	])("extracts %s using %s", async fixtureName => {
		expect(await memberText(await entries(fixtureName), "nested/repeated.txt")).toBe(
			`${"compress me ".repeat(8).trim()}\n`,
		);
	});

	test.each([
		["ZIP64 entry metadata", "zip-zip64.zip", "zip64.txt", "zip64 payload\n"],
		["data descriptors", "zip-descriptor.zip", "descriptor.txt", "descriptor payload\n".repeat(8)],
		["windows-1252 names", "zip-legacy-name.zip", "café.txt", "legacy name\n"],
	])("reads %s", async (_name, fixtureName, memberPath, expected) => {
		expect(await memberText(await entries(fixtureName), memberPath)).toBe(expected);
	});

	test("surfaces Unix modes and resolves a symlink whose payload is read while indexing", async () => {
		const index = await entries("zip-symlink-mode.zip");
		const executable = findEntry(index, "bin/run.sh");
		expect(executable.mode! & 0o170000).toBe(0o100000);
		expect(executable.mode! & 0o111).toBe(0o111);
		expect(executable.mtimeMs).toBeNumber();
		const link = findEntry(index, "current");
		expect(link.mode! & 0o170000).toBe(0o120000);
		expect(link.storage).toEqual({ type: "link", targetPath: "bin/run.sh", resolveTarget: true });
		expect(DECODER.decode((await new ArchiveReader("zip", index).readFile("current")).bytes)).toContain("zip mode");
	});
});

test("encodeZip round-trips lazily and rejects unsafe paths", async () => {
	const repeated = "highly compressible ".repeat(30);
	const encoded = await encodeZip([
		["small.bin", new Uint8Array([0, 1, 2, 255])],
		["nested/repeated.txt", new TextEncoder().encode(repeated)],
	] as const);
	expect(sniffZip(encoded)).toBe(true);
	expect(await readMember(findEntry(await entries(encoded), "small.bin"))).toEqual(new Uint8Array([0, 1, 2, 255]));
	await expect(encodeZip([["../escape", new Uint8Array()]] as const)).rejects.toBeInstanceOf(ArchiveError);
});

test("encodeZip emits interoperable ZIP64 end records at the 16-bit entry-count boundary", async () => {
	const index = await entries(
		await encodeZip(Array.from({ length: 0xffff }, (_, i) => [`empty-${i}`, new Uint8Array()] as const)),
	);
	expect(index).toHaveLength(0xffff);
	expect(findEntry(index, "empty-65534").size).toBe(0);
});

test("drops traversal names and rejects encryption, truncation, unsupported methods, and corrupt payloads", async () => {
	expect(await entries("zip-traversal.zip")).toEqual([]);
	await expect(entries("zip-encrypted.zip")).rejects.toThrow("Encrypted ZIP member");
	await expect(entries((await fixture("zip-basic.zip")).subarray(0, 40))).rejects.toBeInstanceOf(ArchiveError);

	// Method 9 in both the local header and the central directory record.
	const unsupported = (await fixture("zip-descriptor.zip")).slice();
	const centralOffset = indexOfBytes(unsupported, Uint8Array.of(0x50, 0x4b, 0x01, 0x02));
	unsupported.set([9, 0], 8);
	unsupported.set([9, 0], centralOffset + 10);
	await expect(readMember(findEntry(await entries(unsupported), "descriptor.txt"))).rejects.toThrow(
		"Unsupported ZIP compression method 9",
	);

	const corrupt = (await fixture("zip-basic.zip")).slice();
	const view = new DataView(corrupt.buffer);
	corrupt[30 + view.getUint16(26, true) + view.getUint16(28, true)] ^= 1;
	await expect(readMember(findEntry(await entries(corrupt), "plain.txt"))).rejects.toThrow("CRC mismatch");
});

test("enforces entry, index, and path limits before metadata-driven work, and member size on extraction", async () => {
	await expectLimitFailures("zip", readZip, "zip-basic.zip", [
		[{ maxEntries: 1 }, ArchiveError],
		[{ maxIndexSize: 8 }, ArchiveError],
		[{ maxPathBytes: 4 }, ArchiveError],
		[{ maxMemberSize: 8 }, "too large to extract"],
	]);
});

test("lists oversized members and reads a selected small member without extracting its neighbor", async () => {
	const bytes = await encodeZip([
		["large.log", ENCODER.encode("large log ".repeat(1000))],
		["evidence/state.json", ENCODER.encode('{"locked":true}')],
	]);
	const source = countingSource(bytes);
	const limits = { ...DEFAULT_ARCHIVE_LIMITS, maxMemberSize: 64 };
	const entries = await readZip(source, { limits });
	const reader = new ArchiveReader("zip", entries, limits);

	expect(reader.listDirectory().map(entry => entry.name)).toEqual(["evidence", "large.log"]);
	expect(reader.getNode("large.log")?.size).toBe(10_000);
	source.reads.length = 0;
	expect(DECODER.decode((await reader.readFile("evidence/state.json")).bytes)).toBe('{"locked":true}');
	// A member read touches only its local header and payload, not the large log.
	expect(source.reads).toHaveLength(2);
	const readsBeforeRejection = source.reads.length;
	await expect(reader.readFile("large.log")).rejects.toBeInstanceOf(ArchiveError);
	await expect(readMember(findEntry(entries, "large.log"))).rejects.toBeInstanceOf(ArchiveError);
	expect(source.reads).toHaveLength(readsBeforeRejection);
});

test("bounds actual inflation even when the central directory understates the decoded size", async () => {
	const bytes = await encodeZip([["bomb.log", ENCODER.encode("bomb".repeat(1024))]]);
	const central = indexOfBytes(bytes, Uint8Array.of(0x50, 0x4b, 0x01, 0x02));
	new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(central + 24, 32, true);
	const reader = await openArchive({ bytes, format: "zip" }, { limits: { maxMemberSize: 128 } });

	expect(reader.listDirectory().map(entry => [entry.name, entry.size])).toEqual([["bomb.log", 32]]);
	await expect(reader.readFile("bomb.log")).rejects.toBeInstanceOf(ArchiveError);
});

test("caps total expanded bytes when a ZIP is fully materialized", async () => {
	const bytes = await encodeZip([
		["a.txt", ENCODER.encode("a".repeat(48))],
		["b.txt", ENCODER.encode("b".repeat(48))],
	]);
	const limits = { ...DEFAULT_ARCHIVE_LIMITS, maxMemberSize: 64, maxInMemorySize: 80 };
	const reader = await openArchive({ bytes, format: "zip" }, { limits });
	expect(DECODER.decode((await reader.readFile("b.txt")).bytes)).toBe("b".repeat(48));
	await expect(readArchiveEntries({ bytes, format: "zip" }, { limits })).rejects.toBeInstanceOf(ArchiveError);
});
