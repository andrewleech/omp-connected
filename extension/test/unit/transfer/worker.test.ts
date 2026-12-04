import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, type Dirent, existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { createHubClient, createNoopHubClient } from "../../../src/transfer/hub-client.js";
import { runHelper } from "../../../src/transfer/helper.js";
import { OperationJournal, type OperationRecord, type TransferState } from "../../../src/transfer/journal.js";
import { createRelay } from "../../../src/transfer/relay.js";
import {
	blobsDir,
	findSessionCopies,
	type Layout,
	locateSession,
	sessionDirFor,
	sessionFileName,
	sessionsRoot,
} from "../../../src/transfer/session-archive.js";
import {
	DEFAULT_TIMING,
	main,
	parsePlanRequest,
	RECOVER_ACTIONS,
	status,
	type PlanResult,
	plan,
	recover,
	run,
	type SessionFacts,
	type WorkerContext,
	type WorkerTiming,
} from "../../../src/transfer/worker.js";

const OMPC_LAUNCHER = resolve(import.meta.dir, "../../../bin/ompc");
const BUN = process.execPath;
const SESSION_ID = "11111111-aaaa-bbbb-cccc-222222222222";
const SESSION_TIMESTAMP = "2026-03-04T05:06:07.890Z";
const BLOB_BYTES = Buffer.from("fake image bytes");
const BLOB_HASH = createHash("sha256").update(BLOB_BYTES).digest("hex");
const ABSENT_BLOB_HASH = createHash("sha256").update("absent image bytes").digest("hex");
const FORWARD: TransferState[] = [
	"prepared",
	"source-stopping",
	"source-stopped",
	"staged",
	"publishing",
	"published",
	"destination-starting",
	"completed",
];

const FAST: Partial<WorkerTiming> = {
	pollMs: 20,
	commandPollMs: 40,
	arrivalPollMs: 40,
	arrivalTimeoutMs: 6000,
	stopAckTimeoutMs: 4000,
	pidExitTimeoutMs: 4000,
	helperBackoffMs: 10,
	putBackoffMs: 10,
	recoveryPollMs: 40,
	recoveryWaitMs: 8000,
	helperTimeoutMs: 40_000,
};

// ---------------------------------------------------------------------------
// Fake executables. The helper only runs `omp --version`, to report the destination runtime.
const FAKE_OMP = `#!${BUN}
if (process.argv[2] === "--version") {
	console.log("fake-omp 1.0.0");
	process.exit(0);
}
process.exit(2);
`;

const FAKE_OMPC = `#!${BUN}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, join } from "node:path";
const home = process.env.HOME;
const args = process.argv.slice(2);
const faults = process.env.FAKE_FAULTS && existsSync(process.env.FAKE_FAULTS) ? JSON.parse(readFileSync(process.env.FAKE_FAULTS, "utf8")) : {};
appendFileSync(join(home, "ompc-calls.jsonl"), JSON.stringify({ args, cwd: process.cwd(), op: process.env.OMPC_TRANSFER_OPERATION }) + "\\n");
if (faults.ompcFail) { console.error("simulated ompc failure"); process.exit(3); }
if (faults.ompcNoArrival) process.exit(0);
const file = args[args.indexOf("--resume") + 1];
const name = args[args.indexOf("--new") + 1];
const header = readFileSync(file, "utf8").split("\\n").slice(0, 2).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).find((record) => record.type === "session");
if (!header) { console.error("no session header in " + file); process.exit(4); }
const id = header.id;
const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
child.unref();
const dir = join(home, ".local", "state", "omp-connected", "transfers", process.env.OMPC_TRANSFER_OPERATION);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "arrival.json"), JSON.stringify({ nonce: process.env.OMPC_TRANSFER_NONCE, sessionId: id, cwd: process.cwd(), pid: child.pid, hostId: "user@worker-host", label: basename(process.cwd()) + "." + name }));
appendFileSync(join(home, "spawned.pids"), child.pid + "\\n");
process.exit(0);
`;

// ---------------------------------------------------------------------------
// Fake hub. It implements the worker routes the way the real hub will: helper requests go to the real
// helper (in this process, under an isolated destination HOME) and chunks are written into the
// operation's stage directory the way `transfer.put` does.

interface FakeCommand {
	seq: number;
	type: "cancel" | "recover";
	payload: Record<string, unknown>;
	acked: boolean;
}

interface HubEvent {
	state: TransferState;
	detail?: string;
	error?: { code: string; message: string };
	progress?: Record<string, unknown>;
}

interface FakeHub {
	url: string;
	port: number;
	token: string;
	renewalSecret: string;
	events: HubEvent[];
	commands: FakeCommand[];
	commandQueries: string[];
	finished: boolean;
	renewals: number;
	renewalRevoked: boolean;
	onEvent?: (event: HubEvent) => void;
	/** Handles `/worker/helper` and `/worker/put`; absent for a hub used only for events and commands. */
	relay?: (route: "helper" | "put", request: Request, url: URL) => Promise<Response>;
	addCommand(type: "cancel" | "recover", payload?: Record<string, unknown>): void;
	rotateToken(): void;
	stop(): void;
}

const hubs: FakeHub[] = [];
/** The hub of the environment `setup()` built for the running test. */
let envHub: FakeHub | undefined;

/** Inside a test that called `setup()`, the hub is that environment's relay; hub-client unit tests get their own. */
function startHub(port?: number): FakeHub {
	if (port === undefined && envHub) return envHub;
	return createHub(port ?? 0);
}

function createHub(port = 0): FakeHub {
	const hub: FakeHub = {
		url: "",
		port: 0,
		token: "token-1",
		renewalSecret: "renewal-secret",
		events: [],
		commands: [],
		commandQueries: [],
		finished: false,
		renewals: 0,
		renewalRevoked: false,
		addCommand(type, payload = {}) {
			hub.commands.push({ seq: hub.commands.length + 1, type, payload, acked: false });
		},
		rotateToken() {
			hub.token = `rotated-${Math.random().toString(36).slice(2)}`;
		},
		stop: () => undefined,
	};
	const json = (status: number, body: unknown): Response => Response.json(body, { status });
	const server = Bun.serve({
		port,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			const match = /^\/api\/transfers\/[^/]+\/worker\/(.+)$/.exec(url.pathname);
			if (!match) return json(404, { error: "not found" });
			const rest = match[1] as string;
			const auth = request.headers.get("authorization") ?? "";
			if (rest === "renew") {
				if (hub.renewalRevoked || auth !== `Bearer ${hub.renewalSecret}`) return json(401, { error: "renewal", code: "renewal-invalid" });
				hub.renewals++;
				hub.token = `renewed-${hub.renewals}`;
				return json(200, { token: hub.token, expiresAt: Date.now() + 600_000 });
			}
			if (auth !== `Bearer ${hub.token}`) return json(401, { error: "token expired", code: "token-expired" });
			if (rest === "helper" || rest === "put") return hub.relay ? hub.relay(rest, request, url) : json(404, { error: "no relay" });
			if (rest === "events") {
				const event = (await request.json()) as HubEvent;
				hub.events.push(event);
				hub.onEvent?.(event);
				return json(200, { ok: true, applied: true });
			}
			if (rest === "commands") {
				hub.commandQueries.push(url.search);
				const after = Number(url.searchParams.get("after") ?? "0");
				return json(200, {
					commands: hub.commands
						.filter((command) => command.seq > after && !command.acked)
						.map(({ seq, type, payload }) => ({ seq, type, payload })),
				});
			}
			const ack = /^commands\/(\d+)\/ack$/.exec(rest);
			if (ack) {
				const command = hub.commands.find((candidate) => candidate.seq === Number(ack[1]));
				if (command) command.acked = true;
				return json(200, { ok: true });
			}
			if (rest === "finish") {
				hub.finished = true;
				hub.renewalRevoked = true;
				return json(200, { ok: true });
			}
			return json(404, { error: "not found" });
		},
	});
	hub.port = server.port as number;
	hub.url = `http://127.0.0.1:${hub.port}`;
	hub.stop = () => void server.stop(true);
	hubs.push(hub);
	return hub;
}

interface RelayBackend {
	dstHome: string;
	dstJournalDir: string;
	relayLog: string;
	faultsFile: string;
	/** Environment the destination helper runs with. */
	destEnv: NodeJS.ProcessEnv;
}

function readFaults(file: string): Record<string, any> {
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

/** True for the first `times` calls with this key; counters reset whenever `setFaults` runs. */
function takeFault(file: string, key: string, times: number | undefined): boolean {
	if (!times) return false;
	const counterFile = `${file}.counters`;
	const counters: Record<string, number> = existsSync(counterFile) ? JSON.parse(readFileSync(counterFile, "utf8")) : {};
	if ((counters[key] ?? 0) >= times) return false;
	counters[key] = (counters[key] ?? 0) + 1;
	writeFileSync(counterFile, JSON.stringify(counters));
	return true;
}

const offline = (): Response => Response.json({ error: "no live agent on the destination host", code: "destination-offline" }, { status: 503 });

function relayHandler(backend: RelayBackend): NonNullable<FakeHub["relay"]> {
	const { destEnv } = backend;
	const log = (entry: unknown): void => appendFileSync(backend.relayLog, `${JSON.stringify(entry)}\n`);
	const destJournal = new OperationJournal(backend.dstJournalDir);

	async function helper(request: Request): Promise<Response> {
		const faults = readFaults(backend.faultsFile);
		const { request: helperRequest } = (await request.json()) as { request: { op: string; [key: string]: unknown } };
		const { plan: _plan, ...loggable } = helperRequest;
		log({ helper: helperRequest.op, request: loggable });
		if (faults.sshDown) return offline();
		if (faults.sshDrop?.op === helperRequest.op && takeFault(backend.faultsFile, "sshDrop", faults.sshDrop.times)) return offline();
		if (faults.busy?.op === helperRequest.op && takeFault(backend.faultsFile, "busy", faults.busy.times)) {
			return Response.json({ reply: { ok: false, code: "op-busy", message: "the operation is busy" } });
		}
		if (faults.override?.[helperRequest.op] !== undefined) return Response.json({ reply: faults.override[helperRequest.op] });
		const reply = await runHelper(helperRequest, {
			env: destEnv,
			home: backend.dstHome,
			hostname: () => "worker-host",
			user: () => "user",
			log: () => {},
		});
		return Response.json({ reply });
	}

	/** Writes one chunk into `<journalDir>/<op>/stage/<stagePath>` like `transfer.put`: temp file, rename on the final chunk. */
	async function put(request: Request, url: URL): Promise<Response> {
		const faults = readFaults(backend.faultsFile);
		const operationId = /\/transfers\/([^/]+)\/worker\/put$/.exec(url.pathname)?.[1] ?? "";
		const stagePath = url.searchParams.get("stagePath") ?? "";
		const offset = Number(url.searchParams.get("offset"));
		const final = url.searchParams.get("final") === "1";
		const sha256 = url.searchParams.get("sha256") ?? undefined;
		const bytes = new Uint8Array(await request.arrayBuffer());
		log({ put: { stagePath, offset, final, bytes: bytes.length } });
		if (faults.sshDown) return offline();
		if (takeFault(backend.faultsFile, "putDrop", faults.putDrop)) return offline();
		if (faults.putDelayMs) {
			await Bun.sleep(faults.putDelayMs);
			// The worker gave up on this request; do not write after it.
			if (request.signal.aborted) return new Response(null, { status: 499 });
		}
		// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
		if (!/^archive\/[^/]/.test(stagePath) || stagePath.split("/").includes("..") || /[\x00-\x1f]/.test(stagePath)) {
			return Response.json({ error: "bad stage path", code: "invalid-path" }, { status: 400 });
		}
		const record = await destJournal.load(operationId);
		if (!record) return Response.json({ error: "unknown operation", code: "operation-not-found" }, { status: 404 });
		if (record.state !== "prepared" && record.state !== "staged") return Response.json({ error: `operation is ${record.state}`, code: "bad-state" }, { status: 409 });
		const file = join(backend.dstJournalDir, operationId, "stage", stagePath);
		const temp = `${file}.part`;
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		const handle = await open(temp, offset === 0 ? "w" : "r+");
		try {
			await handle.write(bytes, 0, bytes.length, offset);
		} finally {
			await handle.close();
		}
		if (final) {
			if (sha256 !== undefined && createHash("sha256").update(await readFile(temp)).digest("hex") !== sha256) {
				return Response.json({ error: "sha256 mismatch", code: "sha-mismatch" }, { status: 422 });
			}
			await rename(temp, file);
		}
		return Response.json({ ok: true, size: (await stat(final ? file : temp)).size });
	}

	return (route, request, url) => (route === "helper" ? helper(request) : put(request, url));
}

// ---------------------------------------------------------------------------
// Test environment

interface SourceSnapshot {
	/** The session journal, byte for byte. */
	journal: string;
	/** Relative path to base64 content for the artifacts directory beside the journal. */
	artifacts: Record<string, string>;
	/** Relative path to base64 content for the blobs directory. */
	blobs: Record<string, string>;
}

interface Env {
	root: string;
	srcHome: string;
	dstHome: string;
	journalDir: string;
	dstJournalDir: string;
	relayLog: string;
	hub: FakeHub;
	faultsFile: string;
	sessionFile: string;
	project: string;
	destProject: string;
	title: string;
	env: NodeJS.ProcessEnv;
	srcLayout: Layout;
	destLayout: Layout;
	/** The source session files as `setup()` wrote them. */
	sourceSnapshot: SourceSnapshot;
	ctx(extra?: WorkerContext): WorkerContext;
}

const roots: string[] = [];
const processes: Subprocess[] = [];
let opCounter = 0;

async function script(file: string, body: string): Promise<void> {
	await mkdir(join(file, ".."), { recursive: true });
	await writeFile(file, body);
	await chmod(file, 0o755);
}

/** Variables that move OMP's data directories or the binaries the tests stub; the real user's values must not leak in. */
const LOCATION_KEYS = ["PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "OMP_BIN"];

function hostEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of LOCATION_KEYS) delete env[key];
	return { ...env, HOME: home, ...extra };
}

