import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractProject, packProject } from "../../../src/transfer/project-archive.js";
import { TarWriter } from "../../../src/transfer/tar.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "project-archive-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("merges a project and retries without losing unrelated files, symlinks or empty directories", async () => {
	const src = join(root, "src"), dest = join(root, "dest"), archive = join(root, "project.tar");
	await mkdir(join(src, "empty"), { recursive: true });
	await mkdir(join(src, "nested"));
	await writeFile(join(src, "nested", "run"), "#!/bin/sh\n");
	await chmod(join(src, "nested", "run"), 0o755);
	await symlink("../nested/run", join(src, "empty", "link"));
	await mkdir(join(src, "really-empty"));
	await mkdir(dest);
	await writeFile(join(dest, "unrelated"), "keep");
	const result = await packProject(src, archive);
	expect(result.archiveBytes).toBeGreaterThan(0);
	await extractProject(archive, dest);
	await extractProject(archive, dest);
	expect(await readFile(join(dest, "nested", "run"), "utf8")).toBe("#!/bin/sh\n");
	expect((await lstat(join(dest, "nested", "run"))).mode & 0o777).toBe(0o755);
	expect(await readlink(join(dest, "empty", "link"))).toBe("../nested/run");
	expect((await lstat(join(dest, "really-empty"))).isDirectory()).toBe(true);
	expect(await readFile(join(dest, "unrelated"), "utf8")).toBe("keep");
});

test("leaves collisions untouched and can resume after a partial extraction", async () => {
	const src = join(root, "src"), dest = join(root, "dest"), archive = join(root, "project.tar");
	await mkdir(src); await mkdir(dest);
	await writeFile(join(src, "a"), "first");
	await writeFile(join(src, "b"), "second");
	await writeFile(join(dest, "b"), "do not replace");
	await packProject(src, archive);
	await expect(extractProject(archive, dest)).rejects.toMatchObject({ code: "collision" });
	expect(await readFile(join(dest, "a"), "utf8")).toBe("first");
	expect(await readFile(join(dest, "b"), "utf8")).toBe("do not replace");
	await rm(join(dest, "b"));
	await extractProject(archive, dest);
	expect(await readFile(join(dest, "b"), "utf8")).toBe("second");
});

test("refuses a symlink where an archive directory would be extracted", async () => {
	const src = join(root, "src"), dest = join(root, "dest"), outside = join(root, "outside"), archive = join(root, "project.tar");
	await mkdir(join(src, "sub"), { recursive: true });
	await writeFile(join(src, "sub", "file"), "content");
	await mkdir(dest); await mkdir(outside);
	await symlink(outside, join(dest, "sub"));
	await packProject(src, archive);
	await expect(extractProject(archive, dest)).rejects.toThrow("collision");
	expect(await readlink(join(dest, "sub"))).toBe(outside);
	expect(await lstat(join(outside, "file")).catch(() => undefined)).toBeUndefined();
});

test("rejects traversal and symlink parents before writing destination", async () => {
	for (const members of [
		[{ path: "../escape", kind: "file", mode: 0o644 }],
		[{ path: "link", kind: "symlink", mode: 0o777, target: ".." }, { path: "link/file", kind: "file", mode: 0o644 }],
	]) {
		const archive = join(root, `bad-${members.length}.tar`), dest = join(root, `dest-${members.length}`);
		const writer = await TarWriter.create(archive);
		for (const member of members) if (member.kind === "file") await writer.addFile(`files/${member.path}`, { buffer: Buffer.from("bad") });
		await writer.addFile("manifest.json", { buffer: Buffer.from(JSON.stringify({ version: 1, members })) });
		await writer.finish();
		await expect(extractProject(archive, dest)).rejects.toThrow();
		expect(await lstat(dest).catch(() => undefined)).toBeUndefined();
	}
});

