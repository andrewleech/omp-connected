import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	advanceTo,
	HELPER_PROTOCOL,
	HelperError,
	main,
	runHelper,
	type HelperDeps,
	type HelperReply,
	type SpawnResult,
} from "../../../src/transfer/helper.js";
import { OperationJournal } from "../../../src/transfer/journal.js";
import { buildManifest, diffManifests } from "../../../src/transfer/project-sync.js";
import {
	blobsDir,
	type Layout,
	packSession,
	sessionDirFor,
	sessionFileName,
	sessionsRoot,
	unpackSession,
} from "../../../src/transfer/session-archive.js";

const SID = "11111111-2222-3333-4444-555555555555";
const BIN = resolve(import.meta.dir, "../../../bin/ompc-transfer-helper");

let root: string;
let home: string;
let journalDir: string;
let layout: Layout;
let fixture: Fixture;
let spawns: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[];
let spawnResult: SpawnResult;
let alive: boolean;
let counter = 0;

interface Fixture {
	/** Archive of the source session made by `packSession`. */
	archive: string;
	header: Record<string, unknown>;
	/** Journal text: title line, header line, two entries. */
	text: string;
	fileName: string;
	/** `fileName` without `.jsonl`; the artifacts directory name. */
	stem: string;
	/** Content of `<stem>/sub/child.jsonl`. */
	child: string;
	/** Content of `<stem>/notes.txt`. */
	notes: string;
	blob: Buffer;
	hash: string;
}

/** The environment OMP would see for `homeDir`, without the real user's profile or data-directory overrides. */
function cleanEnv(homeDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, TMPDIR: join(root, "tmp-root") };
	for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME", "TMP", "TEMP"]) delete env[key];
	return env;
}

/** A source session under its own home: title line, header, entries, a nested child journal and a referenced blob. */
async function buildFixture(): Promise<Fixture> {
	const srcHome = join(root, "src-home");
	const srcLayout: Layout = { env: cleanEnv(srcHome), home: srcHome };
	const srcCwd = join(srcHome, "work");
	const srcDir = sessionDirFor(srcCwd, srcLayout);
	const timestamp = "2026-01-01T10:20:30.123Z";
	const blob = Buffer.from("pretend image bytes");
	const hash = createHash("sha256").update(blob).digest("hex");
	const header = { type: "session", version: 3, id: SID, timestamp, cwd: srcCwd, title: "Moved session" };
	const lines = [
		JSON.stringify({ type: "title", title: "Moved session" }),
		JSON.stringify(header),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "héllo wörld" } }),
		JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: [{ type: "image", data: `blob:sha256:${hash}` }] } }),
	];
	const text = `${lines.join("\n")}\n`;
	const fileName = sessionFileName(timestamp, SID);
	const stem = fileName.slice(0, -".jsonl".length);
	const child = `${JSON.stringify({ type: "session", version: 3, id: "child-session-1", timestamp, cwd: srcCwd })}\n${JSON.stringify({ type: "message", id: "c1", message: { role: "user", content: "sub task" } })}\n`;
	const notes = "artifact notes\n";
	await mkdir(join(srcDir, stem, "sub"), { recursive: true });
	await mkdir(blobsDir(srcLayout), { recursive: true });
	await writeFile(join(srcDir, fileName), text);
	await writeFile(join(srcDir, stem, "sub", "child.jsonl"), child);
	await writeFile(join(srcDir, stem, "notes.txt"), notes);
	await writeFile(join(blobsDir(srcLayout), hash), blob);
	const archive = join(root, "fixture", "session.tar");
	const packed = await packSession(join(srcDir, fileName), archive, srcLayout);
	expect(packed).toMatchObject({ id: SID, children: 1, missingBlobs: [], skippedSymlinks: [] });
	return { archive, header, text, fileName, stem, child, notes, blob, hash };
}

function makeDeps(overrides: Partial<HelperDeps> = {}): Partial<HelperDeps> {
	return {
		journalDir,
		home,
		env: layout.env,
		hostname: () => "worker-host",
		user: () => "user",
		resolveOmpBin: () => "/fake/omp",
		resolveOmpc: () => "/fake/ompc",
		hasRsync: () => true,
		ompVersion: async () => "omp 1.2.3",
		spawnDetached: async (command, args, options) => {
			spawns.push({ command, args, cwd: options.cwd, env: options.env });
			return spawnResult;
		},
		gitDirty: async () => false,
		knownUsers: async () => [],
		pidAlive: () => alive,
		freeBytes: async () => 1234,
		log: () => {},
		...overrides,
	};
}

async function call(request: Record<string, unknown>, overrides: Partial<HelperDeps> = {}): Promise<HelperReply> {
	return runHelper({ protocol: HELPER_PROTOCOL, ...request }, makeDeps(overrides));
}

async function ok(request: Record<string, unknown>, overrides: Partial<HelperDeps> = {}): Promise<Record<string, unknown>> {
	const reply = await call(request, overrides);
	if (!reply.ok) throw new Error(`${String(request.op)} failed: ${reply.code}: ${reply.message}`);
	return reply;
}

function fail(reply: HelperReply): { code: string; message: string } & Record<string, unknown> {
	if (reply.ok) throw new Error(`expected a failure, got ${JSON.stringify(reply)}`);
	return reply;
}

function newOp(): string {
	counter += 1;
	return `op-${counter}`;
}

const journal = () => new OperationJournal(journalDir);

const exists = (target: string) => stat(target).then(() => true, () => false);

/** The directory holding the destination's sessions and blobs. */
const dataRoot = () => dirname(sessionsRoot(layout));

/** Every entry under `dir`, relative and sorted; directories end in `/`. A missing `dir` has none. */
async function listTree(dir: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (current: string, prefix: string): Promise<void> => {
		const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const rel = `${prefix}${entry.name}`;
			found.push(entry.isDirectory() ? `${rel}/` : rel);
			if (entry.isDirectory()) await walk(join(current, entry.name), `${rel}/`);
		}
	};
	await walk(dir, "");
	return found.sort();
}

const filesOf = (entries: string[]) => entries.filter((entry) => !entry.endsWith("/"));

/** Where an import for `cwd` places the fixture session. */
function placed(cwd: string): { dir: string; journal: string; artifacts: string; blob: string } {
	const dir = sessionDirFor(cwd, layout);
	return { dir, journal: join(dir, fixture.fileName), artifacts: join(dir, fixture.stem), blob: join(blobsDir(layout), fixture.hash) };
}

async function prepare(op: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
	return ok({ op: "prepare", operationId: op, sessionId: SID, planDigest: "digest-1", ...extra });
}

/** stage-dir, then the fixture archive (or `archive` bytes) at the staged archive path. */
async function stageArchive(op: string, archive?: Buffer): Promise<string> {
	const staged = await ok({ op: "stage-dir", operationId: op });
	const target = staged.archivePath as string;
	if (archive === undefined) await copyFile(fixture.archive, target);
	else await writeFile(target, archive);
	return target;
}

/** prepare + stage-dir + staged archive, ready for an import-session into `<home>/proj`. */
async function stagedImport(options: { prepare?: Record<string, unknown>; archive?: Buffer } = {}) {
	const op = newOp();
	await prepare(op, options.prepare);
	await stageArchive(op, options.archive);
	const cwd = join(home, "proj");
	return { op, cwd, request: { op: "import-session", operationId: op, sessionId: SID, cwd } };
}

/** prepare + stage-dir + staged archive + import-session. */
async function importedOperation(op: string, extra: Record<string, unknown> = {}): Promise<{ sessionFile: string; cwd: string }> {
	await prepare(op, extra);
	await stageArchive(op);
	const cwd = join(home, "proj");
	await mkdir(cwd, { recursive: true });
	const imported = await ok({ op: "import-session", operationId: op, sessionId: SID, cwd });
	return { sessionFile: imported.sessionFile as string, cwd };
}

interface RawMember {
	name: string;
	data?: string | Buffer;
	/** Tar type flag; `0` (a regular file) by default. */
	typeflag?: string;
	linkname?: string;
}

/** A ustar archive written member by member without any validation, so tests can make unsafe ones. */
function tarBytes(members: RawMember[]): Buffer {
	const parts: Buffer[] = [];
	for (const member of members) {
		const data = Buffer.from(member.data ?? "");
		const block = Buffer.alloc(512);
		block.write(member.name, 0, 100, "utf8");
		block.write("0000600\0", 100, "latin1");
		block.write("0000000\0", 108, "latin1");
		block.write("0000000\0", 116, "latin1");
		block.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
		block.write("00000000000\0", 136, "latin1");
		block.fill(0x20, 148, 156);
		block.write(member.typeflag ?? "0", 156, "latin1");
		if (member.linkname !== undefined) block.write(member.linkname, 157, 100, "utf8");
		block.write("ustar\0", 257, "latin1");
		block.write("00", 263, "latin1");
		let sum = 0;
		for (const byte of block) sum += byte;
		block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
		parts.push(block, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "transfer-helper-")));
	home = join(root, "home");
	journalDir = join(root, "state", "transfers");
	layout = { env: cleanEnv(home), home };
	await mkdir(home, { recursive: true });
	fixture = await buildFixture();
	spawns = [];
	spawnResult = { pid: 4242, exitCode: null };
	alive = true;
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("protocol and validation", () => {
	test("hello reports the host facts", async () => {
		const reply = await ok({ op: "hello" });
		expect(reply).toMatchObject({
			home,
			hostname: "worker-host",
			user: "user",
			hostId: "user@worker-host",
			ompBin: "/fake/omp",
			ompVersion: "omp 1.2.3",
			ompc: "/fake/ompc",
			rsync: true,
			freeBytes: 1234,
			transferProtocol: 1,
		});
	});

	test("hello without omp installed still answers", async () => {
		const reply = await ok({ op: "hello" }, { resolveOmpBin: () => null, resolveOmpc: () => null, hasRsync: () => false });
		expect(reply).toMatchObject({ ompBin: null, ompVersion: null, ompc: null, rsync: false });
	});

	test("protocol mismatch, missing protocol and non-object requests are refused", async () => {
		expect(fail(await runHelper({ protocol: 2, op: "hello" }, makeDeps())).code).toBe("protocol");
		expect(fail(await runHelper({ op: "hello" }, makeDeps())).code).toBe("protocol");
		expect(fail(await runHelper("hello", makeDeps())).code).toBe("invalid-request");
		expect(fail(await runHelper([], makeDeps())).code).toBe("invalid-request");
		expect(fail(await runHelper(null, makeDeps())).code).toBe("invalid-request");
	});

	test("unknown ops are refused", async () => {
		for (const op of ["nope", "__proto__", "constructor", "", 7]) {
			expect(fail(await call({ op })).code).toBe("unknown-op");
		}
		expect(fail(await runHelper({ protocol: 1 }, makeDeps())).code).toBe("unknown-op");
	});

	test("hostile ids are rejected before any filesystem access", async () => {
		const bad = ["../escape", "a/b", "", "-rf", ".hidden", "x".repeat(129), "a b", "a\nb", "a;b", 5, null];
		for (const operationId of bad) {
			const reply = await call({ op: "prepare", operationId, sessionId: SID, planDigest: "d" });
			expect(fail(reply).code).toBe("invalid-request");
		}
		for (const sessionId of bad) {
			const reply = await call({ op: "prepare", operationId: newOp(), sessionId, planDigest: "d" });
			expect(fail(reply).code).toBe("invalid-request");
		}
		for (const op of ["stage-dir", "status", "rollback", "complete", "cleanup", "cancel-launch", "restore-project"]) {
			expect(fail(await call({ op, operationId: "../x" })).code).toBe("invalid-request");
		}
		await expect(stat(sessionsRoot(layout))).rejects.toThrow();
		await expect(stat(journalDir)).rejects.toThrow();
	});

	test("hostile paths are rejected", async () => {
		const op = newOp();
		await prepare(op);
		for (const projectPath of ["relative/path", `${home}/../etc`, `${home}/a/../b`, `${home}//x`, `${home}/x\ny`, `${home}/x\0y`, "", 5]) {
			const reply = await call({ op: "inspect", sessionId: SID, projectPath });
			expect(fail(reply).code).toBe("invalid-request");
		}
		await stageArchive(op);
		for (const cwd of ["relative", `${home}/../x`, `${home}/p\nq`]) {
			const reply = await call({ op: "import-session", operationId: op, sessionId: SID, cwd });
			expect(fail(reply).code).toBe("invalid-request");
		}
		expect(await listTree(dataRoot())).toEqual([]);
	});

	test("prepare does not need an omp binary", async () => {
		const reply = await ok({ op: "prepare", operationId: newOp(), sessionId: SID, planDigest: "d" }, { resolveOmpBin: () => null });
		expect(reply).toMatchObject({ state: "prepared", resumed: false });
	});
});