/** Relative path to base64 content for every file below `dir`; empty when the directory does not exist. */
async function readTree(dir: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	const walk = async (current: string, prefix: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory()) await walk(join(current, entry.name), rel);
			else files[rel] = (await readFile(join(current, entry.name))).toString("base64");
		}
	};
	await walk(dir, "");
	return files;
}

const artifactsDirOf = (sessionFile: string): string => sessionFile.slice(0, -".jsonl".length);

async function snapshotSource(env: Pick<Env, "sessionFile" | "srcLayout">): Promise<SourceSnapshot> {
	return {
		journal: readFileSync(env.sessionFile, "utf8"),
		artifacts: await readTree(artifactsDirOf(env.sessionFile)),
		blobs: await readTree(blobsDir(env.srcLayout)),
	};
}

interface SetupOptions {
	projectName?: string;
	title?: string;
	/** `present`: the journal references a blob that exists; `missing`: referenced but absent; `none`: no reference. */
	blob?: "present" | "missing" | "none";
	/** Recorded as the header's `parentSession`. */
	parentSession?: string;
	/** `missing` leaves the destination project folder uncreated. */
	destProject?: "exists" | "missing";
}

async function setup(options: SetupOptions = {}): Promise<Env> {
	const root = await mkdtemp(join(tmpdir(), "ompc-send-"));
	roots.push(root);
	const srcHome = join(root, "src-home");
	const dstHome = join(root, "dst-home");
	const projectName = options.projectName ?? "proj";
	const project = join(srcHome, "work", projectName);
	const title = options.title ?? "My chat";
	const relayLog = join(root, "relay-log.jsonl");
	const faultsFile = join(root, "faults.json");
	const env = hostEnv(srcHome);
	const destEnv = hostEnv(dstHome, {
		PATH: `${join(dstHome, "bin")}:${process.env.PATH}`,
		OMP_BIN: join(dstHome, "bin", "omp"),
		FAKE_FAULTS: faultsFile,
	});
	const srcLayout: Layout = { env, home: srcHome };
	const destLayout: Layout = { env: destEnv, home: dstHome };

	await script(join(dstHome, "bin", "omp"), FAKE_OMP);
	await script(join(dstHome, "bin", "ompc"), FAKE_OMPC);
	await writeFile(faultsFile, "{}");
	await writeFile(relayLog, "");

	await mkdir(project, { recursive: true });
	if (options.destProject !== "missing") await mkdir(join(dstHome, "work", projectName), { recursive: true });

	// The source session as stock OMP files it: a title record, the header, entries, nested histories and an image blob.
	const blob = options.blob ?? "present";
	const sessionDir = sessionDirFor(project, srcLayout);
	const sessionFile = join(sessionDir, sessionFileName(SESSION_TIMESTAMP, SESSION_ID));
	const jsonl = (records: unknown[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join("");
	await mkdir(sessionDir, { recursive: true });
	await writeFile(
		sessionFile,
		jsonl([
			{ type: "title", title },
			{
				type: "session",
				version: 3,
				id: SESSION_ID,
				timestamp: SESSION_TIMESTAMP,
				cwd: project,
				...(options.parentSession !== undefined && { parentSession: options.parentSession }),
			},
			{ type: "message", id: "m1", text: "hello" },
			{ type: "message", id: "m2", text: blob === "none" ? "no image" : `screenshot blob:sha256:${blob === "missing" ? ABSENT_BLOB_HASH : BLOB_HASH}` },
		]),
	);
	const artifacts = artifactsDirOf(sessionFile);
	const child = (id: string): string =>
		jsonl([
			{ type: "session", version: 3, id, timestamp: SESSION_TIMESTAMP, cwd: project },
			{ type: "message", id: "c1", text: `work of ${id}` },
		]);
	await mkdir(join(artifacts, "nested"), { recursive: true });
	await writeFile(join(artifacts, "sub-a.jsonl"), child("child-a"));
	await writeFile(join(artifacts, "nested", "sub-b.jsonl"), child("child-b"));
	await writeFile(join(artifacts, "notes.txt"), "scratch notes\n");
	if (blob === "present") {
		await mkdir(blobsDir(srcLayout), { recursive: true });
		await writeFile(join(blobsDir(srcLayout), BLOB_HASH), BLOB_BYTES);
	}

	const dstJournalDir = join(dstHome, ".local", "state", "omp-connected", "transfers");
	const hub = createHub();
	envHub = hub;
	hub.relay = relayHandler({ dstHome, dstJournalDir, relayLog, faultsFile, destEnv });

	return {
		root,
		srcHome,
		dstHome,
		journalDir: join(srcHome, ".local", "state", "omp-connected", "transfers"),
		dstJournalDir,
		relayLog,
		faultsFile,
		sessionFile,
		project,
		destProject: join(dstHome, "work", projectName),
		title,
		hub,
		env,
		srcLayout,
		destLayout,
		sourceSnapshot: await snapshotSource({ sessionFile, srcLayout }),
		ctx: (extra = {}) => ({ env, home: srcHome, timing: FAST, awaitRecovery: false, ...extra }),
	};
}

afterEach(async () => {
	envHub = undefined;
	for (const server of relayServers.splice(0)) server.stop(true);
	for (const hub of hubs.splice(0)) hub.stop();
	for (const proc of processes.splice(0)) {
		try {
			proc.kill();
		} catch {
			// already gone
		}
	}
	for (const root of roots.splice(0)) {
		const pids = join(root, "dst-home", "spawned.pids");
		if (existsSync(pids)) {
			for (const pid of readFileSync(pids, "utf8").split("\n").filter(Boolean)) {
				try {
					process.kill(Number(pid));
				} catch {
					// already gone
				}
			}
		}
		await rm(root, { recursive: true, force: true });
	}
});

async function setFaults(env: Env, faults: Record<string, unknown>): Promise<void> {
	await rm(`${env.faultsFile}.counters`, { force: true });
	await writeFile(env.faultsFile, JSON.stringify(faults));
}

function facts(env: Env, pid?: number): SessionFacts {
	return {
		sessionId: SESSION_ID,
		sessionFile: env.sessionFile,
		cwd: env.project,
		title: env.title,
		launcherName: "proj.chat",
		...(pid !== undefined && { pid }),
		hostId: "user@worker-host",
		instanceId: "instance-1",
	};
}

interface CommitOptions {
	hub?: FakeHub;
	acceptIncomplete?: boolean;
	pid?: number;
	digest?: string;
}

async function commit(env: Env, planned: PlanResult, options: CommitOptions = {}): Promise<string> {
	const operationId = `op-${process.pid}-${++opCounter}`;
	const hub = options.hub ?? env.hub;
	const dir = join(env.journalDir, operationId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(dir, "request.json"),
		JSON.stringify({
			operationId,
			hubUrl: hub.url,
			token: hub.token,
			renewalSecret: hub.renewalSecret,
			planId: planned.planId,
			planDigest: options.digest ?? planned.digest,
			acceptIncomplete: options.acceptIncomplete ?? false,
			destination: "user@worker-host",
			session: facts(env, options.pid),
		}),
	);
	return operationId;
}

/** The short-lived plan credential the hub would issue. */
function relayCredential(env: Env): { hubUrl: string; id: string; token: string } {
	return { hubUrl: env.hub.url, id: "plan-relay", token: env.hub.token };
}

async function planFor(
	env: Env,
	extra: { pid?: number; destinationPath?: string } = {},
): Promise<PlanResult> {
	return plan(
		{
			destination: "user@worker-host",
			...(extra.destinationPath !== undefined && { destinationPath: extra.destinationPath }),
			planCredential: relayCredential(env),
			session: facts(env, extra.pid),
		},
		env.ctx(),
	);
}

function relayLogEntries(env: Env): Record<string, any>[] {
	return readFileSync(env.relayLog, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

const helperOps = (env: Env): string[] => relayLogEntries(env).flatMap((entry) => (entry.helper ? [entry.helper as string] : []));
/** Every `transfer.put` chunk the destination received, in order. */
const putCalls = (env: Env): Record<string, any>[] => relayLogEntries(env).filter((entry) => entry.put);

async function sourceRecord(env: Env, operationId: string): Promise<OperationRecord> {
	const record = await new OperationJournal(env.journalDir).load(operationId);
	if (!record) throw new Error("no source record");
	return record;
}

const states = (record: OperationRecord): TransferState[] => record.history.map((entry) => entry.state);
const dedupe = <T>(values: T[]): T[] => values.filter((value, index) => index === 0 || value !== values[index - 1]);

/** The journal the destination should hold: the source journal with the header `cwd` set to the destination project. */
function expectedDestinationJournal(env: Env): string {
	const lines = env.sourceSnapshot.journal.split("\n");
	const index = lines.findIndex((line) => line !== "" && (JSON.parse(line) as { type?: string }).type === "session");
	lines[index] = JSON.stringify({ ...JSON.parse(lines[index] as string), cwd: env.destProject });
	return lines.join("\n");
}

/** The destination's copy of the session, found the way the helper finds it. */
async function destinationSession(env: Env): Promise<string> {
	const file = await locateSession(SESSION_ID, env.destProject, env.destLayout);
	if (!file) throw new Error("the destination holds no copy of the session");
	return file;
}

/** The session landed in the destination project's session directory with its artifacts and blob; returns the journal path. */
async function expectSessionArrived(env: Env): Promise<string> {
	const file = await destinationSession(env);
	expect(dirname(file)).toBe(sessionDirFor(env.destProject, env.destLayout));
	expect(basename(file)).toBe(sessionFileName(SESSION_TIMESTAMP, SESSION_ID));
	expect(readFileSync(file, "utf8")).toBe(expectedDestinationJournal(env));
	expect(await readTree(artifactsDirOf(file))).toEqual(env.sourceSnapshot.artifacts);
	expect(await readTree(blobsDir(env.destLayout))).toEqual(env.sourceSnapshot.blobs);
	return file;
}

/** The session landed and the destination project matches the source. */
async function expectArrived(env: Env): Promise<string> {
	expect(await readTree(env.destProject)).toEqual(await readTree(env.project));
	return expectSessionArrived(env);
}

/** A transfer never writes to the source session files. */
async function expectSourceUntouched(env: Env): Promise<void> {
	expect(await snapshotSource(env)).toEqual(env.sourceSnapshot);
}

async function expectNoDestinationCopy(env: Env): Promise<void> {
	expect(await findSessionCopies(SESSION_ID, env.destLayout)).toEqual([]);
}

const PRIOR_TIMESTAMP = "2025-01-01T00:00:00.000Z";

/** Puts a journal of this session under another project's session directory on the destination. */
async function plantDestinationCopy(env: Env): Promise<{ file: string; text: string }> {
	const file = join(sessionsRoot(env.destLayout), "--elsewhere--", sessionFileName(PRIOR_TIMESTAMP, SESSION_ID));
	const text = `${JSON.stringify({ type: "session", id: SESSION_ID, timestamp: PRIOR_TIMESTAMP, cwd: "/elsewhere" })}\n`;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, text);
	return { file, text };
}

/** Plays the extension: answers the stop request, then (on ack) ends the owner process like `ctx.shutdown()`. */
async function fakeExtension(env: Env, operationId: string, owner: Subprocess, reply: { ok: true } | { ok: false; reasons: string[] }): Promise<void> {
	const dir = join(env.journalDir, operationId);
	for (let i = 0; i < 600 && !existsSync(join(dir, "stop-request.json")); i++) await Bun.sleep(20);
	if (!existsSync(join(dir, "stop-request.json"))) throw new Error("no stop request appeared");
	await writeFile(join(dir, "stop-ack.json"), JSON.stringify(reply));
	if (reply.ok) {
		await Bun.sleep(40);
		owner.kill();
		await owner.exited;
	}
}

async function startOwner(): Promise<Subprocess> {
	const owner = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
	processes.push(owner);
	return owner;
}

// ---------------------------------------------------------------------------
// relay: chunked uploads and helper calls against a recording server

interface PutRecord {
	stagePath: string;
	offset: number;
	final: boolean;
	sha256?: string;
	mode?: number;
	bytes: number;
}

const relayServers: { stop(force?: boolean): unknown }[] = [];

function startRelayServer(
	behaviour: { put?: (record: PutRecord, count: number) => Response | undefined; helper?: (body: unknown) => Response } = {},
	token = "relay-token",
) {
	const puts: PutRecord[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			if (request.headers.get("authorization") !== "Bearer relay-token") return Response.json({ error: "rejected", code: "token-invalid" }, { status: 401 });
			if (url.pathname.endsWith("/worker/put")) {
				const body = new Uint8Array(await request.arrayBuffer());
				const record: PutRecord = {
					stagePath: url.searchParams.get("stagePath") ?? "",
					offset: Number(url.searchParams.get("offset")),
					final: url.searchParams.get("final") === "1",
					...(url.searchParams.get("sha256") !== null && { sha256: url.searchParams.get("sha256") as string }),
					bytes: body.length,
					...(url.searchParams.get("mode") !== null && { mode: Number(url.searchParams.get("mode")) }),
				};
				puts.push(record);
				return behaviour.put?.(record, puts.length) ?? Response.json({ ok: true, size: record.offset + record.bytes });
			}
			if (url.pathname.endsWith("/worker/helper")) {
				return behaviour.helper ? behaviour.helper(await request.json()) : Response.json({ reply: { ok: true } });
			}
			return Response.json({ error: "not found" }, { status: 404 });
		},
	});
	relayServers.push(server);
	const client = createHubClient({ hubUrl: `http://127.0.0.1:${server.port}`, operationId: "op-relay", token, retries: 0, backoffMs: 1 });
	return { puts, relay: createRelay(client, { sleep: async () => undefined }) };
}

async function tempFile(bytes: Uint8Array): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ompc-relay-"));
	roots.push(dir);
	const file = join(dir, "payload");
	await writeFile(file, bytes);
	return file;
}

