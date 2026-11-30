import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertEnabled,
	DEFAULT_MAX_TRANSFER_BYTES,
	DEFAULT_PROTECTED_PATHS,
	defaultTransferConfigPath,
	expandHome,
	loadTransferConfig,
	parseTransferConfig,
	resolvePolicy,
	TransferConfigError,
} from "../../../src/transfer/config.js";

const HOME = "/home/user";
let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "transfer-config-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return (error as TransferConfigError).code;
	}
	return undefined;
}

async function load(value: unknown, options: { warn?: (message: string) => void } = {}) {
	const file = join(root, "transfer.json");
	await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
	return loadTransferConfig(file, { home: HOME, warn: () => undefined, ...options });
}

async function rejects(value: unknown) {
	const error = await load(value).then(
		() => undefined,
		(caught) => caught,
	);
	expect(error).toBeInstanceOf(TransferConfigError);
	expect(error.code).toBe("invalid");
	return error as TransferConfigError;
}

const NOT_ACCEPTING = {
	enabled: false,
	acceptIncoming: false,
	allowedRoots: [],
	protectedPaths: [...DEFAULT_PROTECTED_PATHS],
	maxTransferBytes: DEFAULT_MAX_TRANSFER_BYTES,
	timing: {},
};

describe("loadTransferConfig defaults", () => {
	test("a missing file yields both directions off, no roots and the default byte limit", async () => {
		expect(await loadTransferConfig(join(root, "absent.json"), { home: HOME })).toEqual(NOT_ACCEPTING);
		expect(DEFAULT_MAX_TRANSFER_BYTES).toBe(8 * 1024 * 1024 * 1024);
	});

	test("an empty object is the same default", async () => {
		const config = await load({});
		expect(config).toEqual(NOT_ACCEPTING);
		expect(codeOf(() => assertEnabled(config))).toBe("disabled");
	});

	test("the default path honours an absolute XDG_CONFIG_HOME and falls back to ~/.config", () => {
		expect(defaultTransferConfigPath({ XDG_CONFIG_HOME: "/xdg/config" }, HOME)).toBe(
			"/xdg/config/omp-connected/transfer.json",
		);
		expect(defaultTransferConfigPath({}, HOME)).toBe("/home/user/.config/omp-connected/transfer.json");
		expect(defaultTransferConfigPath({ XDG_CONFIG_HOME: "relative" }, HOME)).toBe(
			"/home/user/.config/omp-connected/transfer.json",
		);
	});

	test("loading without a path reads the default location", async () => {
		const dir = join(root, "xdg", "omp-connected");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "transfer.json"),
			JSON.stringify({ enabled: true, acceptIncoming: true, allowedRoots: ["~/work"] }),
		);
		const config = await loadTransferConfig(undefined, { home: HOME, env: { XDG_CONFIG_HOME: join(root, "xdg") } });
		expect(config.enabled).toBe(true);
		expect(config.acceptIncoming).toBe(true);
		expect(config.allowedRoots).toEqual(["~/work"]);
	});
});

describe("protected paths", () => {
	test("the defaults cover credentials, tool state and shell start-up files", () => {
		for (const entry of [
			"~/.ssh",
			"~/.omp",
			"~/.claude",
			"~/.config",
			"~/.local/state",
			"~/.local/bin",
			"~/.local/share",
			"~/.aws",
			"~/.gnupg",
			"~/.kube",
			"~/.docker",
			"~/.bashrc",
			"~/.profile",
			"~/.zshrc",
		]) {
			expect(DEFAULT_PROTECTED_PATHS).toContain(entry);
		}
	});

	test("configured protected paths are added to the defaults without duplicates", async () => {
		const config = await load({ protectedPaths: ["~/.ssh", "~/extra"] });
		expect(config.protectedPaths).toEqual([...new Set(["~/.ssh", "~/extra", ...DEFAULT_PROTECTED_PATHS])]);
	});
});

describe("loadTransferConfig valid input", () => {
	test("the full example", async () => {
		const config = await load({
			enabled: true,
			acceptIncoming: true,
			allowedRoots: ["~", "/srv/work/"],
			protectedPaths: ["~/secrets", "/etc"],
			maxTransferBytes: 1024,
			timing: { stopAckTimeoutMs: 120000, pollMs: 250 },
		});
		expect(config).toEqual({
			enabled: true,
			acceptIncoming: true,
			allowedRoots: ["~", "/srv/work"],
			protectedPaths: ["~/secrets", "/etc", ...DEFAULT_PROTECTED_PATHS],
			maxTransferBytes: 1024,
			timing: { stopAckTimeoutMs: 120000, pollMs: 250 },
		});
	});

	test("enabled and acceptIncoming are independent", async () => {
		expect(await load({ enabled: true })).toMatchObject({ enabled: true, acceptIncoming: false });
		expect(await load({ acceptIncoming: true, allowedRoots: ["~/work"] })).toMatchObject({
			enabled: false,
			acceptIncoming: true,
		});
	});

	test("a host that does not accept incoming transfers may leave allowedRoots out or set it", async () => {
		expect((await load({ enabled: true })).allowedRoots).toEqual([]);
		expect((await load({ enabled: true, allowedRoots: ["~/work"] })).allowedRoots).toEqual(["~/work"]);
	});

	test("a legacy destinations key is ignored and reported once per file", async () => {
		const warnings: string[] = [];
		const legacy = { enabled: true, destinations: { box: { hostId: "user@worker-host", ssh: { target: "x" } } } };
		const config = await load(legacy, { warn: (message) => warnings.push(message) });
		expect(config).toEqual({ ...NOT_ACCEPTING, enabled: true });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("destinations");
		expect(warnings[0]).toContain("transfer.json");

		await load(legacy, { warn: (message) => warnings.push(message) });
		expect(warnings).toHaveLength(1);
	});

	test("parseTransferConfig reports the legacy key through its callback", () => {
		const warnings: string[] = [];
		parseTransferConfig({ destinations: {} }, (message) => warnings.push(message));
		expect(warnings).toHaveLength(1);
	});
});

