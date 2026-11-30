import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcCode } from "../../../src/protocol.js";
import { type TransferConfig, TransferConfigError } from "../../../src/transfer/config.js";
import {
	type DestService,
	type DestServiceDeps,
	type HelperRunResult,
	type HelperRunner,
	FREE_SPACE_MARGIN_BYTES,
	HELPER_OPS,
	LEDGER_IDLE_MS,
	MAX_HELPER_REPLY_BYTES,
	MAX_HELPERS_TOTAL,
	MAX_STAGED_FILES,
	MAX_PUT_CHUNK_BYTES,
	createDestService,
	isDestAvailable,
	spawnHelper,
} from "../../../src/transfer/dest-service.js";
import { OperationJournal } from "../../../src/transfer/journal.js";

const HOME = "/home/other";
const OP = "op-1";

let root: string;
let journalDir: string;
let helperPath: string;
let outside: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-dest-service-"));
	journalDir = path.join(root, "journal");
	outside = path.join(root, "outside");
	helperPath = path.join(root, "ompc-transfer-helper");
	await fs.mkdir(journalDir, { recursive: true });
	await fs.mkdir(outside);
	await fs.writeFile(helperPath, "#!/bin/sh\n");
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

function config(overrides: Partial<TransferConfig> = {}): TransferConfig {
	return {
		enabled: false,
		acceptIncoming: true,
		allowedRoots: ["~", "/srv/work"],
		protectedPaths: ["~/secret", "~/.ssh", "~/.omp", "~/.config", "~/.local/state"],
		maxTransferBytes: 8 * 1024 ** 3,
		timing: {},
		...overrides,
	};
}

interface HelperCall {
	argv: readonly string[];
	stdin: string;
	options: { timeoutMs: number; maxStdoutBytes: number };
}

function setup(options: { config?: Partial<TransferConfig>; reply?: Partial<HelperRunResult>; deps?: Partial<DestServiceDeps> } = {}) {
	const calls: HelperCall[] = [];
	let result: HelperRunResult = {
		code: 0,
		stdout: `${JSON.stringify({ ok: true, home: HOME })}\n`,
		timedOut: false,
		truncated: false,
		...options.reply,
	};
	const runHelper: HelperRunner = async (argv, stdin, runOptions) => {
		calls.push({ argv, stdin, options: runOptions });
		return result;
	};
	const current = { config: config(options.config) };
	const service: DestService = createDestService({
		hostId: "user@worker-host",
		home: HOME,
		journalDir,
		helperPath,
		loadConfig: async () => current.config,
		runHelper,
		// The real disk is not under test unless a case says so.
		freeBytes: async () => null,
		...options.deps,
	});
	return {
		service,
		calls,
		current,
		setReply: (next: Partial<HelperRunResult>) => {
			result = { ...result, ...next };
		},
	};
}

async function rpcError(promise: Promise<unknown>): Promise<{ code?: number; message: string }> {
	try {
		await promise;
	} catch (error) {
		return error as { code?: number; message: string };
	}
	throw new Error("expected a rejection");
}

const code = async (promise: Promise<unknown>) => (await rpcError(promise)).code;

/** A destination operation record in `prepared`, its stage directories, and a declared total. */
async function stageOperation(operationId = OP, totalBytes: number | undefined = 1_000_000): Promise<string> {
	const journal = new OperationJournal(journalDir);
	await journal.create({
		operationId,
		role: "destination",
		sessionId: "session-1",
		planDigest: "digest-1",
		projectMode: "update",
	});
	const dir = path.join(journalDir, operationId);
	await fs.mkdir(path.join(dir, "stage", "archive"), { recursive: true });
	await fs.mkdir(path.join(dir, "stage", "project"), { recursive: true });
	if (totalBytes !== undefined) await fs.writeFile(path.join(dir, "stage.json"), JSON.stringify({ totalBytes }));
	return path.join(dir, "stage");
}

const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function chunk(overrides: Record<string, unknown> = {}) {
	return { operationId: OP, stagePath: "project/a.txt", offset: 0, data: b64("hello"), final: true, ...overrides };
}

describe("transfer.dest.info", () => {
	test("reports the host's home, id, acceptance, resolved roots and helper presence", async () => {
		const { service } = setup();
		expect(await service.info()).toEqual({
			home: HOME,
			hostId: "user@worker-host",
			acceptIncoming: true,
			allowedRoots: [HOME, "/srv/work"],
			hasHelper: true,
		});
	});

	test("still answers when this host does not accept incoming transfers or has no helper", async () => {
		const { service } = setup({ config: { acceptIncoming: false }, deps: { helperPath: path.join(root, "missing") } });
		expect(await service.info()).toMatchObject({ acceptIncoming: false, hasHelper: false });
	});

	test("an unreadable config is an internal error", async () => {
		const service = createDestService({
			hostId: "user@worker-host",
			journalDir,
			loadConfig: async () => {
				throw new Error("Invalid transfer config");
			},
		});
		expect(await code(service.info())).toBe(RpcCode.Internal);
	});
});