const sha256Of = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

describe("relay", () => {
	const payload = Uint8Array.from({ length: 600 * 1024 }, (_, index) => (index * 31 + 7) % 251);

	test("a file is sent in 256 KiB chunks with the sha256 on the final chunk only", async () => {
		const { puts, relay } = startRelayServer();
		const file = await tempFile(payload);
		const result = await relay.putFile({ file, stagePath: "archive/session.tar" });
		expect(result).toMatchObject({ bytes: payload.length, sha256: sha256Of(payload), attempts: 1 });
		expect(puts.map((put) => [put.offset, put.bytes, put.final])).toEqual([
			[0, 262144, false],
			[262144, 262144, false],
			[524288, 90112, true],
		]);
		expect(puts.every((put) => put.stagePath === "archive/session.tar")).toBe(true);
		expect(puts.filter((put) => put.sha256 !== undefined)).toEqual([puts[2] as PutRecord]);
		expect(puts[2]?.sha256).toBe(sha256Of(payload));
	});

	test("an empty file is one final empty chunk", async () => {
		const { puts, relay } = startRelayServer();
		await relay.putFile({ file: await tempFile(new Uint8Array()), stagePath: "archive/empty" });
		expect(puts).toEqual([{ stagePath: "archive/empty", offset: 0, final: true, sha256: sha256Of(new Uint8Array()), bytes: 0 }]);
	});

	test("the file mode is sent as masked permission bits on every chunk", async () => {
		const { puts, relay } = startRelayServer();
		await relay.putFile({ file: await tempFile(payload), stagePath: "archive/run.sh", mode: 0o100755 });
		expect(puts.map((put) => put.mode)).toEqual([493, 493, 493]);
		const plain = startRelayServer();
		await plain.relay.putFile({ file: await tempFile(new Uint8Array([1])), stagePath: "archive/session.tar" });
		expect(plain.puts[0]?.mode).toBeUndefined();
	});

	test("a retry restarts the file at offset 0", async () => {
		const { puts, relay } = startRelayServer({
			put: (_record, count) => (count === 2 ? Response.json({ error: "gone", code: "destination-offline" }, { status: 503 }) : undefined),
		});
		const result = await relay.putFile({ file: await tempFile(payload), stagePath: "archive/session.tar", retries: 2 });
		expect(result.attempts).toBe(2);
		expect(puts.map((put) => put.offset)).toEqual([0, 262144, 0, 262144, 524288]);
	});

	test("retries run out with a retryable offline error", async () => {
		const { puts, relay } = startRelayServer({ put: () => Response.json({ error: "gone" }, { status: 503 }) });
		await expect(relay.putFile({ file: await tempFile(payload), stagePath: "x", retries: 1 })).rejects.toMatchObject({ code: "offline", retryable: true });
		expect(puts).toHaveLength(2);
	});

	test("a refusal is not retried and keeps the remote code", async () => {
		const { puts, relay } = startRelayServer({ put: () => Response.json({ error: "wrong state", code: "bad-state" }, { status: 409 }) });
		await expect(relay.putFile({ file: await tempFile(payload), stagePath: "x", retries: 3 })).rejects.toMatchObject({ code: "rejected", retryable: false, remoteCode: "bad-state" });
		expect(puts).toHaveLength(1);
	});

	test("a file that no longer matches its planned hash is never finalised", async () => {
		const { puts, relay } = startRelayServer();
		const small = new TextEncoder().encode("changed content");
		await expect(relay.putFile({ file: await tempFile(small), stagePath: "archive/a.txt", expectedSha256: "0".repeat(64) })).rejects.toMatchObject({ code: "changed" });
		expect(puts.some((put) => put.final)).toBe(false);
	});

	test("an aborted upload stops", async () => {
		const { puts, relay } = startRelayServer();
		const controller = new AbortController();
		controller.abort();
		await expect(relay.putFile({ file: await tempFile(payload), stagePath: "x", signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
		expect(puts).toHaveLength(0);
	});

	test("rejected credentials are not retried", async () => {
		const { puts, relay } = startRelayServer({}, "someone-elses-token");
		await expect(relay.putFile({ file: await tempFile(payload), stagePath: "x" })).rejects.toMatchObject({ code: "unauthorised", retryable: false });
		expect(puts).toHaveLength(0);
	});

	test("helper calls carry the protocol version and return the helper's reply, including failures", async () => {
		const seen: unknown[] = [];
		const { relay } = startRelayServer({
			helper: (body) => {
				seen.push(body);
				const op = (body as { request: { op: string } }).request.op;
				return Response.json({ reply: op === "fail" ? { ok: false, code: "nope", message: "refused" } : { ok: true, value: 1 } });
			},
		});
		expect(await relay.callHelper({ op: "hello" })).toEqual({ ok: true, value: 1 });
		expect(await relay.callHelper({ op: "fail" })).toEqual({ ok: false, code: "nope", message: "refused" });
		expect(seen[0]).toEqual({ request: { op: "hello", protocol: 3 } });
	});

	test("helper calls map hub failures and malformed answers", async () => {
		let answer: () => Response = () => Response.json({ error: "no agent", code: "destination-offline" }, { status: 503 });
		const { relay } = startRelayServer({ helper: () => answer() });
		await expect(relay.callHelper({ op: "hello" })).rejects.toMatchObject({ code: "offline", retryable: true });
		answer = () => Response.json({ error: "slow" }, { status: 504 });
		await expect(relay.callHelper({ op: "hello" })).rejects.toMatchObject({ code: "timeout", retryable: true });
		answer = () => Response.json({ error: "wrong host", code: "destination-mismatch" }, { status: 403 });
		await expect(relay.callHelper({ op: "hello" })).rejects.toMatchObject({ code: "rejected", retryable: false, remoteCode: "destination-mismatch" });
		answer = () => Response.json({ nothing: true });
		await expect(relay.callHelper({ op: "hello" })).rejects.toMatchObject({ code: "bad-reply" });
		answer = () => Response.json({ reply: { ok: "maybe" } });
		await expect(relay.callHelper({ op: "hello" })).rejects.toMatchObject({ code: "bad-reply" });
	});
});

// ---------------------------------------------------------------------------
// hub client

describe("hub client", () => {
	const quick = { backoffMs: 1, breakerMs: 20, retries: 1, requestTimeoutMs: 1000 };

	test("renews an expired token with the renewal secret and retries the call", async () => {
		const hub = startHub();
		const client = createHubClient({ hubUrl: hub.url, operationId: "op-1", token: hub.token, renewalSecret: hub.renewalSecret, ...quick });
		await client.event({ state: "prepared" });
		hub.rotateToken();
		await client.event({ state: "source-stopping", detail: "after expiry" });
		expect(hub.renewals).toBe(1);
		expect(hub.events.map((event) => event.state)).toEqual(["prepared", "source-stopping"]);
		await client.event({ state: "source-stopped" });
		expect(hub.renewals).toBe(1);
		expect(client.queued).toBe(0);
	});

	test("a hub outage queues events in memory and flushes them in order when it returns", async () => {
		const first = startHub();
		const { port } = first;
		const client = createHubClient({ hubUrl: first.url, operationId: "op-2", token: first.token, renewalSecret: first.renewalSecret, ...quick });
		first.stop();
		await client.event({ state: "prepared" });
		await client.event({ state: "source-stopping" });
		expect(client.queued).toBe(2);
		expect(await client.commands()).toEqual([]);
		const second = startHub(port);
		await Bun.sleep(40);
		await client.event({ state: "source-stopped" });
		expect(second.events.map((event) => event.state)).toEqual(["prepared", "source-stopping", "source-stopped"]);
		expect(client.queued).toBe(0);
	});

	test("a revoked renewal secret never throws; events stay queued", async () => {
		const hub = startHub();
		hub.renewalRevoked = true;
		const client = createHubClient({ hubUrl: hub.url, operationId: "op-3", token: "stale", renewalSecret: hub.renewalSecret, ...quick });
		await client.event({ state: "prepared" });
		expect(client.queued).toBe(1);
		expect(await client.commands()).toEqual([]);
		await client.finish();
	});

	test("commands use the acknowledged cursor and are acknowledged by sequence", async () => {
		const hub = startHub();
		hub.addCommand("cancel");
		hub.addCommand("recover", { action: "cleanup" });
		const client = createHubClient({ hubUrl: hub.url, operationId: "op-4", token: hub.token, renewalSecret: hub.renewalSecret, ...quick });
		const first = await client.commands();
		expect(first.map((command) => [command.seq, command.type])).toEqual([[1, "cancel"], [2, "recover"]]);
		await client.ack(1);
		const second = await client.commands();
		expect(second.map((command) => command.seq)).toEqual([2]);
		expect(hub.commandQueries.at(-1)).toBe("?after=1");
		expect(hub.commands[0]?.acked).toBe(true);
		await client.finish();
		expect(hub.finished).toBe(true);
	});

	test("without a hub the client records nothing", async () => {
		const client = createNoopHubClient();
		expect(client.enabled).toBe(false);
		await client.event({ state: "prepared" });
		expect(await client.commands()).toEqual([]);
		await client.finish();
	});
});

// ---------------------------------------------------------------------------
// plan

describe("plan", () => {
	test("reports where the session files land, previews them, and stores a digest-bound plan", async () => {
		const env = await setup();
		const planned = await planFor(env);
		expect(planned.planId).toMatch(/^[0-9a-f]{32}$/);
		expect(planned.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(planned).not.toHaveProperty("plan");
		const sessionDir = sessionDirFor(env.destProject, env.destLayout);
		const fileName = sessionFileName(SESSION_TIMESTAMP, SESSION_ID);
		const stem = fileName.slice(0, -".jsonl".length);
		expect(planned.preflight).toMatchObject({
			sessionId: SESSION_ID,
			sourceProject: env.project,
			destinationProject: env.destProject,
			projectExists: true,
			live: false,
			children: 2,
			archiveEstimated: false,
			landing: { journal: join(sessionDir, fileName), artifacts: join(sessionDir, stem), blobs: blobsDir(env.destLayout) },
			existing: [],
			missingBlobs: [],
			externalReferences: [],
			skippedSymlinks: [],
			acceptIncompleteRequired: false,
			blockers: [],
			runtimeCompatible: true,
			runtimeVersion: "fake-omp 1.0.0",
		});
		expect(planned.preflight.archiveBytes).toBeGreaterThan(0);
		const artifactBytes = Object.values(env.sourceSnapshot.artifacts).reduce((sum, content) => sum + Buffer.from(content, "base64").length, 0);
		expect(planned.preflight.files).toEqual([
			{ kind: "journal", name: fileName, bytes: Buffer.byteLength(env.sourceSnapshot.journal), count: 1 },
			{ kind: "artifacts", name: `${stem}/`, bytes: artifactBytes, count: 3 },
			{ kind: "images", name: "images", bytes: BLOB_BYTES.length, count: 1 },
		]);
		for (const gone of ["projectMode", "destinationExists", "gitDirty", "knownUsers", "stagingSameFilesystem", "destinationSession"]) {
			expect(planned.preflight).not.toHaveProperty(gone);
		}
		// The stopped source session is not moved or marked, so it stays resumable; the plan says so.
		expect(planned.preflight.warnings).toEqual(["Project contents and conflicts are checked during transfer, not planning.", "The original stays where it is."]);
		expect(planned.preflight.notes).toEqual(["The project folder already exists there; existing files will not be overwritten."]);
		const stored = JSON.parse(await readFile(join(env.journalDir, "plans", `${planned.planId}.json`), "utf8"));
		expect(stored.digest).toBe(planned.digest);
		expect(stored.bound).toMatchObject({ fileName, projectExists: true, existing: [] });
		// Preflight is read-only: only hello and inspect reach the destination.
		expect(new Set(helperOps(env))).toEqual(new Set(["hello", "inspect"]));
		const inspect = relayLogEntries(env).find((entry) => entry.helper === "inspect");
		expect(inspect?.request).toMatchObject({ sessionId: SESSION_ID, projectPath: env.destProject, fileName });
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
	});

	test("a missing project folder is a note, not a warning or blocker", async () => {
		const env = await setup({ destProject: "missing" });
		const planned = await planFor(env);
		expect(planned.preflight.projectExists).toBe(false);
		expect(planned.preflight.blockers).toEqual([]);
		expect(planned.preflight.warnings).toEqual(["Project contents and conflicts are checked during transfer, not planning.", "The original stays where it is."]);
		expect(planned.preflight.notes).toEqual([]);
		expect(existsSync(env.destProject)).toBe(false);
	});

	test("a missing source project blocks the plan", async () => {
		const env = await setup();
		await rm(env.project, { recursive: true });
		const planned = await planFor(env);
		expect(planned.preflight.blockers).toContain("The source project folder is missing or inaccessible.");
		const operationId = await commit(env, planned);
		expect(await run(operationId, env.ctx())).toMatchObject({ state: "rolled-back", error: { code: "blocked" } });
		expect(helperOps(env)).not.toContain("prepare");
	});

	test("a source project removed after planning is refused before stopping", async () => {
		const env = await setup();
		const planned = await planFor(env);
		await rm(env.project, { recursive: true });
		const operationId = await commit(env, planned);
		expect(await run(operationId, env.ctx())).toMatchObject({ state: "rolled-back", error: { code: "project-missing" } });
		expect(helperOps(env)).not.toContain("prepare");
	});

	test("a source project containing the staging journal is blocked before stopping", async () => {
		const env = await setup();
		const alias = join(env.root, "source-alias");
		await symlink(env.srcHome, alias);
		const planned = await plan({
			destination: "user@worker-host",
			destinationPath: env.destProject,
			planCredential: relayCredential(env),
			session: { ...facts(env), cwd: alias },
		}, env.ctx());
		expect(planned.preflight.blockers).toContain("The source project contains the transfer staging directory.");
	});

	test("a session-only plan from an older version cannot authorize project copying", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const file = join(env.journalDir, "plans", `${planned.planId}.json`);
		const stored = JSON.parse(await readFile(file, "utf8"));
		stored.version = 2;
		await writeFile(file, JSON.stringify(stored));
		const operationId = await commit(env, planned);
		expect(await run(operationId, env.ctx())).toMatchObject({ state: "rolled-back", error: { code: "plan-missing" } });
		expect(helperOps(env)).not.toContain("prepare");
	});

	test("a missing blob is reported and requires acceptance", async () => {
		const env = await setup({ blob: "missing" });
		const planned = await planFor(env);
		expect(planned.preflight.missingBlobs).toEqual([ABSENT_BLOB_HASH]);
		expect(planned.preflight.externalReferences).toEqual([]);
		expect(planned.preflight.acceptIncompleteRequired).toBe(true);
		expect(planned.preflight.blockers).toEqual([]);
		expect(planned.preflight.warnings.join(" ")).toContain("1 image(s) are missing and will not be copied.");
	});

	test("a parent session outside the copied files is listed, with no warning, blocker or acceptance needed", async () => {
		const env = await setup({ parentSession: "/outside/parent.jsonl" });
		const planned = await planFor(env);
		expect(planned.preflight.externalReferences).toEqual(["/outside/parent.jsonl"]);
		expect(planned.preflight.missingBlobs).toEqual([]);
		expect(planned.preflight.acceptIncompleteRequired).toBe(false);
		expect(planned.preflight.blockers).toEqual([]);
		expect(planned.preflight.warnings).toEqual(["Project contents and conflicts are checked during transfer, not planning.", "The original stays where it is."]);
		const operationId = await commit(env, planned, { acceptIncomplete: false });
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		const file = await destinationSession(env);
		expect(JSON.parse(readFileSync(file, "utf8").split("\n")[1] as string)).toMatchObject({ parentSession: "/outside/parent.jsonl" });
	}, 90_000);

	test("an artifact symlink is reported as skipped", async () => {
		const env = await setup();
		await symlink("/etc/hostname", join(artifactsDirOf(env.sessionFile), "link.txt"));
		const planned = await planFor(env);
		expect(planned.preflight.skippedSymlinks).toHaveLength(1);
		expect(planned.preflight.skippedSymlinks[0]).toEndWith("link.txt");
		expect(planned.preflight.warnings.join(" ")).toContain("1 symlink(s) in the session are not copied.");
	});

	test("a copy of the session anywhere under the destination sessions root blocks the plan", async () => {
		const env = await setup();
		const copy = join(sessionsRoot(env.destLayout), "--elsewhere--", sessionFileName("2025-01-01T00:00:00.000Z", SESSION_ID));
		await mkdir(dirname(copy), { recursive: true });
		await writeFile(copy, `${JSON.stringify({ type: "session", id: SESSION_ID, timestamp: "2025-01-01T00:00:00.000Z", cwd: "/elsewhere" })}\n`);
		const planned = await planFor(env);
		expect(planned.preflight.existing).toEqual([copy]);
		expect(planned.preflight.blockers).toEqual(["This session already exists on the destination."]);
	});

	test("a journal or artifacts folder already at the landing path blocks the plan", async () => {
		const env = await setup();
		const sessionDir = sessionDirFor(env.destProject, env.destLayout);
		const journal = join(sessionDir, sessionFileName(SESSION_TIMESTAMP, SESSION_ID));
		await mkdir(artifactsDirOf(journal), { recursive: true });
		const folderOnly = await planFor(env);
		expect(folderOnly.preflight.existing).toEqual([artifactsDirOf(journal)]);
		expect(folderOnly.preflight.blockers).toEqual(["This session already exists on the destination."]);
		await writeFile(journal, "{}\n");
		const both = await planFor(env);
		expect(both.preflight.existing).toEqual([journal, artifactsDirOf(journal)]);
	});

	test("a running session is estimated from its files, not packed", async () => {
		const env = await setup();
		const owner = await startOwner();
		const planned = await planFor(env, { pid: owner.pid });
		expect(planned.preflight.live).toBe(true);
		expect(planned.preflight.archiveEstimated).toBe(true);
		expect(planned.preflight.children).toBe(2);
		expect(planned.preflight.archiveBytes).toBeGreaterThan(0);
		expect(planned.preflight.warnings.join(" ")).toContain("The session is running. Its files are checked again after it stops.");
		expect(planned.preflight.warnings.join(" ")).toContain("The original stays where it is.");
		await expectSourceUntouched(env);
	});

	test("only the owner pid decides whether a session is live", async () => {
		const env = await setup();
		const gone = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await gone.exited;
		const stale = await planFor(env, { pid: gone.pid });
		expect(stale.preflight.live).toBe(false);
		expect(stale.preflight.archiveEstimated).toBe(false);
		const noPid = await planFor(env);
		expect(noPid.preflight.live).toBe(false);
		expect(noPid.preflight.archiveEstimated).toBe(false);
	});

	test("hostile helper replies are rejected", async () => {
		const env = await setup();
		await setFaults(env, {
			override: {
				hello: { ok: true, home: "relative/home", hostId: "user@worker-host", ompBin: null, ompVersion: null, ompc: null, freeBytes: null, transferProtocol: 1 },
			},
		});
		await expect(planFor(env)).rejects.toMatchObject({ code: "bad-reply" });
		await setFaults(env, { override: { hello: { ok: true, home: env.dstHome, hostId: 5 } } });
		await expect(planFor(env)).rejects.toMatchObject({ code: "bad-reply" });
		await setFaults(env, { override: { hello: "not an object" } });
		await expect(planFor(env)).rejects.toMatchObject({ code: "bad-reply" });
	});

	test("the plan command prints one JSON object", async () => {
		const env = await setup();
		const requestFile = join(env.root, "plan-request.json");
		await writeFile(requestFile, JSON.stringify({ destination: "user@worker-host", planCredential: relayCredential(env), session: facts(env) }));
		let stdout = "";
		const code = await main(["plan", "--request", requestFile, "--json"], env.ctx(), { out: (text) => void (stdout += text), err: () => undefined });
		expect(code).toBe(0);
		const parsed = JSON.parse(stdout);
		expect(Object.keys(parsed).sort()).toEqual(["destinationHome", "destinationPath", "digest", "planId", "preflight"]);
		expect(parsed.destinationPath).toBe(env.destProject);
		expect(parsed.destinationHome).toBe(env.dstHome);
		let failure = "";
		await writeFile(requestFile, JSON.stringify({ destination: "user@worker-host", session: facts(env) }));
		const failed = await main(["plan", "--request", requestFile, "--json"], env.ctx(), { out: (text) => void (failure += text), err: () => undefined });
		expect(failed).toBe(1);
		expect(JSON.parse(failure)).toMatchObject({ ok: false, code: "invalid-request" });
	});

	test("a custom destination path is honoured; only relative, '..' and journal-overlapping paths are refused", async () => {
		const env = await setup();
		const custom = join(env.dstHome, "elsewhere", "copy");
		const planned = await planFor(env, { destinationPath: custom });
		expect(planned.destinationPath).toBe(custom);
		expect(planned.preflight.destinationProject).toBe(custom);
		expect(planned.preflight.blockers).toEqual([]);
		const homeRelative = await planFor(env, { destinationPath: "~/other/copy" });
		expect(homeRelative.destinationPath).toBe(join(env.dstHome, "other", "copy"));

		// A path outside the destination home is an ordinary new project.
		const outside = join(env.root, "outside", "copy");
		const elsewhere = await planFor(env, { destinationPath: outside });
		expect(elsewhere.destinationPath).toBe(outside);
		expect(elsewhere.preflight).toMatchObject({ projectExists: false, blockers: [] });

		await expect(planFor(env, { destinationPath: "relative/copy" })).rejects.toMatchObject({ code: "invalid-path" });
		await expect(planFor(env, { destinationPath: `${env.dstHome}/a/../b` })).rejects.toMatchObject({ code: "invalid-path" });
		await expect(planFor(env, { destinationPath: join(env.dstJournalDir, "copy") })).rejects.toMatchObject({ code: "invalid-path" });
	}, 90_000);

	test("a project outside the source home keeps its absolute path as the default destination", async () => {
		const env = await setup();
		const outsideProject = join(env.root, "elsewhere", "proj");
		await mkdir(outsideProject, { recursive: true });
		const planned = await plan(
			{ destination: "user@worker-host", planCredential: relayCredential(env), session: { ...facts(env), cwd: outsideProject } },
			env.ctx(),
		);
		expect(planned.destinationPath).toBe(outsideProject);
		expect(planned.preflight.sourceProject).toBe(outsideProject);
		expect(planned.preflight.destinationProject).toBe(outsideProject);
		const inspect = relayLogEntries(env).find((entry) => entry.helper === "inspect");
		expect(inspect?.request.projectPath).toBe(outsideProject);
		expect(inspect?.request.fileName).toBe(sessionFileName(SESSION_TIMESTAMP, SESSION_ID));
		expect(inspect?.request).not.toHaveProperty("exclude");
	}, 90_000);

	test("a project and session sent to a path outside the destination home land there", async () => {
		const env = await setup();
		const outside = join(env.root, "outside", "copy");
		await mkdir(outside, { recursive: true });
		const planned = await planFor(env, { destinationPath: outside });
		const operationId = await commit(env, planned);
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect(await readdir(outside)).toEqual([]);
		const file = await locateSession(SESSION_ID, outside, env.destLayout);
		expect(file).toBe(join(sessionDirFor(outside, env.destLayout), sessionFileName(SESSION_TIMESTAMP, SESSION_ID)));
		const lines = readFileSync(file as string, "utf8").split("\n");
		expect(JSON.parse(lines[1] as string)).toMatchObject({ type: "session", id: SESSION_ID, cwd: outside });
		expect(await readTree(artifactsDirOf(file as string))).toEqual(env.sourceSnapshot.artifacts);
		expect(relayLogEntries(env).find((entry) => entry.helper === "launch")?.request.cwd).toBe(outside);
		await expectSourceUntouched(env);
	}, 90_000);
});

// ---------------------------------------------------------------------------
// run: happy paths

describe("run", () => {
	test("create: every transition in strict order, hub events mirror them, the session is placed before the launch", async () => {
		const env = await setup();
		const hub = startHub();
		const planned = await planFor(env);
		const operationId = await commit(env, planned, { hub });
		const outcome = await run(operationId, env.ctx());
		expect(outcome).toEqual({ operationId, state: "completed" });

		const record = await sourceRecord(env, operationId);
		expect(states(record)).toEqual(FORWARD);
		expect(dedupe(hub.events.map((event) => event.state))).toEqual(FORWARD);
		expect(hub.finished).toBe(true);
		expect(hub.commands).toEqual([]);

		const sessionFile = await expectArrived(env);
		await expectSourceUntouched(env);

		const ops = helperOps(env);
		expect(ops.indexOf("import-session")).toBeGreaterThan(-1);
		expect(ops.indexOf("import-session")).toBeLessThan(ops.indexOf("launch"));
		expect(ops).not.toContain("publish-project");
		expect(putCalls(env).map((entry) => entry.put.stagePath)).toEqual(["archive/session.tar", "archive/project.tar"]);
		expect(ops.filter((op) => op === "launch")).toHaveLength(1);
		const launch = relayLogEntries(env).find((entry) => entry.helper === "launch");
		expect(launch?.request.name).toBe("chat");
		expect(launch?.request.cwd).toBe(env.destProject);
		expect(launch?.request.sessionFile).toBe(sessionFile);
		const ompcCalls = readFileSync(join(env.dstHome, "ompc-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(ompcCalls).toHaveLength(1);
		expect(ompcCalls[0].args).toEqual(["--detach", "--new", "chat", "--resume", sessionFile]);
		expect(ompcCalls[0].op).toBe(operationId);
		const destRecord = await new OperationJournal(env.dstJournalDir).load(operationId);
		expect(destRecord?.state).toBe("completed");
		expect(hub.events.some((event) => event.progress?.label === "proj.chat")).toBe(true);
	}, 90_000);

	test("the journal, nested histories and image blob arrive intact in the destination project's session directory", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		const file = await expectSessionArrived(env);
		expect(file).toBe(join(sessionDirFor(env.destProject, env.destLayout), sessionFileName(SESSION_TIMESTAMP, SESSION_ID)));
		const lines = readFileSync(file, "utf8").split("\n");
		expect(lines[0]).toBe(JSON.stringify({ type: "title", title: env.title }));
		expect(JSON.parse(lines[1] as string)).toMatchObject({ type: "session", id: SESSION_ID, timestamp: SESSION_TIMESTAMP, cwd: env.destProject });
		expect((await readdir(artifactsDirOf(file))).sort()).toEqual(["nested", "notes.txt", "sub-a.jsonl"]);
		expect(readFileSync(join(artifactsDirOf(file), "nested", "sub-b.jsonl"), "utf8")).toBe(
			readFileSync(join(artifactsDirOf(env.sessionFile), "nested", "sub-b.jsonl"), "utf8"),
		);
		expect(readFileSync(join(blobsDir(env.destLayout), BLOB_HASH))).toEqual(BLOB_BYTES);
		expect((await status(operationId, env.ctx())).progress.archive).toMatchObject({ children: 2, missingBlobs: [], externalReferences: [], skippedSymlinks: [] });
		await expectSourceUntouched(env);
	}, 90_000);

	test("project files arrive without removing destination-only files", async () => {
		const env = await setup();
		await writeFile(join(env.project, "source.txt"), "source contents\n");
		await writeFile(join(env.destProject, "keep.txt"), "keep me\n");
		const operationId = await commit(env, await planFor(env));
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect((await readdir(env.destProject)).sort()).toEqual(["keep.txt", "source.txt"]);
		expect(readFileSync(join(env.destProject, "keep.txt"), "utf8")).toBe("keep me\n");
		expect(readFileSync(join(env.destProject, "source.txt"), "utf8")).toBe("source contents\n");
		await expectSessionArrived(env);
		expect(putCalls(env).map((entry) => entry.put.stagePath)).toEqual(["archive/session.tar", "archive/project.tar"]);
	}, 90_000);

	test("a project path with shell metacharacters and a hostile title transfers as plain data", async () => {
		const env = await setup({ projectName: 'my proj; touch pwn $(id)', title: 'x"; echo hi #' });
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect(await readdir(env.destProject)).toEqual([]);
		expect(existsSync(join(env.destProject, "..", "pwn"))).toBe(false);
		await expectSessionArrived(env);
		// Uploads are addressed relative to the stage directory; no absolute path of either host goes into a put.
		for (const entry of putCalls(env)) {
			expect(entry.put.stagePath).not.toContain("my proj");
			expect(entry.put.stagePath.startsWith("/")).toBe(false);
		}
	}, 90_000);

	test("a stored plan is bound to its digest and facts", async () => {
		const env = await setup();
		const planned = await planFor(env);

		const wrongDigest = await commit(env, planned, { digest: "0".repeat(64) });
		const refused = await run(wrongDigest, env.ctx());
		expect(refused.state).toBe("rolled-back");
		expect(refused.error?.code).toBe("plan-mismatch");

		// The project folder was removed after the plan.
		await rm(env.destProject, { recursive: true });
		const folderGone = await commit(env, planned);
		expect(await run(folderGone, env.ctx())).toMatchObject({ state: "rolled-back", error: { code: "destination-changed" } });
		await mkdir(env.destProject);

		// A copy of the session appeared on the destination after the plan.
		const prior = await plantDestinationCopy(env);
		const copyAppeared = await commit(env, planned);
		expect(await run(copyAppeared, env.ctx())).toMatchObject({ state: "rolled-back", error: { code: "destination-changed" } });

		expect(helperOps(env)).not.toContain("prepare");
		expect(await findSessionCopies(SESSION_ID, env.destLayout)).toEqual([prior.file]);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a session that changed after the plan is refused", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await writeFile(env.sessionFile, `${readFileSync(env.sessionFile, "utf8")}${JSON.stringify({ type: "message", id: "m3", text: "late" })}\n`);
		const outcome = await run(operationId, env.ctx());
		expect(outcome).toMatchObject({ state: "rolled-back", error: { code: "source-changed" } });
		expect(helperOps(env)).not.toContain("import-session");
		await expectNoDestinationCopy(env);
	}, 90_000);

	test("a blocked plan and an unaccepted incomplete archive never start the commit", async () => {
		const env = await setup();
		const prior = await plantDestinationCopy(env);
		const blocked = await planFor(env);
		expect(blocked.preflight.blockers).toEqual(["This session already exists on the destination."]);
		const blockedOp = await commit(env, blocked);
		const blockedOutcome = await run(blockedOp, env.ctx());
		expect(blockedOutcome).toMatchObject({ state: "rolled-back", error: { code: "blocked" } });
		expect(readFileSync(prior.file, "utf8")).toBe(prior.text);

		const other = await setup({ blob: "missing" });
		const incomplete = await planFor(other);
		expect(incomplete.preflight.acceptIncompleteRequired).toBe(true);
		const refusedOp = await commit(other, incomplete, { acceptIncomplete: false });
		expect(await run(refusedOp, other.ctx())).toMatchObject({ state: "rolled-back", error: { code: "incomplete-not-accepted" } });
		expect(await readdir(other.destProject)).toEqual([]);
		await expectNoDestinationCopy(other);

		const acceptedOp = await commit(other, incomplete, { acceptIncomplete: true });
		expect((await run(acceptedOp, other.ctx())).state).toBe("completed");
		// The blob never existed, so none travelled; the journal still arrived.
		expect(await readTree(blobsDir(other.destLayout))).toEqual({});
		await expectSessionArrived(other);
	}, 90_000);

	test("an accepted plan fails closed when the archive turns out incomplete after the source stopped", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await rm(join(blobsDir(env.srcLayout), BLOB_HASH));
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("source-stopped");
		expect(outcome.error?.code).toBe("incomplete-archive");
		expect(helperOps(env)).not.toContain("import-session");
		expect(readFileSync(env.sessionFile, "utf8")).toBe(env.sourceSnapshot.journal);
	}, 90_000);

	test("a helper that places staging outside the upload layout fails the transfer step before any upload", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await setFaults(env, {
			override: { "stage-dir": { ok: true, stagingRoot: "/tmp/stage", archivePath: "/etc/passwd" } },
		});
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("source-stopped");
		expect(outcome.error?.code).toBe("bad-reply");
		expect(putCalls(env)).toHaveLength(0);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a second worker for the same operation is refused", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		const lock = await new OperationJournal(env.journalDir).acquireWorkerLock(operationId);
		try {
			await expect(run(operationId, env.ctx())).rejects.toMatchObject({ code: "worker-active" });
		} finally {
			await lock.release();
		}
		expect((await run(operationId, env.ctx())).state).toBe("completed");
	}, 90_000);
});

// ---------------------------------------------------------------------------
// stop handshake

describe("stop handshake", () => {
	test("a nack aborts, rolls the destination record back and leaves the session running", async () => {
		const env = await setup();
		const owner = await startOwner();
		const hub = startHub();
		const planned = await planFor(env, { pid: owner.pid });
		const operationId = await commit(env, planned, { hub, pid: owner.pid });
		const [outcome] = await Promise.all([run(operationId, env.ctx()), fakeExtension(env, operationId, owner, { ok: false, reasons: ["a prompt is pending"] })]);
		expect(outcome.state).toBe("rolled-back");
		expect(outcome.error?.code).toBe("stop-refused");
		expect(outcome.error?.message).toContain("a prompt is pending");
		expect(() => process.kill(owner.pid, 0)).not.toThrow();
		expect(await readdir(env.destProject)).toEqual([]);
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
		expect((await new OperationJournal(env.dstJournalDir).load(operationId))?.state).toBe("rolled-back");
		const record = await sourceRecord(env, operationId);
		expect(states(record)).toEqual(["prepared", "source-stopping", "aborting", "rolled-back"]);
		const last = hub.events.at(-1);
		expect(last).toMatchObject({ state: "rolled-back", error: { code: "stop-refused" } });
		expect(hub.finished).toBe(true);
		expect(helperOps(env)).toContain("rollback");
		expect(helperOps(env)).not.toContain("import-session");
	}, 90_000);

	test("an ack stops the owner, then the transfer completes", async () => {
		const env = await setup();
		const owner = await startOwner();
		const planned = await planFor(env, { pid: owner.pid });
		expect(planned.preflight.live).toBe(true);
		const operationId = await commit(env, planned, { pid: owner.pid });
		const [outcome] = await Promise.all([run(operationId, env.ctx()), fakeExtension(env, operationId, owner, { ok: true })]);
		expect(outcome.state).toBe("completed");
		const request = JSON.parse(await readFile(join(env.journalDir, operationId, "stop-request.json"), "utf8"));
		expect(request.operationId).toBe(operationId);
		await expectArrived(env);
		await expectSourceUntouched(env);
		expect(states(await sourceRecord(env, operationId))).toEqual(FORWARD);
	}, 90_000);

	test("no acknowledgement within the deadline aborts and leaves the source as it was", async () => {
		const env = await setup();
		const owner = await startOwner();
		const planned = await planFor(env, { pid: owner.pid });
		const operationId = await commit(env, planned, { pid: owner.pid });
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST, stopAckTimeoutMs: 300 } }));
		expect(outcome).toMatchObject({ state: "rolled-back", error: { code: "stop-timeout" } });
		expect(existsSync(join(env.journalDir, operationId, "stop-request.json"))).toBe(false);
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
	}, 90_000);
});

