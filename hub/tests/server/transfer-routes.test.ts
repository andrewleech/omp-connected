import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentConn, AgentRegistry } from "@/server/agent-registry";
import { allowsMutationOrigin } from "@/server/index";
import { FILE_CHUNK_BYTES } from "@/server/session-rpc-routes";
import { DEST_CACHE_MS } from "@/server/transfer-destinations";
import { MAX_HELPER_REQUEST } from "@/server/transfer-relay";
import {
  type TransferRoutesOptions,
  transferRoutes,
} from "@/server/transfer-routes";
import { TransferStore, verifierOf } from "@/server/transfer-store";
import {
  SESSION_TRANSFER_FEATURE,
  TRANSFER_ABANDON_AFTER_MS,
  TRANSFER_DEST_FEATURE,
  TRANSFER_PLAN_TOKEN_TTL_MS,
  TRANSFER_RETENTION_MS,
  TRANSFER_TOKEN_TTL_MS,
  type TransferCommitParams,
  type TransferDestination,
  type TransferPlanCredential,
  type TransferView,
} from "@/server/types";

const HOST = "user@hub-host";
/** The destination host of the transfers; it has one agent, `dest-1`. */
const DEST_HOST = "user@worker-host";
const SESSIONS = `http://localhost/api/hosts/${HOST}/sessions`;
const TRANSFERS = "http://localhost/api/transfers";
const PUBLIC_ORIGIN = "https://hub-host.example";
const START = 1_700_000_000_000;

/** Thrown by a fake handler to reply with a JSON-RPC error. */
class RpcFault {
  constructor(
    readonly code: number,
    readonly message: string,
  ) {}
}

interface Call {
  method: string;
  params: Json;
}

type MethodHandler = (params: Json, env: Env) => unknown;
type Handlers = Record<string, MethodHandler>;
type Json = Record<string, unknown>;

/** The operation block of a transfer.commit request. */
function operationIn(params: Json): TransferCommitParams["operation"] {
  return params.operation as TransferCommitParams["operation"];
}

function operationOf(
  call: Call | undefined,
): TransferCommitParams["operation"] {
  return operationIn(call?.params ?? {});
}

interface Env {
  registry: AgentRegistry;
  store: TransferStore;
  app: { handle(request: Request): Promise<Response> };
  calls: Call[];
  /** What the destination host's agent received. */
  destCalls: Call[];
  dir: string;
  clock: { now: number };
}

interface Started {
  id: string;
  token: string;
  renewalSecret: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const defaults: Handlers = {
  "collab.list": () => ({
    sessions: [
      { instanceId: "inst-1", sessionId: "sess-1" },
      { instanceId: "inst-2", sessionId: "sess-2" },
    ],
  }),
  "transfer.plan": (params) => ({
    planId: "plan-1",
    digest: "digest-1",
    plan: { entries: [] },
    preflight: { ok: true },
    destinationPath: params.destinationPath ?? "/home/user/project",
    destinationHome: "/home/user",
  }),
  "transfer.commit": (params) => ({ operationId: operationIn(params).id }),
};

/** What a destination host's session answers unless a test says otherwise. */
const destDefaults: Handlers = {
  "transfer.dest.info": () => ({
    home: "/home/user",
    hostId: DEST_HOST,
    acceptIncoming: true,
    allowedRoots: ["~"],
    hasHelper: true,
  }),
  "transfer.helper": (params) => ({ ok: true, echo: params.request }),
  "transfer.put": (params) => ({
    ok: true,
    size:
      Number(params.offset) + Buffer.from(String(params.data), "base64").length,
  }),
};

/** The fake agents' connections by instance id, for tests that drop one. */
const connections = new Map<string, AgentConn>();

function registerAgent(
  registry: AgentRegistry,
  handler: (method: string, params: Json) => unknown,
  features: string[],
  instanceId = "inst-1",
  hostId = HOST,
): Call[] {
  const calls: Call[] = [];
  const conn: AgentConn = {
    send: (data) => {
      const frame = JSON.parse(data) as Call & { id: string };
      calls.push({ method: frame.method, params: frame.params });
      void (async () => {
        try {
          const result = await handler(frame.method, frame.params);
          registry.resolveHostCall(frame.id, result, undefined);
        } catch (err) {
          if (!(err instanceof RpcFault)) throw err;
          registry.resolveHostCall(frame.id, undefined, {
            code: err.code,
            message: err.message,
          });
        }
      })();
    },
    close: () => {},
  };
  registry.register(
    { hostId, instanceId, pid: 1, cwd: "/work", features },
    conn,
  );
  connections.set(instanceId, conn);
  return calls;
}

interface SetupOptions {
  features?: string[];
  routes?: TransferRoutesOptions;
  /** Destination host handlers over `destDefaults`. */
  dest?: Handlers;
  /** Features of the destination agent; `null` registers none. */
  destFeatures?: string[] | null;
}

function setup(over: Handlers = {}, options: SetupOptions = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "omp-hub-transfers-"));
  dirs.push(dir);
  const registry = new AgentRegistry();
  const env = { registry, dir, clock: { now: START } } as Env;
  env.calls = registerAgent(
    registry,
    (method, params) => {
      const handler = over[method] ?? defaults[method];
      if (!handler) throw new RpcFault(-32601, `unknown method '${method}'`);
      return handler(params, env);
    },
    options.features ?? ["session.v1", SESSION_TRANSFER_FEATURE],
  );
  env.destCalls = [];
  if (options.destFeatures !== null)
    env.destCalls = registerAgent(
      registry,
      (method, params) => {
        const handler = options.dest?.[method] ?? destDefaults[method];
        if (!handler) throw new RpcFault(-32601, `unknown method '${method}'`);
        return handler(params, env);
      },
      options.destFeatures ?? ["session.v1", TRANSFER_DEST_FEATURE],
      "dest-1",
      DEST_HOST,
    );
  env.store = new TransferStore(dir, () => env.clock.now);
  env.app = transferRoutes(registry, env.store, {
    publicOrigin: PUBLIC_ORIGIN,
    now: () => env.clock.now,
    ...options.routes,
  });
  return env;
}

async function json(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

function request(
  url: string,
  method: string,
  body?: unknown,
  bearer?: string,
): Request {
  return new Request(url, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const commitBody = {
  destination: DEST_HOST,
  planId: "plan-1",
  planDigest: "digest-1",
  projectMode: "session-only",
};

function sessionPost(
  env: Env,
  route: string,
  body: unknown = {},
  instance = "inst-1",
) {
  return env.app.handle(
    request(`${SESSIONS}/${instance}/transfer/${route}`, "POST", body),
  );
}

/** Commits a transfer and returns the secrets the extension received. */
async function start(env: Env): Promise<Started> {
  const response = await sessionPost(env, "commit", commitBody);
  expect(response.status).toBe(200);
  const { operationId } = await json(response);
  const call = env.calls.filter((c) => c.method === "transfer.commit").at(-1);
  const { token, renewalSecret } = operationOf(call);
  return { id: operationId as string, token, renewalSecret };
}

function worker(
  env: Env,
  id: string,
  route: string,
  options: { method?: string; body?: unknown; bearer?: string } = {},
) {
  return env.app.handle(
    request(
      `${TRANSFERS}/${id}/worker/${route}`,
      options.method ?? "POST",
      options.body,
      options.bearer,
    ),
  );
}

function event(env: Env, started: Started, body: unknown) {
  return worker(env, started.id, "events", { body, bearer: started.token });
}

describe("transfer-routes: forwarding and gates", () => {
  test("answers 501 without calling the session when the feature is absent", async () => {
    const env = setup({}, { features: ["session.v1"] });
    for (const [route, body] of [
      ["destinations", {}],
      ["plan", { destination: DEST_HOST }],
      ["commit", commitBody],
    ] as const) {
      const response = await sessionPost(env, route, body);
      expect(response.status).toBe(501);
      expect((await json(response)).error).toContain(SESSION_TRANSFER_FEATURE);
    }
    expect(env.calls).toEqual([]);
    expect(env.store.list()).toEqual([]);
  });

  test("404 for a session that is not connected and 400 for a bad instance id", async () => {
    const env = setup();
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST }, "other"))
        .status,
    ).toBe(404);
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST }, "in.st"))
        .status,
    ).toBe(400);
  });

  test("control access is enforced by the extension: forbidden answers 403", async () => {
    const forbid = () => {
      throw new RpcFault(-32003, "control access required");
    };
    const env = setup({
      "transfer.plan": forbid,
      "transfer.commit": forbid,
    });
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST })).status,
    ).toBe(403);
    const commit = await sessionPost(env, "commit", commitBody);
    expect(commit.status).toBe(403);
    expect(await json(commit)).toEqual({ error: "control access required" });
    expect(env.store.list()).toEqual([]);
  });

  test("plan forwards the destination fields and a plan credential, and relays the result", async () => {
    const env = setup();
    const plan = await sessionPost(env, "plan", {
      destination: DEST_HOST,
      projectMode: "update",
      destinationPath: "~/project",
    });
    expect(plan.status).toBe(200);
    expect(await json(plan)).toEqual({
      planId: "plan-1",
      digest: "digest-1",
      plan: { entries: [] },
      preflight: { ok: true },
      destinationPath: "~/project",
      destinationHome: "/home/user",
    });
    expect(env.calls).toEqual([
      {
        method: "transfer.plan",
        params: {
          destination: DEST_HOST,
          projectMode: "update",
          destinationPath: "~/project",
          planCredential: {
            id: expect.stringMatching(/^plan-/),
            token: expect.any(String),
            expiresAt: START + TRANSFER_PLAN_TOKEN_TTL_MS,
            hubUrl: PUBLIC_ORIGIN,
          },
        },
      },
    ]);
  });

  test("plan and commit bodies are validated before any call", async () => {
    const env = setup();
    for (const body of [
      {},
      { destination: "a b" },
      { destination: DEST_HOST, projectMode: "overwrite" },
      { destination: DEST_HOST, destinationPath: "bad\u0000path" },
      { destination: DEST_HOST, destinationPath: "relative/path" },
      { destination: DEST_HOST, destinationPath: "~other/path" },
      { destination: DEST_HOST, destinationPath: 7 },
    ])
      expect((await sessionPost(env, "plan", body)).status).toBe(400);
    for (const body of [
      { ...commitBody, planId: "" },
      { ...commitBody, projectMode: "x" },
      { ...commitBody, destination: "a b" },
      { ...commitBody, destinationPath: "relative/path" },
      { ...commitBody, acceptIncomplete: "yes" },
    ])
      expect((await sessionPost(env, "commit", body)).status).toBe(400);
    expect(env.calls).toEqual([]);
  });

  test("plan and commit use their own deadlines", async () => {
    const hang = () => new Promise(() => {});
    const env = setup(
      { "transfer.plan": hang, "transfer.commit": hang },
      { routes: { planTimeoutMs: 20, commitTimeoutMs: 20 } },
    );
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST })).status,
    ).toBe(504);
    expect((await sessionPost(env, "commit", commitBody)).status).toBe(504);
  });

  test("dashboard mutations are rate limited; worker routes are not", async () => {
    const env = setup();
    const started = await start(env);
    for (let i = 0; i < 19; i++)
      expect((await sessionPost(env, "destinations")).status).toBe(200);
    expect((await sessionPost(env, "destinations")).status).toBe(429);
    for (let i = 0; i < 40; i++)
      expect(
        (
          await worker(env, started.id, "commands", {
            method: "GET",
            bearer: started.token,
          })
        ).status,
      ).toBe(200);
  });
});

