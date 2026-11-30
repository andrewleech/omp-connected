import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	dataDirs,
	encodeSessionDirName,
	findSessionCopies,
	inspectSession,
	type Layout,
	locateSession,
	packSession,
	removePlacedSession,
	rewriteJournalHeader,
	SessionArchiveError,
	blobsDir,
	sessionDirFor,
	sessionFileName,
	unpackSession,
} from "../../../src/transfer/session-archive.js";
import { TAR_BLOCK } from "../../../src/transfer/tar.js";

const ID = "0198c0de-0000-7000-8000-000000000001";
const TS = "2026-01-02T03:04:05.678Z";
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME", "TMPDIR", "TMP", "TEMP"];
const TITLE_LINE = JSON.stringify({ type: "title", v: 1, title: "t", updatedAt: TS, pad: "      " });

let root: string;
let srcHome: string;
let dstHome: string;
let src: Layout;
let dst: Layout;

function layoutFor(home: string): Layout {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
	for (const key of ENV_KEYS) delete env[key];
	return { env, home };
}

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "session-archive-")));
	srcHome = join(root, "src-home");
	dstHome = join(root, "dst-home");
	await mkdir(srcHome, { recursive: true });
	await mkdir(dstHome, { recursive: true });
	src = layoutFor(srcHome);
	dst = layoutFor(dstHome);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

function headerLine(cwd: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ type: "session", version: 3, id: ID, timestamp: TS, cwd, title: "A title", ...extra });
}

function journalText(cwd: string, entries: string[] = [`{"type":"message","id":"e1","text":"hello"}`], extra: Record<string, unknown> = {}): string {
	return `${[TITLE_LINE, headerLine(cwd, extra), ...entries].join("\n")}\n`;
}

interface Fixture {
	project: string;
	sessionFile: string;
	journal: string;
	artifactsDir: string;
	blob: { hash: string; bytes: Buffer };
}

/** A stock-layout session under `layout`: title line, header, an artifacts dir with a nested journal, and one image blob. */
async function makeSession(layout: Layout, project: string, options: { extra?: Record<string, unknown>; withBlob?: boolean } = {}): Promise<Fixture> {
	await mkdir(project, { recursive: true });
	const bytes = Buffer.from("not really a png");
	const hash = sha256(bytes);
	const entries = [`{"type":"message","id":"e1","text":"hello"}`];
	if (options.withBlob !== false) entries.push(`{"type":"message","id":"e2","image":"blob:sha256:${hash}"}`);
	const journal = journalText(project, entries, options.extra);
	const dir = sessionDirFor(project, layout);
	await mkdir(dir, { recursive: true });
	const sessionFile = join(dir, sessionFileName(TS, ID));
	await writeFile(sessionFile, journal);
	const artifactsDir = sessionFile.slice(0, -".jsonl".length);
	await mkdir(join(artifactsDir, "nested"), { recursive: true });
	await writeFile(
		join(artifactsDir, "0-Child.jsonl"),
		`${JSON.stringify({ type: "session", version: 3, id: "child-1", timestamp: TS, cwd: project })}\n`,
	);
	await writeFile(join(artifactsDir, "nested", "out.log"), "log output\n");
	if (options.withBlob !== false) {
		await mkdir(blobsDir(layout), { recursive: true });
		await writeFile(join(blobsDir(layout), hash), bytes);
	}
	return { project, sessionFile, journal, artifactsDir, blob: { hash, bytes } };
}

async function walk(dir: string): Promise<string[]> {
	return (await readdir(dir, { recursive: true }).catch(() => [])).map(String).sort();
}

