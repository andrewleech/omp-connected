import { describe, expect, test } from "bun:test";
import {
	DEFAULT_ALLOWED_ROOTS,
	DEFAULT_MAX_TRANSFER_BYTES,
	DEFAULT_PROTECTED_PATHS,
	DEFAULT_TRANSFER_LIMITS,
	expandHome,
	resolvePolicy,
} from "../../../src/transfer/config.js";

const HOME = "/home/user";

describe("fixed transfer limits", () => {
	test("allow projects beneath the home directory and cap one transfer at the default size", () => {
		expect(DEFAULT_ALLOWED_ROOTS).toEqual(["~"]);
		expect(DEFAULT_TRANSFER_LIMITS).toEqual({
			allowedRoots: ["~"],
			protectedPaths: [...DEFAULT_PROTECTED_PATHS],
			maxTransferBytes: DEFAULT_MAX_TRANSFER_BYTES,
		});
		expect(DEFAULT_MAX_TRANSFER_BYTES).toBe(8 * 1024 ** 3);
	});

	test("the protected paths cover credentials, OMP and shell start-up files", () => {
		for (const entry of ["~/.ssh", "~/.omp", "~/.config", "~/.local/state", "~/.aws", "~/.gnupg", "~/.bashrc", "~/.zshrc", "~/.gitconfig"]) {
			expect(DEFAULT_PROTECTED_PATHS).toContain(entry);
		}
	});
});

describe("expandHome and resolvePolicy", () => {
	test("expands ~ and ~/ only", () => {
		expect(expandHome("~", HOME)).toBe(HOME);
		expect(expandHome("~/work", HOME)).toBe("/home/user/work");
		expect(expandHome("~other/work", HOME)).toBe("~other/work");
		expect(expandHome("/abs", HOME)).toBe("/abs");
	});

	test("resolvePolicy expands roots and protected paths against the given home", () => {
		const policy = resolvePolicy(DEFAULT_TRANSFER_LIMITS, "/home/other");
		expect(policy.home).toBe("/home/other");
		expect(policy.allowedRoots).toEqual(["/home/other"]);
		expect(policy.protectedPaths).toEqual(DEFAULT_PROTECTED_PATHS.map((entry) => entry.replace("~", "/home/other")));
		expect(policy.protectedPaths).toContain("/home/other/.aws");
		expect(policy.protectedPaths).toContain("/home/other/.bashrc");
	});

	test("resolvePolicy takes explicit roots and paths", () => {
		const policy = resolvePolicy({ allowedRoots: ["~/work", "/srv"], protectedPaths: ["~/secret"] }, "/home/other");
		expect(policy.allowedRoots).toEqual(["/home/other/work", "/srv"]);
		expect(policy.protectedPaths).toEqual(["/home/other/secret"]);
	});
});