describe("prepare and stage-dir", () => {
	test("prepare creates the prepared destination record", async () => {
		const op = newOp();
		const reply = await prepare(op);
		expect(reply).toEqual({ ok: true, state: "prepared", resumed: false });
		const record = await journal().load(op);
		expect(record).toMatchObject({ role: "destination", sessionId: SID, planDigest: "digest-1", state: "prepared" });
	});

	test("prepare is idempotent for identical parameters and refuses different ones", async () => {
		const op = newOp();
		await prepare(op);
		expect(await prepare(op)).toMatchObject({ resumed: true, state: "prepared" });
		const other = await call({ op: "prepare", operationId: op, sessionId: SID, planDigest: "other" });
		expect(fail(other).code).toBe("operation-exists");
		const otherSession = await call({ op: "prepare", operationId: op, sessionId: "another-session", planDigest: "digest-1" });
		expect(fail(otherSession).code).toBe("operation-exists");
	});

	test("stage-dir creates private directories and returns absolute paths", async () => {
		const op = newOp();
		await prepare(op);
		const reply = await ok({ op: "stage-dir", operationId: op });
		const opDir = join(journalDir, op);
		expect(reply.stagingRoot).toBe(join(opDir, "stage"));
		expect((reply.archivePath as string).startsWith(join(opDir, "stage"))).toBe(true);
		expect(reply.projectStaging).toBe(join(opDir, "stage", "project"));
		expect(reply.undoDir).toBe(join(opDir, "undo"));
		for (const dir of [opDir, reply.stagingRoot, join(reply.archivePath as string, ".."), reply.projectStaging, reply.undoDir]) {
			const info = await lstat(resolve(dir as string));
			expect(info.isDirectory()).toBe(true);
			expect(info.mode & 0o077).toBe(0);
		}
		const again = await ok({ op: "stage-dir", operationId: op });
		expect(again).toEqual(reply);
	});

	test("stage-dir needs a destination record", async () => {
		expect(fail(await call({ op: "stage-dir", operationId: "missing-op" })).code).toBe("operation-not-found");
	});

	test("stage-dir tightens loose permissions on an existing directory", async () => {
		const op = newOp();
		await prepare(op);
		const first = await ok({ op: "stage-dir", operationId: op });
		await chmod(first.projectStaging as string, 0o755);
		await ok({ op: "stage-dir", operationId: op });
		expect((await stat(first.projectStaging as string)).mode & 0o077).toBe(0);
	});
});

describe("inspect", () => {
	test("an absent project reports exists false", async () => {
		const reply = await ok({ op: "inspect", sessionId: SID, projectPath: join(home, "new-proj") });
		expect(reply).toMatchObject({
			resolvedProject: join(home, "new-proj"),
			exists: false,
			isDirectory: false,
			gitDirty: null,
			knownUsers: [],
			session: { existsLocally: false, sessionFile: null },
		});
		expect(reply.manifest).toBeUndefined();
		expect(reply.session).toEqual({ existsLocally: false, sessionFile: null });
	});

	test("an existing project returns its manifest, git state and users", async () => {
		const project = join(home, "proj");
		await mkdir(join(project, "sub"), { recursive: true });
		await writeFile(join(project, "a.txt"), "hello");
		await writeFile(join(project, "skip.log"), "x");
		const users = [{ pid: 9, cwd: project, command: "vim" }];
		const reply = await ok(
			{ op: "inspect", sessionId: SID, projectPath: project, exclude: ["*.log"] },
			{ gitDirty: async () => true, knownUsers: async () => users },
		);
		expect(reply).toMatchObject({ exists: true, isDirectory: true, gitDirty: true, knownUsers: users });
		const paths = (reply.manifest as { entries: { path: string }[] }).entries.map((e) => e.path);
		expect(paths).toEqual(["a.txt", "sub"]);
		expect(reply.session).toEqual({ existsLocally: false, sessionFile: null });
	});

	test("protected, home and out-of-root paths fail the path policy", async () => {
		const cases = [join(home, ".ssh", "proj"), join(home, ".ssh"), join(home, ".local", "state", "x"), home, "/", "/etc/project", join(home, ".config")];
		for (const projectPath of cases) {
			const reply = await call({ op: "inspect", sessionId: SID, projectPath });
			expect(fail(reply).code).toBe("path-policy");
		}
	});

	test("a request policy cannot remove the built-in protections", async () => {
		const reply = await call({
			op: "inspect",
			sessionId: SID,
			projectPath: join(home, ".ssh", "proj"),
			policy: { allowedRoots: ["~"], protectedPaths: [] },
		});
		expect(fail(reply).code).toBe("path-policy");
	});

	test("a request policy can add protected paths and narrow allowed roots", async () => {
		const protectedReply = await call({
			op: "inspect",
			sessionId: SID,
			projectPath: join(home, "vault", "proj"),
			policy: { allowedRoots: ["~"], protectedPaths: [join(home, "vault")] },
		});
		expect(fail(protectedReply).code).toBe("path-policy");
		const rootsReply = await call({
			op: "inspect",
			sessionId: SID,
			projectPath: join(home, "elsewhere", "proj"),
			policy: { allowedRoots: [join(home, "work")], protectedPaths: [] },
		});
		expect(fail(rootsReply).code).toBe("path-policy");
		const allowed = await ok({
			op: "inspect",
			sessionId: SID,
			projectPath: join(home, "work", "proj"),
			policy: { allowedRoots: ["~/work"], protectedPaths: [] },
		});
		expect(allowed.exists).toBe(false);
	});

	test("a symlink escaping the allowed root is rejected", async () => {
		await mkdir(join(root, "outside"), { recursive: true });
		await mkdir(join(home, "work"), { recursive: true });
		await symlink(join(root, "outside"), join(home, "work", "link"));
		const reply = await call({
			op: "inspect",
			sessionId: SID,
			projectPath: join(home, "work", "link", "proj"),
			policy: { allowedRoots: ["~/work"], protectedPaths: [] },
		});
		expect(fail(reply).code).toBe("path-policy");
	});

	test("malformed policy and exclude are rejected", async () => {
		const projectPath = join(home, "proj");
		expect(fail(await call({ op: "inspect", sessionId: SID, projectPath, policy: "x" })).code).toBe("invalid-request");
		expect(fail(await call({ op: "inspect", sessionId: SID, projectPath, policy: { allowedRoots: [1] } })).code).toBe("invalid-request");
		expect(fail(await call({ op: "inspect", sessionId: SID, projectPath, exclude: "x" })).code).toBe("invalid-request");
	});
});

describe("import-session", () => {
	test("places the journal, artifacts and blob and walks the record to publishing", async () => {
		const { op, cwd, request } = await stagedImport();
		const where = placed(cwd);
		const reply = await ok(request);
		expect(reply).toEqual({ ok: true, sessionFile: where.journal, id: SID, mode: "created", state: "publishing" });
		expect(where.journal).toBe(join(sessionDirFor(cwd, layout), `2026-01-01T10-20-30-123Z_${SID}.jsonl`));
		expect(await readFile(join(where.artifacts, "sub", "child.jsonl"), "utf8")).toBe(fixture.child);
		expect(await readFile(join(where.artifacts, "notes.txt"), "utf8")).toBe(fixture.notes);
		expect((await readFile(where.blob)).toString("hex")).toBe(fixture.blob.toString("hex"));
		const record = await journal().load(op);
		expect(record?.state).toBe("publishing");
		expect(record?.history.map((h) => h.state)).toEqual(["prepared", "source-stopping", "source-stopped", "staged", "publishing"]);
		const importRecord = JSON.parse(await readFile(join(journalDir, op, "import.json"), "utf8"));
		expect(importRecord).toEqual({ sessionFile: where.journal, id: SID, mode: "created", lastMode: "created", cwd, artifactsDir: where.artifacts });
		expect(await exists(join(journalDir, op, "import-attempt.json"))).toBe(true);
		expect((await listTree(where.dir)).some((entry) => entry.includes(".ompc-import-"))).toBe(false);
	});

	test("rewrites only the header cwd and keeps the title line first", async () => {
		const { cwd, request } = await stagedImport();
		const reply = await ok(request);
		const placedLines = (await readFile(reply.sessionFile as string, "utf8")).split("\n");
		const sourceLines = fixture.text.split("\n");
		expect(placedLines).toHaveLength(sourceLines.length);
		expect(placedLines[0]).toBe(sourceLines[0]);
		expect(placedLines[1]).toBe(JSON.stringify({ ...fixture.header, cwd }));
		expect(JSON.parse(placedLines[1] as string).cwd).not.toBe(fixture.header.cwd);
		expect(placedLines.slice(2)).toEqual(sourceLines.slice(2));
	});

	test("places the session when cwd does not exist yet", async () => {
		const op = newOp();
		await prepare(op);
		await stageArchive(op);
		const cwd = join(home, "not", "yet");
		const reply = await ok({ op: "import-session", operationId: op, sessionId: SID, cwd });
		expect(reply.sessionFile).toBe(placed(cwd).journal);
		expect(await exists(placed(cwd).journal)).toBe(true);
		expect(await exists(cwd)).toBe(false);
		expect(JSON.parse(((await readFile(placed(cwd).journal, "utf8")).split("\n")[1]) as string).cwd).toBe(cwd);
	});

	test("a second import by the same operation answers created again and rollback removes the files", async () => {
		const op = newOp();
		const first = await importedOperation(op);
		const where = placed(first.cwd);
		const again = await ok({ op: "import-session", operationId: op, sessionId: SID, cwd: first.cwd });
		expect(again).toMatchObject({ sessionFile: first.sessionFile, mode: "created", state: "publishing" });
		expect(JSON.parse(await readFile(join(journalDir, op, "import.json"), "utf8"))).toMatchObject({ mode: "created", lastMode: "identical" });
		expect((await journal().load(op))?.state).toBe("publishing");
		const rolled = await ok({ op: "rollback", operationId: op });
		expect(rolled).toMatchObject({ state: "rolled-back", importedRemoved: [where.journal, where.artifacts], importedCopyKept: false });
		expect(await exists(where.journal)).toBe(false);
		expect(await exists(where.artifacts)).toBe(false);
	});

	test("a missing archive, a foreign session id and a protected cwd are refused", async () => {
		const op = newOp();
		await prepare(op);
		const cwd = join(home, "proj");
		await mkdir(cwd, { recursive: true });
		expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd })).code).toBe("archive-missing");
		expect(fail(await call({ op: "import-session", operationId: op, sessionId: "other", cwd })).code).toBe("session-mismatch");
		await stageArchive(op);
		for (const bad of [home, join(home, ".ssh"), join(home, ".omp", "agent")]) {
			expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd: bad })).code).toBe("path-policy");
		}
		expect(await listTree(dataRoot())).toEqual([]);
		expect((await journal().load(op))?.state).toBe("prepared");
	});

	test("cwd must sit inside the destination project recorded at prepare", async () => {
		const project = join(home, "proj");
		await mkdir(project, { recursive: true });
		const { op } = await stagedImport({ prepare: { destinationProject: project } });
		await mkdir(join(home, "other"), { recursive: true });
		const reply = await call({ op: "import-session", operationId: op, sessionId: SID, cwd: join(home, "other") });
		expect(fail(reply).code).toBe("cwd-mismatch");
		expect(await listTree(dataRoot())).toEqual([]);
		await ok({ op: "import-session", operationId: op, sessionId: SID, cwd: project });
	});

	test("in create mode the session is imported before the project exists, then published and launched", async () => {
		const src = join(root, "create-src");
		await mkdir(src, { recursive: true });
		await writeFile(join(src, "a.txt"), "a");
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "create" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await copyFile(fixture.archive, staged.archivePath as string);
		await cp(src, staged.projectStaging as string, { recursive: true });
		const dest = join(home, "created", "proj");
		const imported = await ok({ op: "import-session", operationId: op, sessionId: SID, cwd: dest });
		expect(await exists(dest)).toBe(false);
		expect(imported.sessionFile).toBe(placed(dest).journal);
		await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("a");
		const launched = await ok({ op: "launch", operationId: op, sessionFile: placed(dest).journal, cwd: dest, name: "moved", nonce: "create-1" });
		expect(launched).toMatchObject({ launched: true, state: "destination-starting" });
		expect(spawns[0]?.cwd).toBe(dest);
	});
});

