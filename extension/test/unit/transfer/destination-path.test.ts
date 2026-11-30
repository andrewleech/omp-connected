import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	DestinationPathError,
	resolveDestinationProject,
	validateDestinationPath,
} from "../../../src/transfer/destination-path.js";

let base: string;

beforeEach(async () => {
	base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "destination-path-")));
});

afterEach(async () => {
	await fs.rm(base, { recursive: true, force: true });
});

async function codeOf(work: () => unknown): Promise<string | undefined> {
	try {
		await work();
	} catch (error) {
		return (error as DestinationPathError).code;
	}
	return undefined;
}

describe("resolveDestinationProject", () => {
	test("maps a project below the source home by path components", () => {
		expect(resolveDestinationProject("/home/user/work/my project/ü", "/home/user", "/srv/dest")).toBe("/srv/dest/work/my project/ü");
		expect(resolveDestinationProject("/home/user/work/", "/home/user/", "/home/other")).toBe("/home/other/work");
	});

	test("a project outside the source home keeps its absolute path; the home maps to the destination home", () => {
		for (const project of ["/opt/proj", "/home/user2/proj", "/home"]) {
			expect(resolveDestinationProject(project, "/home/user", "/home/other")).toBe(project);
		}
		expect(resolveDestinationProject("/home/user", "/home/user", "/home/other")).toBe("/home/other");
	});

	test("an override wins, expands ~ against the destination home and must be absolute without '..'", () => {
		expect(resolveDestinationProject("/opt/proj", "/home/user", "/home/other", "/srv/x")).toBe("/srv/x");
		expect(resolveDestinationProject("/home/user/p", "/home/user", "/home/other", "~/elsewhere")).toBe("/home/other/elsewhere");
		expect(() => resolveDestinationProject("/opt/p", "/home/user", "/home/other", "relative")).toThrow(DestinationPathError);
		expect(() => resolveDestinationProject("/opt/p", "/home/user", "/home/other", "/srv/../etc")).toThrow(DestinationPathError);
	});
});

describe("validateDestinationPath", () => {
	let home: string;
	let avoid: string;
	let options: { home: string; avoid: string[] };

	beforeEach(async () => {
		home = path.join(base, "home");
		avoid = path.join(base, "state", "transfers");
		await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
		await fs.mkdir(path.join(home, "work"), { recursive: true });
		options = { home, avoid: [avoid] };
	});

	test("accepts a new path and returns the canonical path", async () => {
		expect(await validateDestinationPath(path.join(home, "work", "new proj", "ü"), options)).toBe(path.join(home, "work", "new proj", "ü"));
		expect(await validateDestinationPath("~/work/x", options)).toBe(path.join(home, "work", "x"));
	});

	test("accepts any absolute path: outside home, the home itself and dot directories", async () => {
		expect(await validateDestinationPath(path.join(base, "outside", "p"), options)).toBe(path.join(base, "outside", "p"));
		expect(await validateDestinationPath(home, options)).toBe(home);
		expect(await validateDestinationPath("~", options)).toBe(home);
		expect(await validateDestinationPath(path.join(home, ".ssh", "proj"), options)).toBe(path.join(home, ".ssh", "proj"));
	});

	test("canonicalises a symlinked ancestor", async () => {
		await fs.symlink(path.join(home, "work"), path.join(home, "alias"));
		expect(await validateDestinationPath(path.join(home, "alias", "p"), options)).toBe(path.join(home, "work", "p"));
	});

	test("rejects the avoided directory, its descendants and its ancestors", async () => {
		for (const candidate of [avoid, path.join(avoid, "op-1", "stage"), path.join(base, "state"), base]) {
			expect(await codeOf(() => validateDestinationPath(candidate, options))).toBe("invalid-path");
		}
		expect(await validateDestinationPath(path.join(base, "state-other", "p"), options)).toBe(path.join(base, "state-other", "p"));
	});

	test("rejects a symlink into the avoided directory and a dangling symlink", async () => {
		await fs.mkdir(avoid, { recursive: true });
		await fs.symlink(avoid, path.join(home, "sneaky"));
		await fs.symlink(path.join(base, "nowhere"), path.join(home, "dangling"));
		expect(await codeOf(() => validateDestinationPath(path.join(home, "sneaky", "proj"), options))).toBe("invalid-path");
		expect(await codeOf(() => validateDestinationPath(path.join(home, "dangling", "proj"), options))).toBe("invalid-path");
	});

	test("rejects relative paths, traversal and NUL bytes", async () => {
		for (const candidate of ["work/p", `${home}/work/../../outside`, `${home}/work/../work/p`, `${home}/a\0b`]) {
			expect(await codeOf(() => validateDestinationPath(candidate, options))).toBe("invalid-path");
		}
	});
});
