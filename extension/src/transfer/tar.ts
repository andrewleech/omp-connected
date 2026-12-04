// Minimal tar (ustar with PAX path records) for session archives. The writer emits regular
// files only. The reader accepts regular files and the PAX path/size headers and refuses
// every other entry type, so an archive cannot carry links, devices or directories.

import { type FileHandle, open } from "node:fs/promises";

export const TAR_BLOCK = 512;
const COPY_CHUNK = 1024 * 1024;
const MAX_PAX_BYTES = 64 * 1024;
const MAX_USTAR_SIZE = 0o77777777777;

export class TarError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TarError";
	}
}

export interface TarEntry {
	name: string;
	size: number;
	/** Byte offset of the entry's data in the archive. */
	offset: number;
}

export interface TarLimits {
	/** Memory bound for the header list: more entries than this are refused. */
	maxEntries: number;
}

function octal(value: number, width: number): Buffer {
	if (!Number.isSafeInteger(value) || value < 0 || value.toString(8).length > width - 1) throw new TarError("value does not fit a tar field");
	return Buffer.from(`${value.toString(8).padStart(width - 1, "0")}\0`, "latin1");
}

function header(name: string, size: number, typeflag: string): Buffer {
	const block = Buffer.alloc(TAR_BLOCK);
	const nameBytes = Buffer.from(name, "utf8");
	nameBytes.copy(block, 0, 0, Math.min(nameBytes.length, 100));
	octal(typeflag === "x" ? 0o644 : 0o600, 8).copy(block, 100);
	octal(0, 8).copy(block, 108);
	octal(0, 8).copy(block, 116);
	octal(size, 12).copy(block, 124);
	octal(Math.floor(Date.now() / 1000), 12).copy(block, 136);
	block.fill(0x20, 148, 156);
	block.write(typeflag, 156, "latin1");
	block.write("ustar\0", 257, "latin1");
	block.write("00", 263, "latin1");
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	return block;
}

function paxRecord(key: string, value: string): Buffer {
	const body = ` ${key}=${value}\n`;
	let length = Buffer.byteLength(body);
	while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
	return Buffer.from(`${length}${body}`, "utf8");
}

export type TarSource = { buffer: Buffer } | { path: string; size: number } | { handle: FileHandle; size: number };

/** Writes regular files to a tar file. Call `finish` once. */
export class TarWriter {
	#handle: FileHandle | undefined;
	#position = 0;

	private constructor(handle: FileHandle) {
		this.#handle = handle;
	}

	static async create(path: string): Promise<TarWriter> {
		return new TarWriter(await open(path, "wx", 0o600));
	}

	get bytes(): number {
		return this.#position;
	}

	async #write(data: Buffer): Promise<void> {
		const handle = this.#handle;
		if (!handle) throw new TarError("the tar writer is closed");
		let done = 0;
		while (done < data.length) {
			const { bytesWritten } = await handle.write(data, done, data.length - done, this.#position + done);
			done += bytesWritten;
		}
		this.#position += data.length;
	}

	async addFile(name: string, source: TarSource): Promise<void> {
		const size = "buffer" in source ? source.buffer.length : source.size;
		if (name === "" || name.includes("\0")) throw new TarError("invalid member name");
		const records: Buffer[] = [];
		if (Buffer.byteLength(name) > 100) records.push(paxRecord("path", name));
		// The ustar size field holds at most 8 GiB - 1; a PAX record carries larger sizes.
		const oversize = size > MAX_USTAR_SIZE;
		if (oversize) records.push(paxRecord("size", String(size)));
		if (records.length > 0) {
			const pax = Buffer.concat(records);
			await this.#write(header(`PaxHeader/${this.#position}`, pax.length, "x"));
			await this.#write(pax);
			await this.#write(Buffer.alloc((TAR_BLOCK - (pax.length % TAR_BLOCK)) % TAR_BLOCK));
		}
		await this.#write(header(name, oversize ? 0 : size, "0"));
		if ("buffer" in source) {
			await this.#write(source.buffer);
		} else {
			const input = "handle" in source ? source.handle : await open(source.path, "r");
			try {
				const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK, Math.max(size, 1)));
				let remaining = size;
				while (remaining > 0) {
					const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, remaining), null);
					if (bytesRead === 0) throw new TarError(`${name} shrank while it was archived`);
					await this.#write(chunk.subarray(0, bytesRead));
					remaining -= bytesRead;
				}
			} finally {
				if (!("handle" in source)) await input.close();
			}
		}
		await this.#write(Buffer.alloc((TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK));
	}

	async finish(): Promise<void> {
		const handle = this.#handle;
		if (!handle) return;
		this.#handle = undefined;
		try {
			const end = Buffer.alloc(TAR_BLOCK * 2);
			let done = 0;
			while (done < end.length) {
				const { bytesWritten } = await handle.write(end, done, end.length - done, this.#position + done);
				done += bytesWritten;
			}
			this.#position += end.length;
			await handle.sync();
		} finally {
			await handle.close();
		}
	}

	/** Closes without the end marker; the caller removes the partial file. */
	async abort(): Promise<void> {
		const handle = this.#handle;
		this.#handle = undefined;
		await handle?.close().catch(() => undefined);
	}
}

