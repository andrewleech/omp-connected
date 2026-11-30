// Session archive for send-to-host, built on the files stock OMP keeps on disk:
//   <sessions root>/<encoded cwd>/<timestamp>_<id>.jsonl   the journal (line 1 may be a title record, then the header)
//   <sessions root>/<encoded cwd>/<timestamp>_<id>/        nested subagent journals and other artifacts
//   <blobs dir>/<sha256>                                   externalised images, referenced as `blob:sha256:<hash>`
// `packSession` writes these into one tar; `unpackSession` places them for a destination project
// directory without overwriting a session that already exists. Nothing here calls the omp binary.

import { createHash, randomBytes } from "node:crypto";
import { type Dirent, existsSync, realpathSync } from "node:fs";
import { type FileHandle, link, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import * as path from "node:path";
import { isRecord } from "./hub-client.js";
import { listTar, readTarData, type TarEntry, TarError, TarWriter, type TarSource } from "./tar.js";

export const SESSION_ARCHIVE_VERSION = 1;
/** Memory bound for the tar header list when unpacking; far above any real session directory. */
export const MAX_ARCHIVE_ENTRIES = 1_000_000;

const MANIFEST_MEMBER = "manifest.json";
const SESSION_MEMBER = "session.jsonl";
const ARTIFACTS_PREFIX = "artifacts/";
const BLOBS_PREFIX = "blobs/";
const MAX_MANIFEST_BYTES = 64 * 1024;
/** The first two journal lines (title record and header) must fit in this prefix. */
const HEADER_PREFIX_BYTES = 1024 * 1024;
const MAX_MEMBER_PATH_BYTES = 4096;
const MAX_SEGMENT_BYTES = 255;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BLOB_HASH_RE = /^[a-f0-9]{64}$/;
const BLOB_REF_RE = /\bblob:sha256:([a-f0-9]{64})\b/g;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export type SessionArchiveErrorCode =
	| "missing-input"
	| "invalid-archive"
	| "session-exists"
	| "bad-profile"
	| "source-changed";

export class SessionArchiveError extends Error {
	constructor(
		readonly code: SessionArchiveErrorCode,
		message: string,
	) {
		super(message);
		this.name = "SessionArchiveError";
	}
}

// ------------------------------------------------------------------ layout

/** Where stock OMP keeps its data on this host: the environment and home directory it would see. */
export interface Layout {
	env: NodeJS.ProcessEnv;
	home: string;
}

interface DataDirs {
	sessions: string;
	blobs: string;
}

/**
 * Sessions and blobs directories as OMP resolves them: `PI_CONFIG_DIR` (default `.omp`) under home,
 * a named profile (`OMP_PROFILE`, else `PI_PROFILE`) under `profiles/`, `PI_CODING_AGENT_DIR` for the
 * default profile, and `$XDG_DATA_HOME/omp` once that directory exists.
 */
export function dataDirs({ env, home }: Layout): DataDirs {
	const rawProfile = (env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE)?.trim();
	const profile = !rawProfile || rawProfile === "default" ? undefined : rawProfile;
	if (profile !== undefined && (profile.endsWith(".") || !PROFILE_NAME_RE.test(profile))) {
		throw new SessionArchiveError("bad-profile", "the OMP profile name is not valid");
	}
	const configRoot = path.join(home, env.PI_CONFIG_DIR || ".omp");
	const profileRoot = profile ? path.join(configRoot, "profiles", profile) : configRoot;
	const defaultAgentDir = path.join(profileRoot, "agent");
	const override = profile ? undefined : env.PI_CODING_AGENT_DIR;
	const agentDir = override ? path.resolve(override) : defaultAgentDir;
	let base = agentDir;
	if (agentDir === defaultAgentDir && env.XDG_DATA_HOME && (process.platform === "linux" || process.platform === "darwin")) {
		const appRoot = path.join(env.XDG_DATA_HOME, "omp");
		const xdgRoot = profile ? path.join(appRoot, "profiles", profile) : appRoot;
		if (existsSync(xdgRoot)) base = xdgRoot;
	}
	return { sessions: path.join(base, "sessions"), blobs: path.join(base, "blobs") };
}

export const sessionsRoot = (layout: Layout): string => dataDirs(layout).sessions;
export const blobsDir = (layout: Layout): string => dataDirs(layout).blobs;

/** `realpath` of the deepest existing ancestor of `target` plus the missing remainder. */
function canonicalPath(target: string): string {
	const resolved = path.resolve(target);
	const missing: string[] = [];
	let current = resolved;
	for (;;) {
		try {
			return path.join(realpathSync(current), ...missing);
		} catch {
			// keep walking up
		}
		const parent = path.dirname(current);
		if (parent === current) return resolved;
		missing.unshift(path.basename(current));
		current = parent;
	}
}

/** The temp root Node and OMP use: `TMPDIR`, `TMP`, `TEMP`, else `/tmp`, without a trailing slash. */
function tempRoot(env: NodeJS.ProcessEnv): string {
	const value = env.TMPDIR || env.TMP || env.TEMP || "/tmp";
	return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}

function isRelativeWithin(relative: string): boolean {
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function encodeRelative(prefix: string, relative: string): string {
	const encoded = relative.replace(/[/\\:]/g, "-");
	return encoded ? (prefix.endsWith("-") ? `${prefix}${encoded}` : `${prefix}-${encoded}`) : prefix;
}

/**
 * Session directory name for a working directory, from canonical paths: a path inside the temp root is
 * `-tmp-<relative>`, inside home `-<relative>` (home itself is `-`), anything else `--<path>--`.
 * Separators and colons become `-`. The temp root wins when it lies inside home.
 */
export function encodeSessionDirName(canonicalCwd: string, canonicalHome: string, canonicalTemp: string): string {
	const tempRelative = path.relative(canonicalTemp, canonicalCwd);
	if (isRelativeWithin(tempRelative)) return encodeRelative("-tmp", tempRelative);
	const homeRelative = path.relative(canonicalHome, canonicalCwd);
	if (isRelativeWithin(homeRelative)) return encodeRelative("-", homeRelative);
	return `--${canonicalCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** The directory stock OMP files the sessions of `cwd` in. A `cwd` that does not exist yet is resolved through its existing ancestors. */
export function sessionDirFor(cwd: string, layout: Layout): string {
	const name = encodeSessionDirName(canonicalPath(cwd), canonicalPath(layout.home), canonicalPath(tempRoot(layout.env)));
	return path.join(sessionsRoot(layout), name);
}

/** Journal file name stock OMP gives a session. */
export function sessionFileName(timestamp: string, id: string): string {
	return `${timestamp.replace(/[^\w-]/g, "-")}_${id}.jsonl`;
}

/** Every `*_<id>.jsonl` journal in any project directory under the sessions root, sorted. */
export async function findSessionCopies(id: string, layout: Layout): Promise<string[]> {
	if (!SESSION_ID_RE.test(id)) throw new SessionArchiveError("invalid-archive", "the session id is not valid");
	const root = sessionsRoot(layout);
	const found: string[] = [];
	let buckets: string[];
	try {
		buckets = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return found;
	}
	for (const bucket of buckets) {
		let names: string[];
		try {
			names = (await readdir(path.join(root, bucket), { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
		} catch {
			continue;
		}
		for (const name of names) if (name.endsWith(`_${id}.jsonl`)) found.push(path.join(root, bucket, name));
	}
	return found.sort();
}

/** The journal of session `id` for project `cwd` when it exists there, else any other copy. */
export async function locateSession(id: string, cwd: string, layout: Layout): Promise<string | null> {
	const copies = await findSessionCopies(id, layout);
	const own = sessionDirFor(cwd, layout);
	return copies.find((file) => path.dirname(file) === own) ?? copies[0] ?? null;
}

// ----------------------------------------------------------------- journal

interface HeaderLocation {
	/** Byte range of the header line, without its newline. */
	start: number;
	end: number;
	header: Record<string, unknown>;
}

/** The session header among the first two lines of `prefix` (the first may be the title record). */
function findHeader(prefix: Buffer, complete: boolean): HeaderLocation | undefined {
	let start = 0;
	for (let line = 0; line < 2 && start < prefix.length; line++) {
		let end = prefix.indexOf(0x0a, start);
		if (end < 0) {
			if (!complete) throw new SessionArchiveError("invalid-archive", "the journal header line is too long");
			end = prefix.length;
		}
		try {
			const record: unknown = JSON.parse(prefix.toString("utf8", start, end));
			if (isRecord(record) && record.type === "session") return { start, end, header: record };
		} catch {
			// not JSON: not a header
		}
		start = end + 1;
	}
	return undefined;
}

/**
 * `prefix` with the header's `cwd` set to `cwd`; additional workspace directories equal to `cwd` are
 * dropped, as OMP does when it moves a session. The rest of the journal is untouched.
 */
export function rewriteJournalHeader(prefix: Buffer, complete: boolean, cwd: string): { bytes: Buffer; header: Record<string, unknown> } {
	const located = findHeader(prefix, complete);
	if (!located) throw new SessionArchiveError("invalid-archive", "the journal has no session header");
	const header: Record<string, unknown> = { ...located.header, cwd };
	if (Array.isArray(header.additionalDirectories)) {
		const kept = header.additionalDirectories.filter((dir) => dir !== cwd);
		if (kept.length > 0) header.additionalDirectories = kept;
		else delete header.additionalDirectories;
	}
	const line = Buffer.from(JSON.stringify(header), "utf8");
	return { bytes: Buffer.concat([prefix.subarray(0, located.start), line, prefix.subarray(located.end)]), header };
}

function checkSessionId(id: unknown, label: string): string {
	if (typeof id !== "string" || !SESSION_ID_RE.test(id)) throw new SessionArchiveError("invalid-archive", `${label} is not a valid session id`);
	return id;
}

// -------------------------------------------------------------------- pack

export interface PackFacts {
	id: string;
	/** The `cwd` recorded in the journal header. */
	cwd: string;
	/** Journal file name as stock OMP files it: `<timestamp>_<id>.jsonl`. */
	fileName: string;
	journalBytes: number;
	/** Regular files under the artifacts directory. */
	artifactCount: number;
	artifactBytes: number;
	/** Image blobs that travel with the session. */
	blobCount: number;
	blobBytes: number;
	/** Nested journals under the artifacts directory. */
	children: number;
	/** Sum of the member sizes. */
	bytes: number;
	missingBlobs: string[];
	skippedSymlinks: string[];
	externalReferences: string[];
}

interface Scanned extends PackFacts {
	members: { name: string; source: TarSource }[];
}

function collectBlobHashes(text: string, into: Set<string>): void {
	for (const match of text.matchAll(BLOB_REF_RE)) into.add(match[1] as string);
}

/** Absolute paths a header names. `parentSession` of a nested journal is fork lineage, which resuming never reads, so it is skipped there. */
function headerReferences(header: Record<string, unknown>, includeParent: boolean): string[] {
	const refs: string[] = [];
	const add = (value: unknown): void => {
		if (typeof value === "string" && path.isAbsolute(value)) refs.push(path.resolve(value));
	};
	if (includeParent) add(header.parentSession);
	for (const list of [header.previousSessionFiles, header.additionalDirectories]) {
		if (Array.isArray(list)) for (const item of list) add(item);
	}
	return refs;
}

/** Regular files under `dir` as `/`-separated relative paths, sorted. Symlinks are skipped and reported. */
async function listFiles(dir: string, skippedSymlinks: string[]): Promise<{ rel: string; size: number }[]> {
	const files: { rel: string; size: number }[] = [];
	const walk = async (current: string, prefix: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return;
			throw error;
		}
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isSymbolicLink()) skippedSymlinks.push(full);
			else if (entry.isDirectory()) await walk(full, rel);
			else if (entry.isFile()) files.push({ rel, size: (await stat(full)).size });
		}
	};
	await walk(dir, "");
	return files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** Reads the session's files and lists what an archive of it holds, without writing anything. */
async function scanSession(sessionFile: string, layout: Layout): Promise<Scanned> {
	const source = path.resolve(sessionFile);
	let journal: Buffer;
	try {
		journal = await readFile(source);
	} catch {
		throw new SessionArchiveError("missing-input", "the session journal cannot be read");
	}
	const located = findHeader(journal.subarray(0, HEADER_PREFIX_BYTES), journal.length <= HEADER_PREFIX_BYTES);
	if (!located) throw new SessionArchiveError("missing-input", "the file is not an OMP session journal (no session header)");
	const id = checkSessionId(located.header.id, "the journal header id");
	const cwd = typeof located.header.cwd === "string" ? located.header.cwd : "";
	const timestamp = located.header.timestamp;
	if (typeof timestamp !== "string" || timestamp === "") throw new SessionArchiveError("missing-input", "the journal header has no timestamp");
	const fileName = sessionFileName(timestamp, id);
	const manifest = Buffer.from(`${JSON.stringify({ version: SESSION_ARCHIVE_VERSION, id, cwd, omp: "ompc-send" }, null, 2)}\n`);
	const members: Scanned["members"] = [
		{ name: MANIFEST_MEMBER, source: { buffer: manifest } },
		{ name: SESSION_MEMBER, source: { buffer: journal } },
	];
	let bytes = manifest.length + journal.length;
	const hashes = new Set<string>();
	collectBlobHashes(journal.toString("utf8"), hashes);

	// Artifacts sit beside the journal's real name, so a session reached through a symlink keeps them next to the target.
	const realSource = await realpath(source).catch(() => source);
	const artifactsDir = realSource.endsWith(".jsonl") ? realSource.slice(0, -".jsonl".length) : undefined;
	const inArchivedTree = (candidate: string): boolean =>
		candidate === source ||
		candidate === realSource ||
		(artifactsDir !== undefined && (candidate === artifactsDir || candidate.startsWith(`${artifactsDir}${path.sep}`)));
	const references = new Set<string>(headerReferences(located.header, true));
	const skippedSymlinks: string[] = [];
	let children = 0;
	let artifactCount = 0;
	let artifactBytes = 0;
	if (artifactsDir !== undefined) {
		for (const file of await listFiles(artifactsDir, skippedSymlinks)) {
			const full = path.join(artifactsDir, ...file.rel.split("/"));
			members.push({ name: `${ARTIFACTS_PREFIX}${file.rel}`, source: { path: full, size: file.size } });
			bytes += file.size;
			artifactCount++;
			artifactBytes += file.size;
			if (!file.rel.endsWith(".jsonl")) continue;
			const content = await readFile(full);
			const text = content.toString("utf8");
			collectBlobHashes(text, hashes);
			const child = findHeader(content.subarray(0, HEADER_PREFIX_BYTES), content.length <= HEADER_PREFIX_BYTES);
			if (!child) continue;
			children++;
			for (const reference of headerReferences(child.header, false)) references.add(reference);
		}
	}
	const blobRoot = blobsDir(layout);
	const missingBlobs: string[] = [];
	let blobCount = 0;
	let blobBytes = 0;
	for (const hash of [...hashes].sort()) {
		const blobPath = path.join(blobRoot, hash);
		const info = await stat(blobPath).catch(() => undefined);
		if (info?.isFile()) {
			members.push({ name: `${BLOBS_PREFIX}${hash}`, source: { path: blobPath, size: info.size } });
			bytes += info.size;
			blobCount++;
			blobBytes += info.size;
		} else {
			missingBlobs.push(hash);
		}
	}
	return {
		id,
		cwd,
		fileName,
		journalBytes: journal.length,
		artifactCount,
		artifactBytes,
		blobCount,
		blobBytes,
		children,
		bytes,
		missingBlobs,
		skippedSymlinks: skippedSymlinks.sort(),
		externalReferences: [...references].filter((reference) => !inArchivedTree(reference)).sort(),
		members,
	};
}

/** What the archive of `sessionFile` would hold. Read only; the journal may still be growing. */
export async function inspectSession(sessionFile: string, layout: Layout): Promise<PackFacts> {
	const { members: _members, ...facts } = await scanSession(sessionFile, layout);
	return facts;
}

export interface PackResult extends PackFacts {
	archivePath: string;
	/** Size of the tar file. */
	archiveBytes: number;
}

/** Writes the session, its artifacts and the blobs it references to the tar `outPath`, through a temporary file and a rename. */
export async function packSession(sessionFile: string, outPath: string, layout: Layout): Promise<PackResult> {
	const archivePath = path.resolve(outPath);
	const existing = await stat(archivePath).catch(() => undefined);
	if (existing?.isDirectory()) throw new SessionArchiveError("missing-input", "the output path is a directory");
	const scanned = await scanSession(sessionFile, layout);
	const temp = `${archivePath}.${randomBytes(6).toString("hex")}.tmp`;
	await mkdir(path.dirname(archivePath), { recursive: true, mode: 0o700 });
	const writer = await TarWriter.create(temp);
	try {
		for (const member of scanned.members) await writer.addFile(member.name, member.source);
		await writer.finish();
		await rename(temp, archivePath);
	} catch (error) {
		await writer.abort();
		await rm(temp, { force: true });
		if (error instanceof TarError) throw new SessionArchiveError("source-changed", error.message);
		throw error;
	}
	const { members: _members, ...facts } = scanned;
	return { ...facts, archivePath, archiveBytes: (await stat(archivePath)).size };
}

// ------------------------------------------------------------------ unpack

export interface UnpackResult {
	id: string;
	/** `created`: this call placed the session; `identical`: an identical copy was already there and nothing was replaced. */
	mode: "created" | "identical";
	sessionFile: string;
	/** The artifacts directory when the session has one. */
	artifactsDir: string | null;
	blobsPlaced: number;
}

function safeSegments(rel: string, label: string): string[] {
	const segments = rel.split("/");
	if (
		rel === "" ||
		Buffer.byteLength(rel) > MAX_MEMBER_PATH_BYTES ||
		rel.includes("\\") ||
		CONTROL_RE.test(rel) ||
		segments.some((segment) => segment === "" || segment === "." || segment === ".." || Buffer.byteLength(segment) > MAX_SEGMENT_BYTES)
	) {
		throw new SessionArchiveError("invalid-archive", `the archive has an unsafe ${label} path`);
	}
	return segments;
}

async function sha256Of(file: string): Promise<string> {
	const hash = createHash("sha256");
	const handle = await open(file, "r");
	try {
		const chunk = Buffer.allocUnsafe(1024 * 1024);
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			hash.update(chunk.subarray(0, bytesRead));
		}
	} finally {
		await handle.close();
	}
	return hash.digest("hex");
}

/** Relative path to content hash for every regular file under `dir`; a symlink or special file makes `undefined`. */
async function treeHashes(dir: string): Promise<Map<string, string> | undefined> {
	const result = new Map<string, string>();
	const walk = async (current: string, prefix: string): Promise<boolean> => {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!(await walk(full, rel))) return false;
			} else if (entry.isFile()) {
				result.set(rel, await sha256Of(full));
			} else {
				return false;
			}
		}
		return true;
	};
	return (await walk(dir, "")) ? result : undefined;
}

function sameTree(a: Map<string, string>, b: Map<string, string>): boolean {
	if (a.size !== b.size) return false;
	for (const [rel, hash] of a) if (b.get(rel) !== hash) return false;
	return true;
}

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
	let done = 0;
	while (done < data.length) {
		const { bytesWritten } = await handle.write(data, done, data.length - done, null);
		done += bytesWritten;
	}
}

/**
 * Places the archived session so it continues in `options.cwd`: the journal header's `cwd` is set to it
 * and the files go where stock OMP files that project's sessions. Everything is read and verified
 * into a staging directory first. A session with the same id anywhere under the sessions root is never
 * overwritten: an identical copy is reported as `identical`, anything else is refused with `session-exists`.
 */
export async function unpackSession(archivePath: string, options: { cwd: string; layout: Layout }): Promise<UnpackResult> {
	const { layout } = options;
	const cwd = path.resolve(options.cwd);
	const info = await lstat(archivePath).catch(() => undefined);
	if (!info?.isFile()) throw new SessionArchiveError("missing-input", "the staged archive is not a regular file");
	const handle = await open(archivePath, "r");
	let staging: string | undefined;
	try {
		const entries: TarEntry[] = await listTar(handle, info.size, { maxEntries: MAX_ARCHIVE_ENTRIES });

		let manifestEntry: TarEntry | undefined;
		let journalEntry: TarEntry | undefined;
		const artifacts: { entry: TarEntry; segments: string[] }[] = [];
		const blobs: { entry: TarEntry; hash: string }[] = [];
		const seen = new Set<string>();
		for (const entry of entries) {
			if (seen.has(entry.name)) throw new SessionArchiveError("invalid-archive", "the archive repeats a member");
			seen.add(entry.name);
			if (entry.name === MANIFEST_MEMBER) manifestEntry = entry;
			else if (entry.name === SESSION_MEMBER) journalEntry = entry;
			else if (entry.name.startsWith(ARTIFACTS_PREFIX)) {
				artifacts.push({ entry, segments: safeSegments(entry.name.slice(ARTIFACTS_PREFIX.length), "artifact") });
			} else if (entry.name.startsWith(BLOBS_PREFIX) && BLOB_HASH_RE.test(entry.name.slice(BLOBS_PREFIX.length))) {
				blobs.push({ entry, hash: entry.name.slice(BLOBS_PREFIX.length) });
			} else {
				throw new SessionArchiveError("invalid-archive", "the archive has an unexpected member");
			}
		}
		if (!manifestEntry || !journalEntry) throw new SessionArchiveError("invalid-archive", "the archive lacks manifest.json or session.jsonl");
		if (manifestEntry.size > MAX_MANIFEST_BYTES) throw new SessionArchiveError("invalid-archive", "manifest.json is too large");
		if (journalEntry.size === 0) throw new SessionArchiveError("invalid-archive", "session.jsonl is empty");
		const journalMember: TarEntry = journalEntry;
		const manifestChunks: Buffer[] = [];
		await readTarData(handle, manifestEntry, async (chunk) => void manifestChunks.push(chunk));
		let manifest: unknown;
		try {
			manifest = JSON.parse(Buffer.concat(manifestChunks).toString("utf8"));
		} catch {
			throw new SessionArchiveError("invalid-archive", "manifest.json is not valid JSON");
		}
		if (!isRecord(manifest) || manifest.version !== SESSION_ARCHIVE_VERSION) {
			throw new SessionArchiveError("invalid-archive", `the archive is not version ${SESSION_ARCHIVE_VERSION}`);
		}
		const id = checkSessionId(manifest.id, "the manifest id");

		const sessionDir = sessionDirFor(cwd, layout);
		await mkdir(sessionDir, { recursive: true });
		staging = await mkdtemp(path.join(sessionDir, ".ompc-import-"));

		// Journal: header cwd rewritten in the first chunk, the rest copied as is.
		const stagedJournal = path.join(staging, "session.jsonl");
		const rewrittenHeader: { value?: Record<string, unknown> } = {};
		const out = await open(stagedJournal, "wx", 0o600);
		try {
			let first = true;
			await readTarData(handle, journalMember, async (chunk) => {
				if (first) {
					first = false;
					const rewritten = rewriteJournalHeader(chunk, journalMember.size <= chunk.length, cwd);
					rewrittenHeader.value = rewritten.header;
					await writeAll(out, rewritten.bytes);
				} else {
					await writeAll(out, chunk);
				}
			});
			await out.sync();
		} finally {
			await out.close();
		}
		const header = rewrittenHeader.value;
		if (!header || header.id !== id) throw new SessionArchiveError("invalid-archive", "the manifest id does not match the journal header id");
		const timestamp = header.timestamp;
		if (typeof timestamp !== "string" || timestamp === "" || timestamp.length > 64) {
			throw new SessionArchiveError("invalid-archive", "the journal header has no usable timestamp");
		}
		const fileName = sessionFileName(timestamp, id);
		const stem = fileName.slice(0, -".jsonl".length);

		// Artifacts: plain files only, under a fresh directory; names were checked segment by segment.
		const stagedArtifacts = path.join(staging, "artifacts");
		for (const { entry, segments } of artifacts) {
			const target = path.join(stagedArtifacts, ...segments);
			try {
				await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
				const file = await open(target, "wx", 0o600);
				try {
					await readTarData(handle, entry, (chunk) => writeAll(file, chunk));
				} finally {
					await file.close();
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
					throw new SessionArchiveError("invalid-archive", "the archive has conflicting artifact paths");
				}
				throw error;
			}
		}

		// Any copy of this session already on the host blocks the import unless it is the copy this archive would produce.
		const copies = await findSessionCopies(id, layout);
		const finalJournal = path.join(sessionDir, fileName);
		const finalArtifacts = path.join(sessionDir, stem);
		const others = copies.filter((file) => file !== finalJournal);
		if (others.length > 0) {
			throw new SessionArchiveError("session-exists", `this host already holds a copy of the session (${others[0]}); remove it before sending`);
		}
		const hasArtifacts = artifacts.length > 0;
		if (copies.length > 0) {
			const sameJournal = (await sha256Of(finalJournal)) === (await sha256Of(stagedJournal));
			const existingArtifacts = await treeHashes(finalArtifacts).catch(() => new Map<string, string>());
			const stagedHashes = hasArtifacts ? ((await treeHashes(stagedArtifacts)) ?? new Map<string, string>()) : new Map<string, string>();
			if (!sameJournal || existingArtifacts === undefined || !sameTree(existingArtifacts, stagedHashes)) {
				throw new SessionArchiveError("session-exists", `this host already holds a different copy of the session (${finalJournal}); remove it before sending`);
			}
		}

		const blobsPlaced = await placeBlobs(handle, blobs, blobsDir(layout));
		if (copies.length > 0) {
			return { id, mode: "identical", sessionFile: finalJournal, artifactsDir: hasArtifacts ? finalArtifacts : null, blobsPlaced };
		}

		let artifactsPlaced = false;
		if (hasArtifacts) {
			try {
				await rename(stagedArtifacts, finalArtifacts);
				artifactsPlaced = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") {
					throw new SessionArchiveError("session-exists", `this host already holds artifacts for the session (${finalArtifacts}); remove them before sending`);
				}
				throw error;
			}
		}
		try {
			await link(stagedJournal, finalJournal);
		} catch (error) {
			if (artifactsPlaced) await rm(finalArtifacts, { recursive: true, force: true });
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new SessionArchiveError("session-exists", `this host already holds a copy of the session (${finalJournal}); remove it before sending`);
			}
			throw error;
		}
		return { id, mode: "created", sessionFile: finalJournal, artifactsDir: hasArtifacts ? finalArtifacts : null, blobsPlaced };
	} catch (error) {
		if (error instanceof TarError) throw new SessionArchiveError("invalid-archive", `bad session archive: ${error.message}`);
		throw error;
	} finally {
		await handle.close();
		if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** Verifies each blob's content hash while copying it beside its final name, then renames it in. Existing blobs are kept. */
async function placeBlobs(handle: FileHandle, blobs: { entry: TarEntry; hash: string }[], dir: string): Promise<number> {
	if (blobs.length === 0) return 0;
	await mkdir(dir, { recursive: true });
	let placed = 0;
	for (const { entry, hash } of blobs) {
		const final = path.join(dir, hash);
		const present = await stat(final).catch(() => undefined);
		if (present?.isFile() && present.size === entry.size) continue;
		const temp = path.join(dir, `.${hash}.${randomBytes(8).toString("hex")}.tmp`);
		const digest = createHash("sha256");
		const file = await open(temp, "wx", 0o600);
		try {
			await readTarData(handle, entry, async (chunk) => {
				digest.update(chunk);
				await writeAll(file, chunk);
			});
		} catch (error) {
			await file.close();
			await rm(temp, { force: true });
			throw error;
		}
		await file.close();
		if (digest.digest("hex") !== hash) {
			await rm(temp, { force: true });
			throw new SessionArchiveError("invalid-archive", `blob ${hash} fails its sha256 check; nothing was imported`);
		}
		await rename(temp, final);
		placed++;
	}
	return placed;
}

/** Removes the journal and artifacts directory `unpackSession` created; refuses anything that is not directly inside `sessionDir`. */
export async function removePlacedSession(sessionFile: string, artifactsDir: string | null, sessionDir: string): Promise<string[]> {
	const root = await realpath(sessionDir).catch(() => undefined);
	if (root === undefined) return [];
	const targets: { target: string; kind: "file" | "dir" }[] = [{ target: sessionFile, kind: "file" }];
	if (artifactsDir !== null) targets.push({ target: artifactsDir, kind: "dir" });
	const present: string[] = [];
	for (const { target, kind } of targets) {
		const stats = await lstat(target).catch(() => undefined);
		if (!stats) continue;
		const expected = kind === "file" ? stats.isFile() : stats.isDirectory();
		const real = expected ? await realpath(target).catch(() => undefined) : undefined;
		if (!expected || real === undefined || path.dirname(real) !== root || path.basename(real) !== path.basename(target)) {
			throw new SessionArchiveError("invalid-archive", "an imported path is not directly inside the session directory");
		}
		present.push(target);
	}
	// The journal goes first so the session never exists half removed.
	for (const target of present) await rm(target, { recursive: true, force: true });
	return present;
}