describe("encodeSessionDirName", () => {
	test("encodes paths the way stock OMP names project directories", () => {
		const home = "/home/u";
		const temp = "/tmp";
		expect(encodeSessionDirName("/home/u/work/proj", home, temp)).toBe("-work-proj");
		expect(encodeSessionDirName("/home/u/omp-connected", home, temp)).toBe("-omp-connected");
		expect(encodeSessionDirName("/home/u", home, temp)).toBe("-");
		expect(encodeSessionDirName("/tmp/x/y", home, temp)).toBe("-tmp-x-y");
		expect(encodeSessionDirName("/tmp", home, temp)).toBe("-tmp");
		expect(encodeSessionDirName("/srv/data/a:b", home, temp)).toBe("--srv-data-a-b--");
		expect(encodeSessionDirName("/", home, temp)).toBe("----");
	});

	test("the temp root wins when it lies inside home, and a '..' prefixed name counts as outside", () => {
		expect(encodeSessionDirName("/home/u/tmp/p", "/home/u", "/home/u/tmp")).toBe("-tmp-p");
		expect(encodeSessionDirName("/home/u/..cache/x", "/home/u", "/tmp")).toBe("--home-u-..cache-x--");
		expect(encodeSessionDirName("/home/user2/x", "/home/u", "/tmp")).toBe("--home-user2-x--");
	});
});

describe("dataDirs", () => {
	test("defaults to ~/.omp/agent", () => {
		expect(dataDirs({ env: {}, home: "/h" })).toEqual({ sessions: "/h/.omp/agent/sessions", blobs: "/h/.omp/agent/blobs" });
	});

	test("honours PI_CODING_AGENT_DIR, PI_CONFIG_DIR and named profiles", () => {
		expect(dataDirs({ env: { PI_CODING_AGENT_DIR: "/custom" }, home: "/h" }).sessions).toBe("/custom/sessions");
		expect(dataDirs({ env: { PI_CONFIG_DIR: ".cfg" }, home: "/h" }).blobs).toBe("/h/.cfg/agent/blobs");
		expect(dataDirs({ env: { OMP_PROFILE: "work" }, home: "/h" }).sessions).toBe("/h/.omp/profiles/work/agent/sessions");
		// A profile derives its own agent dir; the override is ignored.
		expect(dataDirs({ env: { OMP_PROFILE: "work", PI_CODING_AGENT_DIR: "/custom" }, home: "/h" }).sessions).toBe("/h/.omp/profiles/work/agent/sessions");
		expect(dataDirs({ env: { PI_PROFILE: "alt" }, home: "/h" }).sessions).toBe("/h/.omp/profiles/alt/agent/sessions");
		// An explicitly empty OMP_PROFILE selects the default profile.
		expect(dataDirs({ env: { OMP_PROFILE: "", PI_PROFILE: "alt" }, home: "/h" }).sessions).toBe("/h/.omp/agent/sessions");
		expect(dataDirs({ env: { OMP_PROFILE: "default" }, home: "/h" }).sessions).toBe("/h/.omp/agent/sessions");
	});

	test("rejects an invalid profile name", () => {
		for (const bad of ["Bad Name", "../x", "x."]) {
			expect(() => dataDirs({ env: { OMP_PROFILE: bad }, home: "/h" })).toThrow(SessionArchiveError);
		}
	});

	test("uses $XDG_DATA_HOME/omp only once that directory exists", async () => {
		const xdg = join(root, "xdg");
		await mkdir(xdg, { recursive: true });
		expect(dataDirs({ env: { XDG_DATA_HOME: xdg }, home: "/h" }).sessions).toBe("/h/.omp/agent/sessions");
		await mkdir(join(xdg, "omp"));
		expect(dataDirs({ env: { XDG_DATA_HOME: xdg }, home: "/h" })).toEqual({ sessions: join(xdg, "omp", "sessions"), blobs: join(xdg, "omp", "blobs") });
		// A custom agent dir is not the default one, so XDG does not apply.
		expect(dataDirs({ env: { XDG_DATA_HOME: xdg, PI_CODING_AGENT_DIR: "/custom" }, home: "/h" }).sessions).toBe("/custom/sessions");
	});
});

describe("sessionDirFor", () => {
	test("follows symlinks like the stock canonical path, also for a directory that does not exist yet", async () => {
		const real = join(dstHome, "real");
		await mkdir(real, { recursive: true });
		await symlink(real, join(dstHome, "link"));
		const viaLink = sessionDirFor(join(dstHome, "link", "p"), dst);
		const viaReal = sessionDirFor(join(real, "p"), dst);
		expect(viaLink).toBe(viaReal);
		expect(viaReal.startsWith(join(dstHome, ".omp", "agent", "sessions"))).toBe(true);
	});
});