describe("transfer.helper", () => {
	test("runs the fixed helper with the request on stdin and returns its reply object", async () => {
		const { service, calls } = setup({ reply: { stdout: `${JSON.stringify({ ok: true, home: HOME, extra: [1] })}\n` } });
		const reply = await service.helper({ request: { protocol: 1, op: "hello" } });
		expect(reply).toEqual({ ok: true, home: HOME, extra: [1] });
		expect(calls).toHaveLength(1);
		expect(calls[0].argv).toEqual([helperPath]);
		expect(calls[0].options).toEqual({ timeoutMs: 10 * 60_000, maxStdoutBytes: MAX_HELPER_REPLY_BYTES });
		expect(MAX_HELPER_REPLY_BYTES).toBe(4 * 1024 * 1024);
		expect(JSON.parse(calls[0].stdin)).toMatchObject({ protocol: 1, op: "hello" });
	});

	test("the host's own policy replaces any policy in the request", async () => {
		const { service, calls } = setup();
		await service.helper({
			request: {
				protocol: 1,
				op: "inspect",
				projectPath: "/home/other/project",
				policy: { allowedRoots: ["/"], protectedPaths: [] },
			},
		});
		const sent = JSON.parse(calls[0].stdin);
		expect(sent.projectPath).toBe("/home/other/project");
		expect(sent.policy.allowedRoots).toEqual([HOME, "/srv/work"]);
		expect(sent.policy.protectedPaths).toEqual([
			"/home/other/secret",
			"/home/other/.ssh",
			"/home/other/.omp",
			"/home/other/.config",
			"/home/other/.local/state",
		]);
	});

	test("a request without a policy gets the host policy too", async () => {
		const { service, calls } = setup();
		await service.helper({ request: { protocol: 1, op: "hello" } });
		expect(JSON.parse(calls[0].stdin).policy.allowedRoots).toEqual([HOME, "/srv/work"]);
	});

	test("a helper's own failure reply passes through", async () => {
		const failure = { ok: false, code: "bad-state", message: "nope" };
		const { service } = setup({ reply: { stdout: `${JSON.stringify(failure)}\n` } });
		expect(await service.helper({ request: { protocol: 1, op: "status" } })).toEqual(failure);
	});

	test("refuses while this host does not accept incoming transfers, without running the helper", async () => {
		const { service, calls } = setup({ config: { acceptIncoming: false } });
		expect(await code(service.helper({ request: { protocol: 1, op: "hello" } }))).toBe(RpcCode.Forbidden);
		expect(calls).toHaveLength(0);
	});

	test("rejects a request that is not an object or is too large", async () => {
		const { service, calls } = setup();
		for (const request of [undefined, null, "hello", ["op"], 5]) {
			expect(await code(service.helper({ request }))).toBe(RpcCode.Invalid);
		}
		expect(await code(service.helper({ request: { protocol: 1, op: "hello", blob: "a".repeat(1024 * 1024) } }))).toBe(
			RpcCode.Invalid,
		);
		expect(calls).toHaveLength(0);
	});

	test("a missing helper executable is reported and nothing is run", async () => {
		const { service, calls } = setup({ deps: { helperPath: path.join(root, "absent") } });
		expect(await code(service.helper({ request: { protocol: 1, op: "hello" } }))).toBe(RpcCode.NotFound);
		expect(calls).toHaveLength(0);
	});

	test("spawn failures, timeouts, oversize and unreadable replies are internal errors", async () => {
		const { service, setReply } = setup();
		const request = { protocol: 1, op: "hello" };
		setReply({ code: null, stdout: "", error: "ENOENT" });
		const failed = await rpcError(service.helper({ request }));
		expect(failed.code).toBe(RpcCode.Internal);
		expect(failed.message).toContain("ENOENT");

		setReply({ error: undefined, timedOut: true });
		expect(await code(service.helper({ request }))).toBe(RpcCode.Internal);

		setReply({ timedOut: false, truncated: true });
		expect(await code(service.helper({ request }))).toBe(RpcCode.Internal);

		setReply({ truncated: false, code: 1, stdout: "not json" });
		expect(await code(service.helper({ request }))).toBe(RpcCode.Internal);

		setReply({ code: 0, stdout: JSON.stringify([1, 2]) });
		expect(await code(service.helper({ request }))).toBe(RpcCode.Internal);

		setReply({ stdout: JSON.stringify({ home: HOME }) });
		expect(await code(service.helper({ request }))).toBe(RpcCode.Internal);
	});
});

