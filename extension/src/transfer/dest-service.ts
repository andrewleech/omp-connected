// Destination half of send-to-host over the hub (`transfer.dest.v1`): the extension on the
// receiving host runs the transfer helper for the source worker, accepts staged file chunks
// and reports its own policy. `transfer.helper` and `transfer.put` refuse unless this host's
// `transfer.json` sets `acceptIncoming`. The hub relays them; nothing here trusts the caller
// beyond that. Error messages carry fixed text, never host paths.

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type Stats, constants as fsConstants, createReadStream, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcCode, RpcError, paramsRecord } from "../protocol.js";
import { type TransferConfig, TransferConfigError, loadTransferConfig, resolvePolicy } from "./config.js";
import { OPERATION_ID_PATTERN, OperationJournal, type OperationRecord, defaultJournalDir } from "./journal.js";

/** Largest decoded chunk, the same limit as `files.write`. */
export const MAX_PUT_CHUNK_BYTES = 256 * 1024;
/** One helper call, from spawn to reply. */
export const HELPER_TIMEOUT_MS = 10 * 60_000;
export const MAX_HELPER_REPLY_BYTES = 4 * 1024 * 1024;
/** The helper refuses larger requests. */
export const MAX_HELPER_REQUEST_BYTES = 1024 * 1024;
/** Helper calls running at once for one operation, and across all operations. */
export const MAX_HELPERS_PER_OPERATION = 1;
export const MAX_HELPERS_TOTAL = 4;
/** Files (including in-flight ones) one operation may stage. */
export const MAX_STAGED_FILES = 100_000;
/** Free space that must remain after the declared total has been staged. */
export const FREE_SPACE_MARGIN_BYTES = 1024 ** 3;
/** A ledger untouched this long is dropped; the next put rebuilds it from disk. */
export const LEDGER_IDLE_MS = 60 * 60_000;
/** A chunk-file lock older than this is taken over. */
export const PART_LOCK_STALE_MS = 10 * 60_000;
const PART_LOCK_WAIT_MS = 5_000;
const PART_LOCK_POLL_MS = 25;

/** The helper operations the hub relays; anything else is refused here too. */
export const HELPER_OPS: readonly string[] = [
	"hello",
	"inspect",
	"prepare",
	"stage-dir",
	"stage-status",
	"import-session",
	"publish-project",
	"rollback",
	"launch",
	"cancel-launch",
	"verify-arrival",
	"status",
	"restore-project",
	"complete",
	"cleanup",
];
/** Operations after which the staged data of an operation is gone or being redeclared. */
const LEDGER_RESET_OPS: readonly string[] = ["stage-dir", "rollback", "complete", "cleanup"];

const MAX_STAGE_PATH_LENGTH = 4096;
const MAX_STAGE_COMPONENT_LENGTH = 255;
/** Top-level stage directories the worker may write into. */
const STAGE_ROOTS: readonly string[] = ["archive", "project"];
/** In-flight chunks and their lock files live here, under the stage root and outside both `STAGE_ROOTS`. */
const PARTS_DIR = ".parts";
const LOCK_SUFFIX = ".lock";
const STAGE_TOTAL_FILE = "stage.json";
const MAX_STAGE_TOTAL_FILE_BYTES = 4096;
const RESERVED_OPERATION_IDS: readonly string[] = ["plans", "plan-requests"];
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_PATTERN = /[\x00-\x1f\x7f]/;

export interface HelperRunResult {
	/** Exit code, or null when the process was killed or never started. */
	code: number | null;
	stdout: string;
	timedOut: boolean;
	/** The helper wrote more than the stdout limit. */
	truncated: boolean;
	/** Set when the process could not be started. */
	error?: string;
}

/** Runs the helper executable with `stdin` as its request. Injectable for tests. */
export type HelperRunner = (
	argv: readonly string[],
	stdin: string,
	options: { timeoutMs: number; maxStdoutBytes: number },
) => Promise<HelperRunResult>;