// ---------------------------------------------------------------------------
// crash and resume

describe("crash and resume", () => {
	for (const crashAt of ["staged", "publishing", "published", "destination-starting"] as const) {
		test(`a worker that dies after '${crashAt}' resumes from the journal without a second launch`, async () => {
			const env = await setup();
			const planned = await planFor(env);
			const operationId = await commit(env, planned);
			let crashed = false;
			await expect(
				run(
					operationId,
					env.ctx({
						afterTransition: (state) => {
							if (state === crashAt && !crashed) {
								crashed = true;
								throw new Error("simulated crash");
							}
						},
					}),
				),
			).rejects.toThrow("simulated crash");
			expect((await sourceRecord(env, operationId)).state).toBe(crashAt);

			const outcome = await run(operationId, env.ctx());
			expect(outcome.state).toBe("completed");
			expect(states(await sourceRecord(env, operationId))).toEqual(FORWARD);
			await expectArrived(env);
			expect(helperOps(env).filter((op) => op === "launch")).toHaveLength(1);
			expect(helperOps(env).filter((op) => op === "import-session")).toHaveLength(1);
			expect(await findSessionCopies(SESSION_ID, env.destLayout)).toHaveLength(1);
			await expectSourceUntouched(env);
		}, 90_000);
	}

	test("an ssh drop during the archive copy is retried and the transfer still completes", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await setFaults(env, { putDrop: 1 });
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect(putCalls(env).filter((entry) => entry.put.stagePath === "archive/session.tar")).toHaveLength(2);
	}, 90_000);

	test("when the copy keeps failing the operation keeps its last confirmed state", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await setFaults(env, { putDrop: 99 });
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST } }));
		expect(outcome.state).toBe("source-stopped");
		expect(outcome.error?.code).toBe("put-failed");
		await expectNoDestinationCopy(env);
		await setFaults(env, {});
		expect((await run(operationId, env.ctx())).state).toBe("completed");
	}, 90_000);
});