describe("transfer.put", () => {
	test("a single final chunk creates the file with owner-only mode and leaves no chunk file", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		expect(await service.put(chunk({ stagePath: "project/dir/a.txt", sha256: sha("hello") }))).toEqual({ ok: true, size: 5 });
		const file = path.join(stage, "project", "dir", "a.txt");
		expect(await fs.readFile(file, "utf8")).toBe("hello");
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect(await fs.readdir(path.join(stage, ".parts"))).toEqual([]);
	});

	test("an optional mode is applied with owner read and write kept", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		await service.put(chunk({ stagePath: "project/run.sh", mode: 0o755 }));
		await service.put(chunk({ stagePath: "project/ro.txt", mode: 0o444 }));
		expect((await fs.stat(path.join(stage, "project", "run.sh"))).mode & 0o777).toBe(0o755);
		expect((await fs.stat(path.join(stage, "project", "ro.txt"))).mode & 0o777).toBe(0o644);
	});

	test("chunks arrive in order and the checksum of the whole file is verified on the last one", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		const whole = "abcdefghij";
		const stagePath = "archive/session.tar";
		expect(await service.put(chunk({ stagePath, offset: 0, data: b64("abcd"), final: false }))).toEqual({ ok: true, size: 4 });
		expect(await service.put(chunk({ stagePath, offset: 4, data: b64("efgh"), final: false }))).toEqual({ ok: true, size: 8 });
		// Nothing is in place before the last chunk.
		expect(await fs.readdir(path.join(stage, "archive"))).toEqual([]);
		expect(await service.put(chunk({ stagePath, offset: 8, data: b64("ij"), final: true, sha256: sha(whole) }))).toEqual({
			ok: true,
			size: 10,
		});
		expect(await fs.readFile(path.join(stage, "archive", "session.tar"), "utf8")).toBe(whole);
	});

	test("a checksum mismatch rejects the file and removes the partial data", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		const error = await rpcError(service.put(chunk({ sha256: sha("other") })));
		expect(error.code).toBe(RpcCode.Invalid);
		expect(error.message).toContain("checksum");
		expect(await fs.readdir(path.join(stage, "project"))).toEqual([]);
		expect(await fs.readdir(path.join(stage, ".parts"))).toEqual([]);
	});

	test("repeating a chunk at the same offset is harmless", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		const stagePath = "project/big.bin";
		await service.put(chunk({ stagePath, offset: 0, data: b64("abcd"), final: false }));
		await service.put(chunk({ stagePath, offset: 4, data: b64("efgh"), final: false }));
		expect(await service.put(chunk({ stagePath, offset: 4, data: b64("efgh"), final: false }))).toEqual({ ok: true, size: 8 });
		await service.put(chunk({ stagePath, offset: 8, data: b64("ij"), final: true }));
		expect(await fs.readFile(path.join(stage, "project", "big.bin"), "utf8")).toBe("abcdefghij");
	});

	test("repeating the final chunk after the file is in place is answered without error", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		const stagePath = "project/big.bin";
		await service.put(chunk({ stagePath, offset: 0, data: b64("abcd"), final: false }));
		const last = chunk({ stagePath, offset: 4, data: b64("efgh"), final: true, sha256: sha("abcdefgh") });
		expect(await service.put(last)).toEqual({ ok: true, size: 8 });
		expect(await service.put(last)).toEqual({ ok: true, size: 8 });
		expect(await fs.readFile(path.join(stage, "project", "big.bin"), "utf8")).toBe("abcdefgh");
	});

	test("a first chunk starts the file over", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		const stagePath = "project/f.txt";
		await service.put(chunk({ stagePath, offset: 0, data: b64("old-long-data"), final: false }));
		await service.put(chunk({ stagePath, offset: 0, data: b64("new"), final: true }));
		expect(await fs.readFile(path.join(stage, "project", "f.txt"), "utf8")).toBe("new");
	});

	test("an existing file is replaced by a new upload of the same path", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		await service.put(chunk({ data: b64("first") }));
		await service.put(chunk({ data: b64("second!") }));
		expect(await fs.readFile(path.join(stage, "project", "a.txt"), "utf8")).toBe("second!");
	});

	test("an empty file can be put", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		expect(await service.put(chunk({ stagePath: "project/empty", data: "" }))).toEqual({ ok: true, size: 0 });
		expect((await fs.stat(path.join(stage, "project", "empty"))).size).toBe(0);
	});

	test("a chunk past the data written so far is refused", async () => {
		const { service } = setup();
		await stageOperation();
		expect(await code(service.put(chunk({ offset: 4, final: false })))).toBe(RpcCode.Invalid);
		await service.put(chunk({ offset: 0, data: b64("ab"), final: false }));
		expect(await code(service.put(chunk({ offset: 4, final: false })))).toBe(RpcCode.Invalid);
	});

	test("the largest chunk is accepted and one byte more is not", async () => {
		const { service } = setup();
		await stageOperation(OP, 10 * MAX_PUT_CHUNK_BYTES);
		const full = Buffer.alloc(MAX_PUT_CHUNK_BYTES, 1);
		expect(await service.put(chunk({ stagePath: "project/full", data: b64(full) }))).toEqual({
			ok: true,
			size: MAX_PUT_CHUNK_BYTES,
		});
		const over = Buffer.alloc(MAX_PUT_CHUNK_BYTES + 1, 1);
		expect(await code(service.put(chunk({ stagePath: "project/over", data: b64(over) })))).toBe(RpcCode.Invalid);
	});

	describe("validation", () => {
		test("stage paths must be relative files below archive/ or project/ with plain segments", async () => {
			const { service } = setup();
			await stageOperation();
			for (const stagePath of [
				"/etc/passwd",
				"/project/a",
				"project/../../etc/x",
				"../project/a",
				"project/./a",
				"project//a",
				"project/a/",
				"",
				"project",
				"archive",
				"other/a",
				".parts/x",
				"project/a\nb",
				"project/a\u0000b",
				`project/${"x".repeat(256)}`,
				5,
				null,
			]) {
				expect(await code(service.put(chunk({ stagePath })))).toBe(RpcCode.Invalid);
			}
		});

		test("operation ids that could leave the journal directory are refused", async () => {
			const { service } = setup();
			for (const operationId of ["../x", "a/b", "plans", "plan-requests", "", 5, undefined]) {
				expect(await code(service.put(chunk({ operationId })))).toBe(RpcCode.Invalid);
			}
		});

		test("offset, data, final, sha256 and mode must be well formed", async () => {
			const { service } = setup();
			await stageOperation();
			const bad: Record<string, unknown>[] = [
				{ offset: -1 },
				{ offset: 1.5 },
				{ offset: "0" },
				{ offset: Number.MAX_SAFE_INTEGER + 1 },
				{ data: "not base64!" },
				{ data: "abc" },
				{ data: 5 },
				{ final: "yes" },
				{ final: undefined },
				{ sha256: "ABC" },
				{ sha256: sha("x").toUpperCase() },
				{ mode: 0o1777 },
				{ mode: -1 },
				{ mode: "644" },
			];
			for (const overrides of bad) expect(await code(service.put(chunk(overrides)))).toBe(RpcCode.Invalid);
		});

		test("this host must accept incoming transfers", async () => {
			const { service } = setup({ config: { acceptIncoming: false } });
			await stageOperation();
			expect(await code(service.put(chunk()))).toBe(RpcCode.Forbidden);
		});
	});

	describe("operation state", () => {
		test("an unknown operation is not found", async () => {
			const { service } = setup();
			expect(await code(service.put(chunk()))).toBe(RpcCode.NotFound);
		});

		test("uploads are accepted in prepared and staged and refused afterwards or when aborting", async () => {
			const { service } = setup();
			await stageOperation();
			const journal = new OperationJournal(journalDir);
			expect((await service.put(chunk({ stagePath: "project/one" }))).ok).toBe(true);
			for (const state of ["source-stopping", "source-stopped", "staged"] as const) await journal.transition(OP, state);
			expect((await service.put(chunk({ stagePath: "project/two" }))).ok).toBe(true);
			await journal.transition(OP, "publishing");
			expect(await code(service.put(chunk({ stagePath: "project/three" })))).toBe(RpcCode.Forbidden);

			await stageOperation("op-2");
			await journal.transition("op-2", "aborting");
			expect(await code(service.put(chunk({ operationId: "op-2" })))).toBe(RpcCode.Forbidden);
		});

		test("a source-role record never accepts uploads", async () => {
			const { service } = setup();
			const journal = new OperationJournal(journalDir);
			await journal.create({ operationId: OP, role: "source", sessionId: "s", planDigest: "d", projectMode: "update" });
			await fs.mkdir(path.join(journalDir, OP, "stage"), { recursive: true });
			await fs.writeFile(path.join(journalDir, OP, "stage.json"), JSON.stringify({ totalBytes: 100 }));
			expect(await code(service.put(chunk()))).toBe(RpcCode.Forbidden);
		});

		test("the stage directory and its declared total must exist", async () => {
			const { service } = setup();
			const journal = new OperationJournal(journalDir);
			await journal.create({ operationId: OP, role: "destination", sessionId: "s", planDigest: "d", projectMode: "update" });
			expect(await code(service.put(chunk()))).toBe(RpcCode.NotFound);
			await fs.mkdir(path.join(journalDir, OP, "stage"), { recursive: true });
			const missing = await rpcError(service.put(chunk()));
			expect(missing.code).toBe(RpcCode.NotFound);
			expect(missing.message).toContain("total");
			await fs.writeFile(path.join(journalDir, OP, "stage.json"), "{not json");
			expect(await code(service.put(chunk()))).toBe(RpcCode.Internal);
			await fs.writeFile(path.join(journalDir, OP, "stage.json"), JSON.stringify({ totalBytes: -4 }));
			expect(await code(service.put(chunk()))).toBe(RpcCode.Internal);
		});
	});

	describe("byte cap", () => {
		test("an upload that would pass the declared total is refused and writes nothing", async () => {
			const { service } = setup();
			const stage = await stageOperation(OP, 10);
			expect(await code(service.put(chunk({ stagePath: "project/big", data: b64("12345678901") })))).toBe(RpcCode.Forbidden);
			expect(await fs.readdir(path.join(stage, "project"))).toEqual([]);
			expect((await service.put(chunk({ stagePath: "project/ok", data: b64("1234567890") }))).size).toBe(10);
		});

		test("the cap counts every file of the operation, including partial ones", async () => {
			const { service } = setup();
			await stageOperation(OP, 10);
			await service.put(chunk({ stagePath: "project/a", data: b64("123456"), final: false }));
			expect(await code(service.put(chunk({ stagePath: "project/b", data: b64("12345") })))).toBe(RpcCode.Forbidden);
			expect((await service.put(chunk({ stagePath: "project/b", data: b64("1234") }))).ok).toBe(true);
		});

		test("replacing a file does not count its old bytes twice", async () => {
			const { service } = setup();
			await stageOperation(OP, 10);
			await service.put(chunk({ data: b64("1234567890") }));
			expect((await service.put(chunk({ data: b64("abcdefghij") }))).size).toBe(10);
		});

		test("files already staged count after a restart of the service", async () => {
			const first = setup();
			await stageOperation(OP, 10);
			await first.service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
			await first.service.put(chunk({ stagePath: "project/p", data: b64("12"), final: false }));

			const restarted = setup();
			expect(await code(restarted.service.put(chunk({ stagePath: "project/b", data: b64("12345") })))).toBe(RpcCode.Forbidden);
			expect((await restarted.service.put(chunk({ stagePath: "project/b", data: b64("12") }))).ok).toBe(true);
		});
	});

	describe("path safety", () => {
		test("a symlinked directory inside the stage cannot be written through", async () => {
			const { service } = setup();
			const stage = await stageOperation();
			await fs.symlink(outside, path.join(stage, "project", "link"));
			expect(await code(service.put(chunk({ stagePath: "project/link/escape.txt" })))).toBe(RpcCode.Forbidden);
			expect(await fs.readdir(outside)).toEqual([]);
		});

		test("a symlink in place of the target file is not followed", async () => {
			const { service } = setup();
			const stage = await stageOperation();
			const victim = path.join(outside, "victim");
			await fs.writeFile(victim, "keep");
			await fs.symlink(victim, path.join(stage, "project", "a.txt"));
			expect(await code(service.put(chunk()))).toBe(RpcCode.Forbidden);
			expect(await fs.readFile(victim, "utf8")).toBe("keep");
		});

		test("a symlinked chunk file is not followed", async () => {
			const { service } = setup();
			const stage = await stageOperation();
			await service.put(chunk({ final: false, data: b64("ab") }));
			const parts = path.join(stage, ".parts");
			const [name] = await fs.readdir(parts);
			const victim = path.join(outside, "victim");
			await fs.writeFile(victim, "keep");
			await fs.rm(path.join(parts, name));
			await fs.symlink(victim, path.join(parts, name));
			expect(await code(service.put(chunk({ offset: 2, final: false, data: b64("cd") })))).toBe(RpcCode.Forbidden);
			expect(await fs.readFile(victim, "utf8")).toBe("keep");
		});

		test("a regular file where a directory is needed is refused", async () => {
			const { service } = setup();
			await stageOperation();
			await service.put(chunk({ stagePath: "project/dir" }));
			expect(await code(service.put(chunk({ stagePath: "project/dir/inner" })))).toBe(RpcCode.Forbidden);
		});

		test("a directory where the file should be is refused", async () => {
			const { service } = setup();
			const stage = await stageOperation();
			await fs.mkdir(path.join(stage, "project", "a.txt"));
			expect(await code(service.put(chunk()))).toBe(RpcCode.Forbidden);
		});

		test("a symlinked stage directory is refused", async () => {
			const { service } = setup();
			const stage = await stageOperation();
			await fs.rm(stage, { recursive: true });
			await fs.symlink(outside, stage);
			expect(await code(service.put(chunk()))).toBe(RpcCode.Forbidden);
			expect(await fs.readdir(outside)).toEqual([]);
		});
	});

	test("concurrent puts to different files of one operation all land", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		const names = ["a", "b", "c", "d", "e"];
		await Promise.all(names.map((name) => service.put(chunk({ stagePath: `project/${name}`, data: b64(name) }))));
		for (const name of names) expect(await fs.readFile(path.join(stage, "project", name), "utf8")).toBe(name);
	});
});

