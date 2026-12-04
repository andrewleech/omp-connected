// Source-worker view of the destination, reached only through the hub's worker
// relay routes: `POST /worker/helper` carries one helper request and its reply,
// `POST /worker/put` carries one chunk of one staged file. There is no direct
// network path to the destination host.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { HubRelayFailure, type HubTransferClient, isRecord } from "./hub-client.js";

/** Version of the helper request protocol this worker speaks. */
export const TRANSFER_PROTOCOL = 3;
/** Bytes per `transfer.put` chunk; the same limit as `files.write`. */
export const PUT_CHUNK_BYTES = 256 * 1024;

const DEFAULT_HELPER_TIMEOUT_MS = 120_000;
const DEFAULT_PUT_TIMEOUT_MS = 60_000;

export type RelayErrorCode =
	/** No live agent on the destination host (hub 503). */
	| "offline"
	| "timeout"
	| "network"
	| "unauthorised"
	/** The hub or the helper answered with something outside the protocol. */
	| "bad-reply"
	/** The hub or the destination refused the request; repeating it will not help. */
	| "rejected"
	| "aborted"
	/** The local file changed while it was being sent. */
	| "changed";

export class RelayError extends Error {
	constructor(
		readonly code: RelayErrorCode,
		message: string,
		/** True when repeating the call may succeed (connection loss, timeout, destination offline). */
		readonly retryable = false,
		/** The `code` the hub or destination reported, when there was one. */
		readonly remoteCode?: string,
	) {
		super(message);
		this.name = "RelayError";
	}
}

export type HelperReply = { ok: true; [key: string]: unknown } | { ok: false; code: string; message: string };

export interface CallOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface PutFileOptions {
	/** Local file to send. */
	file: string;
	/** Path relative to the operation's stage directory on the destination, for example `archive/session.tar`. */
	stagePath: string;
	/** The file must hash to this when sent, else the send fails with `changed`. */
	expectedSha256?: string;
	/** Permission bits of the source file, as a decimal number; the destination applies `(mode & 0o777) | 0o600`. */
	mode?: number;
	signal?: AbortSignal;
	/** Extra whole-file attempts after a retryable failure; each restarts at offset 0. Default 3. */
	retries?: number;
	backoffMs?: number;
	timeoutMs?: number;
	/** Called after each chunk with the bytes of this file sent so far. */
	onProgress?: (sent: number) => void;
}

export interface PutResult {
	bytes: number;
	sha256: string;
	attempts: number;
}

export interface Relay {
	/** Sends one helper request through the hub and returns the helper's reply (`ok: false` replies are returned, not thrown). */
	callHelper(request: { op: string; [key: string]: unknown }, options?: CallOptions): Promise<HelperReply>;
	/** Uploads a file in `PUT_CHUNK_BYTES` chunks with a sha256 on the final chunk; a retry restarts the file at offset 0. */
	putFile(options: PutFileOptions): Promise<PutResult>;
}

function messageOf(body: unknown, fallback: string): string {
	return isRecord(body) && typeof body.error === "string" ? body.error.slice(0, 500) : fallback;
}

function remoteCodeOf(body: unknown): string | undefined {
	return isRecord(body) && typeof body.code === "string" ? body.code.slice(0, 128) : undefined;
}

/** Maps a non-200 relay answer to an error. 503 is the hub's `destination-offline`, 504 a destination timeout. */
function refusal(status: number, body: unknown): RelayError {
	const remote = remoteCodeOf(body);
	if (status === 503) return new RelayError("offline", messageOf(body, "the destination host has no connected agent"), true, remote);
	if (status === 504) return new RelayError("timeout", messageOf(body, "the destination did not answer in time"), true, remote);
	if (status === 429 || status >= 500) return new RelayError("network", messageOf(body, `the hub answered ${status}`), true, remote);
	return new RelayError("rejected", messageOf(body, `the hub refused the request (${status})`), false, remote);
}

function transportFailure(error: unknown): RelayError {
	if (error instanceof RelayError) return error;
	if (error instanceof HubRelayFailure) {
		switch (error.kind) {
			case "aborted":
				return new RelayError("aborted", error.message);
			case "timeout":
				return new RelayError("timeout", error.message, true);
			case "network":
				return new RelayError("network", error.message, true);
			default:
				return new RelayError("unauthorised", error.message);
		}
	}
	return new RelayError("network", error instanceof Error ? error.message : String(error), true);
}