describe("rewriteJournalHeader", () => {
	test("sets the header cwd, keeps the title line and the rest of the bytes", () => {
		const text = journalText("/old/proj", [`{"type":"message","id":"e1"}`], { additionalDirectories: ["/old/proj", "/other"] });
		const rewritten = rewriteJournalHeader(Buffer.from(text), true, "/new/proj");
		const lines = rewritten.bytes.toString().split("\n");
		expect(lines[0]).toBe(TITLE_LINE);
		const header = JSON.parse(lines[1] as string);
		expect(header.cwd).toBe("/new/proj");
		expect(header.additionalDirectories).toEqual(["/old/proj", "/other"]);
		expect(header.title).toBe("A title");
		expect(lines.slice(2).join("\n")).toBe(text.split("\n").slice(2).join("\n"));
	});

	test("drops an additional directory equal to the new cwd, and the key when none remain", () => {
		const text = journalText("/old", [], { additionalDirectories: ["/new", "/x"] });
		expect(rewriteJournalHeader(Buffer.from(text), true, "/new").header.additionalDirectories).toEqual(["/x"]);
		const only = journalText("/old", [], { additionalDirectories: ["/new"] });
		expect("additionalDirectories" in rewriteJournalHeader(Buffer.from(only), true, "/new").header).toBe(false);
	});

	test("handles a journal without a title line and refuses text without a header", () => {
		const bare = `${headerLine("/old")}\n{"type":"message"}\n`;
		expect(JSON.parse(rewriteJournalHeader(Buffer.from(bare), true, "/n").bytes.toString().split("\n")[0] as string).cwd).toBe("/n");
		expect(() => rewriteJournalHeader(Buffer.from(`{"type":"message"}\n{"type":"message"}\n${headerLine("/x")}\n`), true, "/n")).toThrow(SessionArchiveError);
		expect(() => rewriteJournalHeader(Buffer.from("not json\n"), true, "/n")).toThrow(SessionArchiveError);
	});

	test("a header line that does not end inside an incomplete prefix is refused", () => {
		expect(() => rewriteJournalHeader(Buffer.from(`${TITLE_LINE}\n${headerLine("/x")}`), false, "/n")).toThrow("too long");
	});
});