describe("isDestAvailable", () => {
	test("needs acceptIncoming and the helper executable", async () => {
		const present = (acceptIncoming: boolean, file = helperPath) =>
			isDestAvailable({ loadConfig: async () => config({ acceptIncoming }), helperPath: file });
		expect(await present(true)).toBe(true);
		expect(await present(false)).toBe(false);
		expect(await present(true, path.join(root, "absent"))).toBe(false);
	});

	test("sending alone does not make a host a destination", async () => {
		const loadConfig = async () => config({ enabled: true, acceptIncoming: false });
		expect(await isDestAvailable({ loadConfig, helperPath })).toBe(false);
	});
});

/** Real timers: the tests below wait for work that started in another call. */
async function until(check: () => boolean, ms = 2_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
}

const partFileOf = (stagePath: string) => `${sha(stagePath).slice(0, 32)}.part`;

describe("transfer.dest.info reasons", () => {
	test("no reason when the host can receive", async () => {
		const { service } = setup();
		expect(await service.info()).not.toHaveProperty("reason");
	});

	test("a host that does not accept incoming transfers says so", async () => {
		const { service } = setup({ config: { acceptIncoming: false, allowedRoots: [] } });
		const info = await service.info();
		expect(info).toMatchObject({ acceptIncoming: false, allowedRoots: [] });
		expect(info.reason).toContain("does not accept");
	});

	test("a missing helper is the reason when the host would otherwise receive", async () => {
		const { service } = setup({ deps: { helperPath: path.join(root, "absent") } });
		const info = await service.info();
		expect(info).toMatchObject({ acceptIncoming: true, hasHelper: false });
		expect(info.reason).toContain("helper");
	});

	test("an invalid config (acceptIncoming without allowedRoots) reports not accepting with the message", async () => {
		const service = createDestService({
			hostId: "user@worker-host",
			home: HOME,
			journalDir,
			helperPath,
			loadConfig: async () => {
				throw new TransferConfigError(
					"invalid",
					`Invalid transfer config at ${HOME}/.config/omp-connected/transfer.json: config.allowedRoots: required when acceptIncoming is true`,
				);
			},
		});
		const info = await service.info();
		expect(info).toMatchObject({ acceptIncoming: false, allowedRoots: [], hasHelper: true });
		expect(info.reason).toContain("required when acceptIncoming is true");
		expect(info.reason).not.toContain(HOME);
	});

	test("isDestAvailable is false for an invalid config instead of throwing", async () => {
		const loadConfig = async (): Promise<TransferConfig> => {
			throw new TransferConfigError("invalid", "Invalid transfer config");
		};
		expect(await isDestAvailable({ loadConfig, helperPath })).toBe(false);
		const broken = async (): Promise<TransferConfig> => {
			throw new Error("disk failure");
		};
		await expect(isDestAvailable({ loadConfig: broken, helperPath })).rejects.toThrow("disk failure");
	});
});

