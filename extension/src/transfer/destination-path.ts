// The project path a session is filed under on the destination: the default mapping from the
// source project, and validation of the path the user chose.

import * as fs from "node:fs/promises";
import * as path from "node:path";

export class DestinationPathError extends Error {
	readonly code = "invalid-path";
	constructor(message: string) {
		super(message);
		this.name = "DestinationPathError";
	}
}

function isMissing(error: unknown): boolean {
	const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** True when `child` is strictly inside `parent`. */
function isWithin(child: string, parent: string): boolean {
	if (child === parent) return false;
	return child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

function expandTilde(value: string, home: string): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return path.join(home, value.slice(2));
	return value;
}

function assertAbsolutePath(value: string, label: string): void {
	if (typeof value !== "string" || value === "" || value.includes("\0")) throw new DestinationPathError(`${label}: invalid path`);
	if (!path.isAbsolute(value)) throw new DestinationPathError(`${label}: path must be absolute`);
	if (value.split("/").includes("..")) throw new DestinationPathError(`${label}: path must not contain '..' segments`);
}

/** Realpath of the deepest existing ancestor joined with the missing tail. */
async function canonicalise(absolute: string): Promise<string> {
	const tail: string[] = [];
	let current = path.resolve(absolute);
	for (;;) {
		try {
			const real = await fs.realpath(current);
			return tail.length === 0 ? real : path.join(real, ...tail);
		} catch (error) {
			if (!isMissing(error)) throw error;
		}
		try {
			await fs.lstat(current);
			throw new DestinationPathError(`dangling symlink in path: ${current}`);
		} catch (error) {
			if (error instanceof DestinationPathError) throw error;
			if (!isMissing(error)) throw error;
		}
		const parent = path.dirname(current);
		if (parent === current) return path.join(current, ...tail);
		tail.unshift(path.basename(current));
		current = parent;
	}
}

/**
 * The default destination path of a project: the source project with the source home replaced
 * by `destinationHome`, or the same absolute path when the project is not below the source home.
 * `override` wins and must be an absolute path (or `~`-relative to `destinationHome`); it is the
 * whole project path, never joined under a home.
 */
export function resolveDestinationProject(
	sourceProject: string,
	sourceHome: string,
	destinationHome: string,
	override?: string,
): string {
	assertAbsolutePath(destinationHome, "destination home");
	if (override !== undefined && override !== "") {
		const expanded = expandTilde(override, destinationHome);
		assertAbsolutePath(expanded, "override");
		return path.resolve(expanded);
	}
	assertAbsolutePath(sourceProject, "source project");
	assertAbsolutePath(sourceHome, "source home");
	const project = path.resolve(sourceProject);
	const home = path.resolve(sourceHome);
	const relative = path.relative(home, project);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return project;
	return path.join(path.resolve(destinationHome), relative);
}

/**
 * Canonicalises `candidate` (existing ancestors via realpath) and returns it. Rejects relative
 * paths, `..` segments and NUL bytes, and any path equal to, inside or above one of `avoid`
 * (the helper passes its operation journal directory). `~` is expanded against `home`.
 */
export async function validateDestinationPath(
	candidate: string,
	options: { home: string; avoid?: readonly string[] },
): Promise<string> {
	assertAbsolutePath(options.home, "home");
	assertAbsolutePath(expandTilde(candidate, options.home), "destination");
	const target = await canonicalise(expandTilde(candidate, options.home));
	for (const entry of options.avoid ?? []) {
		const avoided = await canonicalise(entry);
		if (target === avoided || isWithin(target, avoided) || isWithin(avoided, target)) {
			throw new DestinationPathError(`destination ${target}: overlaps ${avoided}, which transfers use for their own state`);
		}
	}
	return target;
}