// ---------------------------------------------------------------------------
// cancel

describe("cancel", () => {
	test("a cancel queued before the commit rolls back and changes nothing", async () => {
		const env = await setup();
		const hub = startHub();
		hub.addCommand("cancel");
		const planned = await planFor(env);
		const operationId = await commit(env, planned, { hub });
		const outcome = await run(operationId, env.ctx());
		expect(outcome).toMatchObject({ state: "rolled-back", error: { code: "cancelled" } });
		expect(hub.commands[0]?.acked).toBe(true);
		expect(helperOps(env)).not.toContain("prepare");
		expect(await readdir(env.destProject)).toEqual([]);
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a cancel during staging stops the copy, removes staging and waits for an explicit rollback", async () => {
		const env = await setup();
		const hub = startHub();
		hub.onEvent = (event) => {
			// The cancel must arrive while an upload is in flight, so it is delayed in real time
			// (the fake hub holds the first chunk for 3 s); the worker's own poll timer then picks it up.
			if (event.progress?.phase === "transferring-archive") setTimeout(() => hub.addCommand("cancel"), 500);
		};
		const planned = await planFor(env);
		const operationId = await commit(env, planned, { hub });
		await setFaults(env, { putDelayMs: 3000 });
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("source-stopped");
		expect(outcome.error?.code).toBe("cancelled");
		expect(helperOps(env)).toContain("cleanup");
		expect(await readdir(env.destProject)).toEqual([]);

		// A restarted worker does not continue a cancelled operation.
		await setFaults(env, {});
		const again = await run(operationId, env.ctx());
		expect(again.state).toBe("source-stopped");
		expect(again.error?.code).toBe("cancelled");

		const rolledBack = await recover(operationId, "rollback", env.ctx());
		expect(rolledBack.state).toBe("rolled-back");
		expect((await new OperationJournal(env.dstJournalDir).load(operationId))?.state).toBe("rolled-back");
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a cancel after publishing started stops at a recorded boundary and needs explicit recovery", async () => {
		const env = await setup();
		const hub = startHub();
		hub.onEvent = (event) => {
			if (event.state === "publishing" && !event.progress && !event.error) hub.addCommand("cancel");
		};
		const planned = await planFor(env);
		const operationId = await commit(env, planned, { hub });
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("publishing");
		expect(outcome.error?.code).toBe("cancelled");
		expect(helperOps(env)).not.toContain("import-session");
		expect(helperOps(env)).not.toContain("launch");
		await expectSourceUntouched(env);

		expect((await recover(operationId, "rollback", env.ctx())).state).toBe("rolled-back");
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a failed operation waits for a recover command from the hub, with no extension involved", async () => {
		const env = await setup();
		const hub = startHub();
		hub.onEvent = (event) => {
			if (event.progress?.phase === "transferring-archive") hub.addCommand("cancel");
			if (event.error?.code === "cancelled" && !hub.commands.some((command) => command.type === "recover")) {
				hub.addCommand("recover", { action: "rollback" });
			}
		};
		const planned = await planFor(env);
		const operationId = await commit(env, planned, { hub });
		const outcome = await run(operationId, env.ctx({ awaitRecovery: true }));
		expect(outcome.state).toBe("rolled-back");
		expect(hub.commands.every((command) => command.acked)).toBe(true);
		expect(hub.finished).toBe(true);
		await expectSourceUntouched(env);
	}, 90_000);

	test("token expiry mid-run is renewed and the run completes", async () => {
		const env = await setup();
		const hub = startHub();
		let rotated = false;
		hub.onEvent = (event) => {
			if (event.state === "staged" && !rotated) {
				rotated = true;
				hub.rotateToken();
			}
		};
		const planned = await planFor(env);
		const operationId = await commit(env, planned, { hub });
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect(hub.renewals).toBeGreaterThanOrEqual(1);
		expect(dedupe(hub.events.map((event) => event.state))).toEqual(FORWARD);
		expect(hub.finished).toBe(true);
	}, 90_000);

	test("a hub that is unreachable ends the run before anything changed", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		env.hub.stop();
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("rolled-back");
		expect(outcome.error?.code).toBe("target-unreachable");
		expect(await readdir(env.destProject)).toEqual([]);
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
	}, 90_000);
});