describe("transfer-routes: commit", () => {
  test("creates the operation and forwards the secrets to the session", async () => {
    const env = setup();
    const response = await sessionPost(env, "commit", {
      ...commitBody,
      destinationPath: "~/project",
      acceptIncomplete: true,
    });
    expect(response.status).toBe(200);
    const body = await json(response);
    const id = body.operationId as string;
    expect(Object.keys(body)).toEqual(["operationId"]);

    const call = env.calls.find((c) => c.method === "transfer.commit");
    expect(call?.params).toEqual({
      planId: "plan-1",
      planDigest: "digest-1",
      destination: DEST_HOST,
      destinationPath: "~/project",
      projectMode: "session-only",
      acceptIncomplete: true,
      operation: {
        id,
        token: expect.any(String),
        renewalSecret: expect.any(String),
        hubUrl: PUBLIC_ORIGIN,
      },
    });
    const { token, renewalSecret } = operationOf(call);
    expect(token).not.toBe(renewalSecret);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(Buffer.from(renewalSecret, "base64url")).toHaveLength(32);

    const view = env.store.view(id);
    expect(view).toMatchObject({
      id,
      sessionId: "sess-1",
      host: HOST,
      instance: "inst-1",
      destination: DEST_HOST,
      state: "prepared",
      lastConfirmedState: "prepared",
      planDigest: "digest-1",
      projectMode: "session-only",
      finished: false,
      commands: [],
    });
    expect(view?.history).toHaveLength(1);
    expect(env.store.checkToken(id, token)).toBe("ok");
    expect(env.store.checkRenewal(id, renewalSecret)).toBe(true);
  });

  test("the state file holds verifiers, never the secrets", async () => {
    const env = setup();
    const started = await start(env);
    const file = readFileSync(join(env.dir, "transfers.json"), "utf8");
    expect(file).not.toContain(started.token);
    expect(file).not.toContain(started.renewalSecret);
    expect(file).toContain(verifierOf(started.token));
    expect(file).toContain(verifierOf(started.renewalSecret));
  });

  test("hub URL falls back to the request origin without a public origin", async () => {
    const env = setup({}, { routes: { publicOrigin: null } });
    await start(env);
    const call = env.calls.find((c) => c.method === "transfer.commit");
    expect(operationOf(call).hubUrl).toBe("http://localhost");
  });

  test("a second commit for the same session answers 409", async () => {
    const env = setup();
    const first = await start(env);
    const second = await sessionPost(env, "commit", commitBody);
    expect(second.status).toBe(409);
    expect((await json(second)).error).toContain(first.id);
    expect(
      env.calls.filter((c) => c.method === "transfer.commit"),
    ).toHaveLength(1);
    expect(env.store.list()).toHaveLength(1);
  });

  test("concurrent commits for one session create one operation", async () => {
    const gate = Promise.withResolvers<void>();
    const env = setup({
      "transfer.commit": async (params) => {
        await gate.promise;
        return { operationId: operationIn(params).id };
      },
    });
    const first = sessionPost(env, "commit", commitBody);
    const second = sessionPost(env, "commit", commitBody);
    // The winner's RPC is blocked, so only the refused request can answer.
    const refused = await Promise.race([first, second]);
    expect(refused.status).toBe(409);
    gate.resolve();
    const statuses = [(await first).status, (await second).status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(env.store.list()).toHaveLength(1);
  });

  test("a finished or terminal operation no longer blocks the session", async () => {
    const env = setup();
    const first = await start(env);
    await event(env, first, { state: "completed" });
    const second = await sessionPost(env, "commit", commitBody);
    expect(second.status).toBe(200);
  });

  test("an RPC failure removes the operation and frees the session", async () => {
    let fail = true;
    const env = setup({
      "transfer.commit": (params) => {
        if (fail)
          throw new RpcFault(
            -32006,
            `busy; token ${operationIn(params).token} rejected`,
          );
        return { operationId: operationIn(params).id };
      },
    });
    const response = await sessionPost(env, "commit", commitBody);
    expect(response.status).toBe(409);
    const token = operationOf(
      env.calls.find((c) => c.method === "transfer.commit"),
    ).token;
    expect(JSON.stringify(await json(response))).not.toContain(token);
    expect(env.store.list()).toEqual([]);
    expect(
      JSON.parse(readFileSync(join(env.dir, "transfers.json"), "utf8"))
        .transfers,
    ).toEqual([]);

    fail = false;
    expect((await sessionPost(env, "commit", commitBody)).status).toBe(200);
  });

  test("a failure after the worker reported in keeps the operation", async () => {
    const env = setup({
      "transfer.commit": async (params, e) => {
        const reported = await e.app.handle(
          request(
            `${TRANSFERS}/${operationIn(params).id}/worker/events`,
            "POST",
            { state: "source-stopping" },
            operationIn(params).token,
          ),
        );
        expect(reported.status).toBe(200);
        throw new RpcFault(-32006, "late failure");
      },
    });
    const response = await sessionPost(env, "commit", commitBody);
    expect(response.status).toBe(200);
    const { operationId } = await json(response);
    expect(env.store.view(operationId as string)?.state).toBe(
      "source-stopping",
    );
  });

  test("a session missing from the host's list answers 404 without creating an operation", async () => {
    const env = setup({ "collab.list": () => ({ sessions: [] }) });
    expect((await sessionPost(env, "commit", commitBody)).status).toBe(404);
    expect(env.store.list()).toEqual([]);
  });
});

describe("transfer-routes: worker auth", () => {
  test("a correct token is accepted; missing, wrong and foreign tokens are not", async () => {
    const env = setup();
    registerAgent(
      env.registry,
      (method, params) => defaults[method]?.(params, env),
      ["session.v1", SESSION_TRANSFER_FEATURE],
      "inst-2",
    );
    const a = await start(env);
    const bResponse = await sessionPost(env, "commit", commitBody, "inst-2");
    expect(bResponse.status).toBe(200);
    const bId = (await json(bResponse)).operationId as string;

    expect((await event(env, a, { state: "source-stopping" })).status).toBe(
      200,
    );
    const missing = await worker(env, a.id, "events", {
      body: { state: "staged" },
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    const wrong = await worker(env, a.id, "events", {
      body: { state: "staged" },
      bearer: "nope",
    });
    expect(wrong.status).toBe(401);
    expect((await json(wrong)).code).toBe("token-invalid");
    const foreign = await worker(env, bId, "events", {
      body: { state: "staged" },
      bearer: a.token,
    });
    expect(foreign.status).toBe(401);
    expect(env.store.view(a.id)?.state).toBe("source-stopping");
    expect(env.store.view(bId)?.state).toBe("prepared");
  });

  test("an unknown operation answers 404 on every worker route", async () => {
    const env = setup();
    for (const [route, method] of [
      ["events", "POST"],
      ["commands", "GET"],
      ["commands/1/ack", "POST"],
      ["renew", "POST"],
      ["finish", "POST"],
    ] as const) {
      const response = await worker(env, "missing", route, {
        method,
        bearer: "x",
        body: method === "POST" ? { state: "staged" } : undefined,
      });
      expect(response.status).toBe(404);
    }
  });

  test("an expired token answers 401 token-expired and renewal issues a fresh one", async () => {
    const env = setup();
    const started = await start(env);
    env.clock.now += TRANSFER_TOKEN_TTL_MS - 1;
    expect(
      (await event(env, started, { state: "source-stopping" })).status,
    ).toBe(200);
    env.clock.now += 1;
    const expired = await event(env, started, { state: "source-stopped" });
    expect(expired.status).toBe(401);
    expect((await json(expired)).code).toBe("token-expired");
    const wrongAfterExpiry = await worker(env, started.id, "events", {
      body: { state: "staged" },
      bearer: "nope",
    });
    expect((await json(wrongAfterExpiry)).code).toBe("token-invalid");

    const renewed = await worker(env, started.id, "renew", {
      bearer: started.renewalSecret,
    });
    expect(renewed.status).toBe(200);
    expect(renewed.headers.get("cache-control")).toBe("no-store");
    const { token, expiresAt } = await json(renewed);
    expect(expiresAt).toBe(env.clock.now + TRANSFER_TOKEN_TTL_MS);
    expect(token).not.toBe(started.token);

    expect(
      (
        await worker(env, started.id, "events", {
          body: { state: "source-stopped" },
          bearer: token as string,
        })
      ).status,
    ).toBe(200);
    expect((await event(env, started, { state: "staged" })).status).toBe(401);
  });

  test("renewal needs the renewal secret, not the worker token", async () => {
    const env = setup();
    const started = await start(env);
    for (const bearer of [started.token, "nope", undefined]) {
      const response = await worker(env, started.id, "renew", { bearer });
      expect(response.status).toBe(401);
      expect((await json(response)).code).toBe("renewal-invalid");
    }
    expect(env.store.checkToken(started.id, started.token)).toBe("ok");
  });

  test("finish revokes the renewal secret", async () => {
    const env = setup();
    const started = await start(env);
    const renewed = await worker(env, started.id, "renew", {
      bearer: started.renewalSecret,
    });
    expect(renewed.status).toBe(200);
    const { token } = await json(renewed);

    const finish = await worker(env, started.id, "finish", {
      bearer: token as string,
    });
    expect(finish.status).toBe(200);
    expect(env.store.view(started.id)?.finished).toBe(true);
    const again = await worker(env, started.id, "renew", {
      bearer: started.renewalSecret,
    });
    expect(again.status).toBe(401);
    expect((await json(again)).code).toBe("renewal-invalid");
    expect(env.store.checkRenewal(started.id, started.renewalSecret)).toBe(
      false,
    );
    expect(
      JSON.parse(readFileSync(join(env.dir, "transfers.json"), "utf8"))
        .transfers[0].renewalVerifier,
    ).toBe("");
    // Repeating finish is harmless.
    expect(
      (await worker(env, started.id, "finish", { bearer: token as string }))
        .status,
    ).toBe(200);
  });
});

describe("transfer-routes: worker events", () => {
  test("records state, detail, error and progress", async () => {
    const env = setup();
    const started = await start(env);
    const first = await event(env, started, {
      state: "source-stopping",
      detail: "waiting for idle",
      progress: { phase: "stop" },
    });
    expect(await json(first)).toEqual({ ok: true, applied: true });
    expect(env.store.view(started.id)).toMatchObject({
      state: "source-stopping",
      lastConfirmedState: "source-stopping",
      progress: { phase: "stop" },
    });

    await event(env, started, {
      state: "aborting",
      error: { code: "ssh", message: "connection lost" },
    });
    const failed = env.store.view(started.id);
    expect(failed?.state).toBe("aborting");
    expect(failed?.lastConfirmedState).toBe("source-stopping");
    expect(failed?.error).toMatchObject({
      code: "ssh",
      message: "connection lost",
    });
    expect(failed?.history.map((h) => h.state)).toEqual([
      "prepared",
      "source-stopping",
      "aborting",
    ]);
    expect(failed?.history[1]?.detail).toBe("waiting for idle");

    await event(env, started, { state: "rolled-back" });
    const done = env.store.view(started.id);
    expect(done?.error).toBeUndefined();
    expect(done?.lastConfirmedState).toBe("rolled-back");
  });

  test("replayed events change nothing", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "source-stopping" });
    const before = env.store.view(started.id);
    env.clock.now += 1000;
    const replay = await event(env, started, { state: "source-stopping" });
    expect(await json(replay)).toEqual({ ok: true, applied: false });
    expect(env.store.view(started.id)).toEqual(before);

    const error = { state: "aborting", error: { code: "x", message: "y" } };
    await event(env, started, error);
    const withError = env.store.view(started.id);
    env.clock.now += 1000;
    await event(env, started, error);
    expect(env.store.view(started.id)).toEqual(withError);
  });

  test("a terminal state never changes and a state regression is dropped", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "completed" });
    const before = env.store.view(started.id);
    for (const state of ["prepared", "publishing", "aborting", "rolled-back"]) {
      const response = await event(env, started, { state });
      expect(await json(response)).toEqual({ ok: true, applied: false });
    }
    expect(env.store.view(started.id)).toEqual(before);

    await event(env, started, {
      state: "aborting",
      error: { code: "x", message: "y" },
      progress: { phase: "cleanup" },
    });
    const after = env.store.view(started.id);
    expect(after?.state).toBe("completed");
    expect(after?.history).toEqual(before?.history);
  });

  test("a terminal operation takes error and progress reports until the worker finishes", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "rolled-back" });
    const report = {
      state: "rolled-back",
      error: { code: "restore-failed", message: "destination edited" },
      progress: { phase: "restore" },
    };
    expect(await json(await event(env, started, report))).toEqual({
      ok: true,
      applied: true,
    });
    const reported = env.store.view(started.id);
    expect(reported).toMatchObject({
      state: "rolled-back",
      lastConfirmedState: "rolled-back",
      error: { code: "restore-failed", message: "destination edited" },
      progress: { phase: "restore" },
    });
    expect(reported?.history.map((h) => h.state)).toEqual([
      "prepared",
      "rolled-back",
    ]);

    // Repeats and state-only events change nothing and do not clear the error.
    for (const body of [
      report,
      { state: "rolled-back" },
      { state: "prepared" },
    ])
      expect(await json(await event(env, started, body))).toEqual({
        ok: true,
        applied: false,
      });
    expect(env.store.view(started.id)).toEqual(reported);

    await worker(env, started.id, "finish", { bearer: started.token });
    const finished = env.store.view(started.id);
    const late = await event(env, started, {
      state: "rolled-back",
      error: { code: "late", message: "after finish" },
      progress: { phase: "late" },
    });
    expect(await json(late)).toEqual({ ok: true, applied: false });
    expect(env.store.view(started.id)).toEqual(finished);
  });

  test("a same-state event with only progress keeps the error and the confirmed state", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "source-stopping" });
    await event(env, started, {
      state: "aborting",
      error: { code: "x", message: "y" },
    });
    const failed = env.store.view(started.id);
    expect(failed?.lastConfirmedState).toBe("source-stopping");

    const refused = await event(env, started, {
      state: "aborting",
      progress: { recoveryRefused: "live-owner" },
    });
    expect(await json(refused)).toEqual({ ok: true, applied: true });
    expect(env.store.view(started.id)).toMatchObject({
      state: "aborting",
      lastConfirmedState: "source-stopping",
      error: { code: "x", message: "y" },
      progress: { recoveryRefused: "live-owner" },
    });

    // Without progress the same state confirms and clears the error.
    await event(env, started, { state: "aborting" });
    const cleared = env.store.view(started.id);
    expect(cleared?.error).toBeUndefined();
    expect(cleared?.lastConfirmedState).toBe("aborting");
  });

  test("a state change with progress clears the error and confirms the new state", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, {
      state: "aborting",
      error: { code: "x", message: "y" },
    });
    await event(env, started, {
      state: "rolled-back",
      progress: { phase: "done" },
    });
    const view = env.store.view(started.id);
    expect(view?.error).toBeUndefined();
    expect(view?.lastConfirmedState).toBe("rolled-back");
    expect(view?.progress).toEqual({ phase: "done" });
  });

  test("invalid payloads answer 400 and change nothing", async () => {
    const env = setup();
    const started = await start(env);
    for (const body of [
      {},
      { state: "unknown" },
      { state: "staged", detail: "" },
      { state: "staged", error: { code: "x" } },
      { state: "staged", progress: "text" },
      { state: "staged", progress: { blob: "x".repeat(9000) } },
    ])
      expect((await event(env, started, body)).status).toBe(400);
    expect(env.store.view(started.id)?.state).toBe("prepared");
  });
});