describe("import-session with an existing copy of the session", () => {
	const placeCopy = (cwd: string) => unpackSession(fixture.archive, { cwd, layout });

	test("a different copy in the same project directory is refused and nothing changes", async () => {
		const { op, cwd, request } = await stagedImport();
		const where = placed(cwd);
		await placeCopy(cwd);
		await appendFile(where.journal, `${JSON.stringify({ type: "message", id: "local-only" })}\n`);
		const local = await readFile(where.journal, "utf8");
		const before = await listTree(dataRoot());
		const reply = fail(await call(request));
		expect(reply.code).toBe("session-exists");
		expect(reply.message).toContain("different copy");
		expect(await listTree(dataRoot())).toEqual(before);
		expect(await readFile(where.journal, "utf8")).toBe(local);
		const record = await journal().load(op);
		expect(record?.error?.code).toBe("session-exists");
		expect(record?.state).toBe("publishing");
		expect(await exists(join(journalDir, op, "import.json"))).toBe(false);
		expect(await ok({ op: "rollback", operationId: op })).toMatchObject({ state: "rolled-back", importedRemoved: [], importedCopyKept: false });
		expect(await readFile(where.journal, "utf8")).toBe(local);
	});

	test("a copy under another file name in the same project directory is refused", async () => {
		const { cwd, request } = await stagedImport();
		const where = placed(cwd);
		await mkdir(where.dir, { recursive: true });
		const older = join(where.dir, `2025-12-31T00-00-00-000Z_${SID}.jsonl`);
		await writeFile(older, `${JSON.stringify({ type: "session", id: SID, timestamp: "2025-12-31T00:00:00.000Z", cwd })}\n`);
		const before = await listTree(dataRoot());
		const reply = fail(await call(request));
		expect(reply.code).toBe("session-exists");
		expect(reply.message).toContain("already holds a copy");
		expect(await listTree(dataRoot())).toEqual(before);
	});

	test("a copy filed under another project is refused and the destination gets no files", async () => {
		const { cwd, request } = await stagedImport();
		const copy = await placeCopy(join(home, "other-proj"));
		const before = filesOf(await listTree(dataRoot()));
		const reply = fail(await call(request));
		expect(reply.code).toBe("session-exists");
		expect(reply.message).toContain(copy.sessionFile);
		const after = await listTree(dataRoot());
		expect(filesOf(after)).toEqual(before);
		expect(after.some((entry) => entry.includes(".ompc-import-"))).toBe(false);
		expect(await exists(placed(cwd).journal)).toBe(false);
	});

	test("a copy whose artifacts differ is refused", async () => {
		const { cwd, request } = await stagedImport();
		const where = placed(cwd);
		await placeCopy(cwd);
		await writeFile(join(where.artifacts, "local-note.txt"), "mine");
		const before = await listTree(dataRoot());
		expect(fail(await call(request)).code).toBe("session-exists");
		expect(await listTree(dataRoot())).toEqual(before);
	});

	test("an identical copy that was already there is reported as identical and kept by rollback", async () => {
		const { op, cwd, request } = await stagedImport();
		const where = placed(cwd);
		await placeCopy(cwd);
		const before = await listTree(dataRoot());
		const reply = await ok(request);
		expect(reply).toMatchObject({ sessionFile: where.journal, id: SID, mode: "identical", state: "publishing" });
		expect(await listTree(dataRoot())).toEqual(before);
		expect(JSON.parse(await readFile(join(journalDir, op, "import.json"), "utf8"))).toMatchObject({ mode: "identical", lastMode: "identical" });
		const rolled = await ok({ op: "rollback", operationId: op });
		expect(rolled).toMatchObject({ state: "rolled-back", importedRemoved: [], importedCopyKept: true, importedKeptReason: "pre-existing-copy" });
		expect(await exists(where.journal)).toBe(true);
		expect(await exists(where.artifacts)).toBe(true);
		expect(await exists(where.blob)).toBe(true);
	});

	test("files placed by an interrupted earlier attempt of this operation still count as its own", async () => {
		const { op, cwd, request } = await stagedImport();
		const where = placed(cwd);
		await placeCopy(cwd);
		await writeFile(join(journalDir, op, "import-attempt.json"), JSON.stringify({ cwd, at: "2026-01-01T00:00:00.000Z" }));
		expect(await ok(request)).toMatchObject({ sessionFile: where.journal, mode: "created" });
		const rolled = await ok({ op: "rollback", operationId: op });
		expect(rolled).toMatchObject({ importedRemoved: [where.journal, where.artifacts], importedCopyKept: false });
		expect(await exists(where.journal)).toBe(false);
		expect(await exists(where.artifacts)).toBe(false);
	});
});

describe("import-session rejects a damaged archive", () => {
	const manifest = (extra: Record<string, unknown> = {}) => JSON.stringify({ version: 1, id: SID, cwd: "/src", omp: "ompc-send", ...extra });
	const base = (): RawMember[] => [
		{ name: "manifest.json", data: manifest() },
		{ name: "session.jsonl", data: fixture.text },
	];
	const unsafeNames = ["../x", "/abs/x", "artifacts/../x", "artifacts/a/../../x", "artifacts//x", "artifacts/./x", "artifacts/a\\b"];
	const cases: [string, () => Promise<Buffer> | Buffer][] = [
		["a file that is not a tar", () => Buffer.from("tar")],
		[
			"a bad header checksum",
			async () => {
				const bytes = await readFile(fixture.archive);
				bytes[0] = (bytes[0] as number) ^ 1;
				return bytes;
			},
		],
		["an archive cut inside an entry", async () => (await readFile(fixture.archive)).subarray(0, 700)],
		[
			"an archive without the end marker",
			async () => {
				const bytes = await readFile(fixture.archive);
				return bytes.subarray(0, bytes.length - 1024);
			},
		],
		...unsafeNames.map((name): [string, () => Buffer] => [`the member name ${JSON.stringify(name)}`, () => tarBytes([...base(), { name, data: "x" }])]),
		["a symlink entry", () => tarBytes([...base(), { name: "artifacts/link", typeflag: "2", linkname: "/etc/passwd" }])],
		["a hard link entry", () => tarBytes([...base(), { name: "artifacts/link", typeflag: "1", linkname: "session.jsonl" }])],
		["a directory entry", () => tarBytes([...base(), { name: "artifacts/dir/", typeflag: "5" }])],
		["a repeated artifact", () => tarBytes([...base(), { name: "artifacts/a.txt", data: "1" }, { name: "artifacts/a.txt", data: "2" }])],
		["a repeated session.jsonl", () => tarBytes([...base(), { name: "session.jsonl", data: fixture.text }])],
		["a repeated manifest", () => tarBytes([...base(), { name: "manifest.json", data: manifest() }])],
		["artifact paths that conflict", () => tarBytes([...base(), { name: "artifacts/a", data: "1" }, { name: "artifacts/a/b", data: "2" }])],
		["an unexpected member", () => tarBytes([...base(), { name: "extra.txt", data: "x" }])],
		["a blob that is not named by its hash", () => tarBytes([...base(), { name: "blobs/not-a-hash", data: "x" }])],
		["a blob that fails its sha256 check", () => tarBytes([...base(), { name: `blobs/${fixture.hash}`, data: "not the blob" }])],
		["a missing manifest", () => tarBytes([base()[1] as RawMember])],
		["a missing journal", () => tarBytes([base()[0] as RawMember])],
		["a manifest for another session", () => tarBytes([{ name: "manifest.json", data: manifest({ id: "another-session" }) }, base()[1] as RawMember])],
		["an unsupported manifest version", () => tarBytes([{ name: "manifest.json", data: manifest({ version: 2 }) }, base()[1] as RawMember])],
		["a journal without a header", () => tarBytes([base()[0] as RawMember, { name: "session.jsonl", data: `${JSON.stringify({ type: "message" })}\n` }])],
	];

	test("the local tar builder makes an archive the helper accepts", async () => {
		const bytes = tarBytes([...base(), { name: "artifacts/notes.txt", data: "n" }, { name: `blobs/${fixture.hash}`, data: fixture.blob }]);
		const { cwd, request } = await stagedImport({ archive: bytes });
		expect(await ok(request)).toMatchObject({ mode: "created", sessionFile: placed(cwd).journal });
		expect(await readFile(join(placed(cwd).artifacts, "notes.txt"), "utf8")).toBe("n");
		expect((await readFile(placed(cwd).blob)).toString("hex")).toBe(fixture.blob.toString("hex"));
	});

	for (const [name, build] of cases) {
		test(`${name} is refused with invalid-archive and leaves no files`, async () => {
			const { op, request } = await stagedImport({ archive: await build() });
			expect(fail(await call(request)).code).toBe("invalid-archive");
			const entries = await listTree(dataRoot());
			expect(filesOf(entries)).toEqual([]);
			expect(entries.some((entry) => entry.includes(".ompc-import-"))).toBe(false);
			expect((await journal().load(op))?.error?.code).toBe("invalid-archive");
			expect(await exists(join(journalDir, op, "import.json"))).toBe(false);
		});
	}
});

describe("advanceTo", () => {
	test("performs each intermediate transition in order and is a no-op at or beyond the target", async () => {
		const op = newOp();
		await prepare(op);
		const j = journal();
		const record = await advanceTo(j, op, "staged");
		expect(record.history.map((h) => h.state)).toEqual(["prepared", "source-stopping", "source-stopped", "staged"]);
		expect((await advanceTo(j, op, "source-stopped")).state).toBe("staged");
		expect((await advanceTo(j, op, "publishing")).state).toBe("publishing");
		const launched = await advanceTo(j, op, "destination-starting");
		expect(launched.history.map((h) => h.state)).toEqual([
			"prepared",
			"source-stopping",
			"source-stopped",
			"staged",
			"publishing",
			"published",
			"destination-starting",
		]);
	});

	test("refuses aborting and rolled-back records", async () => {
		const op = newOp();
		await prepare(op);
		const j = journal();
		await j.transition(op, "aborting");
		await expect(advanceTo(j, op, "staged")).rejects.toMatchObject({ code: "bad-state" });
	});
});