describe("inspectSession and packSession", () => {
	test("reports children, missing blobs, symlinks and references outside the packed tree", async () => {
		const fixture = await makeSession(src, join(srcHome, "work", "proj"), {
			extra: { parentSession: "/elsewhere/parent.jsonl", previousSessionFiles: [join(srcHome, "work", "old.jsonl")] },
		});
		await rm(join(blobsDir(src), fixture.blob.hash));
		await symlink("/etc/hostname", join(fixture.artifactsDir, "link"));
		const facts = await inspectSession(fixture.sessionFile, src);
		expect(facts.id).toBe(ID);
		expect(facts.cwd).toBe(fixture.project);
		expect(facts.children).toBe(1);
		expect(facts.missingBlobs).toEqual([fixture.blob.hash]);
		expect(facts.skippedSymlinks).toEqual([join(fixture.artifactsDir, "link")]);
		expect(facts.externalReferences).toEqual([join(srcHome, "work", "old.jsonl"), "/elsewhere/parent.jsonl"].sort());
		expect(facts.bytes).toBeGreaterThan(fixture.journal.length);
		expect(facts.fileName).toBe(sessionFileName(TS, ID));
		expect(facts.journalBytes).toBe(Buffer.byteLength(fixture.journal));
		// 0-Child.jsonl, nested/out.log and the symlink is skipped.
		expect(facts.artifactCount).toBe(2);
		expect(facts.artifactBytes).toBeGreaterThan(0);
		expect(facts.blobCount).toBe(0);
		expect(facts.blobBytes).toBe(0);
	});

	test("a reference to a path inside the session's own tree is not external", async () => {
		const project = join(srcHome, "p");
		const fixture = await makeSession(src, project);
		await writeFile(fixture.sessionFile, journalText(project, [], { previousSessionFiles: [fixture.sessionFile, join(fixture.artifactsDir, "0-Child.jsonl")] }));
		expect((await inspectSession(fixture.sessionFile, src)).externalReferences).toEqual([]);
	});

	test("nested journals that name the session's own journal and sibling child journals as parent are not external", async () => {
		const project = join(srcHome, "p");
		const fixture = await makeSession(src, project);
		const sibling = join(fixture.artifactsDir, "0-Child.jsonl");
		await writeFile(
			join(fixture.artifactsDir, "1-Child.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "child-2", timestamp: TS, cwd: project, parentSession: fixture.sessionFile })}\n`,
		);
		await writeFile(
			join(fixture.artifactsDir, "2-Child.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "child-3", timestamp: TS, cwd: project, parentSession: sibling })}\n`,
		);
		expect((await inspectSession(fixture.sessionFile, src)).externalReferences).toEqual([]);
	});

	test("a forked session's nested journals pointing at the ancestor's files add no references; the session's own parent is listed once", async () => {
		const project = join(srcHome, "p");
		const fixture = await makeSession(src, project, { extra: { parentSession: "/elsewhere/ancestor.jsonl" } });
		await writeFile(
			join(fixture.artifactsDir, "1-Child.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "child-2", timestamp: TS, cwd: project, parentSession: "/elsewhere/ancestor/Child.jsonl" })}\n`,
		);
		expect((await inspectSession(fixture.sessionFile, src)).externalReferences).toEqual(["/elsewhere/ancestor.jsonl"]);
	});

	test("a nested journal's own previous files and extra directories elsewhere are still listed", async () => {
		const project = join(srcHome, "p");
		const fixture = await makeSession(src, project);
		await writeFile(
			join(fixture.artifactsDir, "1-Child.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "child-2", timestamp: TS, cwd: project, previousSessionFiles: ["/elsewhere/old.jsonl"], additionalDirectories: ["/elsewhere/dir"] })}\n`,
		);
		expect((await inspectSession(fixture.sessionFile, src)).externalReferences).toEqual(["/elsewhere/dir", "/elsewhere/old.jsonl"]);
	});

	test("packs the journal, artifacts and blob; the symlink is left out", async () => {
		const fixture = await makeSession(src, join(srcHome, "p"));
		await symlink("/etc/hostname", join(fixture.artifactsDir, "link"));
		const out = join(root, "out", "s.tar");
		const packed = await packSession(fixture.sessionFile, out, src);
		expect(packed.archivePath).toBe(out);
		expect(packed.archiveBytes).toBe((await stat(out)).size);
		expect(packed.archiveBytes % TAR_BLOCK).toBe(0);
		expect(packed.children).toBe(1);
		expect(packed.missingBlobs).toEqual([]);
		expect(packed.skippedSymlinks).toHaveLength(1);
		const names = await walk(join(root, "out"));
		expect(names).toEqual(["s.tar"]);
	});

	test("refuses a file that is not a session journal, a directory output, and leaves no partial output", async () => {
		const notSession = join(root, "plain.jsonl");
		await writeFile(notSession, `{"type":"message"}\n`);
		await expect(packSession(notSession, join(root, "x.tar"), src)).rejects.toMatchObject({ code: "missing-input" });
		await expect(inspectSession(join(root, "missing.jsonl"), src)).rejects.toMatchObject({ code: "missing-input" });
		const fixture = await makeSession(src, join(srcHome, "p"));
		await mkdir(join(root, "dir.tar"));
		await expect(packSession(fixture.sessionFile, join(root, "dir.tar"), src)).rejects.toMatchObject({ code: "missing-input" });
		expect((await walk(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	test("a session id that is not a safe name is refused", async () => {
		const file = join(root, "bad.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", id: "../x", timestamp: TS, cwd: "/" })}\n`);
		await expect(inspectSession(file, src)).rejects.toMatchObject({ code: "invalid-archive" });
	});
});

describe("unpackSession", () => {
	async function packFixture(options: { withBlob?: boolean } = {}): Promise<{ fixture: Fixture; archive: string }> {
		const fixture = await makeSession(src, join(srcHome, "work", "proj"), options);
		const archive = join(root, "session.tar");
		await packSession(fixture.sessionFile, archive, src);
		return { fixture, archive };
	}

	test("places the journal, artifacts and blob for the destination project and rewrites the header cwd", async () => {
		const { fixture, archive } = await packFixture();
		const cwd = join(dstHome, "code", "proj");
		const result = await unpackSession(archive, { cwd, layout: dst });

		expect(result).toMatchObject({ id: ID, mode: "created", blobsPlaced: 1 });
		expect(result.sessionFile).toBe(join(sessionDirFor(cwd, dst), sessionFileName(TS, ID)));
		expect(result.artifactsDir).toBe(result.sessionFile.slice(0, -".jsonl".length));

		const lines = (await readFile(result.sessionFile, "utf8")).split("\n");
		expect(lines[0]).toBe(TITLE_LINE);
		expect(JSON.parse(lines[1] as string)).toEqual({ type: "session", version: 3, id: ID, timestamp: TS, cwd, title: "A title" });
		expect(lines.slice(2).join("\n")).toBe(fixture.journal.split("\n").slice(2).join("\n"));
		expect(await readFile(join(result.artifactsDir as string, "nested", "out.log"), "utf8")).toBe("log output\n");
		expect(await readFile(join(result.artifactsDir as string, "0-Child.jsonl"), "utf8")).toBe(await readFile(join(fixture.artifactsDir, "0-Child.jsonl"), "utf8"));
		expect(await readFile(join(blobsDir(dst), fixture.blob.hash))).toEqual(fixture.blob.bytes);

		// The source stays exactly as it was and no staging is left behind.
		expect(await readFile(fixture.sessionFile, "utf8")).toBe(fixture.journal);
		expect((await walk(sessionDirFor(cwd, dst))).filter((name) => name.includes(".ompc-import-"))).toEqual([]);
		expect(await locateSession(ID, cwd, dst)).toBe(result.sessionFile);
		expect(await findSessionCopies(ID, dst)).toEqual([result.sessionFile]);
	});

	test("a session without artifacts or blobs unpacks to just the journal", async () => {
		const project = join(srcHome, "plain");
		await mkdir(project, { recursive: true });
		const dir = sessionDirFor(project, src);
		await mkdir(dir, { recursive: true });
		const file = join(dir, sessionFileName(TS, ID));
		await writeFile(file, journalText(project));
		const archive = join(root, "plain.tar");
		await packSession(file, archive, src);
		const result = await unpackSession(archive, { cwd: join(dstHome, "plain"), layout: dst });
		expect(result).toMatchObject({ mode: "created", artifactsDir: null, blobsPlaced: 0 });
		expect(await walk(dirOf(result.sessionFile))).toEqual([sessionFileName(TS, ID)]);
	});

	test("never overwrites: an identical copy is reported, a different one is refused untouched", async () => {
		const { archive } = await packFixture();
		const cwd = join(dstHome, "code", "proj");
		const first = await unpackSession(archive, { cwd, layout: dst });
		const again = await unpackSession(archive, { cwd, layout: dst });
		expect(again).toMatchObject({ mode: "identical", sessionFile: first.sessionFile });

		const edited = `${await readFile(first.sessionFile, "utf8")}{"type":"message","id":"local"}\n`;
		await writeFile(first.sessionFile, edited);
		const error = await unpackSession(archive, { cwd, layout: dst }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SessionArchiveError);
		expect((error as SessionArchiveError).code).toBe("session-exists");
		expect(await readFile(first.sessionFile, "utf8")).toBe(edited);
	});

	test("an identical journal with different artifacts is refused", async () => {
		const { archive } = await packFixture();
		const cwd = join(dstHome, "code", "proj");
		const first = await unpackSession(archive, { cwd, layout: dst });
		await writeFile(join(first.artifactsDir as string, "extra.txt"), "local");
		await expect(unpackSession(archive, { cwd, layout: dst })).rejects.toMatchObject({ code: "session-exists" });
		expect(await readFile(join(first.artifactsDir as string, "extra.txt"), "utf8")).toBe("local");
	});

	test("a copy of the session in another project directory blocks the import", async () => {
		const { archive } = await packFixture();
		const first = await unpackSession(archive, { cwd: join(dstHome, "one"), layout: dst });
		const error = await unpackSession(archive, { cwd: join(dstHome, "two"), layout: dst }).catch((e: unknown) => e);
		expect((error as SessionArchiveError).code).toBe("session-exists");
		expect((error as SessionArchiveError).message).toContain(first.sessionFile);
		expect(await findSessionCopies(ID, dst)).toEqual([first.sessionFile]);
		expect(await stat(sessionDirFor(join(dstHome, "two"), dst)).then(() => walk(sessionDirFor(join(dstHome, "two"), dst)))).toEqual([]);
	});

	test("stale artifacts without a journal are refused and no journal appears", async () => {
		const { archive } = await packFixture();
		const cwd = join(dstHome, "code", "proj");
		const dir = sessionDirFor(cwd, dst);
		const stale = join(dir, sessionFileName(TS, ID).slice(0, -".jsonl".length));
		await mkdir(stale, { recursive: true });
		await writeFile(join(stale, "old.txt"), "old");
		await expect(unpackSession(archive, { cwd, layout: dst })).rejects.toMatchObject({ code: "session-exists" });
		expect((await walk(dir)).filter((name) => name.endsWith(".jsonl") && !name.includes("/"))).toEqual([]);
		expect(await readFile(join(stale, "old.txt"), "utf8")).toBe("old");
	});

	test("an existing blob is kept and a new one is not counted twice", async () => {
		const { fixture, archive } = await packFixture();
		await mkdir(blobsDir(dst), { recursive: true });
		await writeFile(join(blobsDir(dst), fixture.blob.hash), fixture.blob.bytes);
		const result = await unpackSession(archive, { cwd: join(dstHome, "p"), layout: dst });
		expect(result.blobsPlaced).toBe(0);
		expect(await readdir(blobsDir(dst))).toEqual([fixture.blob.hash]);
	});

	test("removePlacedSession removes only what is directly inside the session directory", async () => {
		const { archive } = await packFixture();
		const cwd = join(dstHome, "code", "proj");
		const result = await unpackSession(archive, { cwd, layout: dst });
		const dir = sessionDirFor(cwd, dst);
		const outside = join(root, "outside.jsonl");
		await writeFile(outside, "keep");
		await expect(removePlacedSession(outside, null, dir)).rejects.toBeInstanceOf(SessionArchiveError);
		expect(await readFile(outside, "utf8")).toBe("keep");
		await symlink(outside, join(dir, "linked_x.jsonl"));
		await expect(removePlacedSession(join(dir, "linked_x.jsonl"), null, dir)).rejects.toBeInstanceOf(SessionArchiveError);

		expect(await removePlacedSession(result.sessionFile, result.artifactsDir, dir)).toEqual([result.sessionFile, result.artifactsDir as string]);
		expect(await walk(dir)).toEqual(["linked_x.jsonl"]);
		expect(await removePlacedSession(result.sessionFile, result.artifactsDir, dir)).toEqual([]);
		expect(await removePlacedSession(result.sessionFile, null, join(root, "missing-dir"))).toEqual([]);
	});
});

// ----------------------------------------------------------------- malicious archives

interface RawMember {
	name: string;
	type?: string;
	data?: Buffer;
	/** Size written in the header when it differs from the data. */
	headerSize?: number;
}

function rawHeader(name: Buffer, size: number, type: string): Buffer {
	const block = Buffer.alloc(TAR_BLOCK);
	name.copy(block, 0, 0, Math.min(name.length, 100));
	block.write("0000600\0", 100, "latin1");
	block.write("0000000\0", 108, "latin1");
	block.write("0000000\0", 116, "latin1");
	block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
	block.write("00000000000\0", 136, "latin1");
	block.fill(0x20, 148, 156);
	block.write(type, 156, "latin1");
	block.write("ustar\0", 257, "latin1");
	block.write("00", 263, "latin1");
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	return block;
}

function padded(data: Buffer): Buffer[] {
	return [data, Buffer.alloc((TAR_BLOCK - (data.length % TAR_BLOCK)) % TAR_BLOCK)];
}

/** A ustar builder that, unlike TarWriter, will write any name, type or size; names over 100 bytes go in a PAX path record. */
function rawTar(members: RawMember[], options: { corruptFirst?: boolean; noEnd?: boolean } = {}): Buffer {
	const blocks: Buffer[] = [];
	for (const member of members) {
		const data = member.data ?? Buffer.alloc(0);
		const name = Buffer.from(member.name, "utf8");
		if (name.length > 100) {
			const body = ` path=${member.name}\n`;
			let length = Buffer.byteLength(body);
			while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
			const pax = Buffer.from(`${length}${body}`);
			blocks.push(rawHeader(Buffer.from("PaxHeader"), pax.length, "x"), ...padded(pax));
		}
		blocks.push(rawHeader(name, member.headerSize ?? data.length, member.type ?? "0"), ...padded(data));
	}
	if (!options.noEnd) blocks.push(Buffer.alloc(TAR_BLOCK * 2));
	const bytes = Buffer.concat(blocks);
	if (options.corruptFirst) bytes[10] = (bytes[10] as number) ^ 0x55;
	return bytes;
}

function manifest(overrides: Record<string, unknown> = {}): Buffer {
	return Buffer.from(JSON.stringify({ version: 1, id: ID, cwd: "/x", omp: "test", ...overrides }));
}

function baseMembers(): RawMember[] {
	return [
		{ name: "manifest.json", data: manifest() },
		{ name: "session.jsonl", data: Buffer.from(journalText("/x")) },
	];
}

const cwdOf = (): string => join(dstHome, "target");

async function expectRejected(members: RawMember[], code: string, options: { corruptFirst?: boolean; noEnd?: boolean; cut?: number } = {}): Promise<void> {
	let bytes = rawTar(members, options);
	if (options.cut !== undefined) bytes = bytes.subarray(0, options.cut);
	const archive = join(root, `bad-${Math.random().toString(36).slice(2)}.tar`);
	await writeFile(archive, bytes);
	const error = await unpackSession(archive, { cwd: cwdOf(), layout: dst }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(SessionArchiveError);
	expect((error as SessionArchiveError).code).toBe(code);
	// Nothing reached the sessions directory or the blob store.
	const names = await walk(sessionDirFor(cwdOf(), dst));
	expect(names).toEqual([]);
	expect(await walk(blobsDir(dst))).toEqual([]);
	expect(await findSessionCopies(ID, dst)).toEqual([]);
}

describe("unpackSession rejects unsafe or damaged archives", () => {
	test("a valid hand-built archive unpacks (the builder is sound)", async () => {
		const archive = join(root, "ok.tar");
		await writeFile(archive, rawTar([...baseMembers(), { name: "artifacts/a/b.txt", data: Buffer.from("x") }]));
		const result = await unpackSession(archive, { cwd: cwdOf(), layout: dst });
		expect(result.mode).toBe("created");
		expect(await readFile(join(result.artifactsDir as string, "a", "b.txt"), "utf8")).toBe("x");
	});

	for (const name of [
		"artifacts/../escape.txt",
		"artifacts/a/../../escape.txt",
		"artifacts//double",
		"artifacts/./dot",
		"artifacts/trailing/",
		"artifacts/back\\slash",
		"artifacts/ctl\u0001char",
		"artifacts/",
		`artifacts/${"s".repeat(256)}`,
	]) {
		test(`artifact name ${JSON.stringify(name.slice(0, 40))} is refused`, async () => {
			await expectRejected([...baseMembers(), { name, data: Buffer.from("x") }], "invalid-archive");
		});
	}

	for (const name of ["/etc/passwd", "../session.jsonl", "other.txt", "blobs/not-a-hash", "blobs/../x", "Artifacts/x", "manifest.json/x"]) {
		test(`unexpected member ${JSON.stringify(name)} is refused`, async () => {
			await expectRejected([...baseMembers(), { name, data: Buffer.from("x") }], "invalid-archive");
		});
	}

	for (const [type, label] of [
		["1", "hard link"],
		["2", "symlink"],
		["3", "character device"],
		["4", "block device"],
		["5", "directory"],
		["6", "fifo"],
	] as const) {
		test(`a ${label} member is refused`, async () => {
			await expectRejected([...baseMembers(), { name: "artifacts/entry", type }], "invalid-archive");
		});
	}

	test("a repeated member is refused", async () => {
		await expectRejected([...baseMembers(), { name: "artifacts/a", data: Buffer.from("1") }, { name: "artifacts/a", data: Buffer.from("2") }], "invalid-archive");
		await expectRejected([...baseMembers(), { name: "session.jsonl", data: Buffer.from("x") }], "invalid-archive");
	});

	test("conflicting artifact paths (a file and a directory with the same name) are refused", async () => {
		await expectRejected([...baseMembers(), { name: "artifacts/a", data: Buffer.from("1") }, { name: "artifacts/a/b", data: Buffer.from("2") }], "invalid-archive");
	});

	test("a damaged header, a truncated archive or a missing end marker is refused", async () => {
		await expectRejected(baseMembers(), "invalid-archive", { corruptFirst: true });
		await expectRejected(baseMembers(), "invalid-archive", { cut: 700 });
		await expectRejected(baseMembers(), "invalid-archive", { noEnd: true });
		await expectRejected([{ name: "manifest.json", data: manifest(), headerSize: 5_000_000 }], "invalid-archive");
	});

	test("a missing manifest or journal, a bad manifest and an id mismatch are refused", async () => {
		await expectRejected([{ name: "session.jsonl", data: Buffer.from(journalText("/x")) }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: manifest() }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: Buffer.from("not json") }, { name: "session.jsonl", data: Buffer.from(journalText("/x")) }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: manifest({ version: 2 }) }, { name: "session.jsonl", data: Buffer.from(journalText("/x")) }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: manifest({ id: "../evil" }) }, { name: "session.jsonl", data: Buffer.from(journalText("/x")) }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: manifest({ id: "other-id" }) }, { name: "session.jsonl", data: Buffer.from(journalText("/x")) }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: manifest() }, { name: "session.jsonl", data: Buffer.alloc(0) }], "invalid-archive");
		await expectRejected([{ name: "manifest.json", data: manifest() }, { name: "session.jsonl", data: Buffer.from(`{"type":"message"}\n`) }], "invalid-archive");
	});

	test("a blob whose content does not match its hash is refused and nothing is imported", async () => {
		const hash = sha256("claimed");
		await expectRejected([...baseMembers(), { name: `blobs/${hash}`, data: Buffer.from("different") }], "invalid-archive");
	});

	test("a header timestamp that cannot name a file is refused", async () => {
		const header = JSON.stringify({ type: "session", id: ID, timestamp: "x".repeat(80), cwd: "/x" });
		await expectRejected([{ name: "manifest.json", data: manifest() }, { name: "session.jsonl", data: Buffer.from(`${header}\n`) }], "invalid-archive");
	});

	test("an archive path that is not a regular file is refused", async () => {
		await expect(unpackSession(join(root, "missing.tar"), { cwd: cwdOf(), layout: dst })).rejects.toMatchObject({ code: "missing-input" });
		await expect(unpackSession(root, { cwd: cwdOf(), layout: dst })).rejects.toMatchObject({ code: "missing-input" });
	});
});

function dirOf(file: string): string {
	return file.slice(0, file.lastIndexOf("/"));
}