describe("transfer-routes: commands", () => {
  async function post(env: Env, id: string, action: string, body?: unknown) {
    return env.app.handle(
      request(`${TRANSFERS}/${id}/${action}`, "POST", body),
    );
  }
  function commands(env: Env, started: Started, after = 0) {
    return worker(env, started.id, `commands?after=${after}`, {
      method: "GET",
      bearer: started.token,
    });
  }

  test("cancel and recover append ordered commands the worker reads and acknowledges", async () => {
    const env = setup();
    const started = await start(env);
    expect((await commands(env, started)).status).toBe(200);
    expect(await json(await commands(env, started))).toEqual({ commands: [] });

    const cancel = await post(env, started.id, "cancel");
    expect(cancel.status).toBe(200);
    expect(
      ((await json(cancel)) as unknown as TransferView).commands.map(
        (c) => c.seq,
      ),
    ).toEqual([1]);
    const recover = await post(env, started.id, "recover", {
      action: "restore-project",
    });
    expect(recover.status).toBe(200);

    expect(await json(await commands(env, started))).toEqual({
      commands: [
        { seq: 1, type: "cancel", payload: {} },
        { seq: 2, type: "recover", payload: { action: "restore-project" } },
      ],
    });
    expect(await json(await commands(env, started, 1))).toEqual({
      commands: [
        { seq: 2, type: "recover", payload: { action: "restore-project" } },
      ],
    });

    const ack = await worker(env, started.id, "commands/1/ack", {
      bearer: started.token,
    });
    expect(await json(ack)).toEqual({ ok: true });
    expect(
      (
        await worker(env, started.id, "commands/1/ack", {
          bearer: started.token,
        })
      ).status,
    ).toBe(200);
    expect(await json(await commands(env, started))).toEqual({
      commands: [
        { seq: 2, type: "recover", payload: { action: "restore-project" } },
      ],
    });
    expect(env.store.view(started.id)?.commands[0]?.ackedAt).toBeString();
    expect(env.store.view(started.id)?.commands[1]?.ackedAt).toBeUndefined();
  });

  test("a waiting identical command is not queued twice; later ones get new sequence numbers", async () => {
    const env = setup();
    const started = await start(env);
    await post(env, started.id, "cancel");
    await post(env, started.id, "cancel");
    expect(env.store.view(started.id)?.commands).toHaveLength(1);
    await worker(env, started.id, "commands/1/ack", { bearer: started.token });
    await post(env, started.id, "cancel");
    expect(env.store.view(started.id)?.commands.map((c) => c.seq)).toEqual([
      1, 2,
    ]);
  });

  test("ack and query validation", async () => {
    const env = setup();
    const started = await start(env);
    expect(
      (
        await worker(env, started.id, "commands/9/ack", {
          bearer: started.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await worker(env, started.id, "commands/0/ack", {
          bearer: started.token,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await worker(env, started.id, "commands/x/ack", {
          bearer: started.token,
        })
      ).status,
    ).toBe(400);
    expect((await commands(env, started, -1)).status).toBe(400);
    expect(
      (
        await worker(env, started.id, "commands?after=abc", {
          method: "GET",
          bearer: started.token,
        })
      ).status,
    ).toBe(400);
    expect(
      (await worker(env, started.id, "commands", { method: "GET" })).status,
    ).toBe(401);
  });

  test("recover validates its action; unknown ids answer 404", async () => {
    const env = setup();
    const started = await start(env);
    for (const body of [undefined, {}, { action: "format-disk" }])
      expect((await post(env, started.id, "recover", body)).status).toBe(400);
    expect(env.store.view(started.id)?.commands).toEqual([]);
    for (const action of ["cancel", "recover"])
      expect(
        (await post(env, "missing", action, { action: "cleanup" })).status,
      ).toBe(404);
  });

  test.each([
    "resume",
    "retry-launch",
    "rollback-source",
    "restore-project",
    "cleanup",
  ])(
    "recover accepts the %s action and queues it for the worker",
    async (action) => {
      const env = setup();
      const started = await start(env);
      await event(env, started, { state: "source-stopping" });
      const response = await post(env, started.id, "recover", { action });
      expect(response.status).toBe(200);
      expect(
        await json(
          await worker(env, started.id, "commands", {
            method: "GET",
            bearer: started.token,
          }),
        ),
      ).toEqual({
        commands: [{ seq: 1, type: "recover", payload: { action } }],
      });
    },
  );

  test("cancel on a terminal operation answers 409", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "completed" });
    const response = await post(env, started.id, "cancel");
    expect(response.status).toBe(409);
    expect(env.store.view(started.id)?.commands).toEqual([]);
  });

  test("commands for a finished operation answer 409", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "rolled-back" });
    await worker(env, started.id, "finish", { bearer: started.token });
    expect(
      (await post(env, started.id, "recover", { action: "cleanup" })).status,
    ).toBe(409);
    expect((await post(env, started.id, "cancel")).status).toBe(409);
  });
});