describe("publish-project", () => {
	async function sourceTree(): Promise<string> {
		const src = join(root, "src-tree");
		await mkdir(join(src, "sub"), { recursive: true });
		await writeFile(join(src, "a.txt"), "new a");
		await writeFile(join(src, "sub", "b.txt"), "b");
		return src;
	}

	test("session-only is a no-op that needs an existing directory", async () => {
		const op = newOp();
		await prepare(op);
		const dest = join(home, "proj");
		const missing = await call({ op: "publish-project", operationId: op, mode: "session-only", destRoot: dest });
		expect(fail(missing).code).toBe("destination-missing");
		await mkdir(dest, { recursive: true });
		const reply = await ok({ op: "publish-project", operationId: op, mode: "session-only", destRoot: dest });
		expect(reply).toMatchObject({ mode: "session-only", destRoot: dest, undo: { entries: 0, backupDir: null } });
		expect((await journal().load(op))?.state).toBe("prepared");
	});

	test("create renames the verified staging tree into place and replays", async () => {
		const src = await sourceTree();
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "create" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		const dest = join(home, "created", "proj");
		const reply = await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(reply).toMatchObject({ mode: "create", destRoot: dest, undo: { created: plan.entries.length, backupDir: null } });
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("new a");
		expect(await readFile(join(dest, "sub", "b.txt"), "utf8")).toBe("b");
		expect((await journal().load(op))?.state).toBe("publishing");
		await expect(stat(staged.projectStaging as string)).rejects.toThrow();

		const replay = await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(replay.replayed).toBe(true);
		const other = await call({ op: "publish-project", operationId: op, mode: "create", destRoot: join(home, "created", "x"), plan });
		expect(fail(other).code).toBe("already-published");
	});

	test("create refuses staging that differs from the plan, and an existing destination", async () => {
		const src = await sourceTree();
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		await writeFile(join(staged.projectStaging as string, "extra.txt"), "unplanned");
		const dest = join(home, "created");
		const reply = await call({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(fail(reply)).toMatchObject({ code: "staging-mismatch", paths: ["extra.txt"] });
		await expect(stat(dest)).rejects.toThrow();
		expect((await journal().load(op))?.state).toBe("prepared");

		await rm(join(staged.projectStaging as string, "extra.txt"));
		await mkdir(dest, { recursive: true });
		const exists = await call({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(fail(exists).code).toBe("destination-exists");
	});

	test("a plan not bound to the prepared digest or with a bad digest is refused", async () => {
		const src = await sourceTree();
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: "something-else" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		const dest = join(home, "created");
		expect(fail(await call({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan })).code).toBe("plan-mismatch");
		const bound = await call({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan, planDigest: "something-else" });
		expect(bound.ok).toBe(true);

		const op2 = newOp();
		await prepare(op2, { planDigest: plan.digest });
		const tampered = { ...plan, totalBytes: plan.totalBytes + 1 };
		const reply = await call({ op: "publish-project", operationId: op2, mode: "create", destRoot: join(home, "c2"), plan: tampered });
		expect(fail(reply).code).toBe("invalid-plan");
		const wrongMode = await call({ op: "publish-project", operationId: op2, mode: "update", destRoot: join(home, "c2"), plan });
		expect(fail(wrongMode).code).toBe("invalid-plan");
		const noPlan = await call({ op: "publish-project", operationId: op2, mode: "create", destRoot: join(home, "c2") });
		expect(fail(noPlan).code).toBe("invalid-plan");
	});

	test("update applies the plan, keeps destination-only files, and restore-project undoes it", async () => {
		const src = await sourceTree();
		const dest = join(home, "upd");
		await mkdir(dest, { recursive: true });
		await writeFile(join(dest, "a.txt"), "old a");
		await writeFile(join(dest, "extra.txt"), "keep");
		const plan = diffManifests(await buildManifest(src), await buildManifest(dest), "update");
		expect(plan.entries.map((e) => `${e.action}:${e.path}`)).toEqual(["replace:a.txt", "add:sub", "add:sub/b.txt"]);
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "update" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		const reply = await ok({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan });
		expect(reply.undo).toMatchObject({ entries: 3, created: 2, replaced: 1, modeChanged: 0, backupDir: staged.undoDir });
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("new a");
		expect(await readFile(join(dest, "extra.txt"), "utf8")).toBe("keep");
		expect(await readFile(join(dest, "sub", "b.txt"), "utf8")).toBe("b");

		const restored = await ok({ op: "restore-project", operationId: op });
		expect(restored.conflicts).toEqual([]);
		expect((restored.restored as string[]).sort()).toEqual(["a.txt", "sub", "sub/b.txt"]);
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("old a");
		await expect(stat(join(dest, "sub"))).rejects.toThrow();
		expect(await readFile(join(dest, "extra.txt"), "utf8")).toBe("keep");
	});

	test("update refuses a destination that changed since the plan, and writes nothing", async () => {
		const src = await sourceTree();
		const dest = join(home, "upd");
		await mkdir(dest, { recursive: true });
		await writeFile(join(dest, "a.txt"), "old a");
		const plan = diffManifests(await buildManifest(src), await buildManifest(dest), "update");
		await writeFile(join(dest, "a.txt"), "edited since");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		const reply = await call({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan });
		expect(fail(reply).code).toBe("destination-changed");
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("edited since");
		expect((await journal().load(op))?.error?.code).toBe("destination-changed");
	});

	test("destRoot runs through the path policy and the recorded project", async () => {
		const op = newOp();
		await prepare(op);
		for (const destRoot of [home, join(home, ".ssh", "p"), join(home, ".omp"), "/tmp-outside-home/p", join(home, ".local", "state", "omp-connected")]) {
			const reply = await call({ op: "publish-project", operationId: op, mode: "session-only", destRoot });
			expect(fail(reply).code).toBe("path-policy");
		}
		const op2 = newOp();
		await mkdir(join(home, "proj"), { recursive: true });
		await mkdir(join(home, "elsewhere"), { recursive: true });
		await call({ op: "prepare", operationId: op2, sessionId: "other-session", planDigest: "d", destinationProject: join(home, "proj") });
		const mismatch = await call({ op: "publish-project", operationId: op2, mode: "session-only", destRoot: join(home, "elsewhere") });
		expect(fail(mismatch).code).toBe("destination-mismatch");
	});

	test("restore-project without an undo manifest reports undo-missing", async () => {
		const op = newOp();
		await prepare(op);
		await ok({ op: "stage-dir", operationId: op });
		expect(fail(await call({ op: "restore-project", operationId: op })).code).toBe("undo-missing");
	});
});

describe("launch", () => {
	const nonce = "nonce-aaaa";

	function launchRequest(op: string, sessionFile: string, cwd: string, extra: Record<string, unknown> = {}) {
		return { op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce, ...extra };
	}

	test("records and consumes the intent, then spawns ompc", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const reply = await ok(launchRequest(op, sessionFile, cwd));
		expect(reply).toMatchObject({ launched: true, pid: 4242, state: "destination-starting" });
		expect(spawns).toHaveLength(1);
		expect(spawns[0]).toMatchObject({
			command: "/fake/ompc",
			args: ["--detach", "--new", "moved", "--resume", sessionFile],
			cwd,
		});
		expect(spawns[0]?.env).toMatchObject({ OMPC_TRANSFER_OPERATION: op, OMPC_TRANSFER_NONCE: nonce, OMP_BIN: "/fake/omp" });
		const record = await journal().load(op);
		expect(record?.state).toBe("destination-starting");
		expect(record?.history.map((h) => h.state)).toEqual([
			"prepared",
			"source-stopping",
			"source-stopped",
			"staged",
			"publishing",
			"published",
			"destination-starting",
		]);
		expect(record?.launch).toMatchObject({ nonce, status: "consumed" });
	});

	test("repeating a launch with the same nonce does not spawn twice", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok(launchRequest(op, sessionFile, cwd));
		const again = await ok(launchRequest(op, sessionFile, cwd));
		expect(again).toMatchObject({ launched: true, replayed: true, pid: 4242 });
		expect(spawns).toHaveLength(1);
		const other = await call(launchRequest(op, sessionFile, cwd, { nonce: "nonce-bbbb" }));
		expect(fail(other).code).toBe("launch-intent-exists");
		expect(spawns).toHaveLength(1);
	});

	test("a consumed intent whose marker says spawning requires reconciliation", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok(launchRequest(op, sessionFile, cwd));
		await writeFile(join(journalDir, op, "launch.json"), JSON.stringify({ nonce, phase: "spawning" }));
		const reply = await call(launchRequest(op, sessionFile, cwd));
		expect(fail(reply).code).toBe("launch-already-consumed");
		expect(spawns).toHaveLength(1);
	});

	test("preconditions: state, imported file, cwd, ompc and name are checked before the intent is consumed", async () => {
		const op = newOp();
		await prepare(op);
		const cwd = join(home, "proj");
		await mkdir(cwd, { recursive: true });
		const file = placed(cwd).journal;
		expect(fail(await call(launchRequest(op, file, cwd))).code).toBe("bad-state");
		await stageArchive(op);
		await ok({ op: "import-session", operationId: op, sessionId: SID, cwd });

		expect(fail(await call(launchRequest(op, join(placed(cwd).dir, "other.jsonl"), cwd))).code).toBe("session-mismatch");
		expect(fail(await call(launchRequest(op, file, join(home, "missing")))).code).toBe("cwd-missing");
		expect(fail(await call(launchRequest(op, file, home))).code).toBe("path-policy");
		expect(fail(await call(launchRequest(op, file, cwd, { name: "bad name" }))).code).toBe("invalid-request");
		expect(fail(await call(launchRequest(op, file, cwd, { name: "-x" }))).code).toBe("invalid-request");
		expect(fail(await call(launchRequest(op, file, cwd, { nonce: "a b" }))).code).toBe("invalid-request");
		expect(fail(await call(launchRequest(op, "/x/not-a-journal.txt", cwd))).code).toBe("invalid-request");
		expect(fail(await call(launchRequest(op, file, cwd), { resolveOmpc: () => null })).code).toBe("ompc-missing");
		expect((await journal().load(op))?.launch).toBeUndefined();
		expect(spawns).toHaveLength(0);
	});

	test("an unpublished project blocks launch for create and update modes", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op, { projectMode: "update" });
		expect(fail(await call(launchRequest(op, sessionFile, cwd))).code).toBe("project-not-published");
		expect(spawns).toHaveLength(0);
	});

	test("an ompc that exits non-zero fails the launch and records the error", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		spawnResult = { pid: 1, exitCode: 73, stderr: "session exists" };
		const reply = await call(launchRequest(op, sessionFile, cwd));
		expect(fail(reply).code).toBe("launch-failed");
		const record = await journal().load(op);
		expect(record?.error?.code).toBe("launch-failed");
		expect(record?.launch?.status).toBe("consumed");
	});

	test("a spawn failure writes a failed marker and the same nonce may launch again", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		spawnResult = { pid: 1, exitCode: 73, stderr: "session exists" };
		expect(fail(await call(launchRequest(op, sessionFile, cwd))).code).toBe("launch-failed");
		const marker = JSON.parse(await readFile(join(journalDir, op, "launch.json"), "utf8"));
		expect(marker).toMatchObject({ nonce, failed: true });
		expect(await ok({ op: "status", operationId: op })).toMatchObject({ launched: null, launchFailed: true, launch: { status: "consumed" } });

		spawnResult = { pid: 4242, exitCode: null };
		const again = await ok(launchRequest(op, sessionFile, cwd));
		expect(again).toMatchObject({ launched: true, pid: 4242, state: "destination-starting" });
		expect(again.replayed).toBeUndefined();
		expect(spawns).toHaveLength(2);
		expect(await ok({ op: "status", operationId: op })).toMatchObject({ launched: { pid: 4242 }, launchFailed: false });

		const replay = await ok(launchRequest(op, sessionFile, cwd));
		expect(replay).toMatchObject({ launched: true, replayed: true });
		expect(spawns).toHaveLength(2);
	});

	test("a retry with a different nonce after a spawn failure is still refused", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		spawnResult = { pid: 1, exitCode: 73 };
		await call(launchRequest(op, sessionFile, cwd));
		spawnResult = { pid: 4242, exitCode: null };
		expect(fail(await call(launchRequest(op, sessionFile, cwd, { nonce: "nonce-bbbb" }))).code).toBe("launch-intent-exists");
		expect(spawns).toHaveLength(1);
	});

	test("a spawn failure that was rolled back cannot be retried", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		spawnResult = { pid: 1, exitCode: 73 };
		await call(launchRequest(op, sessionFile, cwd));
		expect(await ok({ op: "rollback", operationId: op })).toMatchObject({ state: "rolled-back", cancelled: "launch-failed" });
		expect((await journal().load(op))?.state).toBe("rolled-back");
		spawnResult = { pid: 4242, exitCode: null };
		expect(fail(await call(launchRequest(op, sessionFile, cwd))).code).toBe("bad-state");
		expect(spawns).toHaveLength(1);
	});

	test("the default spawner runs ompc in cwd with the nonce environment", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const out = join(root, "ompc-out.txt");
		const stub = join(root, "ompc-stub");
		await writeFile(stub, `#!/bin/sh\n{ pwd; echo "$@"; echo "$OMPC_TRANSFER_OPERATION $OMPC_TRANSFER_NONCE"; } > "${out}"\n`);
		await chmod(stub, 0o755);
		const deps = makeDeps({ resolveOmpc: () => stub });
		delete deps.spawnDetached;
		const reply = await runHelper({ protocol: HELPER_PROTOCOL, ...launchRequest(op, sessionFile, cwd) }, deps);
		expect(reply).toMatchObject({ ok: true, launched: true });
		const lines = (await readFile(out, "utf8")).trim().split("\n");
		expect(lines[0]).toBe(cwd);
		expect(lines[1]).toBe(`--detach --new moved --resume ${sessionFile}`);
		expect(lines[2]).toBe(`${op} ${nonce}`);
	});
});

