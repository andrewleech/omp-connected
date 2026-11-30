import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTar, readTarData, TarError, TarWriter, TAR_BLOCK } from "../../../src/transfer/tar.js";

const LIMITS = { maxEntries: 100, maxEntryBytes: 10 * 1024 * 1024 };
let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "tar-test-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function readAll(file: string): Promise<Map<string, Buffer>> {
	const handle = await open(file, "r");
	try {
		const entries = await listTar(handle, (await stat(file)).size, LIMITS);
		const out = new Map<string, Buffer>();
		for (const entry of entries) {
			const chunks: Buffer[] = [];
			await readTarData(handle, entry, async (chunk) => void chunks.push(chunk));
			out.set(entry.name, Buffer.concat(chunks));
		}
		return out;
	} finally {
		await handle.close();
	}
}

async function listError(file: string, limits = LIMITS): Promise<string> {
	const handle = await open(file, "r");
	try {
		await listTar(handle, (await stat(file)).size, limits);
		return "";
	} catch (error) {
		expect(error).toBeInstanceOf(TarError);
		return (error as Error).message;
	} finally {
		await handle.close();
	}
}

async function build(entries: [string, Buffer][]): Promise<string> {
	const file = join(dir, `a-${Math.random().toString(36).slice(2)}.tar`);
	const writer = await TarWriter.create(file);
	for (const [name, buffer] of entries) await writer.addFile(name, { buffer });
	await writer.finish();
	return file;
}

describe("TarWriter and listTar", () => {
	test("round trips files, including empty ones and sizes on a block boundary", async () => {
		const exact = Buffer.alloc(TAR_BLOCK, 7);
		const file = await build([
			["a.txt", Buffer.from("hello")],
			["empty", Buffer.alloc(0)],
			["exact", exact],
			["dir/nested/b.bin", Buffer.from([0, 1, 2, 255])],
		]);
		const read = await readAll(file);
		expect([...read.keys()]).toEqual(["a.txt", "empty", "exact", "dir/nested/b.bin"]);
		expect(read.get("a.txt")?.toString()).toBe("hello");
		expect(read.get("empty")?.length).toBe(0);
		expect(read.get("exact")?.equals(exact)).toBe(true);
		expect([...(read.get("dir/nested/b.bin") ?? [])]).toEqual([0, 1, 2, 255]);
		expect((await stat(file)).size % TAR_BLOCK).toBe(0);
	});

	test("names longer than 100 bytes and non-ASCII names use PAX path records", async () => {
		const long = `artifacts/${"d".repeat(120)}/${"é".repeat(60)}.jsonl`;
		const longer = `artifacts/${"x".repeat(300)}`;
		const file = await build([
			[long, Buffer.from("one")],
			[longer, Buffer.from("two")],
			["after", Buffer.from("three")],
		]);
		const read = await readAll(file);
		expect(read.get(long)?.toString()).toBe("one");
		expect(read.get(longer)?.toString()).toBe("two");
		expect(read.get("after")?.toString()).toBe("three");
	});

	test("copies a file source in chunks and fails when it shrinks", async () => {
		const big = Buffer.alloc(2.5 * 1024 * 1024, 1);
		big[big.length - 1] = 9;
		const source = join(dir, "big.bin");
		await writeFile(source, big);
		const file = join(dir, "from-path.tar");
		const writer = await TarWriter.create(file);
		await writer.addFile("big.bin", { path: source, size: big.length });
		await writer.finish();
		const read = await readAll(file);
		expect(read.get("big.bin")?.equals(big)).toBe(true);

		const shrunk = await TarWriter.create(join(dir, "shrunk.tar"));
		await expect(shrunk.addFile("big.bin", { path: source, size: big.length + 10 })).rejects.toThrow("shrank");
		await shrunk.abort();
	});

	test("refuses to overwrite an existing archive file", async () => {
		const file = join(dir, "exists.tar");
		await writeFile(file, "x");
		await expect(TarWriter.create(file)).rejects.toThrow();
	});

	test("enforces the entry count and entry size limits", async () => {
		const file = await build([
			["a", Buffer.from("1")],
			["b", Buffer.from("22")],
			["c", Buffer.from("333")],
		]);
		expect(await listError(file, { maxEntries: 2, maxEntryBytes: 100 })).toContain("more than 2 entries");
		expect(await listError(file, { maxEntries: 10, maxEntryBytes: 2 })).toContain("larger than the 2 byte limit");
	});
});

describe("listTar rejects malformed or unsafe archives", () => {
	test("a flipped header byte fails the checksum", async () => {
		const file = await build([["a", Buffer.from("data")]]);
		const bytes = await readFile(file);
		bytes[3] = (bytes[3] as number) ^ 0xff;
		await writeFile(file, bytes);
		expect(await listError(file)).toContain("checksum");
	});

	test("an archive cut inside an entry or before the end marker is refused", async () => {
		const file = await build([["a", Buffer.alloc(2000, 1)]]);
		const bytes = await readFile(file);
		await writeFile(file, bytes.subarray(0, TAR_BLOCK + 600));
		expect(await listError(file)).toContain("ends inside an entry");
		await writeFile(file, bytes.subarray(0, TAR_BLOCK + 2048));
		expect(await listError(file)).toContain("no end marker");
	});

	for (const [flag, label] of [
		["1", "hard link"],
		["2", "symlink"],
		["3", "character device"],
		["4", "block device"],
		["5", "directory"],
		["6", "fifo"],
		["g", "global PAX header"],
	] as const) {
		test(`an entry of type ${label} is refused`, async () => {
			const file = await build([["a", Buffer.from("data")]]);
			const bytes = await readFile(file);
			bytes[156] = flag.charCodeAt(0);
			let sum = 0;
			for (let i = 0; i < TAR_BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (bytes[i] as number);
			bytes.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
			await writeFile(file, bytes);
			expect(await listError(file)).toContain("unsupported entry type");
		});
	}
});
