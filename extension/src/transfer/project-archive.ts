import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, readlink, readdir, realpath, rename, rm, stat, symlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { listTar, readTarData, TarError, TarWriter, type TarEntry } from "./tar.js";

type Member = { path: string; kind: "dir" | "file" | "symlink"; mode: number; target?: string };
const MAX_ENTRIES = 1_000_000;
const MAX_MANIFEST = 64 * 1024 * 1024;

export class ProjectArchiveError extends Error {
	constructor(readonly code: "collision" | "missing-input" | "unsupported-entry" | "invalid-archive" | "source-changed", message: string) {
		super(message);
		this.name = "ProjectArchiveError";
	}
}

function safePath(value: string): boolean {
	return value.length > 0 && Buffer.byteLength(value) <= 4096 && !/[\\\x00-\x1f\x7f]/.test(value) &&
		value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255);
}

async function existing(file: string) {
	try { return await lstat(file); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Create a complete archive before publishing it at archivePath. */
export async function packProject(source: string, outPath: string): Promise<{ archivePath: string; archiveBytes: number }> {
	const requestedRoot = path.resolve(source);
	const archivePath = path.resolve(outPath);
	const root = await realpath(requestedRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new ProjectArchiveError("missing-input", "project source is not a directory");
		throw error;
	});
	if (archivePath === requestedRoot || archivePath.startsWith(`${requestedRoot}${path.sep}`)) throw new ProjectArchiveError("unsupported-entry", "project archive must be outside the source tree");
	const rootInfo = await existing(root);
	if (!rootInfo?.isDirectory()) throw new ProjectArchiveError("missing-input", "project source is not a directory");
	await mkdir(path.dirname(archivePath), { recursive: true, mode: 0o700 });
	const sourceReal = root;
	const outputDirReal = await realpath(path.dirname(archivePath));
	const outputRelative = path.relative(sourceReal, outputDirReal);
	if (outputRelative === "" || (outputRelative !== ".." && !outputRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(outputRelative))) throw new ProjectArchiveError("unsupported-entry", "project archive must be outside the source tree");
	const temp = `${archivePath}.${randomBytes(12).toString("hex")}.tmp`;
	const writer = await TarWriter.create(temp);
	const members: Member[] = [];
	try {
		const walk = async (dir: string, prefix: string): Promise<void> => {
			const names = await readdir(dir);
			names.sort();
			for (const name of names) {
				const rel = prefix ? `${prefix}/${name}` : name;
				if (!safePath(rel)) throw new ProjectArchiveError("unsupported-entry", `unsafe project path: ${rel}`);
				if (members.length >= MAX_ENTRIES) throw new ProjectArchiveError("unsupported-entry", "project has too many entries");
				const full = path.join(dir, name);
				const info = await lstat(full);
				const mode = info.mode & 0o777;
				if (info.isDirectory()) {
					members.push({ path: rel, kind: "dir", mode });
					await walk(full, rel);
				} else if (info.isFile()) {
					const input = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
						if (error.code === "ELOOP" || error.code === "ENOENT") throw new ProjectArchiveError("source-changed", `project file changed: ${rel}`);
						throw error;
					});
					try {
						const before = await input.stat();
						const unchanged = (other: typeof info) => other.isFile() && other.dev === info.dev && other.ino === info.ino &&
							other.size === info.size && other.mtimeMs === info.mtimeMs && other.ctimeMs === info.ctimeMs && other.mode === info.mode;
						if (!unchanged(before)) throw new ProjectArchiveError("source-changed", `project file changed: ${rel}`);
						members.push({ path: rel, kind: "file", mode });
						await writer.addFile(`files/${rel}`, { handle: input, size: before.size });
						const after = await input.stat();
						const current = await existing(full);
						if (!unchanged(after) || !current || !unchanged(current)) throw new ProjectArchiveError("source-changed", `project file changed: ${rel}`);
					} finally { await input.close(); }
				} else if (info.isSymbolicLink()) {
					members.push({ path: rel, kind: "symlink", mode, target: await readlink(full) });
				} else throw new ProjectArchiveError("unsupported-entry", `unsupported project entry: ${rel}`);
			}
		};
		await walk(root, "");
		const manifest = Buffer.from(JSON.stringify({ version: 1, members }));
		if (manifest.length > MAX_MANIFEST) throw new ProjectArchiveError("unsupported-entry", "project manifest is too large");
		await writer.addFile("manifest.json", { buffer: manifest });
		await writer.finish();
		await rename(temp, archivePath);
	} catch (error) {
		await writer.abort();
		await rm(temp, { force: true });
		if (error instanceof TarError) throw new ProjectArchiveError("source-changed", error.message);
		throw error;
	}
	return { archivePath, archiveBytes: (await stat(archivePath)).size };
}