test("reports a missing project and rejects an interrupted archive", async () => {
	const archive = join(root, "truncated.tar");
	await expect(packProject(join(root, "missing"), archive)).rejects.toMatchObject({ code: "missing-input" });
	await writeFile(archive, Buffer.alloc(100));
	await expect(extractProject(archive, join(root, "dest"))).rejects.toMatchObject({ code: "invalid-archive" });
});

test("retry restores modes only on directories created by the interrupted extraction", async () => {
	const src = join(root, "src"), dest = join(root, "dest"), archive = join(root, "project.tar");
	await mkdir(join(src, "created"), { recursive: true });
	await mkdir(join(src, "existing"));
	await chmod(join(src, "existing"), 0o755);
	await writeFile(join(src, "created", "file"), "content");
	await chmod(join(src, "created"), 0o550);
	await mkdir(join(dest, "existing"), { recursive: true });
	await chmod(join(dest, "existing"), 0o711);
	await writeFile(join(dest, "existing", "conflict"), "old");
	await writeFile(join(src, "existing", "conflict"), "new");
	await packProject(src, archive);
	await expect(extractProject(archive, dest)).rejects.toMatchObject({ code: "collision" });
	await rm(join(dest, "existing", "conflict"));
	try {
		await extractProject(archive, dest);
		expect((await lstat(join(dest, "created"))).mode & 0o777).toBe(0o550);
		expect((await lstat(join(dest, "existing"))).mode & 0o777).toBe(0o711);
		expect(await readFile(join(dest, "created", "file"), "utf8")).toBe("content");
	} finally {
		await chmod(join(dest, "created"), 0o700);
		await chmod(join(src, "created"), 0o700);
	}
});

test("packs a project through a symlink root", async () => {
	const src = join(root, "src"), alias = join(root, "alias"), dest = join(root, "dest"), archive = join(root, "project.tar");
	await mkdir(src);
	await writeFile(join(src, "file"), "content");
	await symlink(src, alias);
	await packProject(alias, archive);
	await extractProject(archive, dest);
	expect(await readFile(join(dest, "file"), "utf8")).toBe("content");
});

test("rejects files that grow or are replaced by symlinks during packing", async () => {
	for (const change of ["grow", "replace"] as const) {
		const src = join(root, change), file = join(src, "file"), archive = join(root, `${change}.tar`);
		await mkdir(src);
		await writeFile(file, "original");
		const addFile = TarWriter.prototype.addFile;
		TarWriter.prototype.addFile = async function (name, source) {
			if (name === "files/file") {
				if (change === "grow") await appendFile(file, "more");
				else {
					await rename(file, join(root, "original"));
					await symlink(join(root, "original"), file);
				}
			}
			return addFile.call(this, name, source);
		};
		try {
			await expect(packProject(src, archive)).rejects.toMatchObject({ code: "source-changed" });
			expect(await lstat(archive).catch(() => undefined)).toBeUndefined();
		} finally { TarWriter.prototype.addFile = addFile; }
	}
});

test("retry removes only journalled interrupted file temporaries", async () => {
	const src = join(root, "src"), dest = join(root, "dest"), archive = join(root, "project.tar");
	await mkdir(src); await mkdir(dest);
	await writeFile(join(src, "file"), "content");
	await packProject(src, archive);
	const info = await stat(archive);
	const key = createHash("sha256").update(JSON.stringify([dest, info.dev, info.ino, info.size, info.mtimeMs])).digest("hex");
	const digest = createHash("sha256").update("file").digest("hex");
	const state = `${archive}.extract-${key}`;
	await mkdir(state);
	await writeFile(join(state, `f-${digest}`), "");
	const temp = join(dest, `.ompc-${key.slice(0, 16)}-${digest}.tmp`);
	await writeFile(temp, "partial");
	await writeFile(join(dest, ".ompc-unrelated.tmp"), "keep");
	await extractProject(archive, dest);
	expect(await lstat(temp).catch(() => undefined)).toBeUndefined();
	expect(await readFile(join(dest, "file"), "utf8")).toBe("content");
	expect(await readFile(join(dest, ".ompc-unrelated.tmp"), "utf8")).toBe("keep");
});