describe("launch intent races", () => {
	const nonce = "race-nonce";

	test("a cancel before any launch tombstones the intent and the late launch is refused", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const cancelled = await ok({ op: "cancel-launch", operationId: op });
		expect(cancelled).toMatchObject({ result: "cancelled", tombstoned: true });
		const late = await call({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce });
		expect(fail(late).code).toBe("launch-cancelled");
		expect(spawns).toHaveLength(0);
		expect((await journal().load(op))?.state).toBe("publishing");
		expect(await ok({ op: "cancel-launch", operationId: op })).toMatchObject({ result: "cancelled" });
	});

	test("a cancel after the launch consumed the intent reports already-consumed", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce });
		expect(await ok({ op: "cancel-launch", operationId: op })).toMatchObject({ result: "already-consumed", tombstoned: false });
	});

	test("cancel-launch for an unknown operation reports none", async () => {
		expect(await ok({ op: "cancel-launch", operationId: "no-such-op" })).toMatchObject({ result: "none" });
	});

	test("concurrent launch and cancel never both win", async () => {
		for (let i = 0; i < 6; i++) {
			const op = newOp();
			const { sessionFile, cwd } = await importedOperation(op);
			spawns.length = 0;
			const launchRequest = () => call({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce });
			const cancelRequest = () => call({ op: "cancel-launch", operationId: op });
			const cancelFirst = i % 2 === 1;
			const cancelPromise = cancelFirst ? cancelRequest() : undefined;
			const launchPromise = launchRequest();
			const [launch, cancel] = await Promise.all([launchPromise, cancelPromise ?? cancelRequest()]);
			const cancelled = cancel as { result: string };
			const launched = spawns.length === 1;
			expect(spawns.length).toBeLessThanOrEqual(1);
			expect(launched).toBe(cancelled.result === "already-consumed");
			if (!launched) expect(fail(launch).code).toBe("launch-cancelled");
			const record = await journal().load(op);
			expect(record?.launch?.status).toBe(launched ? "consumed" : "cancelled");
		}
	});
});

describe("rollback and complete", () => {
	test("rollback before launch cancels the intent and rolls back", async () => {
		const op = newOp();
		await prepare(op);
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ state: "rolled-back", cancelled: "cancelled", importedRemoved: [], importedCopyKept: false });
		const record = await journal().load(op);
		expect(record?.state).toBe("rolled-back");
		expect(record?.history.map((h) => h.state)).toEqual(["prepared", "aborting", "rolled-back"]);
		expect(record?.launch?.status).toBe("cancelled");
		expect(await ok({ op: "rollback", operationId: op })).toMatchObject({ state: "rolled-back", replayed: true });
	});

	test("a launch arriving after rollback is refused and spawns nothing", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "rollback", operationId: op });
		const late = await call({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "late-nonce" });
		expect(fail(late).code).toBe("launch-cancelled");
		expect(spawns).toHaveLength(0);
	});

	test("rollback with a recorded but unconsumed intent cancels it", async () => {
		const op = newOp();
		await prepare(op);
		await journal().recordLaunchIntent(op, "pending-nonce");
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply.cancelled).toBe("cancelled");
		expect((await journal().load(op))?.launch?.status).toBe("cancelled");
	});

	test("rollback after the launch consumed the intent is refused and changes nothing", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "n-1" });
		const reply = await call({ op: "rollback", operationId: op });
		expect(fail(reply).code).toBe("launch-already-consumed");
		expect((await journal().load(op))?.state).toBe("destination-starting");
		expect(await exists(sessionFile)).toBe(true);
	});

	test("rollback resumes from aborting after a crash", async () => {
		const op = newOp();
		await prepare(op);
		await journal().transition(op, "aborting");
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply.state).toBe("rolled-back");
		expect((await journal().load(op))?.state).toBe("rolled-back");
	});

	test("rollback of a completed operation is refused", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "n-2" });
		await ok({ op: "complete", operationId: op });
		expect(fail(await call({ op: "rollback", operationId: op })).code).toBe("bad-state");
	});

	test("complete finishes the record after launch and is idempotent", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		expect(fail(await call({ op: "complete", operationId: op })).code).toBe("bad-state");
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "n-3" });
		expect(await ok({ op: "complete", operationId: op })).toMatchObject({ state: "completed" });
		expect((await journal().load(op))?.state).toBe("completed");
		expect(await ok({ op: "complete", operationId: op })).toMatchObject({ state: "completed", replayed: true });
	});

	test("complete is refused for a rolled-back operation", async () => {
		const op = newOp();
		await prepare(op);
		await ok({ op: "rollback", operationId: op });
		expect(fail(await call({ op: "complete", operationId: op })).code).toBe("bad-state");
	});

	test("rollback and complete of an unknown operation report operation-not-found", async () => {
		expect(fail(await call({ op: "rollback", operationId: "nope" })).code).toBe("operation-not-found");
		expect(fail(await call({ op: "complete", operationId: "nope" })).code).toBe("operation-not-found");
	});
});

describe("verify-arrival", () => {
	const nonce = "arrive-nonce";

	async function launched(): Promise<{ op: string; cwd: string }> {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce });
		return { op, cwd };
	}

	function writeArrival(op: string, value: Record<string, unknown>): Promise<void> {
		return writeFile(join(journalDir, op, "arrival.json"), JSON.stringify(value));
	}

	const verify = (op: string, cwd: string, extra: Record<string, unknown> = {}) =>
		ok({ op: "verify-arrival", operationId: op, nonce, sessionId: SID, cwd, ...extra });

	test("arrived requires matching nonce, session id, cwd and a live pid", async () => {
		const { op, cwd } = await launched();
		await writeArrival(op, { nonce, sessionId: SID, cwd, pid: 777, hostId: "user@worker-host", label: "proj.moved" });
		expect(await verify(op, cwd)).toEqual({ ok: true, arrived: true, exited: false, hostId: "user@worker-host", label: "proj.moved", pid: 777 });
	});

	test("mismatches are not arrivals; a dead pid is an exited arrival", async () => {
		const { op, cwd } = await launched();
		const good = { nonce, sessionId: SID, cwd, pid: 777, hostId: "h", label: "l" };
		const cases: [Record<string, unknown>, string][] = [
			[{ ...good, nonce: "other-nonce" }, "nonce-mismatch"],
			[{ ...good, sessionId: "another" }, "session-mismatch"],
			[{ ...good, cwd: join(home, "elsewhere") }, "cwd-mismatch"],
			[{ ...good, pid: 0 }, "arrival-malformed"],
			[{ ...good, pid: "777" }, "arrival-malformed"],
			[{ ...good, cwd: 5 }, "arrival-malformed"],
		];
		for (const [arrival, reason] of cases) {
			await writeArrival(op, arrival);
			expect(await verify(op, cwd)).toMatchObject({ arrived: false, reason, hostId: null, label: null, pid: null });
		}
		await writeArrival(op, good);
		alive = false;
		expect(await verify(op, cwd)).toMatchObject({ arrived: true, exited: true, pid: 777, hostId: "h", label: "l" });
	});

	test("no arrival file, a wrong request nonce and a symlinked arrival file are not arrivals", async () => {
		const { op, cwd } = await launched();
		expect(await verify(op, cwd)).toMatchObject({ arrived: false, reason: "no-arrival-record" });
		expect(await verify(op, cwd, { nonce: "wrong-nonce" })).toMatchObject({ arrived: false, reason: "nonce-mismatch" });
		const target = join(root, "elsewhere.json");
		await writeFile(target, JSON.stringify({ nonce, sessionId: SID, cwd, pid: 777 }));
		await symlink(target, join(journalDir, op, "arrival.json"));
		expect(await verify(op, cwd)).toMatchObject({ arrived: false, reason: "arrival-unreadable" });
	});

	test("an oversize or non-JSON arrival file is not an arrival", async () => {
		const { op, cwd } = await launched();
		await writeFile(join(journalDir, op, "arrival.json"), "not json");
		expect(await verify(op, cwd)).toMatchObject({ arrived: false, reason: "arrival-unreadable" });
		await writeFile(join(journalDir, op, "arrival.json"), "x".repeat(70_000));
		expect(await verify(op, cwd)).toMatchObject({ arrived: false, reason: "arrival-unreadable" });
	});

	test("before the intent is consumed nothing can arrive", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		await mkdir(join(journalDir, op), { recursive: true });
		await writeArrival(op, { nonce, sessionId: SID, cwd, pid: 777 });
		expect(await verify(op, cwd)).toMatchObject({ arrived: false, reason: "launch-not-consumed" });
	});

	test("a foreign session id in the request is refused", async () => {
		const { op, cwd } = await launched();
		const reply = await call({ op: "verify-arrival", operationId: op, nonce, sessionId: "another", cwd });
		expect(fail(reply).code).toBe("session-mismatch");
	});
});