async function ensureDirectory(dir: string): Promise<void> {
	const parsed = path.parse(dir);
	let current = parsed.root;
	for (const part of dir.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		let info = await existing(current);
		if (!info) {
			try { await mkdir(current); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			info = await lstat(current);
		}
		if (!info.isDirectory()) throw new ProjectArchiveError("collision", `project directory collision: ${current}`);
	}
}

async function sameArchiveFile(archive: FileHandle, entry: TarEntry, dest: string, mode: number): Promise<boolean> {
	const file = await open(dest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size !== entry.size || (info.mode & 0o777) !== mode) return false;
		const x = Buffer.allocUnsafe(1024 * 1024), y = Buffer.allocUnsafe(1024 * 1024);
		for (let pos = 0; pos < entry.size;) {
			const n = Math.min(x.length, entry.size - pos);
			const a = await archive.read(x, 0, n, entry.offset + pos);
			const b = await file.read(y, 0, n, pos);
			if (a.bytesRead !== n || b.bytesRead !== n || !x.subarray(0, n).equals(y.subarray(0, n))) return false;
			pos += n;
		}
		return true;
	} finally { await file.close(); }
}

/** Validate the whole archive, then merge without replacing destination entries. */
export async function extractProject(archivePath: string, destination: string): Promise<void> {
	const handle = await open(archivePath, "r").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new ProjectArchiveError("missing-input", "project archive is missing");
		throw error;
	});
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new ProjectArchiveError("missing-input", "project archive is not a file");
		const entries = await listTar(handle, info.size, { maxEntries: MAX_ENTRIES + 1 });
		const byName = new Map<string, TarEntry>();
		for (const entry of entries) {
			if (byName.has(entry.name)) throw new ProjectArchiveError("invalid-archive", "duplicate project archive entry");
			byName.set(entry.name, entry);
		}
		const manifestEntry = byName.get("manifest.json");
		if (!manifestEntry || manifestEntry.size > MAX_MANIFEST) throw new ProjectArchiveError("invalid-archive", "invalid project manifest");
		const chunks: Buffer[] = [];
		await readTarData(handle, manifestEntry, async (chunk) => { chunks.push(chunk); });
		let manifest: unknown;
		try { manifest = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
		catch { throw new ProjectArchiveError("invalid-archive", "invalid project manifest"); }
		if (!manifest || typeof manifest !== "object" || !("version" in manifest) || manifest.version !== 1 ||
			!("members" in manifest) || !Array.isArray(manifest.members) || manifest.members.length > MAX_ENTRIES) throw new ProjectArchiveError("invalid-archive", "invalid project manifest");
		const members: Member[] = [];
		const paths = new Map<string, Member>();
		let files = 0;
		for (const value of manifest.members as unknown[]) {
			if (!value || typeof value !== "object" || !("path" in value) || typeof value.path !== "string" || !safePath(value.path) || paths.has(value.path) ||
				!("mode" in value) || typeof value.mode !== "number" || !Number.isInteger(value.mode) || value.mode < 0 || value.mode > 0o777 ||
				!("kind" in value) || !(value.kind === "dir" || value.kind === "file" || value.kind === "symlink") ||
				(value.kind === "symlink" && (!("target" in value) || typeof value.target !== "string" || value.target.includes("\0") || value.target === ""))) throw new ProjectArchiveError("invalid-archive", "invalid project member");
			const member: Member = { path: value.path, mode: value.mode, kind: value.kind, ...(value.kind === "symlink" && "target" in value && typeof value.target === "string" ? { target: value.target } : {}) };
			members.push(member);
			paths.set(member.path, member);
			if (member.kind === "file") {
				if (!byName.has(`files/${member.path}`)) throw new ProjectArchiveError("invalid-archive", "missing project file");
				files++;
			}
		}
		if (byName.size !== files + 1) throw new ProjectArchiveError("invalid-archive", "unexpected project archive entry");
		for (const member of members) {
			const parts = member.path.split("/");
			for (let i = 1; i < parts.length; i++) if (paths.get(parts.slice(0, i).join("/"))?.kind !== "dir") throw new ProjectArchiveError("invalid-archive", "invalid project member parent");
		}
		const root = path.resolve(destination);
		await ensureDirectory(root);
		// Ownership is journalled before mkdir, so a retry can finish the modes of
		// directories created by an interrupted attempt without chmod'ing preexisting ones.
		const key = createHash("sha256").update(JSON.stringify([root, info.dev, info.ino, info.size, info.mtimeMs])).digest("hex");
		const state = `${path.resolve(archivePath)}.extract-${key}`;
		try { await mkdir(state, { mode: 0o700 }); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		if (!(await lstat(state)).isDirectory()) throw new ProjectArchiveError("collision", "project extraction state is not a directory");
		// Parents first, independent of manifest ordering.
		const ordered = [...members].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
		const createdDirectories: { path: string; mode: number }[] = [];
		for (const member of ordered) {
			const dest = path.join(root, ...member.path.split("/"));
			await ensureDirectory(path.dirname(dest));
			if (member.kind === "dir") {
				const marker = path.join(state, createHash("sha256").update(member.path).digest("hex"));
				const prior = await existing(dest);
				if (prior && !prior.isDirectory()) throw new ProjectArchiveError("collision", `project collision: ${member.path}`);
				let owned = await existing(marker);
				if (owned && !owned.isFile()) throw new ProjectArchiveError("collision", "invalid project extraction state");
				if (!prior && !owned) {
					const record = await open(marker, "wx", 0o600);
					try { await record.sync(); } finally { await record.close(); }
					owned = await lstat(marker);
				}
				if (!prior) await mkdir(dest, { mode: 0o700 });
				if (owned) {
					// A previous attempt may have reached the final chmod phase.
					await chmod(dest, member.mode | 0o700);
					createdDirectories.push({ path: dest, mode: member.mode });
				}
			} else if (member.kind === "symlink") {
				const prior = await existing(dest);
				if (prior) {
					if (!prior.isSymbolicLink() || await readlink(dest) !== member.target) throw new ProjectArchiveError("collision", `project collision: ${member.path}`);
				} else try { await symlink(member.target!, dest); } catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					if (!(await existing(dest))?.isSymbolicLink() || await readlink(dest) !== member.target) throw new ProjectArchiveError("collision", `project collision: ${member.path}`);
				}
			} else {
				const entry = byName.get(`files/${member.path}`)!;
				const digest = createHash("sha256").update(member.path).digest("hex");
				const tempName = `.ompc-${key.slice(0, 16)}-${digest}.tmp`;
				const parent = path.posix.dirname(member.path);
				if (paths.has(parent === "." ? tempName : `${parent}/${tempName}`)) throw new ProjectArchiveError("invalid-archive", "project member conflicts with extraction temporary file");
				const temp = path.join(path.dirname(dest), tempName);
				const marker = path.join(state, `f-${digest}`);
				const owned = await existing(marker);
				if (owned && !owned.isFile()) throw new ProjectArchiveError("collision", "invalid project extraction state");
				const leftover = await existing(temp);
				if (leftover) {
					if (!owned || !leftover.isFile()) throw new ProjectArchiveError("collision", `project temporary file collision: ${member.path}`);
					await rm(temp);
				}
				const prior = await existing(dest);
				if (prior) {
					if (!prior.isFile() || !(await sameArchiveFile(handle, entry, dest, member.mode))) throw new ProjectArchiveError("collision", `project collision: ${member.path}`);
					continue;
				}
				if (!owned) {
					const record = await open(marker, "wx", 0o600);
					try { await record.sync(); } finally { await record.close(); }
				}
				const output = await open(temp, "wx", 0o600);
				try {
					try {
						await readTarData(handle, entry, async (chunk) => {
							for (let pos = 0; pos < chunk.length;) pos += (await output.write(chunk, pos, chunk.length - pos)).bytesWritten;
						});
						await output.chmod(member.mode);
					} finally { await output.close(); }
					try { await link(temp, dest); } catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
						if (!(await existing(dest))?.isFile() || !(await sameArchiveFile(handle, entry, dest, member.mode))) throw new ProjectArchiveError("collision", `project collision: ${member.path}`);
					}
				} finally { await rm(temp, { force: true }); }
			}
		}
		// Existing directories belong to the destination; do not change their permissions.
		for (const dir of createdDirectories.reverse()) await chmod(dir.path, dir.mode);
		// Rename makes forgetting ownership atomic even if cleanup is interrupted.
		const completed = `${state}.${randomBytes(12).toString("hex")}.done`;
		await rename(state, completed);
		await rm(completed, { recursive: true, force: true });
	} catch (error) {
		if (error instanceof TarError) throw new ProjectArchiveError("invalid-archive", error.message);
		throw error;
	} finally { await handle.close(); }
}
