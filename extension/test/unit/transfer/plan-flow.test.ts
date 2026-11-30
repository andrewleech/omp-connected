// transfer.plan and transfer.commit as the hub sends them, through createTransferRpc with the real
// `ompc-send plan` code path (run in-process) against a fake hub relay that answers hello and inspect.

import type { Server } from "bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type RunResult,
	type TransferContext,
	type TransferRpc,
	type TransferSpawner,
	createTransferRpc,
} from "../../../src/transfer/rpc.js";
import { main, parsePlanRequest, parseRunRequest } from "../../../src/transfer/worker.js";
import { sessionDirFor, sessionFileName } from "../../../src/transfer/session-archive.js";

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
let srcEnv: NodeJS.ProcessEnv;
let sessionFile: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plan-flow-"));
	srcHome = path.join(root, "src-home");
	journalDir = path.join(root, "state", "omp-connected", "transfers");
	project = path.join(srcHome, "work", "proj");
	await fs.mkdir(project, { recursive: true });
	await fs.writeFile(path.join(project, "a.txt"), "alpha\n");
	// A stock-layout session: title record, header, an entry and one nested history.
	srcEnv = { ...process.env };
	for (const key of ["PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "OMP_BIN"]) delete srcEnv[key];
	srcEnv.HOME = srcHome;
	srcEnv.XDG_STATE_HOME = path.join(root, "state");
	const timestamp = "2026-03-04T05:06:07.890Z";
	const sessionDir = sessionDirFor(project, { env: srcEnv, home: srcHome });
	sessionFile = path.join(sessionDir, sessionFileName(timestamp, SESSION_ID));
	const jsonl = (records: unknown[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join("");
	await fs.mkdir(path.join(sessionDir, sessionFileName(timestamp, SESSION_ID).slice(0, -".jsonl".length)), { recursive: true });
	await fs.writeFile(
		sessionFile,
		jsonl([
			{ type: "title", title: "My title" },
			{ type: "session", version: 3, id: SESSION_ID, timestamp, cwd: project },
			{ type: "message", id: "m1", text: "hello" },
		]),
	);
	await fs.writeFile(
		path.join(sessionFile.slice(0, -".jsonl".length), "child.jsonl"),
		jsonl([{ type: "session", version: 3, id: "child-1", timestamp, cwd: project }]),
	);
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
						transferProtocol: 2,
					},
				});
			}
			if (op === "inspect") {
				const sessionDir = path.join(DEST_HOME, ".omp", "agent", "sessions", "-dest");
				const fileName = String(body.request.fileName);
				return Response.json({
					reply: {
						ok: true,
						resolvedProject: body.request.projectPath,
						projectExists: false,
						sessionDir,
						landing: {
							journal: path.join(sessionDir, fileName),
							artifacts: path.join(sessionDir, fileName.slice(0, -".jsonl".length)),
							blobs: path.join(DEST_HOME, ".omp", "agent", "blobs"),
						},
						existing: [],
						freeBytes: 10 ** 12,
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
			getSessionFile: () => sessionFile,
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
					env: srcEnv,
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
	expect(result.preflight).toMatchObject({ destinationHostId: DEST, destinationProject: result.destinationPath, projectExists: false });
	expect(result.planId).toMatch(/^[0-9a-f]{32}$/);
	expect(typeof result.digest).toBe("string");
	// The session is read from its stock-layout files; the owner (this process) is live, so the archive is only estimated.
	expect(result.preflight).toMatchObject({ live: true, archiveEstimated: true, children: 1, blockers: [] });
	const warnings = (result.preflight.warnings as string[]).join(" ");
	expect(warnings).toContain("The original stays where it is.");
	expect(result.preflight.notes).toEqual(["The project folder does not exist there yet. It will be created empty."]);
	const fileName = path.basename(sessionFile);
	expect(result.preflight.files).toMatchObject([
		{ kind: "journal", name: fileName, count: 1 },
		{ kind: "artifacts", name: `${fileName.slice(0, -".jsonl".length)}/`, count: 1 },
	]);
	expect((result.preflight.landing as { journal: string }).journal).toBe(path.join(DEST_HOME, ".omp", "agent", "sessions", "-dest", fileName));
	expect(result.preflight.existing).toEqual([]);

	// The worker used the plan credential, at the extension's own hub URL, for hello and inspect only.
	expect(hubCalls.map((call) => call.request.op)).toEqual(["hello", "inspect"]);
	for (const call of hubCalls) {
		expect(call.path).toBe(`/api/transfers/${PLAN_ID}/worker/helper`);
		expect(call.authorization).toBe(`Bearer ${PLAN_TOKEN}`);
	}
	expect(hubCalls[1].request).toMatchObject({ projectPath: result.destinationPath, sessionId: SESSION_ID, fileName });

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
		acceptIncomplete: false,
		destination: DEST,
		hubUrl: `http://127.0.0.1:${hub.port}/`,
	});
	expect(parsed.session).toMatchObject({ sessionId: SESSION_ID, cwd: project, pid: process.pid, hostId: "user@source-host" });
});