describe("status and cleanup", () => {
	test("status of an unknown operation has a null record", async () => {
		expect(await ok({ op: "status", operationId: "nope" })).toMatchObject({ record: null, launch: null, launched: null });
	});

	test("status returns the record, launch and spawn marker", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "st-1" });
		const reply = await ok({ op: "status", operationId: op });
		expect(reply).toMatchObject({
			record: { operationId: op, state: "destination-starting" },
			launch: { status: "consumed" },
			launched: { pid: 4242 },
			launchFailed: false,
			launchPhase: "spawned",
		});
		expect(Object.keys(reply).sort()).toEqual(["launch", "launchFailed", "launchPhase", "launched", "ok", "record"]);
	});

	test("cleanup removes staging and keeps undo backups unless asked", async () => {
		const op = newOp();
		await prepare(op);
		const staged = await ok({ op: "stage-dir", operationId: op });
		await writeFile(join(staged.undoDir as string, "marker"), "backup");
		expect(await ok({ op: "cleanup", operationId: op })).toEqual({ ok: true, stagingRemoved: true, backupsRemoved: false });
		await expect(stat(staged.stagingRoot as string)).rejects.toThrow();
		expect(await readFile(join(staged.undoDir as string, "marker"), "utf8")).toBe("backup");
		expect(await ok({ op: "cleanup", operationId: op })).toMatchObject({ stagingRemoved: false });

		expect(fail(await call({ op: "cleanup", operationId: op, removeBackups: true })).code).toBe("bad-state");
		await ok({ op: "rollback", operationId: op });
		expect(await ok({ op: "cleanup", operationId: op, removeBackups: true })).toMatchObject({ backupsRemoved: true });
		await expect(stat(staged.undoDir as string)).rejects.toThrow();
		expect((await readdir(join(journalDir, op))).includes("undo")).toBe(false);
	});

	test("cleanup refuses a symlinked staging directory", async () => {
		const op = newOp();
		await prepare(op);
		await mkdir(join(journalDir, op), { recursive: true });
		await mkdir(join(root, "victim"), { recursive: true });
		await writeFile(join(root, "victim", "keep"), "x");
		await symlink(join(root, "victim"), join(journalDir, op, "stage"));
		expect(fail(await call({ op: "cleanup", operationId: op })).code).toBe("stage-unsafe");
		expect(await readFile(join(root, "victim", "keep"), "utf8")).toBe("x");
	});
});

describe("main", () => {
	async function* chunks(...parts: (string | Uint8Array)[]): AsyncGenerator<string | Uint8Array> {
		for (const part of parts) yield part;
	}

	async function run(stdin: AsyncIterable<string | Uint8Array>, maxBytes?: number): Promise<{ lines: string[]; reply: HelperReply }> {
		const out: string[] = [];
		const reply = await main({ stdin, write: (text) => out.push(text), maxBytes, deps: makeDeps() });
		return { lines: out.join("").split("\n").filter((l) => l !== ""), reply };
	}

	test("one request in, exactly one JSON line out", async () => {
		const { lines, reply } = await run(chunks('{"protocol":1,', '"op":"hello"}'));
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] as string)).toEqual(reply);
		expect(reply.ok).toBe(true);
	});

	test("non-JSON, empty and non-object input give invalid-request", async () => {
		for (const input of ["not json", "", "   ", "[1]", "42"]) {
			const { lines, reply } = await run(chunks(input));
			expect(lines).toHaveLength(1);
			expect(fail(reply).code).toBe("invalid-request");
		}
	});

	test("oversize input is refused with request-too-large", async () => {
		const big = `{"protocol":1,"op":"hello","pad":"${"x".repeat(1024 * 1024)}"}`;
		const { reply, lines } = await run(chunks(big.slice(0, 600_000), big.slice(600_000)));
		expect(fail(reply).code).toBe("request-too-large");
		expect(lines).toHaveLength(1);
		const small = await run(chunks('{"protocol":1,"op":"hello"}'), 8);
		expect(fail(small.reply).code).toBe("request-too-large");
	});
});

describe("ompc-transfer-helper executable", () => {
	let binHome: string;
	let stateHome: string;
	let stub: string;

	beforeEach(async () => {
		binHome = join(root, "bin-home");
		stateHome = join(root, "bin-state");
		await mkdir(binHome, { recursive: true });
		stub = join(root, "omp-stub");
		await writeFile(
			stub,
			[
				"#!/bin/sh",
				'echo "stub diagnostics" >&2',
				'case "$1" in',
				'	--version) echo "omp 9.9.9" ;;',
				'	*) exit 1 ;;',
				"esac",
				"",
			].join("\n"),
		);
		await chmod(stub, 0o755);
	});

	async function runBin(input: string, env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number }> {
		const proc = Bun.spawn([process.execPath, BIN], {
			stdin: new Blob([input]),
			stdout: "pipe",
			stderr: "pipe",
			env: { PATH: process.env.PATH ?? "", HOME: binHome, XDG_STATE_HOME: stateHome, OMP_BIN: stub, ...env },
		});
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { stdout, stderr, code };
	}

	function singleReply(stdout: string): Record<string, unknown> {
		expect(stdout.endsWith("\n")).toBe(true);
		const lines = stdout.split("\n").filter((l) => l !== "");
		expect(lines).toHaveLength(1);
		return JSON.parse(lines[0] as string) as Record<string, unknown>;
	}

	test("hello prints exactly one JSON line even when omp writes diagnostics", async () => {
		const result = await runBin('{"protocol":1,"op":"hello"}');
		expect(result.code).toBe(0);
		const reply = singleReply(result.stdout);
		expect(reply).toMatchObject({ ok: true, home: binHome, ompBin: stub, ompVersion: "omp 9.9.9", transferProtocol: 1 });
	});

	test("prepare through the executable writes the record under the state directory", async () => {
		const request = { protocol: 1, op: "prepare", operationId: "bin-op", sessionId: SID, planDigest: "d" };
		const result = await runBin(JSON.stringify(request));
		expect(result.code).toBe(0);
		expect(singleReply(result.stdout)).toMatchObject({ ok: true, state: "prepared" });
		const record = JSON.parse(await readFile(join(stateHome, "omp-connected", "transfers", "bin-op.json"), "utf8"));
		expect(record).toMatchObject({ role: "destination", sessionId: SID, state: "prepared" });
	});

	test("bad input still yields one JSON line and exit code 0", async () => {
		for (const input of ["", "not json", '{"protocol":9,"op":"hello"}', '{"protocol":1,"op":"bogus"}']) {
			const result = await runBin(input);
			expect(result.code).toBe(0);
			expect(singleReply(result.stdout).ok).toBe(false);
		}
		const oversize = await runBin(`{"protocol":1,"op":"hello","pad":"${"x".repeat(1024 * 1024 + 10)}"}`);
		expect(singleReply(oversize.stdout)).toMatchObject({ ok: false, code: "request-too-large" });
	});
});

describe("launch attempt markers", () => {
	const nonce = "mark-nonce";
	const launchReq = (op: string, sessionFile: string, cwd: string) => ({
		op: "launch",
		operationId: op,
		sessionFile,
		cwd,
		name: "moved",
		nonce,
	});
	const markerPath = (op: string) => join(journalDir, op, "launch.json");
	const readMarker = async (op: string) => JSON.parse(await readFile(markerPath(op), "utf8"));

	test("the spawning marker is written right before ompc and spawned after", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const seen: Record<string, unknown> = {};
		await ok(launchReq(op, sessionFile, cwd), {
			spawnDetached: async (command, args, options) => {
				const record = await journal().load(op);
				seen.atSpawn = await readMarker(op);
				seen.state = record?.state;
				seen.intent = record?.launch?.status;
				spawns.push({ command, args, cwd: options.cwd, env: options.env });
				return spawnResult;
			},
		});
		expect(seen.atSpawn).toMatchObject({ nonce, phase: "spawning" });
		expect(seen).toMatchObject({ state: "destination-starting", intent: "consumed" });
		expect(await readMarker(op)).toMatchObject({ nonce, phase: "spawned", pid: 4242 });
	});

	test("a failure before the spawn call writes a failed marker and the same nonce can launch again", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const first = await call(launchReq(op, sessionFile, cwd), {
			resolveOmpBin: () => {
				throw new Error("cannot resolve omp");
			},
		});
		expect(fail(first).code).toBe("internal");
		expect(spawns).toHaveLength(0);
		expect(await readMarker(op)).toMatchObject({ nonce, phase: "failed", failed: true });
		expect((await journal().load(op))?.launch?.status).toBe("consumed");

		const again = await ok(launchReq(op, sessionFile, cwd));
		expect(again).toMatchObject({ launched: true, pid: 4242 });
		expect(again.replayed).toBeUndefined();
		expect(spawns).toHaveLength(1);
		expect(await ok(launchReq(op, sessionFile, cwd))).toMatchObject({ replayed: true });
		expect(spawns).toHaveLength(1);
	});

	test("a consumed intent with no marker (crash before the attempt was recorded) is retryable once", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await journal().recordLaunchIntent(op, nonce);
		expect(await journal().consumeLaunchIntent(op, nonce)).toBe(true);
		const reply = await ok(launchReq(op, sessionFile, cwd));
		expect(reply).toMatchObject({ launched: true });
		expect(spawns).toHaveLength(1);
		expect(await ok(launchReq(op, sessionFile, cwd))).toMatchObject({ replayed: true });
		expect(spawns).toHaveLength(1);
	});

	test("a spawning marker (crash around the spawn) blocks both a second launch and rollback", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await journal().recordLaunchIntent(op, nonce);
		await journal().consumeLaunchIntent(op, nonce);
		await mkdir(join(journalDir, op), { recursive: true });
		await writeFile(markerPath(op), JSON.stringify({ nonce, phase: "spawning" }));
		expect(fail(await call(launchReq(op, sessionFile, cwd))).code).toBe("launch-already-consumed");
		expect(fail(await call({ op: "rollback", operationId: op })).code).toBe("launch-already-consumed");
		expect(spawns).toHaveLength(0);
		expect((await journal().load(op))?.state).toBe("publishing");
	});

	test("an unexpected error from the spawner keeps the spawning marker so no second spawn is possible", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const first = await call(launchReq(op, sessionFile, cwd), {
			spawnDetached: async () => Promise.reject(new Error("spawner crashed")),
		});
		expect(fail(first).code).toBe("internal");
		expect(await readMarker(op)).toMatchObject({ nonce, phase: "spawning" });
		expect(await ok({ op: "status", operationId: op })).toMatchObject({ launchPhase: "spawning", launched: null, launchFailed: false });
		expect(fail(await call(launchReq(op, sessionFile, cwd))).code).toBe("launch-already-consumed");
		expect(spawns).toHaveLength(0);
	});

	test("a spawner that reports it never started leaves a failed marker", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const first = await call(launchReq(op, sessionFile, cwd), {
			spawnDetached: async () => Promise.reject(new HelperError("launch-failed", "cannot start ompc")),
		});
		expect(fail(first).code).toBe("launch-failed");
		expect(await readMarker(op)).toMatchObject({ phase: "failed", failed: true });
	});

	test("rollback is allowed while the marker only says attempt", async () => {
		const op = newOp();
		await importedOperation(op);
		await journal().recordLaunchIntent(op, nonce);
		await journal().consumeLaunchIntent(op, nonce);
		await writeFile(markerPath(op), JSON.stringify({ nonce, phase: "attempt" }));
		expect(await ok({ op: "rollback", operationId: op })).toMatchObject({ state: "rolled-back", cancelled: "launch-not-started" });
	});
});