function parseReply(body: unknown): HelperReply {
	const reply = isRecord(body) ? body.reply : undefined;
	if (!isRecord(reply)) throw new RelayError("bad-reply", "the relay answer has no helper reply");
	if (reply.ok === true) return reply as HelperReply;
	if (reply.ok === false && typeof reply.code === "string" && typeof reply.message === "string") {
		return { ok: false, code: reply.code.slice(0, 128), message: reply.message.slice(0, 2000) };
	}
	throw new RelayError("bad-reply", "the helper reply has no valid ok field");
}

async function readFully(handle: FileHandle, buffer: Buffer, length: number, position: number): Promise<void> {
	let filled = 0;
	while (filled < length) {
		const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
		if (bytesRead === 0) throw new RelayError("changed", "the file shrank while it was being sent");
		filled += bytesRead;
	}
}

export function createRelay(client: HubTransferClient, options: { sleep?: (ms: number) => Promise<void> } = {}): Relay {
	const sleep = options.sleep ?? Bun.sleep;

	async function post(path: string, init: { query?: Record<string, string>; json?: unknown; body?: Uint8Array; signal?: AbortSignal; timeoutMs: number }): Promise<unknown> {
		let response: { status: number; body: unknown };
		try {
			response = await client.relay("POST", path, init);
		} catch (error) {
			throw transportFailure(error);
		}
		if (response.status !== 200) throw refusal(response.status, response.body);
		return response.body;
	}

	async function putOnce(opts: PutFileOptions): Promise<PutResult> {
		// A path that is a symlink at send time is refused, whatever the plan said about it.
		let handle: FileHandle;
		try {
			handle = await open(opts.file, constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ELOOP") {
				throw new RelayError("rejected", `${opts.stagePath} is a symlink and is not sent`);
			}
			throw error;
		}
		try {
			const { size } = await handle.stat();
			const hash = createHash("sha256");
			const buffer = Buffer.alloc(PUT_CHUNK_BYTES);
			let offset = 0;
			let digest = "";
			do {
				if (opts.signal?.aborted) throw new RelayError("aborted", "the upload was aborted");
				const length = Math.min(PUT_CHUNK_BYTES, size - offset);
				await readFully(handle, buffer, length, offset);
				const chunk = buffer.subarray(0, length);
				hash.update(chunk);
				const final = offset + length >= size;
				if (final) {
					digest = hash.digest("hex");
					if (opts.expectedSha256 !== undefined && digest !== opts.expectedSha256) {
						throw new RelayError("changed", `${opts.stagePath} changed since it was planned`);
					}
				}
				const body = await post("/put", {
					query: {
						stagePath: opts.stagePath,
						offset: String(offset),
						final: final ? "1" : "0",
						...(opts.mode !== undefined && { mode: String(opts.mode & 0o777) }),
						...(final && { sha256: digest }),
					},
					body: chunk,
					signal: opts.signal,
					timeoutMs: opts.timeoutMs ?? DEFAULT_PUT_TIMEOUT_MS,
				});
				if (!isRecord(body) || body.ok !== true || typeof body.size !== "number") {
					throw new RelayError("bad-reply", "the destination did not confirm the chunk");
				}
				if (final && body.size !== size) throw new RelayError("bad-reply", `the destination holds ${body.size} bytes of ${opts.stagePath}, expected ${size}`);
				offset += length;
				opts.onProgress?.(offset);
			} while (offset < size);
			if ((await handle.stat()).size !== size) throw new RelayError("changed", `${opts.stagePath} changed while it was being sent`);
			return { bytes: size, sha256: digest, attempts: 1 };
		} finally {
			await handle.close();
		}
	}

	return {
		async callHelper(request, callOptions = {}) {
			const body = await post("/helper", {
				json: { request: { ...request, protocol: TRANSFER_PROTOCOL } },
				signal: callOptions.signal,
				timeoutMs: callOptions.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS,
			});
			return parseReply(body);
		},
		async putFile(opts) {
			const retries = opts.retries ?? 3;
			for (let attempt = 1; ; attempt++) {
				try {
					return { ...(await putOnce(opts)), attempts: attempt };
				} catch (error) {
					const failure = transportFailure(error);
					if (!failure.retryable || attempt > retries) throw failure;
					await sleep((opts.backoffMs ?? 1000) * attempt);
				}
			}
		},
	};
}