/**
 * Runs `argv` in its own process group, so a timeout or an oversize reply kills the helper
 * and everything it started, not just the helper itself.
 */
export const spawnHelper: HelperRunner = (argv, stdin, { timeoutMs, maxStdoutBytes }) => {
	const { promise, resolve } = Promise.withResolvers<HelperRunResult>();
	const [command, ...args] = argv;
	const chunks: Buffer[] = [];
	let size = 0;
	let timedOut = false;
	let truncated = false;
	let settled = false;
	let child: ChildProcess | undefined;
	const killGroup = (): void => {
		const pid = child?.pid;
		try {
			if (pid === undefined) throw new Error("no pid");
			process.kill(-pid, "SIGKILL");
		} catch {
			child?.kill("SIGKILL");
		}
	};
	const timer = setTimeout(() => {
		timedOut = true;
		killGroup();
	}, timeoutMs);
	const finish = (code: number | null, error?: string): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), timedOut, truncated, ...(error ? { error } : {}) });
	};
	try {
		child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], detached: true });
	} catch (error) {
		finish(null, errorCode(error));
		return promise;
	}
	child.stdout?.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > maxStdoutBytes) {
			truncated = true;
			killGroup();
			return;
		}
		chunks.push(chunk);
	});
	child.stdin?.on("error", () => undefined);
	child.stdin?.end(stdin);
	child.once("error", (error) => finish(null, errorCode(error)));
	child.once("close", (code) => finish(code));
	return promise;
};

function errorCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" ? code : "spawn failed";
}

/** The `ompc-transfer-helper` launcher shipped next to `ompc`. */
export function defaultHelperPath(): string {
	return fileURLToPath(new URL("../../bin/ompc-transfer-helper", import.meta.url));
}

/**
 * True when `acceptIncoming` is set in config and the helper executable exists. An invalid
 * config (for example `acceptIncoming` without `allowedRoots`) makes the host unavailable.
 */
export async function isDestAvailable(
	options: { loadConfig?: () => Promise<TransferConfig>; helperPath?: string } = {},
): Promise<boolean> {
	let config: TransferConfig;
	try {
		config = await (options.loadConfig ?? (() => loadTransferConfig()))();
	} catch (error) {
		if (error instanceof TransferConfigError) return false;
		throw error;
	}
	return config.acceptIncoming && existsSync(options.helperPath ?? defaultHelperPath());
}

export interface DestInfo {
	home: string;
	hostId: string;
	acceptIncoming: boolean;
	/** `allowedRoots` with `~` resolved against `home`; empty when the host does not accept transfers. */
	allowedRoots: string[];
	hasHelper: boolean;
	/** Why this host cannot receive, when it cannot. */
	reason?: string;
}