function field(block: Buffer, start: number, end: number): string {
	const slice = block.subarray(start, end);
	const nul = slice.indexOf(0);
	return slice.subarray(0, nul < 0 ? slice.length : nul).toString("utf8");
}

function parseOctal(block: Buffer, start: number, end: number, label: string): number {
	const text = block.subarray(start, end).toString("latin1").replace(/[\0 ]+$/, "").trim();
	if (!/^[0-7]+$/.test(text)) throw new TarError(`bad ${label} field`);
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value)) throw new TarError(`bad ${label} field`);
	return value;
}

function checksumOk(block: Buffer): boolean {
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (block[i] as number);
	return sum === parseOctal(block, 148, 156, "checksum");
}

function parsePax(data: Buffer): Map<string, string> {
	const records = new Map<string, string>();
	let at = 0;
	while (at < data.length) {
		const space = data.indexOf(0x20, at);
		const length = space < 0 ? Number.NaN : Number(data.subarray(at, space).toString("latin1"));
		if (!Number.isInteger(length) || length < 1 || at + length > data.length || data[at + length - 1] !== 0x0a) throw new TarError("bad PAX record");
		const text = data.subarray(space + 1, at + length - 1).toString("utf8");
		const eq = text.indexOf("=");
		if (eq < 1) throw new TarError("bad PAX record");
		records.set(text.slice(0, eq), text.slice(eq + 1));
		at += length;
	}
	return records;
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	let done = 0;
	while (done < length) {
		const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
		if (bytesRead === 0) throw new TarError("the archive ends inside an entry");
		done += bytesRead;
	}
	return buffer;
}

/**
 * Reads every header of the tar in `handle` without touching entry data, and returns the regular
 * files. Any other entry type, a bad checksum, a truncated entry, or a limit overrun throws.
 */
export async function listTar(handle: FileHandle, fileSize: number, limits: TarLimits): Promise<TarEntry[]> {
	const entries: TarEntry[] = [];
	let position = 0;
	let pax: Map<string, string> | undefined;
	for (;;) {
		if (position + TAR_BLOCK > fileSize) throw new TarError("the archive has no end marker");
		const block = await readAt(handle, position, TAR_BLOCK);
		if (block.every((byte) => byte === 0)) return entries;
		if (!checksumOk(block)) throw new TarError("bad header checksum");
		const typeflag = String.fromCharCode(block[156] as number);
		const headerSize = parseOctal(block, 124, 136, "size");
		const dataStart = position + TAR_BLOCK;
		const padded = Math.ceil(headerSize / TAR_BLOCK) * TAR_BLOCK;
		if (dataStart + padded > fileSize) throw new TarError("the archive ends inside an entry");
		if (typeflag === "x") {
			if (pax !== undefined) throw new TarError("two PAX headers in a row");
			if (headerSize > MAX_PAX_BYTES) throw new TarError("PAX header too large");
			pax = parsePax(await readAt(handle, dataStart, headerSize));
			position = dataStart + padded;
			continue;
		}
		if (typeflag !== "0" && typeflag !== "\0") throw new TarError(`unsupported entry type '${typeflag === "\0" ? "NUL" : typeflag}'`);
		let name = field(block, 0, 100);
		const prefix = field(block, 345, 500);
		if (prefix !== "") name = `${prefix}/${name}`;
		let size = headerSize;
		if (pax) {
			name = pax.get("path") ?? name;
			const paxSize = pax.get("size");
			if (paxSize !== undefined) {
				if (!/^\d+$/.test(paxSize)) throw new TarError("bad PAX size");
				size = Number(paxSize);
			}
			pax = undefined;
		}
		const dataPadded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
		if (dataStart + dataPadded > fileSize) throw new TarError("the archive ends inside an entry");
		if (entries.length >= limits.maxEntries) throw new TarError(`the archive has more than ${limits.maxEntries} entries`);
		entries.push({ name, size, offset: dataStart });
		position = dataStart + dataPadded;
	}
}

/** Passes `entry`'s data to `sink` in chunks of at most 1 MiB. */
export async function readTarData(handle: FileHandle, entry: TarEntry, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
	let done = 0;
	while (done < entry.size) {
		const chunk = await readAt(handle, entry.offset + done, Math.min(COPY_CHUNK, entry.size - done));
		await sink(chunk);
		done += chunk.length;
	}
}