describe("transfer.helper limits and policy", () => {
	test("only the hub's helper operations are run", async () => {
		const { service, calls } = setup();
		expect([...HELPER_OPS].sort()).toEqual(
			[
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
			].sort(),
		);
		for (const op of HELPER_OPS) expect((await service.helper({ request: { protocol: 1, op } })).ok).toBe(true);
		expect(calls).toHaveLength(HELPER_OPS.length);
		for (const op of ["shell", "exec", "HELLO", "", "hello ", "../hello", 5, undefined, null]) {
			expect(await code(service.helper({ request: { protocol: 1, op } }))).toBe(RpcCode.Invalid);
		}
		expect(calls).toHaveLength(HELPER_OPS.length);
	});

	test("a second call for an operation already being served is told to retry", async () => {
		const gates: (() => void)[] = [];
		let started = 0;
		const runHelper: HelperRunner = async () => {
			started += 1;
			const gate = Promise.withResolvers<void>();
			gates.push(gate.resolve);
			await gate.promise;
			return { code: 0, stdout: `${JSON.stringify({ ok: true })}\n`, timedOut: false, truncated: false };
		};
		const { service } = setup({ deps: { runHelper } });
		const first = service.helper({ request: { protocol: 1, op: "import-session", operationId: "op-1" } });
		await until(() => started === 1);
		expect(await code(service.helper({ request: { protocol: 1, op: "status", operationId: "op-1" } }))).toBe(RpcCode.Busy);
		// Another operation is not held up by it.
		const other = service.helper({ request: { protocol: 1, op: "status", operationId: "op-2" } });
		await until(() => started === 2);
		for (const release of gates) release();
		await Promise.all([first, other]);
		// Once the first call has ended the operation can be served again.
		const again = service.helper({ request: { protocol: 1, op: "status", operationId: "op-1" } });
		await until(() => started === 3);
		gates[2]();
		expect((await again).ok).toBe(true);
	});

	test("no more than four helper calls run at once", async () => {
		const gates: (() => void)[] = [];
		let started = 0;
		const runHelper: HelperRunner = async () => {
			started += 1;
			const gate = Promise.withResolvers<void>();
			gates.push(gate.resolve);
			await gate.promise;
			return { code: 0, stdout: `${JSON.stringify({ ok: true })}\n`, timedOut: false, truncated: false };
		};
		expect(MAX_HELPERS_TOTAL).toBe(4);
		const { service } = setup({ deps: { runHelper } });
		const running = Array.from({ length: 4 }, (_, index) =>
			service.helper({ request: { protocol: 1, op: "status", operationId: `op-${index + 1}` } }),
		);
		await until(() => started === 4);
		const refused = await rpcError(service.helper({ request: { protocol: 1, op: "hello" } }));
		expect(refused.code).toBe(RpcCode.Busy);
		expect(started).toBe(4);
		for (const release of gates) release();
		await Promise.all(running);
		const next = service.helper({ request: { protocol: 1, op: "hello" } });
		await until(() => started === 5);
		gates[4]();
		expect((await next).ok).toBe(true);
	});

	test("files directly in the home directory that start with a dot are protected, directories and plain files are not", async () => {
		const home = path.join(root, "home");
		await fs.mkdir(path.join(home, ".cache"), { recursive: true });
		await fs.writeFile(path.join(home, ".mydot"), "x");
		await fs.writeFile(path.join(home, ".profile"), "x");
		await fs.writeFile(path.join(home, "notes.txt"), "x");
		await fs.writeFile(path.join(home, ".cache", ".inner"), "x");
		await fs.symlink(path.join(home, ".mydot"), path.join(home, ".linkdot"));
		const { service, calls } = setup({
			deps: { home },
			config: { allowedRoots: ["~/work"], protectedPaths: ["~/secret", "~/.ssh"] },
		});
		await service.helper({ request: { protocol: 1, op: "hello" } });
		const { policy } = JSON.parse(calls[0].stdin);
		expect(policy.allowedRoots).toEqual([path.join(home, "work")]);
		expect(policy.protectedPaths).toContain(path.join(home, ".mydot"));
		expect(policy.protectedPaths).toContain(path.join(home, ".profile"));
		expect(policy.protectedPaths).toContain(path.join(home, ".linkdot"));
		expect(policy.protectedPaths).toContain(path.join(home, "secret"));
		expect(policy.protectedPaths).not.toContain(path.join(home, ".cache"));
		expect(policy.protectedPaths).not.toContain(path.join(home, "notes.txt"));
		expect(policy.protectedPaths).not.toContain(path.join(home, ".cache", ".inner"));
		expect(new Set(policy.protectedPaths).size).toBe(policy.protectedPaths.length);
	});

	test("helper failure replies lose the journal and home paths", async () => {
		const failure = { ok: false, code: "bad-state", message: `cannot use ${journalDir}/op-1/stage under ${HOME}/work` };
		const { service } = setup({ reply: { stdout: `${JSON.stringify(failure)}\n` } });
		const reply = await service.helper({ request: { protocol: 1, op: "status" } });
		expect(reply).toEqual({ ok: false, code: "bad-state", message: "cannot use <journal>/op-1/stage under ~/work" });
	});

	test("a runner failure becomes fixed text with the error code and no paths", async () => {
		const runHelper: HelperRunner = async () => {
			throw Object.assign(new Error(`EACCES: permission denied, open '${journalDir}/secret'`), { code: "EACCES" });
		};
		const { service } = setup({ deps: { runHelper } });
		const error = await rpcError(service.helper({ request: { protocol: 1, op: "hello" } }));
		expect(error.code).toBe(RpcCode.Internal);
		expect(error.message).toBe("internal error (EACCES)");
	});

	test("a config error message keeps no home path", async () => {
		const service = createDestService({
			hostId: "user@worker-host",
			home: HOME,
			journalDir,
			helperPath,
			loadConfig: async () => {
				throw new TransferConfigError("invalid", `Invalid transfer config at ${HOME}/.config/x.json: not valid JSON`);
			},
		});
		const error = await rpcError(service.helper({ request: { protocol: 1, op: "hello" } }));
		expect(error.code).toBe(RpcCode.Internal);
		expect(error.message).toContain("~/.config/x.json");
		expect(error.message).not.toContain(HOME);
	});
});