// ---------------------------------------------------------------------------
// launch failure and recovery

describe("launch failure and recovery", () => {
	/** Plans and commits a create transfer, then arms the faults. */
	async function armed(env: Env, faults: Record<string, unknown>): Promise<string> {
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await setFaults(env, faults);
		return operationId;
	}

	test("a lost launch reply keeps the imported data and can be retried", async () => {
		const env = await setup();
		const operationId = await armed(env, { sshDrop: { op: "launch", times: 1 } });
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("published");
		expect(outcome.error?.code).toBe("launch-uncertain");
		expect(await readdir(env.destProject)).toEqual([]);
		await expectSessionArrived(env);
		await expectSourceUntouched(env);
		expect(existsSync(join(env.dstHome, "ompc-calls.jsonl"))).toBe(false);

		const retried = await recover(operationId, "retry-launch", env.ctx());
		expect(retried.state).toBe("completed");
		expect(helperOps(env).filter((op) => op === "launch")).toHaveLength(2);
		expect(readFileSync(join(env.dstHome, "ompc-calls.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
		await expectSourceUntouched(env);
	}, 90_000);

	test("an unreachable target blocks rollback; a later rollback cancels the launch first and removes the imported session", async () => {
		const env = await setup();
		const operationId = await armed(env, { sshDrop: { op: "launch", times: 1 } });
		expect((await run(operationId, env.ctx())).state).toBe("published");

		await setFaults(env, { sshDown: true });
		const blocked = await recover(operationId, "rollback", env.ctx());
		expect(blocked.state).toBe("published");
		expect(blocked.error?.code).toBe("target-unreachable");
		await expectSessionArrived(env);

		await setFaults(env, {});
		const rolledBack = await recover(operationId, "rollback", env.ctx());
		expect(rolledBack.state).toBe("rolled-back");
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
		const order = helperOps(env);
		expect(order.lastIndexOf("rollback")).toBeGreaterThan(order.lastIndexOf("launch"));
		const dest = await new OperationJournal(env.dstJournalDir).load(operationId);
		expect(dest?.state).toBe("rolled-back");
		expect(dest?.launch?.status).toBe("cancelled");
		// A delayed launch carrying the old nonce is refused for good.
		const lateNonce = (JSON.parse(await readFile(join(env.journalDir, operationId, "progress.json"), "utf8")) as { nonce: string }).nonce;
		await expect(new OperationJournal(env.dstJournalDir).consumeLaunchIntent(operationId, lateNonce)).resolves.toBe(false);
	}, 90_000);

	test("a spawn failure leaves the same launch retryable", async () => {
		const env = await setup();
		const operationId = await armed(env, { ompcFail: true });
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("published");
		expect(outcome.error?.code).toBe("launch-failed");
		await expectSessionArrived(env);

		await setFaults(env, {});
		const retried = await recover(operationId, "retry-launch", env.ctx());
		expect(retried.state).toBe("completed");
		expect(helperOps(env).filter((op) => op === "launch")).toHaveLength(2);
		expect(readFileSync(join(env.dstHome, "ompc-calls.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a spawn failure can be rolled back because nothing started", async () => {
		const env = await setup();
		const operationId = await armed(env, { ompcFail: true });
		expect((await run(operationId, env.ctx())).state).toBe("published");
		const rolledBack = await recover(operationId, "rollback", env.ctx());
		expect(rolledBack.state).toBe("rolled-back");
		expect((await new OperationJournal(env.dstJournalDir).load(operationId))?.state).toBe("rolled-back");
		await expectNoDestinationCopy(env);
		await expectSourceUntouched(env);
		// The same nonce can no longer launch.
		await setFaults(env, {});
		const late = await recover(operationId, "retry-launch", env.ctx());
		expect(late.state).toBe("rolled-back");
		expect(existsSync(join(env.dstHome, "spawned.pids"))).toBe(false);
	}, 90_000);

	test("a rollback after publication removes the files the operation placed and leaves the source alone", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await expect(
			run(
				operationId,
				env.ctx({
					afterTransition: (state) => {
						if (state === "published") throw new Error("simulated crash");
					},
				}),
			),
		).rejects.toThrow("simulated crash");
		const file = await expectArrived(env);
		expect(existsSync(artifactsDirOf(file))).toBe(true);

		const rolledBack = await recover(operationId, "rollback", env.ctx());
		expect(rolledBack.state).toBe("rolled-back");
		expect(rolledBack.error).toBeUndefined();
		expect(existsSync(file)).toBe(false);
		expect(existsSync(artifactsDirOf(file))).toBe(false);
		await expectNoDestinationCopy(env);
		// Blobs are content addressed and may be shared, so the rollback leaves them; the published project stays too.
		expect(readFileSync(join(blobsDir(env.destLayout), BLOB_HASH))).toEqual(BLOB_BYTES);
		expect(existsSync(env.destProject)).toBe(true);
		expect(helperOps(env)).not.toContain("launch");
		expect((await new OperationJournal(env.dstJournalDir).load(operationId))?.state).toBe("rolled-back");
		await expectSourceUntouched(env);
	}, 90_000);

	test("a launch that spawned cannot be rolled back automatically", async () => {
		const env = await setup();
		const operationId = await armed(env, { ompcNoArrival: true });
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST, arrivalTimeoutMs: 200 } }));
		expect(outcome.state).toBe("destination-starting");
		const refused = await recover(operationId, "rollback", env.ctx());
		expect(refused.state).toBe("destination-starting");
		expect(refused.error?.code).toBe("launch-already-consumed");
		await expectSessionArrived(env);
		await expectSourceUntouched(env);
	}, 90_000);

	test("an arrival that never registers times out without a second launch; a late arrival then completes", async () => {
		const env = await setup();
		const operationId = await armed(env, { ompcNoArrival: true });
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST, arrivalTimeoutMs: 300 } }));
		expect(outcome.state).toBe("destination-starting");
		expect(outcome.error?.code).toBe("arrival-timeout");
		expect(helperOps(env).filter((op) => op === "launch")).toHaveLength(1);

		// The destination extension registers late: arrival.json appears with the launch nonce.
		const progress = JSON.parse(await readFile(join(env.journalDir, operationId, "progress.json"), "utf8")) as { nonce: string };
		const late = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
		processes.push(late);
		await writeFile(
			join(env.dstJournalDir, operationId, "arrival.json"),
			JSON.stringify({ nonce: progress.nonce, sessionId: SESSION_ID, cwd: env.destProject, pid: late.pid, hostId: "user@worker-host", label: "proj.chat" }),
		);
		const retried = await recover(operationId, "retry-launch", env.ctx());
		expect(retried.state).toBe("completed");
		expect(helperOps(env).filter((op) => op === "launch")).toHaveLength(1);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a spoofed arrival with the wrong nonce is not accepted", async () => {
		const env = await setup();
		const operationId = await armed(env, { ompcNoArrival: true });
		const spoof = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
		processes.push(spoof);
		await mkdir(join(env.dstJournalDir, operationId), { recursive: true });
		await writeFile(
			join(env.dstJournalDir, operationId, "arrival.json"),
			JSON.stringify({ nonce: "not-the-launch-nonce", sessionId: SESSION_ID, cwd: env.destProject, pid: spoof.pid, hostId: "user@worker-host", label: "proj.chat" }),
		);
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST, arrivalTimeoutMs: 300 } }));
		expect(outcome.state).toBe("destination-starting");
		expect(outcome.error?.code).toBe("arrival-timeout");
	}, 90_000);

	test("the project folder is populated before launch when it is missing", async () => {
		const env = await setup({ destProject: "missing" });
		const planned = await planFor(env);
		expect(planned.preflight.projectExists).toBe(false);
		expect(planned.preflight.blockers).toEqual([]);
		const operationId = await commit(env, planned);
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect(existsSync(env.destProject)).toBe(true);
		await expectArrived(env);
		await expectSourceUntouched(env);
	}, 90_000);

	test("a project conflict fails without overwrite and can be resumed after resolution", async () => {
		const env = await setup();
		await writeFile(join(env.project, "same.txt"), "source\n");
		await writeFile(join(env.destProject, "same.txt"), "destination\n");
		const operationId = await commit(env, await planFor(env));
		const outcome = await run(operationId, env.ctx());
		expect(outcome.state).toBe("publishing");
		expect(outcome.error).toBeDefined();
		expect(readFileSync(join(env.destProject, "same.txt"), "utf8")).toBe("destination\n");
		expect(existsSync(join(env.dstHome, "ompc-calls.jsonl"))).toBe(false);
		await rm(join(env.destProject, "same.txt"));
		const retried = await recover(operationId, "resume", env.ctx());
		expect(retried.state).toBe("completed");
		expect(readFileSync(join(env.destProject, "same.txt"), "utf8")).toBe("source\n");
		await expectSourceUntouched(env);
	}, 90_000);

	test("cleanup is refused while staging is still needed and works after a rollback", async () => {
		const env = await setup();
		const planned = await planFor(env);
		const operationId = await commit(env, planned);
		await expect(
			run(
				operationId,
				env.ctx({
					afterTransition: (state) => {
						if (state === "staged") throw new Error("simulated crash");
					},
				}),
			),
		).rejects.toThrow("simulated crash");
		const stage = join(env.dstJournalDir, operationId, "stage");
		expect(existsSync(stage)).toBe(true);

		const refused = await recover(operationId, "cleanup", env.ctx());
		expect(refused.state).toBe("staged");
		expect(refused.error).toBeUndefined();
		expect(existsSync(stage)).toBe(true);

		expect((await recover(operationId, "rollback", env.ctx())).state).toBe("rolled-back");
		expect(existsSync(stage)).toBe(false);
		const again = await recover(operationId, "cleanup", env.ctx());
		expect(again.state).toBe("rolled-back");
		expect(again.error).toBeUndefined();
	}, 90_000);
});