describe("rollback of unknown and foreign operations", () => {
	test("rollback without a record reports operation-not-found, with or without a session id", async () => {
		expect(fail(await call({ op: "rollback", operationId: "orphan-op" })).code).toBe("operation-not-found");
		expect(fail(await call({ op: "rollback", operationId: "orphan-op", sessionId: SID })).code).toBe("operation-not-found");
		expect(fail(await call({ op: "rollback", operationId: "orphan-op", sessionId: "-x" })).code).toBe("invalid-request");
	});

	test("rollback of an existing record rejects a different sessionId", async () => {
		const op = newOp();
		await prepare(op);
		expect(fail(await call({ op: "rollback", operationId: op, sessionId: "another-session" })).code).toBe("session-mismatch");
		expect((await journal().load(op))?.state).toBe("prepared");
	});
});

describe("rollback removes the imported session", () => {
	async function tamper(op: string, change: Record<string, unknown>): Promise<void> {
		const file = join(journalDir, op, "import.json");
		const current = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		await writeFile(file, JSON.stringify({ ...current, ...change }));
	}

	test("a session this operation created is removed with its artifacts; the blob and other journals stay", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		const where = placed(cwd);
		const unrelated = join(where.dir, "2026-01-02T00-00-00-000Z_other-session.jsonl");
		await writeFile(unrelated, "{}\n");
		expect(await exists(join(where.artifacts, "sub", "child.jsonl"))).toBe(true);
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ state: "rolled-back", importedRemoved: [where.journal, where.artifacts], importedCopyKept: false });
		expect(reply.importedKeptReason).toBeUndefined();
		expect(await exists(where.journal)).toBe(false);
		expect(await exists(where.artifacts)).toBe(false);
		expect(await exists(unrelated)).toBe(true);
		expect(await exists(where.blob)).toBe(true);
		expect(JSON.parse(await readFile(join(journalDir, op, "import.json"), "utf8"))).toMatchObject({ removed: true });
	});

	test("a failed launch is rolled back and its imported session removed", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		spawnResult = { pid: 1, exitCode: 73 };
		await call({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "rb-nonce" });
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ cancelled: "launch-failed", importedCopyKept: false });
		expect(await exists(placed(cwd).journal)).toBe(false);
	});

	test("a recorded journal outside the session directory is never deleted", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		const where = placed(cwd);
		const stray = join(home, "elsewhere", fixture.fileName);
		await mkdir(join(home, "elsewhere"), { recursive: true });
		await writeFile(stray, "{}\n");
		await tamper(op, { sessionFile: stray, artifactsDir: null });
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ importedCopyKept: true, importedKeptReason: "outside-sessions-dir", importedRemoved: [] });
		expect(await exists(stray)).toBe(true);
		expect(await exists(where.journal)).toBe(true);
		expect((await journal().load(op))?.state).toBe("rolled-back");
	});

	test("an artifacts path that is not the journal's own is never deleted", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		const where = placed(cwd);
		const victim = join(home, "victim");
		await mkdir(victim, { recursive: true });
		await writeFile(join(victim, "keep"), "x");
		await tamper(op, { artifactsDir: victim });
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ importedCopyKept: true, importedKeptReason: "unexpected-import-paths", importedRemoved: [] });
		expect(await readFile(join(victim, "keep"), "utf8")).toBe("x");
		expect(await exists(where.journal)).toBe(true);
		expect(await exists(where.artifacts)).toBe(true);
	});

	test("a recorded cwd whose session directory does not hold the files removes nothing", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		const where = placed(cwd);
		await tamper(op, { cwd: join(home, "elsewhere") });
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ state: "rolled-back", importedRemoved: [] });
		expect(await exists(where.journal)).toBe(true);
		expect(await exists(where.artifacts)).toBe(true);
	});

	test("a journal replaced by a symlink is not followed or removed", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		const where = placed(cwd);
		const target = join(root, "target.jsonl");
		await writeFile(target, "{}\n");
		await rm(where.journal);
		await symlink(target, where.journal);
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ importedCopyKept: true, importedKeptReason: "outside-sessions-dir", importedRemoved: [] });
		expect(await exists(target)).toBe(true);
		expect(await exists(where.artifacts)).toBe(true);
	});

	test("after the launch consumed the intent nothing is removed", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "rb-2" });
		expect(fail(await call({ op: "rollback", operationId: op })).code).toBe("launch-already-consumed");
		expect(await exists(placed(cwd).journal)).toBe(true);
		expect(await exists(placed(cwd).artifacts)).toBe(true);
	});

	test("a repeated rollback after a crash mid-way finishes without deleting twice", async () => {
		const op = newOp();
		const { cwd } = await importedOperation(op);
		const where = placed(cwd);
		await journal().transition(op, "aborting");
		await rm(where.journal);
		const reply = await ok({ op: "rollback", operationId: op });
		expect(reply).toMatchObject({ state: "rolled-back", importedCopyKept: false, importedRemoved: [where.artifacts] });
	});
});

describe("per-operation busy lock", () => {
	test("a second call for an operation with a call in progress gets op-busy, then works after", async () => {
		const { op, cwd, request } = await stagedImport();
		const lock = await journal().acquireWorkerLock(op);
		try {
			expect(fail(await call(request))).toMatchObject({ code: "op-busy", retryable: true });
			for (const other of [
				{ op: "rollback", operationId: op },
				{ op: "restore-project", operationId: op },
				{ op: "cleanup", operationId: op },
				{ op: "publish-project", operationId: op, mode: "session-only", destRoot: cwd },
				{ op: "launch", operationId: op, sessionFile: join(home, "x.jsonl"), cwd, name: "moved", nonce: "busy-nonce" },
			]) {
				expect(fail(await call(other)).code).toBe("op-busy");
			}
		} finally {
			await lock.release();
		}
		expect(spawns).toHaveLength(0);
		expect(await listTree(dataRoot())).toEqual([]);
		expect((await call(request)).ok).toBe(true);
	});

	test("different operations do not block each other", async () => {
		const first = await stagedImport();
		const second = newOp();
		await ok({ op: "prepare", operationId: second, sessionId: "other-session", planDigest: "d" });
		const lock = await journal().acquireWorkerLock(first.op);
		try {
			expect((await call({ op: "rollback", operationId: second, sessionId: "other-session" })).ok).toBe(true);
		} finally {
			await lock.release();
		}
	});
});

describe("publish-project recovery and restore", () => {
	async function tree(): Promise<string> {
		const src = join(root, "recovery-src");
		await mkdir(join(src, "sub"), { recursive: true });
		await writeFile(join(src, "a.txt"), "new a");
		await writeFile(join(src, "sub", "b.txt"), "b");
		return src;
	}
	const finalMarker = (op: string) => join(journalDir, op, "project-published.json");
	const applyingMarker = (op: string) => join(journalDir, op, "project-applying.json");

	test("create: a retry after the rename but before the final marker returns replayed and writes the marker", async () => {
		const src = await tree();
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "create" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		const dest = join(home, "recovered", "proj");
		await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(JSON.parse(await readFile(applyingMarker(op), "utf8"))).toMatchObject({ mode: "create", destRoot: dest, planDigest: plan.digest });

		await rm(finalMarker(op));
		const retry = await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(retry).toMatchObject({ mode: "create", destRoot: dest, replayed: true });
		expect(JSON.parse(await readFile(finalMarker(op), "utf8"))).toMatchObject({ mode: "create", destRoot: dest, planDigest: plan.digest });
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("new a");
	});

	test("create: without an applying marker, or with a changed destination, the retry is not treated as done", async () => {
		const src = await tree();
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "create" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		const dest = join(home, "recovered", "proj");
		await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });

		await rm(finalMarker(op));
		await writeFile(join(dest, "extra.txt"), "added later");
		const changed = await call({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(fail(changed).code).toBe("staging-missing");
		await rm(applyingMarker(op));
		await rm(join(dest, "extra.txt"));
		const unmarked = await call({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });
		expect(fail(unmarked).code).toBe("staging-missing");
		await expect(stat(finalMarker(op))).rejects.toThrow();
	});

	test("update: a retry after the apply finished but before the final marker returns replayed", async () => {
		const src = await tree();
		const dest = join(home, "recovered-upd");
		await mkdir(dest, { recursive: true });
		await writeFile(join(dest, "a.txt"), "old a");
		const plan = diffManifests(await buildManifest(src), await buildManifest(dest), "update");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "update" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		await ok({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan });

		await rm(finalMarker(op));
		const retry = await ok({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan });
		expect(retry).toMatchObject({ mode: "update", replayed: true, undo: { backupDir: staged.undoDir, replaced: 1, created: 2 } });
		expect(JSON.parse(await readFile(finalMarker(op), "utf8"))).toMatchObject({ mode: "update", planDigest: plan.digest });
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("new a");
	});

	test("update: the applying marker is written before the apply, so a failed apply leaves it", async () => {
		const src = await tree();
		const dest = join(home, "recovered-upd");
		await mkdir(dest, { recursive: true });
		await writeFile(join(dest, "a.txt"), "old a");
		const plan = diffManifests(await buildManifest(src), await buildManifest(dest), "update");
		await writeFile(join(dest, "a.txt"), "edited since");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		expect(fail(await call({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan })).code).toBe("destination-changed");
		expect(JSON.parse(await readFile(applyingMarker(op), "utf8"))).toMatchObject({ mode: "update", destRoot: dest, planDigest: plan.digest });
		await expect(stat(finalMarker(op))).rejects.toThrow();
		const retry = await call({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan });
		expect(fail(retry).code).toBe("destination-changed");
	});

	test("restore-project flags the published marker so launch and republish are refused", async () => {
		const src = await tree();
		const dest = join(home, "restored-upd");
		await mkdir(dest, { recursive: true });
		await writeFile(join(dest, "a.txt"), "old a");
		const plan = diffManifests(await buildManifest(src), await buildManifest(dest), "update");
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op, { planDigest: plan.digest, projectMode: "update" });
		await cp(src, join(journalDir, op, "stage", "project"), { recursive: true });
		await ok({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan });

		const restored = await ok({ op: "restore-project", operationId: op });
		expect(restored).toMatchObject({ conflicts: [], publishedMarkerFlagged: true });
		expect(JSON.parse(await readFile(finalMarker(op), "utf8"))).toMatchObject({ restored: true });
		expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("old a");

		expect(fail(await call({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "pr-1" })).code).toBe("project-restored");
		expect(fail(await call({ op: "publish-project", operationId: op, mode: "update", destRoot: dest, plan })).code).toBe("project-restored");
		expect(spawns).toHaveLength(0);
		expect((await journal().load(op))?.launch).toBeUndefined();
	});

	test("restore-project before any final marker flags nothing", async () => {
		const op = newOp();
		await prepare(op);
		await ok({ op: "stage-dir", operationId: op });
		await mkdir(join(journalDir, op, "undo"), { recursive: true });
		await writeFile(join(journalDir, op, "undo", "undo.json"), JSON.stringify({ version: 1, planDigest: "x", destRoot: home, createdAt: "t", status: "applied", entries: [] }));
		expect(await ok({ op: "restore-project", operationId: op })).toMatchObject({ publishedMarkerFlagged: false });
	});
});

describe("inspect stagingSameFilesystem", () => {
	test("true when the journal directory and the project share a filesystem", async () => {
		const reply = await ok({ op: "inspect", sessionId: SID, projectPath: join(home, "fresh", "proj") });
		expect(reply.stagingSameFilesystem).toBe(true);
		const existing = await ok({ op: "inspect", sessionId: SID, projectPath: home + "/fresh" });
		expect(existing.stagingSameFilesystem).toBe(true);
	});

	test("false when the project lives on another filesystem", async () => {
		const shm = "/dev/shm";
		const shmStat = await stat(shm).catch(() => undefined);
		if (!shmStat || shmStat.dev === (await stat(root)).dev) return;
		const reply = await ok({
			op: "inspect",
			sessionId: SID,
			projectPath: join(shm, `ompc-helper-test-${process.pid}`, "proj"),
			policy: { allowedRoots: [shm], protectedPaths: [] },
		});
		expect(reply.stagingSameFilesystem).toBe(false);
	});
});