describe("transfer-routes: read and broadcast", () => {
  test("GET never exposes verifiers or secrets", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, {
      state: "staged",
      error: { code: "x", message: "y" },
    });
    const renewed = await worker(env, started.id, "renew", {
      bearer: started.renewalSecret,
    });
    const { token } = await json(renewed);

    const list = await env.app.handle(new Request(TRANSFERS));
    const detail = await env.app.handle(
      new Request(`${TRANSFERS}/${started.id}`),
    );
    expect(list.status).toBe(200);
    expect(detail.status).toBe(200);
    const texts = [await list.text(), await detail.text()];
    for (const text of texts) {
      for (const secret of [
        started.token,
        started.renewalSecret,
        token as string,
      ])
        expect(text).not.toContain(secret);
      for (const secret of [
        started.token,
        started.renewalSecret,
        token as string,
      ])
        expect(text).not.toContain(verifierOf(secret));
      expect(text).not.toMatch(/erifier|tokenExpiresAt/);
    }
    expect(JSON.parse(texts[1] as string)).toMatchObject({
      id: started.id,
      state: "staged",
    });
    expect(JSON.parse(texts[0] as string)).toHaveLength(1);
  });

  test("GET of an unknown operation answers 404", async () => {
    const env = setup();
    expect(
      (await env.app.handle(new Request(`${TRANSFERS}/missing`))).status,
    ).toBe(404);
  });

  test("every change is announced with the view, including cancel and ack", async () => {
    const env = setup();
    const seen: TransferView[] = [];
    env.store.onChange((view) => seen.push(view));
    const started = await start(env);
    expect(seen.map((v) => v.state)).toEqual(["prepared"]);

    await event(env, started, { state: "source-stopping" });
    await env.app.handle(request(`${TRANSFERS}/${started.id}/cancel`, "POST"));
    await worker(env, started.id, "commands/1/ack", { bearer: started.token });
    await worker(env, started.id, "finish", { bearer: started.token });
    expect(seen.map((v) => [v.state, v.commands.length, v.finished])).toEqual([
      ["prepared", 0, false],
      ["source-stopping", 0, false],
      ["source-stopping", 1, false],
      ["source-stopping", 1, false],
      ["source-stopping", 1, true],
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/erifier/);
    expect(JSON.stringify(seen)).not.toContain(started.token);
  });
});

describe("TransferStore persistence", () => {
  test("active operations survive a reload with their credentials and commands", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "publishing" });
    await env.app.handle(
      request(`${TRANSFERS}/${started.id}/recover`, "POST", {
        action: "cleanup",
      }),
    );

    const reloaded = new TransferStore(env.dir, () => env.clock.now);
    expect(reloaded.list()).toEqual(env.store.list());
    expect(reloaded.checkToken(started.id, started.token)).toBe("ok");
    expect(reloaded.checkRenewal(started.id, started.renewalSecret)).toBe(true);
    expect(reloaded.pendingCommands(started.id, 0)).toHaveLength(1);

    const app = transferRoutes(env.registry, reloaded, {
      publicOrigin: PUBLIC_ORIGIN,
    });
    const response = await app.handle(
      request(
        `${TRANSFERS}/${started.id}/worker/events`,
        "POST",
        { state: "source-departed" },
        started.token,
      ),
    );
    expect(response.status).toBe(200);
    expect(reloaded.view(started.id)?.state).toBe("source-departed");
    expect(
      (
        await app.handle(
          request(`${SESSIONS}/inst-1/transfer/commit`, "POST", commitBody),
        )
      ).status,
    ).toBe(409);
  });

  test("the state file is replaced atomically and holds only transfers.json", async () => {
    const env = setup();
    await start(env);
    expect(readdirSync(env.dir)).toEqual(["transfers.json"]);
    expect(
      JSON.parse(readFileSync(join(env.dir, "transfers.json"), "utf8")),
    ).toMatchObject({ version: 1 });
  });

  test.each([
    ["not JSON", "{not json"],
    ["a wrong shape", JSON.stringify({ version: 1, transfers: [{ id: "x" }] })],
    ["an unknown version", JSON.stringify({ version: 2, transfers: [] })],
  ])(
    "a file that is %s is renamed aside and the store starts empty",
    (_, content) => {
      const dir = mkdtempSync(join(tmpdir(), "omp-hub-transfers-"));
      dirs.push(dir);
      writeFileSync(join(dir, "transfers.json"), content);
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const store = new TransferStore(dir);
        expect(store.list()).toEqual([]);
        const files = readdirSync(dir);
        expect(files).toHaveLength(1);
        expect(files[0]).toStartWith("transfers.json.corrupt-");
        expect(readFileSync(join(dir, files[0] as string), "utf8")).toBe(
          content,
        );
        expect(log).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    },
  );

  test("a missing file starts empty without a log", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-hub-transfers-"));
    dirs.push(dir);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(new TransferStore(dir).list()).toEqual([]);
      expect(log).not.toHaveBeenCalled();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("transfer-routes: commit failures without a verdict", () => {
  test("a timeout keeps the operation and names it for a later abandon", async () => {
    const env = setup(
      { "transfer.commit": () => new Promise(() => {}) },
      { routes: { commitTimeoutMs: 20 } },
    );
    const response = await sessionPost(env, "commit", commitBody);
    expect(response.status).toBe(504);
    const body = await json(response);
    const [kept] = env.store.list();
    expect(env.store.list()).toHaveLength(1);
    expect(body.operationId).toBe(kept?.id);
    expect(body.error).toContain("may have started");
    expect(body.error).toContain("abandoned later");
    expect(kept).toMatchObject({ state: "prepared", workerStarted: false });
    const token = operationOf(
      env.calls.find((c) => c.method === "transfer.commit"),
    ).token;
    expect(JSON.stringify(body)).not.toContain(token);

    // The session stays blocked until the operation is abandoned.
    expect((await sessionPost(env, "commit", commitBody)).status).toBe(409);
    const abandoned = await env.app.handle(
      request(`${TRANSFERS}/${kept?.id}/abandon`, "POST"),
    );
    expect(abandoned.status).toBe(200);
  });

  test("a dropped connection keeps the operation and answers 502", async () => {
    const env = setup({
      "transfer.commit": (_, e) => {
        e.registry.unregister(
          `${HOST}:inst-1`,
          connections.get("inst-1") as AgentConn,
        );
        return new Promise(() => {});
      },
    });
    const response = await sessionPost(env, "commit", commitBody);
    expect(response.status).toBe(502);
    const body = await json(response);
    expect(body.error).toContain("may have started");
    expect(env.store.view(body.operationId as string)?.state).toBe("prepared");
  });

  test("an error reply withdraws the operation", async () => {
    const env = setup({
      "transfer.commit": () => {
        throw new RpcFault(-32004, "plan is stale");
      },
    });
    const response = await sessionPost(env, "commit", commitBody);
    expect(response.status).toBe(400);
    expect(await json(response)).toEqual({ error: "plan is stale" });
    expect(env.store.list()).toEqual([]);
  });

  test("a failed withdrawal is logged and the operation is kept", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = setup({
        "transfer.commit": (_, e) => {
          // A directory in place of the state file makes the next save fail.
          const file = join(e.dir, "transfers.json");
          rmSync(file);
          mkdirSync(file);
          throw new RpcFault(-32006, "busy");
        },
      });
      const response = await sessionPost(env, "commit", commitBody);
      expect(response.status).toBe(409);
      const body = await json(response);
      expect(body.error).toContain("abandoned later");
      expect(env.store.view(body.operationId as string)).toBeDefined();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe("transfer-routes: abandon", () => {
  function abandon(env: Env, id: string) {
    return env.app.handle(request(`${TRANSFERS}/${id}/abandon`, "POST"));
  }

  test("closes an operation whose worker never reported in", async () => {
    const env = setup();
    const started = await start(env);
    const seen: TransferView[] = [];
    env.store.onChange((view) => seen.push(view));
    expect(env.store.view(started.id)).toMatchObject({
      workerStarted: false,
      updatedAt: expect.any(String),
    });

    const response = await abandon(env, started.id);
    expect(response.status).toBe(200);
    const view = (await json(response)) as unknown as TransferView;
    expect(view).toMatchObject({
      id: started.id,
      state: "rolled-back",
      lastConfirmedState: "prepared",
      finished: true,
      error: { code: "abandoned" },
    });
    expect(view.error?.message).toContain("ompc-send recover");
    expect(view.history.at(-1)).toMatchObject({
      state: "rolled-back",
      detail: "abandoned",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.state).toBe("rolled-back");

    expect(env.store.checkToken(started.id, started.token)).toBe("invalid");
    expect(env.store.checkRenewal(started.id, started.renewalSecret)).toBe(
      false,
    );
    const saved = JSON.parse(
      readFileSync(join(env.dir, "transfers.json"), "utf8"),
    ) as { transfers: { tokenVerifier: string; renewalVerifier: string }[] };
    expect(saved.transfers[0]).toMatchObject({
      tokenVerifier: "",
      renewalVerifier: "",
    });
    expect((await event(env, started, { state: "staged" })).status).toBe(401);
    expect(
      (
        await worker(env, started.id, "renew", {
          bearer: started.renewalSecret,
        })
      ).status,
    ).toBe(401);
    // The session is free again.
    expect((await sessionPost(env, "commit", commitBody)).status).toBe(200);
  });

  test("a started worker must be silent for the abandon period", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "source-stopping" });
    expect((await abandon(env, started.id)).status).toBe(409);
    env.clock.now += TRANSFER_ABANDON_AFTER_MS - 1;
    expect((await abandon(env, started.id)).status).toBe(409);
    expect(env.store.view(started.id)?.finished).toBe(false);
    env.clock.now += 1;
    const response = await abandon(env, started.id);
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({
      state: "rolled-back",
      lastConfirmedState: "source-stopping",
      finished: true,
    });
  });

  test("worker activity postpones the abandon period", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "source-stopping" });
    // Inside the token lifetime, so the second event is accepted.
    env.clock.now += TRANSFER_TOKEN_TTL_MS - 1000;
    await event(env, started, { state: "source-stopped" });
    env.clock.now += TRANSFER_ABANDON_AFTER_MS - 1;
    expect((await abandon(env, started.id)).status).toBe(409);
  });

  test("refuses a terminal or finished operation and an unknown id", async () => {
    const env = setup();
    const done = await start(env);
    await event(env, done, { state: "completed" });
    expect((await abandon(env, done.id)).status).toBe(409);
    await worker(env, done.id, "finish", { bearer: done.token });
    expect((await abandon(env, done.id)).status).toBe(409);

    const open = await start(env);
    await worker(env, open.id, "finish", { bearer: open.token });
    expect((await abandon(env, open.id)).status).toBe(409);
    expect(env.store.view(open.id)?.state).toBe("prepared");
    expect((await abandon(env, "missing")).status).toBe(404);
  });

  test("is a dashboard mutation: cross-origin browser requests are refused", () => {
    const url = `${TRANSFERS}/some-id/abandon`;
    expect(
      allowsMutationOrigin(
        new Request(url, {
          method: "POST",
          headers: { origin: "http://evil.example" },
        }),
      ),
    ).toBe(false);
    expect(allowsMutationOrigin(new Request(url, { method: "POST" }))).toBe(
      true,
    );
  });
});