/** True while the process exists and is not a zombie waiting to be reaped. */
function isAlive(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
	} catch {
		return false;
	}
}

describe("spawnHelper", () => {
	test("a timeout kills the helper's whole process group", async () => {
		const pidFile = path.join(root, "grandchild.pid");
		const script = path.join(root, "slow-helper");
		await fs.writeFile(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });
		const result = await spawnHelper([script], "{}", { timeoutMs: 400, maxStdoutBytes: 1024 });
		expect(result.timedOut).toBe(true);
		const grandchild = Number((await fs.readFile(pidFile, "utf8")).trim());
		expect(grandchild).toBeGreaterThan(1);
		await until(() => !isAlive(grandchild));
		expect(isAlive(grandchild)).toBe(false);
	});

	test("an oversize reply stops the helper and its children too", async () => {
		const pidFile = path.join(root, "grandchild.pid");
		const script = path.join(root, "loud-helper");
		await fs.writeFile(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nyes | head -c 100000\nwait\n`, { mode: 0o755 });
		const result = await spawnHelper([script], "{}", { timeoutMs: 20_000, maxStdoutBytes: 1024 });
		expect(result.truncated).toBe(true);
		const grandchild = Number((await fs.readFile(pidFile, "utf8")).trim());
		await until(() => !isAlive(grandchild));
	});

	test("a reply that fits is returned with the exit code", async () => {
		const script = path.join(root, "quick-helper");
		await fs.writeFile(script, `#!/bin/sh\ncat\n`, { mode: 0o755 });
		const result = await spawnHelper([script], '{"ok":true}', { timeoutMs: 5_000, maxStdoutBytes: 1024 });
		expect(result).toMatchObject({ code: 0, stdout: '{"ok":true}', timedOut: false, truncated: false });
	});
});