describe("loadTransferConfig rejections", () => {
	test("unreadable JSON", async () => {
		const error = await rejects("{ not json");
		expect(error.message).toContain("not valid JSON");
	});

	test("a non-object root", async () => {
		await rejects([]);
		await rejects("null");
		await rejects("5");
	});

	test("unknown top-level fields", async () => {
		const error = await rejects({ enabled: true, hostId: "user@worker-host" });
		expect(error.message).toContain("config.hostId");
	});

	test("ssh and helper options are no longer accepted", async () => {
		await rejects({ ssh: { target: "user@worker-host" } });
		await rejects({ helperPath: ".local/bin/ompc-transfer-helper" });
	});

	test("non-boolean switches", async () => {
		await rejects({ enabled: "true" });
		await rejects({ acceptIncoming: 1 });
	});

	test("accepting incoming transfers needs allowedRoots, with a message that says so", async () => {
		const error = await rejects({ acceptIncoming: true });
		expect(error.message).toContain("config.allowedRoots");
		expect(error.message).toContain("required when acceptIncoming is true");
		await rejects({ enabled: true, acceptIncoming: true, timing: {} });
		expect(codeOf(() => parseTransferConfig({ acceptIncoming: true }))).toBe("invalid");
	});

	test("allowedRoots must be a non-empty list of absolute or ~ paths", async () => {
		await rejects({ allowedRoots: "~" });
		await rejects({ allowedRoots: [] });
		await rejects({ allowedRoots: ["relative/path"] });
		await rejects({ allowedRoots: ["~user/x"] });
		await rejects({ allowedRoots: [5] });
		await rejects({ allowedRoots: [""] });
		await rejects({ acceptIncoming: true, allowedRoots: [] });
	});

	test("allowedRoots must not hold the filesystem root", async () => {
		await rejects({ allowedRoots: ["/"] });
		await rejects({ allowedRoots: ["~", "//"] });
	});

	test("paths reject '..' segments and control characters", async () => {
		await rejects({ allowedRoots: ["~/a/../b"] });
		await rejects({ protectedPaths: ["/etc/../x"] });
		await rejects({ protectedPaths: ["/tmp/a\nb"] });
		await rejects({ protectedPaths: ["/tmp/a\u0000b"] });
	});

	test("overlong paths", async () => {
		await rejects({ protectedPaths: [`/${"a".repeat(4096)}`] });
	});

	test("maxTransferBytes must be a positive integer", async () => {
		for (const maxTransferBytes of [0, -1, 1.5, "8G", null, Number.MAX_SAFE_INTEGER + 1]) {
			await rejects({ maxTransferBytes });
		}
	});

	test("timing must be an object of positive finite numbers with plain names", async () => {
		await rejects({ timing: [] });
		await rejects({ timing: { pollMs: 0 } });
		await rejects({ timing: { pollMs: -5 } });
		await rejects({ timing: { pollMs: "500" } });
		await rejects({ timing: { pollMs: Number.MAX_VALUE } });
		await rejects({ timing: { "bad name": 5 } });
		await rejects({ timing: { "../x": 5 } });
	});

	test("a config with too many timing entries", async () => {
		const timing: Record<string, number> = {};
		for (let index = 0; index < 65; index++) timing[`key${index}`] = 1;
		await rejects({ timing });
	});
});

describe("assertEnabled", () => {
	test("passes when enabled and throws disabled otherwise", () => {
		expect(() => assertEnabled(parseTransferConfig({ enabled: true }))).not.toThrow();
		expect(codeOf(() => assertEnabled(parseTransferConfig({ acceptIncoming: true, allowedRoots: ["~/w"] })))).toBe(
			"disabled",
		);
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
		const config = parseTransferConfig({ allowedRoots: ["~/work", "/srv"], protectedPaths: ["~/secret"] });
		const policy = resolvePolicy(config, "/home/other");
		expect(policy.home).toBe("/home/other");
		expect(policy.allowedRoots).toEqual(["/home/other/work", "/srv"]);
		expect(policy.protectedPaths).toEqual([
			"/home/other/secret",
			...DEFAULT_PROTECTED_PATHS.map((entry) => entry.replace("~", "/home/other")),
		]);
		expect(policy.protectedPaths).toContain("/home/other/.aws");
		expect(policy.protectedPaths).toContain("/home/other/.bashrc");
	});
});