describe("TransferStore retention", () => {
  /** Three operations for one session, ended differently, all at START. */
  async function endedOperations(env: Env) {
    const completed = await start(env);
    await event(env, completed, { state: "completed" });
    await worker(env, completed.id, "finish", { bearer: completed.token });
    const stuck = await start(env);
    await event(env, stuck, { state: "publishing" });
    await worker(env, stuck.id, "finish", { bearer: stuck.token });
    const rolledBack = await start(env);
    await event(env, rolledBack, { state: "rolled-back" });
    return { completed, stuck, rolledBack };
  }

  function savedIds(env: Env): string[] {
    const file = readFileSync(join(env.dir, "transfers.json"), "utf8");
    const saved: { transfers: { id: string }[] } = JSON.parse(file);
    return saved.transfers.map((t) => t.id);
  }

  test("finished terminal operations older than 14 days are dropped at load", async () => {
    const env = setup();
    const { stuck, rolledBack, completed } = await endedOperations(env);

    env.clock.now += TRANSFER_RETENTION_MS - 1;
    const early = new TransferStore(env.dir, () => env.clock.now);
    expect(early.list().map((t) => t.id)).toEqual([
      completed.id,
      stuck.id,
      rolledBack.id,
    ]);

    env.clock.now += 1;
    const late = new TransferStore(env.dir, () => env.clock.now);
    // Not terminal, or not finished: kept.
    expect(late.list().map((t) => t.id)).toEqual([stuck.id, rolledBack.id]);
  });

  test("creating an operation drops them from the state file too", async () => {
    const env = setup();
    const { stuck, rolledBack } = await endedOperations(env);
    expect(savedIds(env)).toHaveLength(3);

    env.clock.now += TRANSFER_RETENTION_MS;
    const fresh = await start(env);
    expect(savedIds(env)).toEqual([stuck.id, rolledBack.id, fresh.id]);
    expect(env.store.list().map((t) => t.id)).toEqual(savedIds(env));
  });
});

/** Registers another host's agent; `handlers` answer its requests. */
function addHost(
  env: Env,
  hostId: string,
  handlers: Handlers,
  features: string[],
  instanceId = "agent-1",
): Call[] {
  return registerAgent(
    env.registry,
    (method, params) => {
      const handler = handlers[method];
      if (!handler) throw new RpcFault(-32601, `unknown method '${method}'`);
      return handler(params, env);
    },
    features,
    instanceId,
    hostId,
  );
}

function infoOf(
  hostId: string,
  fields: Partial<Record<string, unknown>> = {},
): MethodHandler {
  return () => ({
    home: `/home/${hostId}`,
    hostId,
    acceptIncoming: true,
    allowedRoots: ["~"],
    hasHelper: true,
    ...fields,
  });
}

async function destinationsOf(env: Env): Promise<TransferDestination[]> {
  const response = await sessionPost(env, "destinations");
  expect(response.status).toBe(200);
  return (await response.json()) as TransferDestination[];
}

function destCallsOf(env: Env, method: string): Call[] {
  return env.destCalls.filter((c) => c.method === method);
}

const hang = () => new Promise(() => {});
const DEST_FEATURES = ["session.v1", TRANSFER_DEST_FEATURE];

describe("transfer-routes: hub-computed destinations", () => {
  test("lists the live hosts except the source and says why a host cannot receive", async () => {
    const env = setup({}, { routes: { destinationInfoTimeoutMs: 20 } });
    addHost(env, "user@host-b", {}, ["session.v1"]);
    addHost(
      env,
      "user@host-c",
      {
        "transfer.dest.info": infoOf("user@host-c", { acceptIncoming: false }),
      },
      DEST_FEATURES,
    );
    addHost(
      env,
      "user@host-d",
      { "transfer.dest.info": infoOf("user@host-d", { hasHelper: false }) },
      DEST_FEATURES,
    );
    addHost(
      env,
      "user@host-e",
      {
        "transfer.dest.info": () => {
          throw new RpcFault(-32004, "boom");
        },
      },
      DEST_FEATURES,
    );
    addHost(env, "user@host-f", { "transfer.dest.info": hang }, DEST_FEATURES);
    addHost(
      env,
      "user@host-g",
      { "transfer.dest.info": () => ({}) },
      DEST_FEATURES,
    );

    const list = await destinationsOf(env);
    expect(list).toEqual([
      {
        hostId: "user@host-b",
        label: "user@host-b",
        available: false,
        reason: expect.stringContaining(TRANSFER_DEST_FEATURE),
        acceptIncoming: false,
      },
      {
        hostId: "user@host-c",
        label: "user@host-c",
        available: false,
        reason: "incoming transfers are disabled on this host",
        acceptIncoming: false,
      },
      {
        hostId: "user@host-d",
        label: "user@host-d",
        available: false,
        reason: expect.stringContaining("ompc-transfer-helper"),
        acceptIncoming: true,
      },
      {
        hostId: "user@host-e",
        label: "user@host-e",
        available: false,
        reason: "the destination query failed on this host",
        acceptIncoming: false,
      },
      {
        hostId: "user@host-f",
        label: "user@host-f",
        available: false,
        reason: expect.stringContaining("did not answer"),
        acceptIncoming: false,
      },
      {
        hostId: "user@host-g",
        label: "user@host-g",
        available: false,
        reason: expect.stringContaining("invalid"),
        acceptIncoming: false,
      },
      {
        hostId: DEST_HOST,
        label: DEST_HOST,
        available: true,
        home: "/home/user",
        acceptIncoming: true,
      },
    ]);
    // The hub answered; the source session was not asked.
    expect(env.calls).toEqual([]);
  });

  test("a host with no other live host gives an empty list", async () => {
    const env = setup({}, { destFeatures: null });
    expect(await destinationsOf(env)).toEqual([]);
  });

  test("asks only a session that advertises the feature, and caches for 30 seconds", async () => {
    const env = setup();
    // Registered after the destination agent; it must never be asked.
    const plain = addHost(env, DEST_HOST, {}, ["session.v1"], "plain-1");
    await destinationsOf(env);
    await destinationsOf(env);
    expect(destCallsOf(env, "transfer.dest.info")).toHaveLength(1);
    expect(plain).toEqual([]);
    env.clock.now += DEST_CACHE_MS - 1;
    await destinationsOf(env);
    expect(destCallsOf(env, "transfer.dest.info")).toHaveLength(1);
    env.clock.now += 1;
    await destinationsOf(env);
    expect(destCallsOf(env, "transfer.dest.info")).toHaveLength(2);
  });

  test("a failed query is cached for the same period", async () => {
    let healthy = false;
    const env = setup(
      {},
      {
        dest: {
          "transfer.dest.info": () => {
            if (!healthy) throw new RpcFault(-32004, "not ready");
            return {
              home: "/home/user",
              hostId: DEST_HOST,
              acceptIncoming: true,
              allowedRoots: ["~"],
              hasHelper: true,
            };
          },
        },
      },
    );
    expect((await destinationsOf(env))[0]?.available).toBe(false);
    healthy = true;
    expect((await destinationsOf(env))[0]?.available).toBe(false);
    expect(destCallsOf(env, "transfer.dest.info")).toHaveLength(1);
    env.clock.now += DEST_CACHE_MS;
    expect((await destinationsOf(env))[0]?.available).toBe(true);
  });

  test("the route keeps the source session gate and the rate limit", async () => {
    const gated = setup({}, { features: ["session.v1"] });
    expect((await sessionPost(gated, "destinations")).status).toBe(501);
    expect(
      (await sessionPost(setup(), "destinations", {}, "other")).status,
    ).toBe(404);
    const env = setup();
    for (let i = 0; i < 20; i++)
      expect((await sessionPost(env, "destinations")).status).toBe(200);
    expect((await sessionPost(env, "destinations")).status).toBe(429);
  });
});

describe("transfer-routes: destination checks", () => {
  test("plan and commit refuse the source host and offline destinations", async () => {
    const env = setup();
    addHost(env, "user@host-b", {}, ["session.v1"]);
    for (const route of ["plan", "commit"] as const) {
      const body =
        route === "plan"
          ? { destination: HOST }
          : { ...commitBody, destination: HOST };
      expect((await sessionPost(env, route, body)).status).toBe(400);
      for (const destination of ["user@nowhere", "user@host-b"]) {
        const response = await sessionPost(env, route, {
          ...commitBody,
          destination,
        });
        expect(response.status).toBe(503);
        expect((await json(response)).code).toBe("destination-offline");
      }
    }
    expect(env.calls).toEqual([]);
    expect(env.store.list()).toEqual([]);
  });

  test("a plan failure never repeats the plan credential", async () => {
    const env = setup({
      "transfer.plan": (params) => {
        const { token } = params.planCredential as TransferPlanCredential;
        throw new RpcFault(-32004, `rejected credential ${token}`);
      },
    });
    const response = await sessionPost(env, "plan", { destination: DEST_HOST });
    const body = await json(response);
    const credential = env.calls[0]?.params
      .planCredential as TransferPlanCredential;
    expect(response.status).toBe(400);
    expect(body.error).toBe("rejected credential [redacted]");
    expect(JSON.stringify(body)).not.toContain(credential.token);
  });
});

