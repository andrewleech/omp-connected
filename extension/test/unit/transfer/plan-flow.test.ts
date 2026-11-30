// transfer.plan and transfer.commit as the hub sends them, through createTransferRpc with the real
// `ompc-send plan` code path (run in-process) against a fake hub relay that answers hello and inspect.

import type { Server } from "bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { TransferConfig } from "../../../src/transfer/config.js";
import {
	type RunResult,
	type TransferContext,
	type TransferRpc,
	type TransferSpawner,
	createTransferRpc,
} from "../../../src/transfer/rpc.js";
import { main, parsePlanRequest, parseRunRequest } from "../../../src/transfer/worker.js";

const SESSION_ID = "11111111-aaaa-bbbb-cccc-222222222222";
const DEST = "user@worker-host";
const DEST_HOME = "/home/other";
const PLAN_ID = "plan-abc123";
const PLAN_TOKEN = "plan-token-secret";
const OPERATION = { id: "op-1", token: "worker-token-secret", renewalSecret: "renewal-secret-value", hubUrl: "http://unused.invalid:1" };

interface HubCall {
	path: string;
	authorization: string | null;
	request: Record<string, unknown>;
}

let root: string;
let srcHome: string;
let journalDir: string;
let project: string;
let hub: Server;
let hubCalls: HubCall[];
let rpc: TransferRpc;
let requestFiles: unknown[];
let detached: string[][];

const config: TransferConfig = {
	enabled: true,
	acceptIncoming: false,
	allowedRoots: [],
	protectedPaths: [],
	maxTransferBytes: 8 * 1024 ** 3,
	timing: {},
};

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plan-flow-"));
	srcHome = path.join(root, "src-home");
	journalDir = path.join(root, "state", "omp-connected", "transfers");
	project = path.join(srcHome, "work", "proj");
	await fs.mkdir(project, { recursive: true });
	await fs.writeFile(path.join(project, "a.txt"), "alpha\n");
	await fs.mkdir(path.join(srcHome, ".omp", "sessions"), { recursive: true });
	await fs.writeFile(path.join(srcHome, ".omp", "sessions", "s.jsonl"), `${JSON.stringify({ type: "session", id: SESSION_ID })}\n`);
	hubCalls = [];
	requestFiles = [];
	detached = [];

	// The hub's worker relay: one helper op per POST, answered the way the destination helper would.
	hub = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			const body = (await request.json()) as { request: Record<string, unknown> };
			hubCalls.push({ path: url.pathname, authorization: request.headers.get("authorization"), request: body.request });
			const op = body.request.op;
			if (op === "hello") {
				return Response.json({
					reply: {
						ok: true,
						home: DEST_HOME,
						hostname: "worker-host",
						user: "user",
						hostId: DEST,
						ompBin: "/usr/bin/omp",
						ompVersion: "1.0.0",
						ompc: "/usr/bin/ompc",
						rsync: false,
						freeBytes: 10 ** 12,
						transferProtocol: 1,
					},
				});
			}
			if (op === "inspect") {
				return Response.json({
					reply: {
						ok: true,
						resolvedProject: body.request.projectPath,
						exists: false,
						isDirectory: false,
						gitDirty: null,
						knownUsers: [],
						stagingSameFilesystem: true,
						session: { existsLocally: false, sessionFile: null, reservation: null },
					},
				});
			}
			return Response.json({ reply: { ok: false, code: "unknown-op", message: "unexpected op" } });
		},
	});

	const ctx = {
		isIdle: () => true,
		hasPendingMessages: () => false,
		getAsyncJobSnapshot: () => null,
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => path.join(srcHome, ".omp", "sessions", "s.jsonl"),
			getCwd: () => project,
		},
	} as unknown as TransferContext;

	// `ompc-send plan` runs in this process, so nothing here forks a worker binary.
	const spawner: TransferSpawner = {
		async run(argv): Promise<RunResult> {
			requestFiles.push(JSON.parse(await fs.readFile(argv[3], "utf8")));
			let stdout = "";
			let stderr = "";
			const code = await main(
				argv.slice(1),
				{
					env: { ...process.env, HOME: srcHome, XDG_STATE_HOME: path.join(root, "state"), OMP_BIN: path.join(root, "no-omp") },
					home: srcHome,
					journalDir,
					awaitRecovery: false,
				},
				{ out: (text) => void (stdout += text), err: (text) => void (stderr += text) },
			);
			return { code, stdout, stderr, timedOut: false };
		},
		async detach(argv) {
			detached.push([...argv]);
		},
	};

	rpc = createTransferRpc({
		context: () => ctx,
		sessionName: () => "My title",
		hostId: "user@source-host",
		instanceId: () => "instance-1",
		launcherName: "proj",
		shutdown: () => undefined,
		// The extension's own hub URL; the credential below names an address nothing listens on.
		hubUrl: () => `http://127.0.0.1:${hub.port}`,
		loadConfig: async () => config,
		journalDir,
		workerPath: "/opt/omp-connected/bin/ompc-send",
		spawner,
		pollIntervalMs: 3_600_000,
	});
});