// ---------------------------------------------------------------------------
// command line

describe("send-to-host command", () => {
	test("ompc forwards send-to-host to the worker, which points to the dashboard", async () => {
		const env = await setup();
		const result = Bun.spawnSync([OMPC_LAUNCHER, "send-to-host", SESSION_ID, "user@worker-host"], { env: { ...env.env, OMP_HOST_ENV: "/dev/null" } });
		expect(result.exitCode).toBe(69);
		expect(new TextDecoder().decode(result.stderr)).toContain("dashboard");
		expect(helperOps(env)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// protocol review fixes

/** Writes the arrival record the destination extension would write, with a live pid. */
async function writeArrival(env: Env, operationId: string, hostId: string): Promise<void> {
	const progress = JSON.parse(await readFile(join(env.journalDir, operationId, "progress.json"), "utf8")) as { nonce: string };
	const session = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
	processes.push(session);
	await writeFile(
		join(env.dstJournalDir, operationId, "arrival.json"),
		JSON.stringify({ nonce: progress.nonce, sessionId: SESSION_ID, cwd: env.destProject, pid: session.pid, hostId, label: "proj.chat" }),
	);
}

describe("session ids", () => {
	test("a session id cannot start with a dash", () => {
		expect(() => parsePlanRequest({ destination: "user@worker-host", planCredential: { hubUrl: "http://127.0.0.1:1", id: "plan-1", token: "t" }, session: { sessionId: "-oBad", sessionFile: "/x/y.jsonl", cwd: "/x" } })).toThrow(/sessionId/);
	});
});

describe("plan blockers", () => {
	test("the helper's existing list and free space decide the blockers", async () => {
		const env = await setup();
		const sessionDir = sessionDirFor(env.destProject, env.destLayout);
		const fileName = sessionFileName(SESSION_TIMESTAMP, SESSION_ID);
		const reply = {
			ok: true,
			resolvedProject: env.destProject,
			projectExists: true,
			sessionDir,
			landing: { journal: join(sessionDir, fileName), artifacts: join(sessionDir, fileName.slice(0, -".jsonl".length)), blobs: blobsDir(env.destLayout) },
			existing: [] as string[],
			freeBytes: null as number | null,
		};
		await setFaults(env, { override: { inspect: { ...reply, existing: ["/dst/x.jsonl"] } } });
		const blocked = await planFor(env);
		expect(blocked.preflight.existing).toEqual(["/dst/x.jsonl"]);
		expect(blocked.preflight.blockers).toEqual(["This session already exists on the destination."]);

		await setFaults(env, { override: { inspect: { ...reply, freeBytes: 1000 } } });
		const tight = await planFor(env);
		expect(tight.preflight.freeBytes).toBe(1000);
		expect(tight.preflight.blockers).toEqual(["The destination has too little free space."]);

		await setFaults(env, { override: { inspect: { ...reply, freeBytes: 10 ** 12 } } });
		expect((await planFor(env)).preflight.blockers).toEqual([]);
	}, 90_000);

	test("a prior copy of the session on the destination blocks the plan and the run", async () => {
		const env = await setup();
		const prior = await plantDestinationCopy(env);
		const planned = await planFor(env);
		expect(planned.preflight.blockers).toEqual(["This session already exists on the destination."]);
		const operationId = await commit(env, planned);
		expect(await run(operationId, env.ctx())).toMatchObject({ state: "rolled-back", error: { code: "blocked" } });
		expect(helperOps(env)).not.toContain("prepare");
		expect(await findSessionCopies(SESSION_ID, env.destLayout)).toEqual([prior.file]);
		expect(readFileSync(prior.file, "utf8")).toBe(prior.text);
		await expectSourceUntouched(env);
	}, 90_000);
});

describe("helper timeouts and busy operations", () => {
	test("long ops get a longer limit than short ones", () => {
		expect(DEFAULT_TIMING.helperLongTimeoutMs).toBe(32 * 60_000);
		expect(DEFAULT_TIMING.helperTimeoutMs).toBeLessThan(DEFAULT_TIMING.helperLongTimeoutMs);
	});

	test("op-busy is waited out instead of raced", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		await setFaults(env, { busy: { op: "import-session", times: 2 } });
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST, opBusyPollMs: 10 } }));
		expect(outcome.state).toBe("completed");
		expect(helperOps(env).filter((op) => op === "import-session")).toHaveLength(3);
	}, 90_000);

	test("a dropped mutating call looks at the helper status before it is sent again", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		await setFaults(env, { sshDrop: { op: "import-session", times: 1 } });
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		expect(helperOps(env).join(",")).toContain("import-session,status,import-session");
	}, 90_000);

	test("a destination that stays busy fails the step and resume continues it", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		await setFaults(env, { busy: { op: "import-session", times: 999 } });
		const outcome = await run(operationId, env.ctx({ timing: { ...FAST, opBusyWaitMs: 150, opBusyPollMs: 10 } }));
		expect(outcome.state).toBe("publishing");
		expect(outcome.error?.code).toBe("op-busy");
		await setFaults(env, {});
		const resumed = await recover(operationId, "resume", env.ctx());
		expect(resumed.state).toBe("completed");
		expect(resumed.error).toBeUndefined();
	}, 90_000);
});