function relayPost(
  env: Env,
  id: string,
  route: "helper",
  body: unknown,
  bearer?: string,
) {
  return env.app.handle(
    request(`${TRANSFERS}/${id}/worker/${route}`, "POST", body, bearer),
  );
}

function putChunk(
  env: Env,
  id: string,
  bearer: string | undefined,
  query: Record<string, string>,
  body: Uint8Array | string = "",
) {
  const qs = new URLSearchParams(query).toString();
  return env.app.handle(
    new Request(`${TRANSFERS}/${id}/worker/put?${qs}`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
      },
      body: body as BodyInit,
    }),
  );
}

/** Drops the destination's only agent, so the host has none connected. */
function dropDestination(env: Env) {
  env.registry.unregister(
    `${DEST_HOST}:dest-1`,
    connections.get("dest-1") as AgentConn,
  );
}

describe("transfer-routes: helper relay", () => {
  test("relays the request to the destination and returns its reply", async () => {
    const env = setup();
    const started = await start(env);
    const request = {
      protocol: 1,
      op: "stage-dir",
      totalBytes: 5,
      operationId: started.id,
    };
    const response = await relayPost(
      env,
      started.id,
      "helper",
      { request },
      started.token,
    );
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({
      reply: { ok: true, echo: request },
    });
    expect(destCallsOf(env, "transfer.helper")).toEqual([
      { method: "transfer.helper", params: { request } },
    ]);
    expect(env.calls.map((c) => c.method)).not.toContain("transfer.helper");
  });

  test("needs the operation's Bearer token", async () => {
    const env = setup();
    const started = await start(env);
    const body = { request: { op: "hello" } };
    const missing = await relayPost(env, started.id, "helper", body);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    const wrong = await relayPost(env, started.id, "helper", body, "nope");
    expect((await json(wrong)).code).toBe("token-invalid");
    expect(
      (await relayPost(env, "missing", "helper", body, started.token)).status,
    ).toBe(404);
    env.clock.now += TRANSFER_TOKEN_TTL_MS;
    const expired = await relayPost(
      env,
      started.id,
      "helper",
      body,
      started.token,
    );
    expect(expired.status).toBe(401);
    expect((await json(expired)).code).toBe("token-expired");
    expect(destCallsOf(env, "transfer.helper")).toEqual([]);
  });

  test("rejects malformed requests and unknown operations", async () => {
    const env = setup();
    const started = await start(env);
    for (const body of [
      {},
      { request: "hello" },
      { request: ["hello"] },
      { request: {} },
      { request: { op: "rm-rf" } },
      { request: { op: "hello" }, destination: 7 },
    ])
      expect(
        (await relayPost(env, started.id, "helper", body, started.token))
          .status,
      ).toBe(400);
    expect(destCallsOf(env, "transfer.helper")).toEqual([]);
  });

  test("only the operation's bound destination is reachable", async () => {
    const env = setup();
    const started = await start(env);
    const other = await relayPost(
      env,
      started.id,
      "helper",
      { request: { op: "hello" }, destination: "user@elsewhere" },
      started.token,
    );
    expect(other.status).toBe(403);
    expect((await json(other)).code).toBe("destination-mismatch");
    const same = await relayPost(
      env,
      started.id,
      "helper",
      { request: { op: "hello" }, destination: DEST_HOST },
      started.token,
    );
    expect(same.status).toBe(200);
    expect(destCallsOf(env, "transfer.helper")).toHaveLength(1);
  });

  test("answers 503 destination-offline without a live agent that accepts transfers", async () => {
    const body = { request: { op: "hello" } };
    const env = setup();
    const started = await start(env);
    dropDestination(env);
    const offline = await relayPost(
      env,
      started.id,
      "helper",
      body,
      started.token,
    );
    expect(offline.status).toBe(503);
    expect((await json(offline)).code).toBe("destination-offline");

    const plain = setup();
    const plainStarted = await start(plain);
    addHost(plain, DEST_HOST, {}, ["session.v1"], "plain-1");
    dropDestination(plain);
    const noFeature = await relayPost(
      plain,
      plainStarted.id,
      "helper",
      body,
      plainStarted.token,
    );
    expect(noFeature.status).toBe(503);
  });

  test("answers 504 destination-timeout when the host does not reply", async () => {
    const env = setup(
      {},
      { dest: { "transfer.helper": hang }, routes: { helperTimeoutMs: 20 } },
    );
    const started = await start(env);
    const response = await relayPost(
      env,
      started.id,
      "helper",
      { request: { op: "hello" } },
      started.token,
    );
    expect(response.status).toBe(504);
    expect((await json(response)).code).toBe("destination-timeout");
  });

  test("maps an extension error and removes the worker token from its message", async () => {
    const secret = { token: "" };
    const env = setup(
      {},
      {
        dest: {
          "transfer.helper": () => {
            throw new RpcFault(-32004, `bad request from ${secret.token}`);
          },
        },
      },
    );
    const started = await start(env);
    secret.token = started.token;
    const response = await relayPost(
      env,
      started.id,
      "helper",
      { request: { op: "hello" } },
      started.token,
    );
    expect(response.status).toBe(400);
    expect(await json(response)).toEqual({
      error: "bad request from [redacted]",
      code: "destination-error",
    });
  });

  test("serves recovery after a terminal state but not once the worker finished", async () => {
    const env = setup();
    const started = await start(env);
    await event(env, started, { state: "rolled-back" });
    const body = { request: { op: "cleanup", operationId: started.id } };
    expect(
      (await relayPost(env, started.id, "helper", body, started.token)).status,
    ).toBe(200);
    await worker(env, started.id, "finish", { bearer: started.token });
    const finished = await relayPost(
      env,
      started.id,
      "helper",
      body,
      started.token,
    );
    expect(finished.status).toBe(409);
    expect((await json(finished)).code).toBe("finished");
  });
});

describe("transfer-routes: plan credential", () => {
  async function planned() {
    const env = setup();
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST })).status,
    ).toBe(200);
    const credential = env.calls[0]?.params
      .planCredential as TransferPlanCredential;
    return { env, credential };
  }

  test("relays hello and inspect to the plan's destination", async () => {
    const { env, credential } = await planned();
    for (const op of ["hello", "inspect"]) {
      const response = await relayPost(
        env,
        credential.id,
        "helper",
        { request: { op } },
        credential.token,
      );
      expect(response.status).toBe(200);
    }
    expect(
      destCallsOf(env, "transfer.helper").map(
        (c) => (c.params.request as Json).op,
      ),
    ).toEqual(["hello", "inspect"]);
  });

  test("refuses every other helper operation and all puts", async () => {
    const { env, credential } = await planned();
    const refused = await relayPost(
      env,
      credential.id,
      "helper",
      { request: { op: "stage-dir" } },
      credential.token,
    );
    expect(refused.status).toBe(403);
    expect((await json(refused)).code).toBe("op-not-allowed");
    const put = await putChunk(
      env,
      credential.id,
      credential.token,
      { stagePath: "a", offset: "0" },
      "x",
    );
    expect(put.status).toBe(403);
    expect((await json(put)).code).toBe("plan-credential");
    expect(
      env.destCalls.filter((c) => c.method !== "transfer.dest.info"),
    ).toEqual([]);
  });

  test("is bound to its destination and its token, and expires after five minutes", async () => {
    const { env, credential } = await planned();
    const body = { request: { op: "hello" } };
    const foreign = await relayPost(
      env,
      credential.id,
      "helper",
      { ...body, destination: "user@elsewhere" },
      credential.token,
    );
    expect(foreign.status).toBe(403);
    const wrong = await relayPost(env, credential.id, "helper", body, "nope");
    expect((await json(wrong)).code).toBe("token-invalid");
    const unknown = await relayPost(
      env,
      "plan-unknown",
      "helper",
      body,
      credential.token,
    );
    expect((await json(unknown)).code).toBe("token-invalid");

    env.clock.now = credential.expiresAt - 1;
    expect(
      (await relayPost(env, credential.id, "helper", body, credential.token))
        .status,
    ).toBe(200);
    env.clock.now = credential.expiresAt;
    const expired = await relayPost(
      env,
      credential.id,
      "helper",
      body,
      credential.token,
    );
    expect(expired.status).toBe(401);
    expect((await json(expired)).code).toBe("token-expired");
  });

  test("does not open the operation routes", async () => {
    const { env, credential } = await planned();
    const response = await worker(env, credential.id, "events", {
      body: { state: "staged" },
      bearer: credential.token,
    });
    expect(response.status).toBe(404);
  });
});