describe("transfer.put size limits and ledger", () => {
	test("sends of an unchanged file again from offset 0 work even when the operation is at its cap", async () => {
		const { service } = setup();
		const stage = await stageOperation(OP, 10);
		const stagePath = "project/full.bin";
		await service.put(chunk({ stagePath, data: b64("0123456789") }));
		// Offset 0 on a finished file starts a re-send: the old copy does not count against the new one.
		expect(await service.put(chunk({ stagePath, offset: 0, data: b64("abcde"), final: false }))).toEqual({ ok: true, size: 5 });
		expect(await service.put(chunk({ stagePath, offset: 5, data: b64("fghij"), final: true }))).toEqual({ ok: true, size: 10 });
		expect(await fs.readFile(path.join(stage, "project", "full.bin"), "utf8")).toBe("abcdefghij");
		// Other files still see the whole 10 bytes as taken.
		expect(await code(service.put(chunk({ stagePath: "project/other", data: b64("x") })))).toBe(RpcCode.Forbidden);
	});

	test("a re-send that is larger than the cap allows is still refused", async () => {
		const { service } = setup();
		await stageOperation(OP, 10);
		await service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
		expect(await code(service.put(chunk({ stagePath: "project/a", data: b64("12345678901"), final: false })))).toBe(RpcCode.Forbidden);
	});

	test("the host's maxTransferBytes bounds the total a stage may declare", async () => {
		const { service } = setup({ config: { maxTransferBytes: 100 } });
		await stageOperation(OP, 101);
		const error = await rpcError(service.put(chunk()));
		expect(error.code).toBe(RpcCode.Forbidden);
		expect(error.message).toContain("limit");
		await fs.writeFile(path.join(journalDir, OP, "stage.json"), JSON.stringify({ totalBytes: 100 }));
		expect((await service.put(chunk())).ok).toBe(true);
	});

	test("the first put refuses when the disk could not hold the declared total plus a gigabyte", async () => {
		const low = setup({ deps: { freeBytes: async () => FREE_SPACE_MARGIN_BYTES + 10 - 1 } });
		await stageOperation(OP, 10);
		const error = await rpcError(low.service.put(chunk()));
		expect(error.code).toBe(RpcCode.Forbidden);
		expect(error.message).toContain("disk space");

		const enough = setup({ deps: { freeBytes: async () => FREE_SPACE_MARGIN_BYTES + 10 } });
		expect((await enough.service.put(chunk())).ok).toBe(true);
	});

	test("unknown free space does not block a put, and a later put does not ask again", async () => {
		let asked = 0;
		const { service } = setup({
			deps: {
				freeBytes: async () => {
					asked += 1;
					return null;
				},
			},
		});
		await stageOperation(OP, 100);
		await service.put(chunk({ stagePath: "project/a" }));
		await service.put(chunk({ stagePath: "project/b" }));
		expect(asked).toBe(1);
	});

	test("an operation may stage only so many files", async () => {
		const { service } = setup({ deps: { maxFiles: 3 } });
		const stage = await stageOperation();
		for (const name of ["a", "b", "c"]) await service.put(chunk({ stagePath: `project/${name}` }));
		const error = await rpcError(service.put(chunk({ stagePath: "project/d" })));
		expect(error.code).toBe(RpcCode.Forbidden);
		expect(error.message).toContain("too many files");
		expect(await fs.readdir(path.join(stage, ".parts"))).toEqual([]);
		// A file already staged can still be replaced.
		expect((await service.put(chunk({ stagePath: "project/a", data: b64("again") }))).size).toBe(5);
		// In-flight files count as well.
		const partial = setup({ deps: { maxFiles: 1 } });
		await stageOperation("op-2");
		await partial.service.put(chunk({ operationId: "op-2", stagePath: "project/p", final: false }));
		expect(await code(partial.service.put(chunk({ operationId: "op-2", stagePath: "project/q" })))).toBe(RpcCode.Forbidden);
	});

	test("the file count default is 100000", async () => {
		expect(MAX_STAGED_FILES).toBe(100_000);
	});

	test("a stage directory that was replaced is scanned again", async () => {
		const { service } = setup();
		const stage = await stageOperation(OP, 10);
		await service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
		await fs.rm(stage, { recursive: true });
		await fs.mkdir(path.join(stage, "archive"), { recursive: true });
		await fs.mkdir(path.join(stage, "project"), { recursive: true });
		expect((await service.put(chunk({ stagePath: "project/b", data: b64("12345678") }))).size).toBe(8);
	});

	test("a stage directory that disappears is refused and its ledger is dropped", async () => {
		const { service } = setup();
		const stage = await stageOperation(OP, 10);
		await service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
		await fs.rm(stage, { recursive: true });
		expect(await code(service.put(chunk({ stagePath: "project/b" })))).toBe(RpcCode.NotFound);
		await fs.mkdir(path.join(stage, "archive"), { recursive: true });
		await fs.mkdir(path.join(stage, "project"), { recursive: true });
		expect((await service.put(chunk({ stagePath: "project/b", data: b64("1234567890") }))).size).toBe(10);
	});

	test("files another process staged are counted once the stage directory shows a change", async () => {
		const { service } = setup();
		const stage = await stageOperation(OP, 10);
		await service.put(chunk({ stagePath: "project/a", data: b64("1234") }));
		await fs.writeFile(path.join(stage, "project", "from-elsewhere"), "12345");
		const later = new Date(Date.now() + 60_000);
		await fs.utimes(stage, later, later);
		expect(await code(service.put(chunk({ stagePath: "project/b", data: b64("1234") })))).toBe(RpcCode.Forbidden);
		expect((await service.put(chunk({ stagePath: "project/b", data: b64("1") }))).ok).toBe(true);
	});

	test("a ledger idle for an hour is dropped and rebuilt from disk on the next put", async () => {
		let clock = 1_000_000;
		const { service } = setup({ deps: { now: () => clock } });
		const stage = await stageOperation(OP, 12);
		await service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
		// A file the ledger does not know about; the stage directory itself is unchanged.
		await fs.writeFile(path.join(stage, "project", "unseen"), "123");
		expect((await service.put(chunk({ stagePath: "project/b", data: b64("12") }))).ok).toBe(true);
		clock += LEDGER_IDLE_MS + 1;
		expect(await code(service.put(chunk({ stagePath: "project/c", data: b64("1234") })))).toBe(RpcCode.Forbidden);
	});

	test("a ledger kept for a finished operation is dropped", async () => {
		const { service } = setup();
		const stage = await stageOperation(OP, 10);
		const journal = new OperationJournal(journalDir);
		await service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
		await fs.rm(path.join(stage, "project", "a"));
		await journal.transition(OP, "aborting");
		expect(await code(service.put(chunk({ stagePath: "project/b" })))).toBe(RpcCode.Forbidden);
		// The record is usable again (reset by hand); the old ledger must not have survived.
		const file = path.join(journalDir, `${OP}.json`);
		const record = JSON.parse(await fs.readFile(file, "utf8"));
		record.state = "prepared";
		await fs.writeFile(file, JSON.stringify(record));
		expect((await service.put(chunk({ stagePath: "project/b", data: b64("12345678") }))).size).toBe(8);
	});

	test("stage-dir, rollback, complete and cleanup through transfer.helper drop the operation's ledger", async () => {
		const { service } = setup();
		const stage = await stageOperation(OP, 10);
		for (const op of ["stage-dir", "rollback", "complete", "cleanup"]) {
			await service.put(chunk({ stagePath: "project/a", data: b64("123456") }));
			await fs.rm(path.join(stage, "project", "a"));
			// The stale ledger still counts the deleted file.
			expect(await code(service.put(chunk({ stagePath: "project/b", data: b64("12345678") })))).toBe(RpcCode.Forbidden);
			await service.helper({ request: { protocol: 1, op, operationId: OP } });
			expect((await service.put(chunk({ stagePath: "project/b", data: b64("12345678") }))).ok).toBe(true);
			await fs.rm(path.join(stage, "project", "b"));
			await service.helper({ request: { protocol: 1, op: "stage-dir", operationId: OP } });
		}
	});
});