describe("resume", () => {
	test("resume is a recovery action", () => {
		expect(RECOVER_ACTIONS).toContain("resume");
		expect(RECOVER_ACTIONS).toContain("rollback");
	});

	test("resume continues a failed copy from the journal", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		await setFaults(env, { putDrop: 99 });
		const failed = await run(operationId, env.ctx());
		expect(failed.state).toBe("source-stopped");
		await setFaults(env, {});
		const resumed = await recover(operationId, "resume", env.ctx());
		expect(resumed.state).toBe("completed");
		await expectArrived(env);
	}, 90_000);

	test("resume after a cancel re-stages and completes", async () => {
		const env = await setup();
		const hub = startHub();
		hub.onEvent = (event) => {
			if (event.progress?.phase === "transferring-archive") hub.addCommand("cancel");
		};
		const operationId = await commit(env, await planFor(env), { hub });
		const cancelled = await run(operationId, env.ctx());
		expect(cancelled.state).toBe("source-stopped");
		expect(cancelled.error?.code).toBe("cancelled");
		hub.onEvent = undefined;
		const resumed = await recover(operationId, "resume", env.ctx());
		expect(resumed.state).toBe("completed");
		await expectArrived(env);
	}, 90_000);

	test("resume is refused once the session was published", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		await setFaults(env, { sshDrop: { op: "launch", times: 1 } });
		expect((await run(operationId, env.ctx())).state).toBe("published");
		const refused = await recover(operationId, "resume", env.ctx());
		expect(refused.state).toBe("published");
		expect(refused.error?.code).toBe("launch-uncertain");
		expect(helperOps(env).filter((op) => op === "launch")).toHaveLength(1);
	}, 90_000);
});

describe("arrival checks", () => {
	test("an arrival from a different host is not accepted until the host matches", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		await setFaults(env, { ompcNoArrival: true });
		const timing = { ...FAST, arrivalTimeoutMs: 300 };
		expect((await run(operationId, env.ctx({ timing }))).state).toBe("destination-starting");

		await writeArrival(env, operationId, "other@elsewhere");
		const wrong = await recover(operationId, "retry-launch", env.ctx({ timing }));
		expect(wrong.state).toBe("destination-starting");
		expect(wrong.error).toMatchObject({ code: "arrival-timeout", message: "The destination did not start in time." });

		await writeArrival(env, operationId, "user@worker-host");
		const right = await recover(operationId, "retry-launch", env.ctx({ timing }));
		expect(right.state).toBe("completed");
	}, 90_000);

	test("an arrival whose session already exited still completes the operation", async () => {
		const env = await setup();
		const hub = startHub();
		const operationId = await commit(env, await planFor(env), { hub });
		await setFaults(env, {
			override: { "verify-arrival": { ok: true, arrived: true, exited: true, hostId: "user@worker-host", label: "proj.chat", pid: 1 } },
		});
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		const completed = hub.events.find((event) => event.state === "completed");
		expect(completed?.detail).toContain("already exited");
		expect(completed?.progress?.exited).toBe(true);
		await expectSourceUntouched(env);
	}, 90_000);
});

describe("status and handed-over recovery", () => {
	test("status reads the worker lock without taking it, and recover requests queue as separate files", async () => {
		const env = await setup();
		const operationId = await commit(env, await planFor(env));
		expect((await run(operationId, env.ctx())).state).toBe("completed");
		const journal = new OperationJournal(env.journalDir);
		const lock = await journal.acquireWorkerLock(operationId);
		try {
			expect((await status(operationId, env.ctx())).workerActive).toBe(true);
			await expect(journal.acquireWorkerLock(operationId)).rejects.toMatchObject({ code: "worker-active" });
			const first = await recover(operationId, "cleanup", env.ctx());
			const second = await recover(operationId, "resume", env.ctx());
			expect(first.handedOver).toBe(true);
			expect(second.handedOver).toBe(true);
			const files = await readdir(join(env.journalDir, operationId, "recover-requests"));
			expect(files).toHaveLength(2);
			expect(new Set(files).size).toBe(2);
		} finally {
			await lock.release();
		}
		const after = await status(operationId, env.ctx());
		expect(after.workerActive).toBe(false);
		// A status probe never leaves a lock behind that blocks a worker.
		await (await journal.acquireWorkerLock(operationId)).release();
	}, 90_000);

	test("a recover command from the hub is persisted before it is acknowledged and consumed afterwards", async () => {
		const env = await setup();
		const hub = startHub();
		hub.onEvent = (event) => {
			if (event.progress?.phase === "transferring-archive") hub.addCommand("cancel");
			if (event.error?.code === "cancelled" && !hub.commands.some((command) => command.type === "recover")) {
				hub.addCommand("recover", { action: "rollback" });
			}
		};
		const operationId = await commit(env, await planFor(env), { hub });
		expect((await run(operationId, env.ctx({ awaitRecovery: true }))).state).toBe("rolled-back");
		expect(await readdir(join(env.journalDir, operationId, "recover-requests"))).toEqual([]);
		expect(hub.commands.every((command) => command.acked)).toBe(true);
	}, 90_000);
});

describe("rollback request", () => {
	test("the destination rollback carries the session id", async () => {
		const env = await setup();
		const owner = await startOwner();
		const operationId = await commit(env, await planFor(env, { pid: owner.pid }), { pid: owner.pid });
		await Promise.all([run(operationId, env.ctx()), fakeExtension(env, operationId, owner, { ok: false, reasons: ["busy"] })]);
		const rollback = relayLogEntries(env).find((entry) => entry.helper === "rollback");
		expect(rollback?.request.sessionId).toBe(SESSION_ID);
	}, 90_000);
});