describe("transfer-routes: put relay", () => {
  const base = { stagePath: "project/src/a.ts", offset: "0" };

  test("forwards the chunk with its offset, final flag and digest", async () => {
    const env = setup();
    const started = await start(env);
    const first = await putChunk(env, started.id, started.token, base, "hello");
    expect(first.status).toBe(200);
    expect(await json(first)).toEqual({ ok: true, size: 5 });
    const sha256 = "a".repeat(64);
    const last = await putChunk(
      env,
      started.id,
      started.token,
      { stagePath: base.stagePath, offset: "5", final: "1", sha256 },
      "!",
    );
    expect(await json(last)).toEqual({ ok: true, size: 6 });
    expect(destCallsOf(env, "transfer.put").map((c) => c.params)).toEqual([
      {
        operationId: started.id,
        stagePath: base.stagePath,
        offset: 0,
        data: Buffer.from("hello").toString("base64"),
        final: false,
      },
      {
        operationId: started.id,
        stagePath: base.stagePath,
        offset: 5,
        data: Buffer.from("!").toString("base64"),
        final: true,
        sha256,
      },
    ]);
  });

  test("forwards a file mode to the destination and omits it when absent", async () => {
    const env = setup();
    const started = await start(env);
    for (const mode of ["0", "420", "493", "511"]) {
      const response = await putChunk(
        env,
        started.id,
        started.token,
        { ...base, mode },
        "x",
      );
      expect(response.status).toBe(200);
    }
    await putChunk(env, started.id, started.token, base, "x");
    const puts = destCallsOf(env, "transfer.put").map((c) => c.params);
    expect(puts.map((p) => p.mode)).toEqual([0, 420, 493, 511, undefined]);
    expect(puts[4]).not.toHaveProperty("mode");
    expect(puts[1]).toEqual({
      operationId: started.id,
      stagePath: base.stagePath,
      offset: 0,
      data: Buffer.from("x").toString("base64"),
      final: false,
      mode: 420,
    });
  });

  test("accepts an empty chunk and a chunk of exactly the maximum size", async () => {
    const env = setup();
    const started = await start(env);
    expect((await putChunk(env, started.id, started.token, base)).status).toBe(
      200,
    );
    expect(destCallsOf(env, "transfer.put")[0]?.params.data).toBe("");
    const full = new Uint8Array(FILE_CHUNK_BYTES);
    expect(
      (
        await putChunk(
          env,
          started.id,
          started.token,
          { ...base, stagePath: "big" },
          full,
        )
      ).status,
    ).toBe(200);
  });

  test("rejects an oversized chunk before forwarding it", async () => {
    const env = setup();
    const started = await start(env);
    const response = await putChunk(
      env,
      started.id,
      started.token,
      base,
      new Uint8Array(FILE_CHUNK_BYTES + 1),
    );
    expect(response.status).toBe(413);
    expect((await json(response)).code).toBe("chunk-too-large");
    expect(destCallsOf(env, "transfer.put")).toEqual([]);
  });

  test.each([
    ["a missing stagePath", { offset: "0" }],
    ["a parent segment", { stagePath: "../x", offset: "0" }],
    ["an inner parent segment", { stagePath: "a/../b", offset: "0" }],
    ["an absolute path", { stagePath: "/abs", offset: "0" }],
    ["an empty segment", { stagePath: "a//b", offset: "0" }],
    ["a backslash", { stagePath: "a\\b", offset: "0" }],
    ["a control character", { stagePath: "a\u0001b", offset: "0" }],
    ["a missing offset", { stagePath: "a" }],
    ["a negative offset", { stagePath: "a", offset: "-1" }],
    ["a fractional offset", { stagePath: "a", offset: "1.5" }],
    ["a bad final flag", { stagePath: "a", offset: "0", final: "2" }],
    ["a bad digest", { stagePath: "a", offset: "0", sha256: "xyz" }],
    ["a mode above 511", { stagePath: "a", offset: "0", mode: "512" }],
    ["a non-numeric mode", { stagePath: "a", offset: "0", mode: "abc" }],
    ["a negative mode", { stagePath: "a", offset: "0", mode: "-1" }],
    ["a fractional mode", { stagePath: "a", offset: "0", mode: "1.5" }],
  ])("rejects %s", async (_, query) => {
    const env = setup();
    const started = await start(env);
    const response = await putChunk(env, started.id, started.token, query, "x");
    expect(response.status).toBe(400);
    expect(destCallsOf(env, "transfer.put")).toEqual([]);
  });

  test("needs the operation's Bearer token and its bound destination", async () => {
    const env = setup();
    const started = await start(env);
    expect((await putChunk(env, started.id, undefined, base, "x")).status).toBe(
      401,
    );
    expect((await putChunk(env, started.id, "nope", base, "x")).status).toBe(
      401,
    );
    expect(
      (await putChunk(env, "missing", started.token, base, "x")).status,
    ).toBe(404);
    const foreign = await putChunk(
      env,
      started.id,
      started.token,
      { ...base, destination: "user@elsewhere" },
      "x",
    );
    expect(foreign.status).toBe(403);
    expect((await json(foreign)).code).toBe("destination-mismatch");
    expect(destCallsOf(env, "transfer.put")).toEqual([]);
  });

  test("allows one chunk in flight per operation", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const env = setup(
      {},
      {
        dest: {
          "transfer.put": async () => {
            entered.resolve();
            await gate.promise;
            return { ok: true, size: 1 };
          },
        },
      },
    );
    const started = await start(env);
    const first = putChunk(env, started.id, started.token, base, "x");
    await entered.promise;
    const second = await putChunk(
      env,
      started.id,
      started.token,
      { ...base, stagePath: "b" },
      "y",
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("1");
    expect((await json(second)).code).toBe("put-in-flight");
    gate.resolve();
    expect((await first).status).toBe(200);
    expect(
      (
        await putChunk(
          env,
          started.id,
          started.token,
          { ...base, stagePath: "b" },
          "y",
        )
      ).status,
    ).toBe(200);
    expect(destCallsOf(env, "transfer.put")).toHaveLength(2);
  });

  test("caps the bytes staged per operation without counting a repeated chunk twice", async () => {
    const env = setup({}, { routes: { maxOperationBytes: 10 } });
    const started = await start(env);
    const put = (stagePath: string, offset: number, body: string) =>
      putChunk(
        env,
        started.id,
        started.token,
        { stagePath, offset: String(offset) },
        body,
      );
    expect((await put("a", 0, "abcdef")).status).toBe(200);
    const over = await put("b", 0, "abcdef");
    expect(over.status).toBe(413);
    expect((await json(over)).code).toBe("operation-byte-cap");
    expect((await put("a", 0, "abcdef")).status).toBe(200);
    expect((await put("a", 6, "wxyz")).status).toBe(200);
    expect((await put("a", 10, "!")).status).toBe(413);
    expect(destCallsOf(env, "transfer.put")).toHaveLength(3);
  });

  test("a chunk the destination refused does not use up the cap", async () => {
    let refuse = true;
    const env = setup(
      {},
      {
        routes: { maxOperationBytes: 6 },
        dest: {
          "transfer.put": (params) => {
            if (refuse) {
              refuse = false;
              throw new RpcFault(-32006, "busy");
            }
            return { ok: true, size: Number(params.offset) + 6 };
          },
        },
      },
    );
    const started = await start(env);
    const put = (stagePath: string) =>
      putChunk(
        env,
        started.id,
        started.token,
        { stagePath, offset: "0" },
        "abcdef",
      );
    const refused = await put("a");
    expect(refused.status).toBe(409);
    expect((await json(refused)).code).toBe("destination-error");
    expect((await put("a")).status).toBe(200);
    expect((await put("b")).status).toBe(413);
  });

  test("the cap starts again after the operation ends", async () => {
    const env = setup({}, { routes: { maxOperationBytes: 6 } });
    const started = await start(env);
    const put = (stagePath: string) =>
      putChunk(
        env,
        started.id,
        started.token,
        { stagePath, offset: "0" },
        "abcdef",
      );
    expect((await put("a")).status).toBe(200);
    expect((await put("b")).status).toBe(413);
    await event(env, started, { state: "rolled-back" });
    expect((await put("b")).status).toBe(200);
  });

  test("answers 503 for an offline destination, 504 for a silent one, and frees the slot", async () => {
    const env = setup(
      {},
      { dest: { "transfer.put": hang }, routes: { putTimeoutMs: 20 } },
    );
    const started = await start(env);
    const silent = await putChunk(env, started.id, started.token, base, "x");
    expect(silent.status).toBe(504);
    expect((await json(silent)).code).toBe("destination-timeout");
    dropDestination(env);
    const offline = await putChunk(env, started.id, started.token, base, "x");
    expect(offline.status).toBe(503);
    expect((await json(offline)).code).toBe("destination-offline");
  });

  test("is refused once the worker finished", async () => {
    const env = setup();
    const started = await start(env);
    await worker(env, started.id, "finish", { bearer: started.token });
    const response = await putChunk(env, started.id, started.token, base, "x");
    expect(response.status).toBe(409);
    expect((await json(response)).code).toBe("finished");
  });
});

function rawPost(
  env: Env,
  route: string,
  id: string,
  bearer: string | undefined,
  text: string,
) {
  return env.app.handle(
    new Request(`${TRANSFERS}/${id}/worker/${route}`, {
      method: "POST",
      headers:
        bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
      body: text,
    }),
  );
}

/** The plan credentials the source session received, oldest first. */
function planCredentials(env: Env): TransferPlanCredential[] {
  return env.calls
    .filter((c) => c.method === "transfer.plan")
    .map((c) => c.params.planCredential as TransferPlanCredential);
}

describe("transfer-routes: destination list hardening", () => {
  test("a host that reports another host id is unavailable", async () => {
    const env = setup();
    addHost(
      env,
      "user@host-b",
      { "transfer.dest.info": infoOf("user@someone-else") },
      DEST_FEATURES,
    );
    const entry = (await destinationsOf(env)).find(
      (d) => d.hostId === "user@host-b",
    );
    expect(entry).toEqual({
      hostId: "user@host-b",
      label: "user@host-b",
      available: false,
      reason: "the host reported a different host id",
      acceptIncoming: false,
    });
  });

  test("shows a home directory only for hosts that can receive, and never a host's own text", async () => {
    const env = setup();
    addHost(
      env,
      "user@host-b",
      {
        "transfer.dest.info": infoOf("user@host-b", { acceptIncoming: false }),
      },
      DEST_FEATURES,
    );
    addHost(
      env,
      "user@host-c",
      {
        "transfer.dest.info": () => {
          throw new RpcFault(-32004, "secret detail from the host");
        },
      },
      DEST_FEATURES,
    );
    const list = await destinationsOf(env);
    expect(
      list.filter((d) => d.home !== undefined).map((d) => d.hostId),
    ).toEqual([DEST_HOST]);
    expect(JSON.stringify(list)).not.toContain("secret detail");
  });

  test("drops the cached answer of a host that disappears", async () => {
    const env = setup();
    expect((await destinationsOf(env))[0]?.available).toBe(true);
    dropDestination(env);
    expect(await destinationsOf(env)).toEqual([]);
    // Within the cache period: a new session must be asked, not the old answer used.
    const fresh = addHost(
      env,
      DEST_HOST,
      { "transfer.dest.info": infoOf(DEST_HOST) },
      DEST_FEATURES,
      "dest-2",
    );
    expect((await destinationsOf(env))[0]?.available).toBe(true);
    expect(fresh.filter((c) => c.method === "transfer.dest.info")).toHaveLength(
      1,
    );
  });
});