describe("transfer.put chunk file locks", () => {
	const stagePath = "project/locked.bin";

	test("a fresh lock held by another writer makes the put wait and then answer busy", async () => {
		const { service } = setup({ deps: { lockWaitMs: 60 } });
		const stage = await stageOperation();
		await fs.mkdir(path.join(stage, ".parts"), { recursive: true });
		const lock = path.join(stage, ".parts", `${partFileOf(stagePath)}.lock`);
		await fs.writeFile(lock, `${process.pid} ${Date.now()}\n`);
		const error = await rpcError(service.put(chunk({ stagePath })));
		expect(error.code).toBe(RpcCode.Busy);
		// The other writer's lock is left alone and nothing was written.
		expect(await fs.readFile(lock, "utf8")).toContain(String(process.pid));
		expect(await fs.readdir(path.join(stage, "project"))).toEqual([]);
		await fs.rm(lock);
		expect((await service.put(chunk({ stagePath }))).ok).toBe(true);
	});

	test("a lock older than ten minutes is taken over", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		await fs.mkdir(path.join(stage, ".parts"), { recursive: true });
		const lock = path.join(stage, ".parts", `${partFileOf(stagePath)}.lock`);
		await fs.writeFile(lock, "999999 0\n");
		const old = new Date(Date.now() - 11 * 60_000);
		await fs.utimes(lock, old, old);
		expect((await service.put(chunk({ stagePath }))).ok).toBe(true);
		expect(await fs.readdir(path.join(stage, ".parts"))).toEqual([]);
	});

	test("the lock is released after a failed put", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		expect(await code(service.put(chunk({ stagePath, sha256: sha("other") })))).toBe(RpcCode.Invalid);
		expect(await fs.readdir(path.join(stage, ".parts"))).toEqual([]);
		expect((await service.put(chunk({ stagePath }))).ok).toBe(true);
	});

	test("lock files do not count as staged bytes or files", async () => {
		const { service } = setup({ deps: { maxFiles: 1 } });
		const stage = await stageOperation(OP, 10);
		await fs.mkdir(path.join(stage, ".parts"), { recursive: true });
		await fs.writeFile(path.join(stage, ".parts", "other.part.lock"), "x".repeat(50));
		expect((await service.put(chunk({ stagePath, data: b64("1234567890") }))).ok).toBe(true);
	});

	test("two services on one journal directory writing one file both finish and leave no chunk or lock file", async () => {
		const first = setup();
		const second = setup();
		const stage = await stageOperation();
		const results = await Promise.all([
			first.service.put(chunk({ stagePath, data: b64("from-first") })),
			second.service.put(chunk({ stagePath, data: b64("from-second!") })),
		]);
		expect(results.every((result) => result.ok)).toBe(true);
		const content = await fs.readFile(path.join(stage, "project", "locked.bin"), "utf8");
		expect(["from-first", "from-second!"]).toContain(content);
		expect(await fs.readdir(path.join(stage, ".parts"))).toEqual([]);
	});
});

describe("transfer.put error text", () => {
	test("an unexpected failure becomes fixed text with the code and no path", async () => {
		const { service } = setup({
			deps: {
				freeBytes: async () => {
					throw Object.assign(new Error(`EIO: i/o error, statfs '${journalDir}/op-1/stage'`), { code: "EIO" });
				},
			},
		});
		await stageOperation();
		const error = await rpcError(service.put(chunk()));
		expect(error.code).toBe(RpcCode.Internal);
		expect(error.message).toBe("internal error (EIO)");
	});

	test("refusals carry fixed text and no journal path", async () => {
		const { service } = setup();
		const stage = await stageOperation();
		await fs.symlink(outside, path.join(stage, "project", "link"));
		const cases: Promise<unknown>[] = [
			service.put(chunk({ operationId: "op-missing" })),
			service.put(chunk({ stagePath: "project/link/x" })),
			service.put(chunk({ offset: 9, final: false })),
		];
		for (const attempt of cases) {
			const error = await rpcError(attempt);
			expect(error.message).not.toContain(root);
			expect(error.message).not.toContain(journalDir);
		}
	});
});