describe("inspect session", () => {
	const inspectRequest = () => ({ op: "inspect", sessionId: SID, projectPath: join(home, "proj") });

	test("reports no copy, then the imported journal", async () => {
		expect((await ok(inspectRequest())).session).toEqual({ existsLocally: false, sessionFile: null });
		const { sessionFile } = await importedOperation(newOp());
		expect((await ok(inspectRequest())).session).toEqual({ existsLocally: true, sessionFile });
	});

	test("finds a copy filed under another project", async () => {
		const other = await unpackSession(fixture.archive, { cwd: join(home, "other-proj"), layout });
		expect((await ok(inspectRequest())).session).toEqual({ existsLocally: true, sessionFile: other.sessionFile });
	});

	test("prefers the copy filed under the inspected project", async () => {
		const other = await unpackSession(fixture.archive, { cwd: join(home, "other-proj"), layout });
		const own = placed(join(home, "proj"));
		await mkdir(own.dir, { recursive: true });
		await copyFile(other.sessionFile, own.journal);
		expect((await ok(inspectRequest())).session).toEqual({ existsLocally: true, sessionFile: own.journal });
	});

	test("ignores journals of other sessions and files that are not journals of this one", async () => {
		const dir = placed(join(home, "proj")).dir;
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "2026-01-01T00-00-00-000Z_other-session.jsonl"), "{}\n");
		await writeFile(join(dir, `2026-01-01T00-00-00-000Z_${SID}.jsonl.bak`), "{}\n");
		await writeFile(join(dir, `${SID}.txt`), "x");
		expect((await ok(inspectRequest())).session).toEqual({ existsLocally: false, sessionFile: null });
	});

	test("a malformed session id is refused", async () => {
		expect(fail(await call({ ...inspectRequest(), sessionId: "../x" })).code).toBe("invalid-request");
	});
});

describe("stage-dir totalBytes and stage-status", () => {
	test("stage-dir persists a declared total, echoes it and keeps it when omitted later", async () => {
		const op = newOp();
		await prepare(op);
		expect((await ok({ op: "stage-dir", operationId: op })).totalBytes).toBeNull();
		const declared = await ok({ op: "stage-dir", operationId: op, totalBytes: 1234 });
		expect(declared.totalBytes).toBe(1234);
		expect(JSON.parse(await readFile(join(journalDir, op, "stage.json"), "utf8"))).toEqual({ totalBytes: 1234 });
		expect((await stat(join(journalDir, op, "stage.json"))).mode & 0o777).toBe(0o600);
		expect((await ok({ op: "stage-dir", operationId: op })).totalBytes).toBe(1234);
		expect((await ok({ op: "stage-dir", operationId: op, totalBytes: 0 })).totalBytes).toBe(0);
		expect(JSON.parse(await readFile(join(journalDir, op, "stage.json"), "utf8"))).toEqual({ totalBytes: 0 });
	});

	test("stage-dir rejects a malformed totalBytes before creating anything", async () => {
		const op = newOp();
		await prepare(op);
		for (const totalBytes of [-1, 1.5, "5", null, 2 ** 60, true, [1]]) {
			expect(fail(await call({ op: "stage-dir", operationId: op, totalBytes })).code).toBe("invalid-request");
		}
		await expect(stat(join(journalDir, op))).rejects.toThrow();
	});

	test("stage-status lists regular files by relative POSIX path and sums their sizes", async () => {
		const op = newOp();
		await prepare(op);
		expect(await ok({ op: "stage-status", operationId: op })).toMatchObject({ files: [], totalBytes: 0 });
		const staged = await ok({ op: "stage-dir", operationId: op });
		expect(await ok({ op: "stage-status", operationId: op })).toMatchObject({ files: [], totalBytes: 0 });
		await writeFile(staged.archivePath as string, "abc");
		const project = staged.projectStaging as string;
		await mkdir(join(project, "sub"), { recursive: true });
		await writeFile(join(project, "a.txt"), "hello");
		await writeFile(join(project, "sub", "b.txt"), "b");
		const reply = await ok({ op: "stage-status", operationId: op });
		expect(reply.files).toEqual([
			{ path: "archive/session.tar", size: 3 },
			{ path: "project/a.txt", size: 5 },
			{ path: "project/sub/b.txt", size: 1 },
		]);
		expect(reply.totalBytes).toBe(9);
	});

	test("stage-status does not follow or list symlinks", async () => {
		const op = newOp();
		await prepare(op);
		const staged = await ok({ op: "stage-dir", operationId: op });
		const project = staged.projectStaging as string;
		await mkdir(join(root, "victim-dir"), { recursive: true });
		await writeFile(join(root, "victim-dir", "secret.txt"), "secret");
		await writeFile(join(root, "victim-file"), "secret");
		await symlink(join(root, "victim-dir"), join(project, "dirlink"));
		await symlink(join(root, "victim-file"), join(project, "filelink"));
		await writeFile(join(project, "real.txt"), "x");
		const reply = await ok({ op: "stage-status", operationId: op });
		expect(reply.files).toEqual([{ path: "project/real.txt", size: 1 }]);
		expect(reply.totalBytes).toBe(1);
	});

	test("stage-status needs a destination record and a valid id, and does not change state", async () => {
		expect(fail(await call({ op: "stage-status", operationId: "no-such-op" })).code).toBe("operation-not-found");
		expect(fail(await call({ op: "stage-status", operationId: "../x" })).code).toBe("invalid-request");
		const op = newOp();
		await prepare(op);
		await ok({ op: "stage-status", operationId: op });
		expect((await journal().load(op))?.state).toBe("prepared");
	});
});

describe("request policy bounds the session cwd", () => {
	async function stagedOperation(): Promise<string> {
		return (await stagedImport()).op;
	}

	test("import-session refuses a cwd outside the policy's allowed roots and unpacks nothing", async () => {
		const op = await stagedOperation();
		const cwd = join(home, "proj");
		await mkdir(cwd, { recursive: true });
		const policy = { allowedRoots: [join(home, "work")], protectedPaths: [] };
		expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd, policy })).code).toBe("path-policy");
		expect(await listTree(dataRoot())).toEqual([]);
		expect((await journal().load(op))?.state).toBe("prepared");
	});

	test("import-session accepts a cwd under an allowed root outside the home", async () => {
		const op = await stagedOperation();
		const cwd = join(root, "outside-home", "proj");
		const policy = { allowedRoots: [join(root, "outside-home")], protectedPaths: [] };
		const reply = await ok({ op: "import-session", operationId: op, sessionId: SID, cwd, policy });
		expect(reply.state).toBe("publishing");
		expect(reply.sessionFile).toBe(placed(cwd).journal);
		expect(JSON.parse(((await readFile(reply.sessionFile as string, "utf8")).split("\n")[1]) as string).cwd).toBe(cwd);
	});

	test("the same cwd is refused without that root, using the default roots", async () => {
		const op = await stagedOperation();
		const cwd = join(root, "outside-home", "proj");
		expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd })).code).toBe("path-policy");
	});

	test("a request policy cannot drop the built-in protected paths for cwd", async () => {
		const op = await stagedOperation();
		const policy = { allowedRoots: ["~"], protectedPaths: [] };
		for (const cwd of [join(home, ".ssh", "p"), join(home, ".omp", "agent"), join(home, ".local", "state", "x")]) {
			expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd, policy })).code).toBe("path-policy");
		}
	});

	test("launch applies the request policy to cwd before consuming the intent", async () => {
		const op = newOp();
		const { sessionFile, cwd } = await importedOperation(op);
		const policy = { allowedRoots: [join(home, "work")], protectedPaths: [] };
		const reply = await call({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "pol-1", policy });
		expect(fail(reply).code).toBe("path-policy");
		expect(spawns).toHaveLength(0);
		expect((await journal().load(op))?.launch).toBeUndefined();
		expect(await ok({ op: "launch", operationId: op, sessionFile, cwd, name: "moved", nonce: "pol-1" })).toMatchObject({ launched: true });
	});

	test("a malformed policy on import-session is invalid-request", async () => {
		const op = await stagedOperation();
		const cwd = join(home, "proj");
		expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd, policy: "x" })).code).toBe("invalid-request");
		expect(fail(await call({ op: "import-session", operationId: op, sessionId: SID, cwd, policy: { allowedRoots: [1] } })).code).toBe("invalid-request");
	});
});

describe("upload chunk directory and published modes", () => {
	test("stage-status skips the stage-level .parts directory but lists a project's own .parts", async () => {
		const op = newOp();
		await prepare(op);
		const staged = await ok({ op: "stage-dir", operationId: op });
		await mkdir(join(staged.stagingRoot as string, ".parts"), { recursive: true });
		await writeFile(join(staged.stagingRoot as string, ".parts", "abc.part"), "partial");
		await mkdir(join(staged.projectStaging as string, ".parts"), { recursive: true });
		await writeFile(join(staged.projectStaging as string, ".parts", "keep.txt"), "kept");
		await writeFile(join(staged.projectStaging as string, "a.txt"), "a");
		const reply = await ok({ op: "stage-status", operationId: op });
		expect(reply.files).toEqual([
			{ path: "project/.parts/keep.txt", size: 4 },
			{ path: "project/a.txt", size: 1 },
		]);
		expect(reply.totalBytes).toBe(5);
	});

	test("create removes stage/.parts, keeps a project's own .parts, and publishes ordinary directory modes", async () => {
		const src = join(root, "modes-src");
		await mkdir(join(src, "sub", "deep"), { recursive: true });
		await mkdir(join(src, ".parts"), { recursive: true });
		await writeFile(join(src, ".parts", "x.txt"), "x");
		await writeFile(join(src, "a.txt"), "a");
		await writeFile(join(src, "sub", "deep", "b.txt"), "b");
		const plan = diffManifests(await buildManifest(src), undefined, "create");
		const op = newOp();
		await prepare(op, { planDigest: plan.digest, projectMode: "create" });
		const staged = await ok({ op: "stage-dir", operationId: op });
		await cp(src, staged.projectStaging as string, { recursive: true });
		await chmod(join(staged.projectStaging as string, "a.txt"), 0o640);
		// Staged directories are private, as transfer.put creates them.
		for (const dir of [staged.projectStaging as string, join(staged.projectStaging as string, "sub"), join(staged.projectStaging as string, "sub", "deep"), join(staged.projectStaging as string, ".parts")]) {
			await chmod(dir, 0o700);
		}
		await mkdir(join(staged.stagingRoot as string, ".parts"), { recursive: true });
		await writeFile(join(staged.stagingRoot as string, ".parts", "abc.part"), "partial");

		const dest = join(home, "modes", "proj");
		await ok({ op: "publish-project", operationId: op, mode: "create", destRoot: dest, plan });

		await expect(stat(join(staged.stagingRoot as string, ".parts"))).rejects.toThrow();
		expect(await readFile(join(dest, ".parts", "x.txt"), "utf8")).toBe("x");
		const umask = process.umask();
		const expectedDir = ((0o777 & ~umask) | 0o700) & 0o777;
		for (const dir of [dest, join(dest, "sub"), join(dest, "sub", "deep"), join(dest, ".parts")]) {
			expect((await stat(dir)).mode & 0o777).toBe(expectedDir);
		}
		expect((await stat(join(dest, "a.txt"))).mode & 0o777).toBe(0o640);
	});
});