describe("transfer-routes: pinned destination agent", () => {
  /** A second capable session on the destination host, answering like the first. */
  function secondAgent(env: Env): Call[] {
    return addHost(env, DEST_HOST, destDefaults, DEST_FEATURES, "dest-2");
  }

  test("commit pins the destination agent in the record, not in any view", async () => {
    const env = setup();
    secondAgent(env);
    const started = await start(env);
    expect(env.store.destinationAgent(started.id)).toBe(`${DEST_HOST}:dest-1`);
    const file = readFileSync(join(env.dir, "transfers.json"), "utf8");
    expect(file).toContain(`"destinationAgent":"${DEST_HOST}:dest-1"`);
    for (const path of ["", `/${started.id}`]) {
      const response = await env.app.handle(new Request(`${TRANSFERS}${path}`));
      expect(await response.text()).not.toContain("destinationAgent");
    }
    const reloaded = new TransferStore(env.dir, () => env.clock.now);
    expect(reloaded.destinationAgent(started.id)).toBe(`${DEST_HOST}:dest-1`);
  });

  test("helper and put calls go to the pinned agent only", async () => {
    const env = setup();
    const other = secondAgent(env);
    const started = await start(env);
    const helper = await relayPost(
      env,
      started.id,
      "helper",
      { request: { op: "status", operationId: started.id } },
      started.token,
    );
    expect(helper.status).toBe(200);
    const put = await putChunk(
      env,
      started.id,
      started.token,
      { stagePath: "a", offset: "0" },
      "x",
    );
    expect(put.status).toBe(200);
    expect(destCallsOf(env, "transfer.helper")).toHaveLength(1);
    expect(destCallsOf(env, "transfer.put")).toHaveLength(1);
    expect(other).toEqual([]);
  });

  test("when the pinned agent is gone the relay answers 503 and does not fail over", async () => {
    const env = setup();
    const other = secondAgent(env);
    const started = await start(env);
    dropDestination(env);
    const helper = await relayPost(
      env,
      started.id,
      "helper",
      { request: { op: "status", operationId: started.id } },
      started.token,
    );
    expect(helper.status).toBe(503);
    expect((await json(helper)).code).toBe("destination-offline");
    const put = await putChunk(
      env,
      started.id,
      started.token,
      { stagePath: "a", offset: "0" },
      "x",
    );
    expect(put.status).toBe(503);
    expect((await json(put)).code).toBe("destination-offline");
    expect(other).toEqual([]);
    // A new commit picks the surviving agent.
    await worker(env, started.id, "finish", { bearer: started.token });
    const next = await start(env);
    expect(env.store.destinationAgent(next.id)).toBe(`${DEST_HOST}:dest-2`);
    expect(
      (
        await relayPost(
          env,
          next.id,
          "helper",
          { request: { op: "status", operationId: next.id } },
          next.token,
        )
      ).status,
    ).toBe(200);
    expect(other.filter((c) => c.method === "transfer.helper")).toHaveLength(1);
  });

  test("a plan credential is pinned too", async () => {
    const env = setup();
    const other = secondAgent(env);
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST })).status,
    ).toBe(200);
    const [credential] = planCredentials(env);
    dropDestination(env);
    const response = await relayPost(
      env,
      credential?.id ?? "",
      "helper",
      { request: { op: "hello" } },
      credential?.token,
    );
    expect(response.status).toBe(503);
    expect(other).toEqual([]);
  });

  test("the pin survives a hub restart", async () => {
    const env = setup();
    const started = await start(env);
    const reloaded = new TransferStore(env.dir, () => env.clock.now);
    const app = transferRoutes(env.registry, reloaded, {
      publicOrigin: PUBLIC_ORIGIN,
      now: () => env.clock.now,
    });
    const response = await app.handle(
      request(
        `${TRANSFERS}/${started.id}/worker/helper`,
        "POST",
        { request: { op: "status", operationId: started.id } },
        started.token,
      ),
    );
    expect(response.status).toBe(200);
    expect(destCallsOf(env, "transfer.helper")).toHaveLength(1);
  });
});

describe("transfer-routes: helper identity and limits", () => {
  test("an operation token may only act on its own operation", async () => {
    const env = setup();
    const started = await start(env);
    const send = (request: Json) =>
      relayPost(env, started.id, "helper", { request }, started.token);
    for (const request of [
      { op: "stage-dir" },
      { op: "release", operationId: "another-operation" },
      { op: "cleanup", operationId: 7 },
    ]) {
      const response = await send(request);
      expect(response.status).toBe(400);
      expect((await json(response)).code).toBe("operation-id-mismatch");
    }
    expect(destCallsOf(env, "transfer.helper")).toEqual([]);
    expect(
      (await send({ op: "release", operationId: started.id })).status,
    ).toBe(200);
    // hello and inspect read the destination and carry no operation.
    expect((await send({ op: "hello" })).status).toBe(200);
    expect(
      (await send({ op: "inspect", path: "/home/user/project" })).status,
    ).toBe(200);
  });

  test("a plan credential carries no operation or session identity", async () => {
    const env = setup();
    expect(
      (await sessionPost(env, "plan", { destination: DEST_HOST })).status,
    ).toBe(200);
    const [credential] = planCredentials(env);
    const send = (request: Json) =>
      relayPost(
        env,
        credential?.id ?? "",
        "helper",
        { request },
        credential?.token,
      );
    for (const extra of [
      { operationId: "x" },
      { sessionId: "s" },
      { sessionId: null },
    ]) {
      const response = await send({ op: "inspect", ...extra });
      expect(response.status).toBe(400);
      expect((await json(response)).code).toBe("plan-request-identity");
    }
    expect(destCallsOf(env, "transfer.helper")).toEqual([]);
    expect(
      (await send({ op: "inspect", path: "/home/user/project" })).status,
    ).toBe(200);
  });

  test("allows one helper request in flight per operation", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const env = setup(
      {},
      {
        dest: {
          "transfer.helper": async () => {
            entered.resolve();
            await gate.promise;
            return { ok: true };
          },
        },
      },
    );
    const started = await start(env);
    const body = { request: { op: "status", operationId: started.id } };
    const first = relayPost(env, started.id, "helper", body, started.token);
    await entered.promise;
    const second = await relayPost(
      env,
      started.id,
      "helper",
      body,
      started.token,
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("1");
    expect((await json(second)).code).toBe("helper-in-flight");
    gate.resolve();
    expect((await first).status).toBe(200);
    expect(
      (await relayPost(env, started.id, "helper", body, started.token)).status,
    ).toBe(200);
  });

  test("limits the helper requests in flight to one destination host", async () => {
    const gate = Promise.withResolvers<void>();
    const bothIn = Promise.withResolvers<void>();
    let active = 0;
    const env = setup(
      {},
      {
        routes: { maxHelperPerHost: 2 },
        dest: {
          "transfer.helper": async () => {
            active += 1;
            if (active === 2) bothIn.resolve();
            await gate.promise;
            return { ok: true };
          },
        },
      },
    );
    for (let i = 0; i < 3; i++)
      expect(
        (await sessionPost(env, "plan", { destination: DEST_HOST })).status,
      ).toBe(200);
    const [a, b, c] = planCredentials(env) as [
      TransferPlanCredential,
      TransferPlanCredential,
      TransferPlanCredential,
    ];
    const hello = (credential: TransferPlanCredential) =>
      relayPost(
        env,
        credential.id,
        "helper",
        { request: { op: "hello" } },
        credential.token,
      );
    const first = hello(a);
    const second = hello(b);
    await bothIn.promise;
    const busy = await hello(c);
    expect(busy.status).toBe(429);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect((await json(busy)).code).toBe("destination-busy");
    gate.resolve();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await hello(c)).status).toBe(200);
  });

  test("a helper request is limited to 1 MiB of JSON bytes", async () => {
    const env = setup();
    const started = await start(env);
    const send = (pad: string) =>
      relayPost(
        env,
        started.id,
        "helper",
        { request: { op: "hello", pad } },
        started.token,
      );
    const base = Buffer.byteLength(JSON.stringify({ op: "hello", pad: "" }));
    expect((await send("x".repeat(MAX_HELPER_REQUEST - base))).status).toBe(
      200,
    );
    const over = await send("x".repeat(MAX_HELPER_REQUEST - base + 1));
    expect(over.status).toBe(413);
    // Two-byte characters: under 1 MiB in characters, over it in bytes.
    expect((await send("é".repeat(MAX_HELPER_REQUEST / 2))).status).toBe(413);
    expect((await send("x".repeat(MAX_HELPER_REQUEST + 5000))).status).toBe(
      413,
    );
    expect(destCallsOf(env, "transfer.helper")).toHaveLength(1);
  });

  test("caps the files one operation may stage", async () => {
    const env = setup({}, { routes: { maxOperationFiles: 2 } });
    const started = await start(env);
    const put = (stagePath: string) =>
      putChunk(env, started.id, started.token, { stagePath, offset: "0" }, "x");
    expect((await put("a")).status).toBe(200);
    expect((await put("b")).status).toBe(200);
    const refused = await put("c");
    expect(refused.status).toBe(413);
    expect((await json(refused)).code).toBe("file-count-cap");
    // A file already staged is not a new file.
    expect((await put("a")).status).toBe(200);
    expect(destCallsOf(env, "transfer.put")).toHaveLength(3);
  });
});

describe("transfer-routes: worker bodies are read after the token check", () => {
  test("a bad token answers 401 before any body is parsed", async () => {
    const env = setup();
    const started = await start(env);
    for (const route of ["helper", "events"]) {
      const garbage = "{not json";
      const huge = "x".repeat(MAX_HELPER_REQUEST + 10_000);
      for (const text of [garbage, huge]) {
        expect(
          (await rawPost(env, route, started.id, undefined, text)).status,
        ).toBe(401);
        expect(
          (await rawPost(env, route, started.id, "nope", text)).status,
        ).toBe(401);
      }
      expect(
        (await rawPost(env, route, "missing", started.token, garbage)).status,
      ).toBe(404);
    }
    expect(destCallsOf(env, "transfer.helper")).toEqual([]);
    expect(env.store.view(started.id)?.state).toBe("prepared");
  });

  test("a valid token with a body that is not JSON answers 400", async () => {
    const env = setup();
    const started = await start(env);
    for (const route of ["helper", "events"]) {
      const response = await rawPost(
        env,
        route,
        started.id,
        started.token,
        "{not json",
      );
      expect(response.status).toBe(400);
      expect((await json(response)).error).toBe("body must be JSON");
    }
  });

  test("an oversized event body answers 413", async () => {
    const env = setup();
    const started = await start(env);
    const body = JSON.stringify({
      state: "staged",
      detail: "x".repeat(70_000),
    });
    const response = await rawPost(
      env,
      "events",
      started.id,
      started.token,
      body,
    );
    expect(response.status).toBe(413);
    expect(env.store.view(started.id)?.state).toBe("prepared");
  });

  test("events and helper requests still parse with a valid token", async () => {
    const env = setup();
    const started = await start(env);
    const accepted = await rawPost(
      env,
      "events",
      started.id,
      started.token,
      JSON.stringify({ state: "source-stopping" }),
    );
    expect(await json(accepted)).toEqual({ ok: true, applied: true });
    const helper = await rawPost(
      env,
      "helper",
      started.id,
      started.token,
      JSON.stringify({ request: { op: "hello" } }),
    );
    expect(helper.status).toBe(200);
  });
});