afterEach(async () => {
	rpc.dispose();
	await hub.stop(true);
	await fs.rm(root, { recursive: true, force: true });
});

/** The `transfer.plan` params the hub sends. */
function hubPlanParams(overrides: Record<string, unknown> = {}) {
	return {
		destination: DEST,
		planCredential: { id: PLAN_ID, token: PLAN_TOKEN, expiresAt: Date.now() + 5 * 60_000, hubUrl: "http://unreachable.invalid:1" },
		...overrides,
	};
}

type PlanResult = { planId: string; digest: string; destinationPath: string; destinationHome: string; preflight: Record<string, unknown> };

test("a hub-shaped transfer.plan reaches the worker's plan path and returns the destination path and home", async () => {
	const result = (await rpc.plan(hubPlanParams())) as PlanResult;

	expect(result.destinationPath).toBe(path.join(DEST_HOME, "work", "proj"));
	expect(result.destinationHome).toBe(DEST_HOME);
	expect(result.preflight).toMatchObject({ destinationHostId: DEST, destinationProject: result.destinationPath, projectMode: "create" });
	expect(result.planId).toMatch(/^[0-9a-f]{32}$/);
	expect(typeof result.digest).toBe("string");

	// The worker used the plan credential, at the extension's own hub URL, for hello and inspect only.
	expect(hubCalls.map((call) => call.request.op)).toEqual(["hello", "inspect"]);
	for (const call of hubCalls) {
		expect(call.path).toBe(`/api/transfers/${PLAN_ID}/worker/helper`);
		expect(call.authorization).toBe(`Bearer ${PLAN_TOKEN}`);
	}
	expect(hubCalls[1].request.projectPath).toBe(result.destinationPath);

	// The request file the extension wrote parses as the worker's plan request, and is gone afterwards.
	const written = requestFiles[0] as { planCredential: { hubUrl: string } };
	expect(() => parsePlanRequest(written)).not.toThrow();
	expect(written.planCredential.hubUrl).toBe(`http://127.0.0.1:${hub.port}/`);
	expect(await fs.readdir(path.join(journalDir, "plan-requests"))).toEqual([]);
});

test("a custom destinationPath is honoured and returned resolved against the destination home", async () => {
	const result = (await rpc.plan(hubPlanParams({ destinationPath: "~/custom/place/" }))) as PlanResult;
	expect(result.destinationPath).toBe(path.join(DEST_HOME, "custom", "place"));
	expect(hubCalls[1].request.projectPath).toBe(path.join(DEST_HOME, "custom", "place"));

	const absolute = (await rpc.plan(hubPlanParams({ destinationPath: "/srv/work/proj" }))) as PlanResult;
	expect(absolute.destinationPath).toBe("/srv/work/proj");
});

test("a plan request without a credential never reaches the hub", async () => {
	const error = await rpc.plan(hubPlanParams({ planCredential: undefined })).then(
		() => undefined,
		(caught) => caught as { code?: number },
	);
	expect(error?.code).toBeDefined();
	expect(hubCalls).toHaveLength(0);
	expect(requestFiles).toHaveLength(0);
});

test("the plan's id and digest then commit, and request.json parses as the worker's run request", async () => {
	const planned = (await rpc.plan(hubPlanParams({ destinationPath: "~/custom/place" }))) as PlanResult;
	const result = await rpc.commit({
		planId: planned.planId,
		planDigest: planned.digest,
		projectMode: "create",
		acceptIncomplete: false,
		destination: DEST,
		destinationPath: "~/custom/place",
		operation: OPERATION,
	});
	expect(result).toEqual({ operationId: "op-1" });
	expect(detached).toEqual([["/opt/omp-connected/bin/ompc-send", "run", "--operation", "op-1"]]);

	const file = path.join(journalDir, "op-1", "request.json");
	expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
	const parsed = parseRunRequest(JSON.parse(await fs.readFile(file, "utf8")));
	expect(parsed).toMatchObject({
		operationId: "op-1",
		token: OPERATION.token,
		renewalSecret: OPERATION.renewalSecret,
		planId: planned.planId,
		planDigest: planned.digest,
		projectMode: "create",
		acceptIncomplete: false,
		destination: DEST,
		hubUrl: `http://127.0.0.1:${hub.port}/`,
	});
	expect(parsed.session).toMatchObject({ sessionId: SESSION_ID, cwd: project, pid: process.pid, hostId: "user@source-host" });
});