export interface DestServiceDeps {
	/** `user@host` of this machine, as registered with the hub. */
	hostId: string;
	home?: string;
	loadConfig?: () => Promise<TransferConfig>;
	journalDir?: string;
	helperPath?: string;
	runHelper?: HelperRunner;
	helperTimeoutMs?: number;
	/** Files one operation may stage; default `MAX_STAGED_FILES`. */
	maxFiles?: number;
	/** Free bytes on the filesystem holding `dir`, or null when unknown. */
	freeBytes?: (dir: string) => Promise<number | null>;
	/** Milliseconds clock for ledger eviction. */
	now?: () => number;
	/** How long a put waits for another writer of the same chunk file. */
	lockWaitMs?: number;
	lockStaleMs?: number;
	logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

export interface DestService {
	helper(params: unknown): Promise<Record<string, unknown>>;
	put(params: unknown): Promise<{ ok: true; size: number }>;
	info(params?: unknown): Promise<DestInfo>;
}

interface Ledger {
	/** Bytes held per file (`f:<stage path>`) and per in-flight chunk file (`p:<name>`). */
	entries: Map<string, number>;
	total: number;
	/** Identity of the stage directory the ledger describes. */
	ino: number;
	mtimeMs: number;
	/** When a put last used the ledger. */
	touched: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The components of a stage path: relative, inside `archive/` or `project/`, plain names only. */
function parseStagePath(value: unknown): string[] {
	if (typeof value !== "string" || value === "" || value.length > MAX_STAGE_PATH_LENGTH) {
		throw new RpcError(RpcCode.Invalid, "stagePath must be a non-empty relative path");
	}
	if (CONTROL_PATTERN.test(value)) throw new RpcError(RpcCode.Invalid, "stagePath contains control characters");
	if (value.startsWith("/")) throw new RpcError(RpcCode.Invalid, "stagePath must be relative");
	const parts = value.split("/");
	for (const part of parts) {
		if (part === "" || part === "." || part === ".." || part.length > MAX_STAGE_COMPONENT_LENGTH) {
			throw new RpcError(RpcCode.Invalid, "stagePath has an empty, '.', '..' or overlong segment");
		}
	}
	if (parts.length < 2 || !STAGE_ROOTS.includes(parts[0])) {
		throw new RpcError(RpcCode.Invalid, `stagePath must be a file below ${STAGE_ROOTS.join("/ or ")}/`);
	}
	return parts;
}

function partName(stagePath: string): string {
	return `${createHash("sha256").update(stagePath).digest("hex").slice(0, 32)}.part`;
}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

async function sha256Of(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

async function delay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	await promise;
}

async function statfsFreeBytes(dir: string): Promise<number | null> {
	try {
		const stats = await fs.statfs(dir);
		return Number(stats.bavail) * Number(stats.bsize);
	} catch {
		return null;
	}
}

export function createDestService(deps: DestServiceDeps): DestService {
	const journalDir = deps.journalDir ?? defaultJournalDir();
	const journal = new OperationJournal(journalDir);
	const home = deps.home ?? homedir();
	const loadConfig =
		deps.loadConfig ??
		(() => loadTransferConfig(undefined, { warn: (message) => deps.logger?.warn(message) }));
	const helperPath = deps.helperPath ?? defaultHelperPath();
	const runHelper = deps.runHelper ?? spawnHelper;
	const helperTimeoutMs = deps.helperTimeoutMs ?? HELPER_TIMEOUT_MS;
	const maxFiles = deps.maxFiles ?? MAX_STAGED_FILES;
	const freeBytes = deps.freeBytes ?? statfsFreeBytes;
	const now = deps.now ?? Date.now;
	const lockWaitMs = deps.lockWaitMs ?? PART_LOCK_WAIT_MS;
	const lockStaleMs = deps.lockStaleMs ?? PART_LOCK_STALE_MS;
	const ledgers = new Map<string, Ledger>();
	const queues = new Map<string, Promise<unknown>>();
	/** Helper calls running now, in total and per operation id. */
	const helpersByOperation = new Map<string, number>();
	let helpersRunning = 0;

	/** Replaces the journal directory and the home directory in text that may reach the caller. */
	function scrub(text: string): string {
		let result = text;
		if (journalDir !== "") result = result.split(journalDir).join("<journal>");
		if (home !== "" && home !== "/") result = result.split(home).join("~");
		return result;
	}

	/** Anything that is not already an RpcError becomes fixed text with the error code. */
	function sanitise(error: unknown): RpcError {
		if (error instanceof RpcError) return error;
		const raw = (error as NodeJS.ErrnoException | undefined)?.code;
		const code = typeof raw === "string" ? raw : "unknown";
		deps.logger?.warn("omp-connected: an incoming transfer request failed", { code });
		return new RpcError(RpcCode.Internal, `internal error (${code})`);
	}

	async function readConfig(): Promise<TransferConfig> {
		try {
			return await loadConfig();
		} catch (error) {
			if (error instanceof TransferConfigError) throw new RpcError(RpcCode.Internal, scrub(error.message));
			throw sanitise(error);
		}
	}

	async function requireAccepting(): Promise<TransferConfig> {
		const config = await readConfig();
		if (!config.acceptIncoming) throw new RpcError(RpcCode.Forbidden, "this host does not accept incoming transfers");
		return config;
	}

	async function info(): Promise<DestInfo> {
		const hasHelper = existsSync(helperPath);
		let config: TransferConfig;
		try {
			config = await loadConfig();
		} catch (error) {
			if (error instanceof TransferConfigError) {
				return { home, hostId: deps.hostId, acceptIncoming: false, allowedRoots: [], hasHelper, reason: scrub(error.message) };
			}
			throw sanitise(error);
		}
		const reason = !config.acceptIncoming
			? "this host does not accept incoming transfers"
			: !hasHelper
				? "the transfer helper is not installed"
				: undefined;
		return {
			home,
			hostId: deps.hostId,
			acceptIncoming: config.acceptIncoming,
			allowedRoots: resolvePolicy(config, home).allowedRoots,
			hasHelper,
			...(reason ? { reason } : {}),
		};
	}

	/** The host's own policy: its config, plus every dotfile that sits directly in the home directory. */
	async function policyFor(config: TransferConfig): Promise<{ allowedRoots: string[]; protectedPaths: string[] }> {
		const policy = resolvePolicy(config, home);
		let dotfiles: string[] = [];
		try {
			const entries = await fs.readdir(home, { withFileTypes: true });
			dotfiles = entries
				.filter((entry) => entry.name.startsWith(".") && (entry.isFile() || entry.isSymbolicLink()))
				.map((entry) => join(home, entry.name));
		} catch {
			// An unreadable home leaves the configured and default paths in force.
		}
		return {
			allowedRoots: policy.allowedRoots,
			protectedPaths: [...new Set([...policy.protectedPaths, ...dotfiles])],
		};
	}

	async function helper(params: unknown): Promise<Record<string, unknown>> {
		try {
			return await runHelperRequest(params);
		} catch (error) {
			throw sanitise(error);
		}
	}

	async function runHelperRequest(params: unknown): Promise<Record<string, unknown>> {
		const { request } = paramsRecord(params);
		const config = await requireAccepting();
		if (!isObject(request)) throw new RpcError(RpcCode.Invalid, "request must be an object");
		if (typeof request.op !== "string" || !HELPER_OPS.includes(request.op)) {
			throw new RpcError(RpcCode.Invalid, "unsupported helper operation");
		}
		if (!existsSync(helperPath)) throw new RpcError(RpcCode.NotFound, "the transfer helper is not installed");
		// This host's own policy always replaces whatever the caller supplied.
		const policy = await policyFor(config);
		const body = JSON.stringify({ ...request, policy });
		if (Buffer.byteLength(body) > MAX_HELPER_REQUEST_BYTES) {
			throw new RpcError(RpcCode.Invalid, `request exceeds ${MAX_HELPER_REQUEST_BYTES} bytes`);
		}
		const operationId = typeof request.operationId === "string" ? request.operationId : undefined;
		if (
			helpersRunning >= MAX_HELPERS_TOTAL ||
			(operationId !== undefined && (helpersByOperation.get(operationId) ?? 0) >= MAX_HELPERS_PER_OPERATION)
		) {
			throw new RpcError(RpcCode.Busy, "the transfer helper is busy; retry shortly");
		}
		helpersRunning += 1;
		if (operationId !== undefined) helpersByOperation.set(operationId, (helpersByOperation.get(operationId) ?? 0) + 1);
		let result: HelperRunResult;
		try {
			result = await runHelper([helperPath], body, { timeoutMs: helperTimeoutMs, maxStdoutBytes: MAX_HELPER_REPLY_BYTES });
		} finally {
			helpersRunning -= 1;
			if (operationId !== undefined) {
				const left = (helpersByOperation.get(operationId) ?? 1) - 1;
				if (left <= 0) helpersByOperation.delete(operationId);
				else helpersByOperation.set(operationId, left);
			}
		}
		if (result.error) throw new RpcError(RpcCode.Internal, `could not start the transfer helper (${result.error})`);
		if (result.timedOut) throw new RpcError(RpcCode.Internal, "the transfer helper timed out");
		if (result.truncated) throw new RpcError(RpcCode.Internal, "the transfer helper reply is too large");
		let reply: unknown;
		try {
			reply = JSON.parse(result.stdout);
		} catch {
			throw new RpcError(RpcCode.Internal, `the transfer helper returned an unreadable reply (exit ${result.code})`);
		}
		if (!isObject(reply) || typeof reply.ok !== "boolean") {
			throw new RpcError(RpcCode.Internal, "the transfer helper returned an invalid reply");
		}
		if (operationId !== undefined && LEDGER_RESET_OPS.includes(request.op)) ledgers.delete(operationId);
		if (reply.ok === false && typeof reply.message === "string") return { ...reply, message: scrub(reply.message) };
		return reply;
	}

	/** Serialises `fn` per operation so chunk writes and the byte ledger never interleave in this process. */
	function serial<T>(operationId: string, fn: () => Promise<T>): Promise<T> {
		const previous = queues.get(operationId) ?? Promise.resolve();
		const next = previous.then(fn, fn);
		const tail = next.catch(() => undefined);
		queues.set(operationId, tail);
		void tail.then(() => {
			if (queues.get(operationId) === tail) queues.delete(operationId);
		});
		return next;
	}

	async function realDirectory(dir: string, what: string): Promise<void> {
		let stat: Stats;
		try {
			stat = await fs.lstat(dir);
		} catch (error) {
			if (isMissing(error)) throw new RpcError(RpcCode.NotFound, `${what} does not exist; run stage-dir first`);
			throw error;
		}
		if (!stat.isDirectory()) throw new RpcError(RpcCode.Forbidden, `${what} is not a plain directory`);
	}

	/** Creates missing directories one level at a time and refuses symlinks and files on the way. */
	async function ensureDirectories(root: string, parts: readonly string[]): Promise<void> {
		let current = root;
		for (const part of parts) {
			current = join(current, part);
			let stat: Stats | undefined;
			try {
				stat = await fs.lstat(current);
			} catch (error) {
				if (!isMissing(error)) throw error;
			}
			if (!stat) {
				try {
					await fs.mkdir(current, { mode: 0o700 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
				stat = await fs.lstat(current);
			}
			if (!stat.isDirectory()) throw new RpcError(RpcCode.Forbidden, "a stage path component is not a plain directory");
		}
	}

	async function declaredTotal(operationDir: string): Promise<number> {
		const file = join(operationDir, STAGE_TOTAL_FILE);
		let text: string;
		try {
			const stat = await fs.lstat(file);
			if (!stat.isFile() || stat.size > MAX_STAGE_TOTAL_FILE_BYTES) throw new Error("not a small regular file");
			text = await fs.readFile(file, "utf8");
		} catch (error) {
			if (isMissing(error)) throw new RpcError(RpcCode.NotFound, "stage-dir declared no total size for this operation");
			throw new RpcError(RpcCode.Internal, "the stage total record is unreadable");
		}
		let total: unknown;
		try {
			total = (JSON.parse(text) as { totalBytes?: unknown }).totalBytes;
		} catch {
			throw new RpcError(RpcCode.Internal, "the stage total record is unreadable");
		}
		if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
			throw new RpcError(RpcCode.Internal, "the stage total record is invalid");
		}
		return total;
	}

	/** Sizes of everything already below the stage root, so the byte cap survives a restart. */
	async function scan(root: string): Promise<Pick<Ledger, "entries" | "total">> {
		const result = { entries: new Map<string, number>(), total: 0 };
		const walk = async (dir: string, relative: string): Promise<void> => {
			for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
				const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
				if (entry.isDirectory()) {
					await walk(join(dir, entry.name), rel);
				} else if (entry.isFile()) {
					if (relative === PARTS_DIR && entry.name.endsWith(LOCK_SUFFIX)) continue;
					const size = (await fs.lstat(join(dir, entry.name))).size;
					result.entries.set(relative === PARTS_DIR ? `p:${entry.name}` : `f:${rel}`, size);
					result.total += size;
				}
			}
		};
		await walk(root, "");
		return result;
	}

	function setEntry(ledger: Ledger, key: string, size: number | undefined): void {
		ledger.total += (size ?? 0) - (ledger.entries.get(key) ?? 0);
		if (size === undefined) ledger.entries.delete(key);
		else ledger.entries.set(key, size);
	}

	function sweepLedgers(): void {
		const cutoff = now() - LEDGER_IDLE_MS;
		for (const [operationId, ledger] of ledgers) {
			if (ledger.touched < cutoff) ledgers.delete(operationId);
		}
	}

	/**
	 * The ledger for an operation, rebuilt from disk when none exists or the stage directory
	 * is a different directory or has gained or lost entries since the ledger was taken. A
	 * rebuild checks that the disk can hold what is still to arrive.
	 */
	async function ledgerFor(operationId: string, root: string, cap: number): Promise<Ledger> {
		const stat = await fs.lstat(root);
		const existing = ledgers.get(operationId);
		if (existing && existing.ino === stat.ino && existing.mtimeMs === stat.mtimeMs) {
			existing.touched = now();
			return existing;
		}
		const scanned = await scan(root);
		const free = await freeBytes(root);
		const remaining = Math.max(0, cap - scanned.total);
		if (free !== null && free < remaining + FREE_SPACE_MARGIN_BYTES) {
			throw new RpcError(RpcCode.Forbidden, "this host does not have enough free disk space for the declared total");
		}
		const ledger: Ledger = { ...scanned, ino: stat.ino, mtimeMs: stat.mtimeMs, touched: now() };
		ledgers.set(operationId, ledger);
		return ledger;
	}

	/**
	 * Changes the stage directory's mtime so that other processes serving the same host, each with
	 * its own ledger, notice new files; this process's ledger adopts the new value.
	 */
	async function touchStage(root: string, ledger: Ledger): Promise<void> {
		const at = new Date();
		await fs.utimes(root, at, at);
		const stat = await fs.lstat(root);
		ledger.ino = stat.ino;
		ledger.mtimeMs = stat.mtimeMs;
	}

	/** An exclusive lock file per chunk file, so writers in different processes never interleave. */
	async function acquirePartLock(lockPath: string): Promise<() => Promise<void>> {
		const deadline = Date.now() + lockWaitMs;
		for (;;) {
			try {
				const handle = await fs.open(
					lockPath,
					fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
					0o600,
				);
				try {
					await handle.writeFile(`${process.pid} ${Date.now()}\n`);
				} finally {
					await handle.close();
				}
				return async () => {
					await fs.unlink(lockPath).catch(() => undefined);
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const stat = await fs.lstat(lockPath).catch(() => undefined);
			if (stat && Date.now() - stat.mtimeMs > lockStaleMs) {
				await fs.unlink(lockPath).catch(() => undefined);
				continue;
			}
			if (Date.now() >= deadline) {
				throw new RpcError(RpcCode.Busy, "another upload of this file is in progress; retry shortly");
			}
			await delay(PART_LOCK_POLL_MS);
		}
	}

	async function put(params: unknown): Promise<{ ok: true; size: number }> {
		try {
			return await putChunk(params);
		} catch (error) {
			throw sanitise(error);
		}
	}

	async function putChunk(params: unknown): Promise<{ ok: true; size: number }> {
		const { operationId, stagePath, offset, data, final, sha256, mode } = paramsRecord(params);
		const config = await requireAccepting();
		if (
			typeof operationId !== "string" ||
			!OPERATION_ID_PATTERN.test(operationId) ||
			RESERVED_OPERATION_IDS.includes(operationId)
		) {
			throw new RpcError(RpcCode.Invalid, "operationId is not a valid identifier");
		}
		const parts = parseStagePath(stagePath);
		if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
			throw new RpcError(RpcCode.Invalid, "offset must be a non-negative integer");
		}
		if (typeof data !== "string" || data.length > Math.ceil(MAX_PUT_CHUNK_BYTES / 3) * 4 || !BASE64_PATTERN.test(data)) {
			throw new RpcError(RpcCode.Invalid, `data must be base64 of at most ${MAX_PUT_CHUNK_BYTES} bytes`);
		}
		if (typeof final !== "boolean") throw new RpcError(RpcCode.Invalid, "final must be a boolean");
		if (sha256 !== undefined && (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256))) {
			throw new RpcError(RpcCode.Invalid, "sha256 must be 64 lowercase hex digits");
		}
		if (mode !== undefined && (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777)) {
			throw new RpcError(RpcCode.Invalid, "mode must be an integer from 0 to 0o777");
		}
		const bytes = Buffer.from(data, "base64");
		if (bytes.length > MAX_PUT_CHUNK_BYTES) {
			throw new RpcError(RpcCode.Invalid, `data must be base64 of at most ${MAX_PUT_CHUNK_BYTES} bytes`);
		}
		sweepLedgers();
		return serial(operationId, () =>
			writeChunk(
				{
					operationId,
					stagePath: parts.join("/"),
					parts,
					offset,
					bytes,
					final,
					sha256: sha256 as string | undefined,
					mode: mode as number | undefined,
				},
				config,
			),
		);
	}

	interface Chunk {
		operationId: string;
		stagePath: string;
		parts: string[];
		offset: number;
		bytes: Buffer;
		final: boolean;
		sha256: string | undefined;
		mode: number | undefined;
	}

	async function writeChunk(chunk: Chunk, config: TransferConfig): Promise<{ ok: true; size: number }> {
		const { operationId, parts } = chunk;
		let record: OperationRecord | undefined;
		try {
			record = await journal.load(operationId);
		} catch {
			throw new RpcError(RpcCode.Internal, "the operation record is unreadable");
		}
		if (!record) {
			ledgers.delete(operationId);
			throw new RpcError(RpcCode.NotFound, "no such operation on this host");
		}
		if (record.role !== "destination" || (record.state !== "prepared" && record.state !== "staged")) {
			// A finished or aborted operation has no use for its ledger.
			ledgers.delete(operationId);
			throw new RpcError(RpcCode.Forbidden, `the operation is ${record.state} and accepts no uploads`);
		}

		const operationDir = join(journalDir, operationId);
		const root = join(operationDir, "stage");
		try {
			await realDirectory(operationDir, "the operation directory");
			await realDirectory(root, "the stage directory");
		} catch (error) {
			if (error instanceof RpcError && error.code === RpcCode.NotFound) ledgers.delete(operationId);
			throw error;
		}
		const cap = await declaredTotal(operationDir);
		if (cap > config.maxTransferBytes) {
			throw new RpcError(RpcCode.Forbidden, "the declared total exceeds this host's transfer size limit");
		}

		await ensureDirectories(root, [PARTS_DIR]);
		await ensureDirectories(root, parts.slice(0, -1));
		const ledger = await ledgerFor(operationId, root, cap);
		const lockPath = join(root, PARTS_DIR, `${partName(chunk.stagePath)}${LOCK_SUFFIX}`);
		const release = await acquirePartLock(lockPath);
		try {
			return await writeLocked(chunk, root, cap, ledger);
		} finally {
			await release();
		}
	}

	/** The chunk write itself, with the chunk file's lock held. */
	async function writeLocked(chunk: Chunk, root: string, cap: number, ledger: Ledger): Promise<{ ok: true; size: number }> {
		const { stagePath, parts, offset, bytes, final } = chunk;
		const target = join(root, ...parts);
		const name = partName(stagePath);
		const partPath = join(root, PARTS_DIR, name);
		const partKey = `p:${name}`;
		const fileKey = `f:${stagePath}`;

		const targetStat = await fs.lstat(target).catch((error) => {
			if (isMissing(error)) return undefined;
			throw error;
		});
		if (targetStat && !targetStat.isFile()) throw new RpcError(RpcCode.Forbidden, "the stage path is not a plain file");
		const partExisted = await fs.lstat(partPath).then(
			() => true,
			() => false,
		);
		if (!partExisted && !ledger.entries.has(fileKey) && !ledger.entries.has(partKey) && ledger.entries.size >= maxFiles) {
			throw new RpcError(RpcCode.Forbidden, "this operation has staged too many files");
		}

		const flags = fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | (offset === 0 ? fsConstants.O_CREAT : 0);
		let handle: fs.FileHandle;
		try {
			handle = await fs.open(partPath, flags, 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ELOOP") {
				throw new RpcError(RpcCode.Forbidden, "the in-flight chunk file is a symlink");
			}
			if (!isMissing(error)) throw error;
			// A repeated last chunk after the file was already put in place is answered, not rewritten.
			if (final && targetStat && targetStat.size === offset + bytes.length) {
				if (chunk.sha256 === undefined || (await sha256Of(target)) === chunk.sha256) {
					return { ok: true, size: targetStat.size };
				}
			}
			throw new RpcError(RpcCode.Invalid, "offset is beyond the data written so far");
		}
		try {
			const existing = (await handle.stat()).size;
			// Make the ledger agree with the disk for this file before judging the cap.
			setEntry(ledger, partKey, existing);
			setEntry(ledger, fileKey, targetStat?.size);
			if (offset > existing) throw new RpcError(RpcCode.Invalid, "offset is beyond the data written so far");
			const end = offset + bytes.length;
			const partSize = final || offset === 0 ? end : Math.max(existing, end);
			// The finished copy of this file is replaced by the new one, so it does not count against it.
			const projected = ledger.total - existing - (targetStat?.size ?? 0) + partSize;
			if (projected > cap) {
				if (!partExisted) {
					await fs.unlink(partPath).catch(() => undefined);
					setEntry(ledger, partKey, undefined);
				}
				throw new RpcError(RpcCode.Forbidden, `the upload would exceed the ${cap} bytes declared for this operation`);
			}
			// A first chunk starts the file over; the last chunk fixes its length.
			if (offset === 0 || final) await handle.truncate(end);
			if (bytes.length > 0) await handle.write(bytes, 0, bytes.length, offset);
			setEntry(ledger, partKey, partSize);
			if (!partExisted) await touchStage(root, ledger);
			if (!final) return { ok: true, size: partSize };

			if (chunk.sha256 !== undefined) {
				await handle.sync();
				if ((await sha256Of(partPath)) !== chunk.sha256) {
					await fs.unlink(partPath).catch(() => undefined);
					setEntry(ledger, partKey, undefined);
					throw new RpcError(RpcCode.Invalid, "checksum mismatch");
				}
			}
			await handle.chmod(((chunk.mode ?? 0o600) & 0o777) | 0o600);
			await handle.sync();
			await fs.rename(partPath, target);
			setEntry(ledger, partKey, undefined);
			setEntry(ledger, fileKey, end);
			await touchStage(root, ledger);
			return { ok: true, size: end };
		} finally {
			await handle.close();
		}
	}

	return { helper, put, info };
}
