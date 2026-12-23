import { describe, expect, test } from "bun:test";
import { type AgentConn, AgentRegistry } from "@/server/agent-registry";
import {
  FILE_CHUNK_BYTES,
  sessionRpcRoutes,
} from "@/server/session-rpc-routes";
import {
  AGENT_ROLES_FEATURE,
  AUTH_FEATURE,
  FILES_TEMP_UPLOAD_FEATURE,
  MODEL_REFRESH_FEATURE,
  MODEL_ROLES_FEATURE,
  SESSION_FORK_FEATURE,
  TODOS_FEATURE,
  USAGE_FEATURE,
} from "@/server/types";
const HOST = "user@hub-host";
const BASE = `http://localhost/api/hosts/${HOST}/sessions`;

/** Thrown by a fake handler to reply with a JSON-RPC error. */
class RpcFault {
  constructor(
    readonly code: number,
    readonly message: string,
  ) {}
}

interface Call {
  method: string;
  // biome-ignore lint/suspicious/noExplicitAny: test fake inspects arbitrary params
  params: any;
}

// biome-ignore lint/suspicious/noExplicitAny: test fake handles arbitrary params
type Handler = (method: string, params: any) => unknown;

/** Registers a fake omp-connected extension that answers each pushed
 *  request with `handler`'s (possibly async) result, or a JSON-RPC error
 *  when it throws an RpcFault. Returns the log of requests it received. */
function registerSessionAgent(
  registry: AgentRegistry,
  handler: Handler,
  options: { instanceId?: string; features?: string[] } = {},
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
    {
      hostId: HOST,
      instanceId: options.instanceId ?? "inst-1",
      pid: 1,
      cwd: "/work",
      features: options.features ?? ["session.v1", "session.exit.v1"],
    },
    conn,
  );
  return calls;
}

function patternBytes(size: number, seed = 0): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

/** A fake file store answering files.stat / files.read like the extension,
 *  including the `expect` check. */
function fileHandler(
  files: Record<string, Uint8Array>,
  mtimeMs = 1000,
): Handler {
  return (method, params) => {
    const file = files[params.path];
    if (method === "files.stat") {
      if (!file) throw new RpcFault(-32001, `'${params.path}' not found`);
      return { path: params.path, type: "file", size: file.length, mtimeMs };
    }
    if (method === "files.read") {
      if (!file) throw new RpcFault(-32001, `'${params.path}' not found`);
      if (
        params.expect &&
        (params.expect.size !== file.length ||
          params.expect.mtimeMs !== mtimeMs)
      )
        throw new RpcFault(-32005, "file changed");
      const data = file.subarray(params.offset, params.offset + params.length);
      return {
        data: Buffer.from(data).toString("base64"),
        size: file.length,
        mtimeMs,
        eof: params.offset + data.length >= file.length,
      };
    }
    throw new RpcFault(-32601, `unknown method '${method}'`);
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function streamOf(parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

function put(path: string, body: BodyInit | null, query = "") {
  return new Request(
    `${BASE}/inst-1/files/upload?path=${encodeURIComponent(path)}${query}`,
    { method: "PUT", body, duplex: "half" } as RequestInit,
  );
}

function post(route: string, body?: unknown) {
  return new Request(`${BASE}/inst-1/${route}`, {
    method: "POST",
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
}
test("usage route forwards reports only to sessions advertising the feature", async () => {
  const registry = new AgentRegistry();
  const usage = { generatedAt: 12, reports: [] };
  const calls = registerSessionAgent(
    registry,
    (method, params) => {
      expect(params).toEqual({});
      return method === "session.usage" ? usage : {};
    },
    { features: ["session.v1", USAGE_FEATURE] },
  );
  const app = sessionRpcRoutes(registry);
  const response = await app.handle(new Request(`${BASE}/inst-1/usage`));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(usage);
  expect(calls).toEqual([{ method: "session.usage", params: {} }]);

  const unsupported = new AgentRegistry();
  registerSessionAgent(unsupported, () => usage, { features: ["session.v1"] });
  const failure = await sessionRpcRoutes(unsupported).handle(
    new Request(`${BASE}/inst-1/usage`),
  );
  expect(failure.status).toBe(501);
});

test("model refresh route forwards only to sessions advertising the feature", async () => {
  const registry = new AgentRegistry();
  const calls = registerSessionAgent(registry, () => ({ ok: true }), {
    features: ["session.v1", MODEL_REFRESH_FEATURE],
  });
  const request = () =>
    new Request(`${BASE}/inst-1/refresh-models`, { method: "POST" });
  const response = await sessionRpcRoutes(registry).handle(request());
  expect(response.status).toBe(200);
  expect(calls).toEqual([{ method: "session.refresh_models", params: {} }]);

  const unsupported = new AgentRegistry();
  registerSessionAgent(unsupported, () => ({}), { features: ["session.v1"] });
  const failure = await sessionRpcRoutes(unsupported).handle(request());
  expect(failure.status).toBe(501);
});

test("todos route forwards the list only to sessions advertising the feature", async () => {
  const registry = new AgentRegistry();
  const todos = {
    phases: [
      { name: "Build", tasks: [{ content: "Add RPC", status: "completed" }] },
    ],
  };
  const calls = registerSessionAgent(
    registry,
    (method) => (method === "session.todos" ? todos : {}),
    { features: ["session.v1", TODOS_FEATURE] },
  );
  const response = await sessionRpcRoutes(registry).handle(
    new Request(`${BASE}/inst-1/todos`),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(todos);
  expect(calls).toEqual([{ method: "session.todos", params: {} }]);

  const unsupported = new AgentRegistry();
  registerSessionAgent(unsupported, () => todos, { features: ["session.v1"] });
  const failure = await sessionRpcRoutes(unsupported).handle(
    new Request(`${BASE}/inst-1/todos`),
  );
  expect(failure.status).toBe(501);
});

test("fork route targets the selected session and requires the fork feature", async () => {
  const registry = new AgentRegistry();
  const calls: Call[] = [];
  registerSessionAgent(
    registry,
    (method, params) => {
      calls.push({ method, params });
      return { ok: true, label: "project.fork" };
    },
    { features: ["session.v1", SESSION_FORK_FEATURE] },
  );
  const otherCalls: Call[] = [];
  registerSessionAgent(
    registry,
    (method, params) => {
      otherCalls.push({ method, params });
      return { ok: true, label: "wrong-target" };
    },
    { instanceId: "inst-2", features: ["session.v1", SESSION_FORK_FEATURE] },
  );
  const app = sessionRpcRoutes(registry);
  const response = await app.handle(post("fork", { name: "fork" }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, label: "project.fork" });
  expect(calls).toEqual([{ method: "session.fork", params: { name: "fork" } }]);
  expect(otherCalls).toEqual([]);

  const unsupported = new AgentRegistry();
  registerSessionAgent(unsupported, () => ({ ok: true }), {
    features: ["session.v1"],
  });
  expect(
    (await sessionRpcRoutes(unsupported).handle(post("fork", { name: "fork" })))
      .status,
  ).toBe(501);
  expect((await app.handle(post("fork", { name: "" }))).status).toBe(400);
});

/** A handler for files.write that records decoded chunks and acks them. */
function writeRecorder(): {
  handler: Handler;
  chunks: { offset: number; bytes: Uint8Array; final: boolean }[];
} {
  const chunks: { offset: number; bytes: Uint8Array; final: boolean }[] = [];
  let size = 0;
  return {
    chunks,
    handler: (method, params) => {
      if (method === "files.write_abort") return { ok: true };
      if (method !== "files.write") throw new RpcFault(-32601, method);
      const bytes = new Uint8Array(Buffer.from(params.data, "base64"));
      chunks.push({ offset: params.offset, bytes, final: params.final });
      size += bytes.length;
      return { ok: true, path: params.path, size };
    },
  };
}

describe("session-rpc-routes: pre-checks", () => {
  test("404 when no live agent is registered for the session", async () => {
    const app = sessionRpcRoutes(new AgentRegistry());
    const response = await app.handle(new Request(`${BASE}/inst-1/info`));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: `session '${HOST}:inst-1' not connected`,
    });
  });

  test("501 with the restart hint when the agent lacks session.v1, without calling it", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({}), { features: [] });
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(new Request(`${BASE}/inst-1/info`));

    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      error:
        "session's omp-connected extension does not support session.v1; restart the session to update it",
    });
    expect(calls).toEqual([]);
  });

  test("400 for an instance id outside the allowed charset", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, () => ({}));
    const app = sessionRpcRoutes(registry);
    const response = await app.handle(new Request(`${BASE}/in.st/info`));
    expect(response.status).toBe(400);
  });

  test("routes to the addressed session, not another on the same host", async () => {
    const registry = new AgentRegistry();
    const callsA = registerSessionAgent(registry, () => ({ cwd: "/a" }), {
      instanceId: "a",
    });
    const callsB = registerSessionAgent(registry, () => ({ cwd: "/b" }), {
      instanceId: "b",
    });
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(new Request(`${BASE}/b/info`));

    expect(await response.json()).toEqual({ cwd: "/b" });
    expect(callsA).toEqual([]);
    expect(callsB).toEqual([{ method: "session.info", params: {} }]);
  });
});

describe("session-rpc-routes: error mapping", () => {
  test.each([
    [-32001, 404],
    [-32002, 409],
    [-32003, 403],
    [-32004, 400],
    [-32005, 409],
    [-32006, 409],
    [-32601, 501],
    [-32603, 502],
    [-1, 502],
  ])(
    "extension code %d answers HTTP %d with its message",
    async (code, status) => {
      const registry = new AgentRegistry();
      registerSessionAgent(registry, () => {
        throw new RpcFault(code, "extension says no");
      });
      const app = sessionRpcRoutes(registry);

      const response = await app.handle(
        new Request(`${BASE}/inst-1/files?path=src`),
      );

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: "extension says no" });
    },
  );

  test("no reply within the RPC deadline answers 504", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, () => new Promise(() => {}));
    const app = sessionRpcRoutes(registry, { rpcTimeoutMs: 20 });

    const response = await app.handle(new Request(`${BASE}/inst-1/info`));

    expect(response.status).toBe(504);
  });
});

describe("session-rpc-routes: info, controls, listing", () => {
  test("files listing forwards the path, defaulting to the root", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, (_, params) => ({
      path: params.path,
      entries: [],
    }));
    const app = sessionRpcRoutes(registry);

    const root = await app.handle(new Request(`${BASE}/inst-1/files`));
    const sub = await app.handle(
      new Request(`${BASE}/inst-1/files?path=src%2Flib`),
    );

    expect(await root.json()).toEqual({ path: "", entries: [] });
    expect(await sub.json()).toEqual({ path: "src/lib", entries: [] });
    expect(calls.map((c) => c.params)).toEqual([
      { path: "" },
      { path: "src/lib" },
    ]);
  });

  test("control bodies are validated before anything is sent", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }));
    const app = sessionRpcRoutes(registry);

    const rejected = await Promise.all([
      app.handle(post("compact", { instructions: "x".repeat(4001) })),
      app.handle(post("compact", { instructions: 5 })),
      app.handle(post("model", { provider: "anthropic" })),
      app.handle(post("model", { provider: "", id: "m" })),
      app.handle(post("thinking", {})),
      app.handle(post("files/mkdir", { path: 3 })),
    ]);

    expect(rejected.map((r) => r.status)).toEqual([
      400, 400, 400, 400, 400, 400,
    ]);
    expect(calls).toEqual([]);
  });

  test("valid control actions forward their parameters and return the result", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }));
    const app = sessionRpcRoutes(registry);

    const responses = await Promise.all([
      app.handle(post("abort")),
      app.handle(post("exit")),
      app.handle(post("compact")),
      app.handle(post("compact", { instructions: "x".repeat(4000) })),
      app.handle(post("model", { provider: "anthropic", id: "opus" })),
      app.handle(post("thinking", { level: "high" })),
      app.handle(post("files/mkdir", { path: "src/new" })),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(calls).toEqual([
      { method: "session.abort", params: {} },
      { method: "session.exit", params: {} },
      { method: "session.compact", params: {} },
      { method: "session.compact", params: { instructions: "x".repeat(4000) } },
      {
        method: "session.set_model",
        params: { provider: "anthropic", id: "opus" },
      },
      { method: "session.set_thinking", params: { level: "high" } },
      { method: "files.mkdir", params: { path: "src/new" } },
    ]);
  });

  test("control actions share a 20 per 10 s limit per session; reads are not limited", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, () => ({ ok: true }));
    registerSessionAgent(registry, () => ({ ok: true }), {
      instanceId: "other",
    });
    const app = sessionRpcRoutes(registry);

    for (let i = 0; i < 100; i++) {
      expect((await app.handle(post("abort"))).status).toBe(200);
      expect(
        (await app.handle(post("thinking", { level: "low" }))).status,
      ).toBe(200);
    }
    const limited = await app.handle(post("files/mkdir", { path: "d" }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");

    expect((await app.handle(new Request(`${BASE}/inst-1/info`))).status).toBe(
      200,
    );
    const otherSession = await app.handle(
      new Request(`${BASE}/other/abort`, { method: "POST" }),
    );
    expect(otherSession.status).toBe(200);
  });

  test("exit requires its advertised capability, even on a session.v1 extension", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }), {
      features: ["session.v1"],
    });
    const response = await sessionRpcRoutes(registry).handle(post("exit"));
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      error:
        "session's omp-connected extension does not support session.exit.v1; restart the session to update it",
    });
    expect(calls).toEqual([]);
  });
});

describe("session-rpc-routes: scheduled prompts", () => {
  const FEATURES = ["session.v1", "session.schedule.v1"];
  const queued = {
    id: "p1",
    text: "run the tests",
    fireAt: 2000,
    createdAt: 1000,
  };

  test("need the schedule feature, answering 501 with the restart hint otherwise", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }));
    const app = sessionRpcRoutes(registry);

    const responses = await Promise.all([
      app.handle(new Request(`${BASE}/inst-1/scheduled`)),
      app.handle(post("scheduled", { text: "x", delayMs: 1000 })),
      app.handle(
        new Request(`${BASE}/inst-1/scheduled/p1`, { method: "DELETE" }),
      ),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(501);
      expect(await response.json()).toEqual({
        error:
          "session's omp-connected extension does not support session.schedule.v1; restart the session to update it",
      });
    }
    expect(calls).toEqual([]);
  });

  test("queue, list and cancel forward to the session", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(
      registry,
      (method) => {
        if (method === "session.schedule_prompt") return queued;
        if (method === "session.scheduled") return { prompts: [queued] };
        return { ok: true };
      },
      { features: FEATURES },
    );
    const app = sessionRpcRoutes(registry);

    const added = await app.handle(
      post("scheduled", { text: "run the tests", delayMs: 60_000 }),
    );
    const idleAdded = await app.handle(
      post("scheduled", { text: "when idle", delayMs: 0, whenIdle: true }),
    );
    const listed = await app.handle(new Request(`${BASE}/inst-1/scheduled`));
    const cancelled = await app.handle(
      new Request(`${BASE}/inst-1/scheduled/p1`, { method: "DELETE" }),
    );

    expect(await added.json()).toEqual(queued);
    expect(await idleAdded.json()).toEqual(queued);
    expect(await listed.json()).toEqual({ prompts: [queued] });
    expect(await cancelled.json()).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        method: "session.schedule_prompt",
        params: { text: "run the tests", delayMs: 60_000 },
      },
      {
        method: "session.schedule_prompt",
        params: { text: "when idle", delayMs: 0, whenIdle: true },
      },
      { method: "session.scheduled", params: {} },
      { method: "session.cancel_scheduled", params: { id: "p1" } },
    ]);
  });

  test("a malformed prompt or delay answers 400 without calling the session", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => queued, {
      features: FEATURES,
    });
    const app = sessionRpcRoutes(registry);

    const rejected = await Promise.all([
      app.handle(post("scheduled", { text: "  ", delayMs: 1000 })),
      app.handle(post("scheduled", { text: "x".repeat(100_001), delayMs: 1 })),
      app.handle(post("scheduled", { text: "x", delayMs: "1000" })),
      app.handle(post("scheduled", { text: "x", delayMs: 1.5 })),
      app.handle(post("scheduled", { text: "x", delayMs: -1 })),
      app.handle(
        post("scheduled", { text: "x", delayMs: 7 * 24 * 3600 * 1000 + 1 }),
      ),
      app.handle(post("scheduled", { text: "x", delayMs: 0, whenIdle: "yes" })),
      app.handle(post("scheduled", { text: "x", delayMs: 1, whenIdle: true })),
    ]);

    expect(rejected.map((r) => r.status)).toEqual([
      400, 400, 400, 400, 400, 400, 400, 400,
    ]);
    expect(calls).toEqual([]);
  });
});

describe("session-rpc-routes: download", () => {
  test("streams a multi-chunk file with the stat's size/mtime as `expect`", async () => {
    const registry = new AgentRegistry();
    const file = patternBytes(2 * FILE_CHUNK_BYTES + 1000);
    const calls = registerSessionAgent(
      registry,
      fileHandler({ "out/data.bin": file }),
    );
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=out%2Fdata.bin`),
    );

    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(file)).toBe(true);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-length": String(file.length),
      "content-disposition": `attachment; filename="data.bin"; filename*=UTF-8''data.bin`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "no-store",
    });
    expect(calls.map((c) => [c.method, c.params])).toEqual([
      ["files.stat", { path: "out/data.bin" }],
      ...[0, 1, 2].map((i) => [
        "files.read",
        {
          path: "out/data.bin",
          offset: i * FILE_CHUNK_BYTES,
          length: i < 2 ? FILE_CHUNK_BYTES : 1000,
          expect: { size: file.length, mtimeMs: 1000 },
        },
      ]),
    ]);
  });

  test("opaque and cross-origin pages cannot read inline downloads via CORS", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(
      registry,
      fileHandler({ "secret.js": patternBytes(10) }),
    );
    const app = sessionRpcRoutes(registry);

    for (const origin of ["null", "http://evil.example"]) {
      const response = await app.handle(
        new Request(`${BASE}/inst-1/files/download?path=secret.js&inline=1`, {
          headers: { origin },
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      await response.arrayBuffer();
    }
  });

  test("a zero-byte file downloads as an empty body", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, fileHandler({ empty: new Uint8Array(0) }));
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=empty`),
    );

    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  test("the filename is RFC 5987 encoded with an ASCII fallback", async () => {
    const registry = new AgentRegistry();
    const name = 'résumé "v2" (final)*.txt';
    registerSessionAgent(registry, fileHandler({ [name]: patternBytes(3) }));
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(
        `${BASE}/inst-1/files/download?path=${encodeURIComponent(name)}`,
      ),
    );

    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="r_sum_ _v2_ (final)*.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22v2%22%20%28final%29%2A.txt`,
    );
    expect(response.headers.get("content-type")).toBe(
      "text/plain;charset=utf-8",
    );
    await response.arrayBuffer();
  });

  test.each([
    ["a.png", "", "attachment", "image/png"],
    ["a.png", "&inline=1", "inline", "image/png"],
    ["a.jpg", "&inline=1", "inline", "image/jpeg"],
    ["a.gif", "&inline=1", "inline", "image/gif"],
    ["a.webp", "&inline=1", "inline", "image/webp"],
    ["a.svg", "&inline=1", "attachment", "image/svg+xml"],
    ["a.html", "&inline=1", "inline", "text/html;charset=utf-8"],
    ["a.txt", "&inline=1", "inline", "text/plain;charset=utf-8"],
    ["a.png", "&inline=0", "attachment", "image/png"],
  ])(
    "%s with query '%s' is served %s as %s",
    async (name, query, disposition, type) => {
      const registry = new AgentRegistry();
      registerSessionAgent(registry, fileHandler({ [name]: patternBytes(10) }));
      const app = sessionRpcRoutes(registry);

      const response = await app.handle(
        new Request(`${BASE}/inst-1/files/download?path=${name}${query}`),
      );

      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("content-disposition")).toStartWith(
        `${disposition}; `,
      );
      expect(response.headers.get("content-security-policy")).toBe(
        query === "&inline=1" && type === "text/html;charset=utf-8"
          ? "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
          : "sandbox",
      );
      await response.arrayBuffer();
    },
  );

  test("directories answer 400 and a missing file 404, before any read", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, (method, params) => {
      if (params.path === "src")
        return { path: "src", type: "dir", size: 0, mtimeMs: 1 };
      throw new RpcFault(-32001, "not found");
    });
    const app = sessionRpcRoutes(registry);

    const dir = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=src`),
    );
    const missing = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=nope`),
    );

    expect(dir.status).toBe(400);
    expect(missing.status).toBe(404);
    expect(calls.every((c) => c.method === "files.stat")).toBe(true);
  });

  test("a symlink the first read refuses answers that error, not a broken 200", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, (method) => {
      if (method === "files.stat")
        return { path: "dir-link", type: "symlink", size: 4096, mtimeMs: 1 };
      throw new RpcFault(-32004, "'dir-link' is not a regular file");
    });
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=dir-link`),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toEqual({
      error: "'dir-link' is not a regular file",
    });
  });

  test("chunks are read only as the client consumes them", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(
      registry,
      fileHandler({ big: patternBytes(8 * FILE_CHUNK_BYTES) }),
    );
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=big`),
    );
    const reader = response.body?.getReader();
    const first = await reader?.read();
    await Bun.sleep(20);

    expect(first?.value?.length).toBe(FILE_CHUNK_BYTES);
    const reads = calls.filter((c) => c.method === "files.read").length;
    expect(reads).toBeGreaterThanOrEqual(1);
    expect(reads).toBeLessThanOrEqual(2);
    await reader?.cancel();
  });

  test("a file that changes mid-download errors the body stream", async () => {
    const registry = new AgentRegistry();
    const file = patternBytes(3 * FILE_CHUNK_BYTES);
    let mtimeMs = 1000;
    const store = fileHandler({ f: file }, 1000);
    registerSessionAgent(registry, (method, params) => {
      if (method === "files.read" && params.offset > 0) mtimeMs = 2000;
      if (mtimeMs !== 1000)
        return fileHandler({ f: file }, mtimeMs)(method, params);
      return store(method, params);
    });
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=f`),
    );

    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow("file changed");
  });
});

describe("session-rpc-routes: upload", () => {
  test("re-chunks an irregular body into exact 256 KiB writes with one final", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    const calls = registerSessionAgent(registry, recorder.handler);
    const app = sessionRpcRoutes(registry);
    const data = patternBytes(2 * FILE_CHUNK_BYTES + 5);
    const parts: Uint8Array[] = [];
    for (let i = 0; i < data.length; i += 100_000)
      parts.push(data.subarray(i, i + 100_000));

    const response = await app.handle(put("dir/up.bin", streamOf(parts)));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      path: "dir/up.bin",
      size: data.length,
    });
    expect(
      recorder.chunks.map((c) => [c.offset, c.bytes.length, c.final]),
    ).toEqual([
      [0, FILE_CHUNK_BYTES, false],
      [FILE_CHUNK_BYTES, FILE_CHUNK_BYTES, false],
      [2 * FILE_CHUNK_BYTES, 5, true],
    ]);
    expect(concat(recorder.chunks.map((c) => c.bytes))).toEqual(data);
    const uploadIds = new Set(calls.map((c) => c.params.uploadId));
    expect(uploadIds.size).toBe(1);
    expect([...uploadIds][0]).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(calls.every((c) => c.params.overwrite === false)).toBe(true);
    expect(calls.every((c) => c.params.destination === undefined)).toBe(true);
  });

  test("temp destination reaches every chunk and abort", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    const calls = registerSessionAgent(
      registry,
      (method, params) => {
        if (method === "files.write" && params.offset === FILE_CHUNK_BYTES)
          throw new RpcFault(-32002, "write failed");
        return recorder.handler(method, params);
      },
      { features: ["session.v1", FILES_TEMP_UPLOAD_FEATURE] },
    );
    const app = sessionRpcRoutes(registry);
    const response = await app.handle(
      put(
        "f",
        streamOf([patternBytes(2 * FILE_CHUNK_BYTES + 1)]),
        "&destination=temp",
      ),
    );

    expect(response.status).toBe(409);
    expect(calls.map((c) => c.method)).toEqual([
      "files.write",
      "files.write",
      "files.write_abort",
    ]);
    expect(calls.every((c) => c.params.destination === "temp")).toBe(true);
    expect(calls[2]?.params.path).toBe("f");
    expect(calls[2]?.params.uploadId).toBe(calls[0]?.params.uploadId);
  });
  test("temp upload refuses sessions without temp-upload support", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }), {
      features: ["session.v1"],
    });
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(put("f", "x", "&destination=temp"));

    expect(response.status).toBe(501);
    expect(calls).toEqual([]);
  });

  test("a body of exactly two chunks ends with a full final chunk", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    registerSessionAgent(registry, recorder.handler);
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      put("f", streamOf([patternBytes(2 * FILE_CHUNK_BYTES)])),
    );

    expect(response.status).toBe(200);
    expect(recorder.chunks.map((c) => [c.bytes.length, c.final])).toEqual([
      [FILE_CHUNK_BYTES, false],
      [FILE_CHUNK_BYTES, true],
    ]);
  });

  test("an empty body writes a zero-byte file in one final chunk", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    const calls = registerSessionAgent(registry, recorder.handler);
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(put("empty.txt", null, "&overwrite=1"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      path: "empty.txt",
      size: 0,
    });
    expect(calls).toEqual([
      {
        method: "files.write",
        params: expect.objectContaining({
          path: "empty.txt",
          offset: 0,
          data: "",
          final: true,
          overwrite: true,
        }),
      },
    ]);
  });

  test("writes start before the client has sent the whole body", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    const { promise: firstWrite, resolve: onFirstWrite } =
      Promise.withResolvers<void>();
    registerSessionAgent(registry, (method, params) => {
      onFirstWrite();
      return recorder.handler(method, params);
    });
    const app = sessionRpcRoutes(registry);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(patternBytes(FILE_CHUNK_BYTES + 1));
        // The rest is only sent once the hub has forwarded the first chunk.
        await firstWrite;
        controller.enqueue(patternBytes(10));
        controller.close();
      },
    });

    const response = await app.handle(put("f", body));

    expect(response.status).toBe(200);
    expect(recorder.chunks.map((c) => c.bytes.length)).toEqual([
      FILE_CHUNK_BYTES,
      11,
    ]);
  });

  test("an existing target answers 409 and abandons the upload", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, (method) => {
      if (method === "files.write")
        throw new RpcFault(-32002, "'f' already exists");
      return { ok: true };
    });
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(put("f", streamOf([patternBytes(5)])));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "'f' already exists" });
    expect(calls.map((c) => c.method)).toEqual([
      "files.write",
      "files.write_abort",
    ]);
    expect(calls[1]?.params).toEqual({
      path: "f",
      uploadId: calls[0]?.params.uploadId,
    });
  });

  test("a declared length over the cap answers 413 without writing", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }));
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(
      new Request(`${BASE}/inst-1/files/upload?path=f`, {
        method: "PUT",
        headers: { "content-length": String(256 * 1024 * 1024 + 1) },
        body: "x",
      }),
    );

    expect(response.status).toBe(413);
    expect(calls).toEqual([]);
  });

  test("a streamed body that passes the cap answers 413 and aborts", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    const calls = registerSessionAgent(registry, recorder.handler);
    const app = sessionRpcRoutes(registry, {
      maxUploadBytes: FILE_CHUNK_BYTES + 10,
    });

    const response = await app.handle(
      put(
        "f",
        streamOf([patternBytes(FILE_CHUNK_BYTES + 1), patternBytes(10)]),
      ),
    );

    expect(response.status).toBe(413);
    expect(calls.map((c) => c.method)).toEqual([
      "files.write",
      "files.write_abort",
    ]);
    expect(recorder.chunks.map((c) => c.final)).toEqual([false]);
  });

  test("a stream exactly at the cap is accepted", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    registerSessionAgent(registry, recorder.handler);
    const app = sessionRpcRoutes(registry, {
      maxUploadBytes: FILE_CHUNK_BYTES + 10,
    });

    const response = await app.handle(
      put("f", streamOf([patternBytes(FILE_CHUNK_BYTES + 10)])),
    );

    expect(response.status).toBe(200);
  });

  test("a client body that fails mid-upload aborts the upload", async () => {
    const registry = new AgentRegistry();
    const recorder = writeRecorder();
    const { promise: firstWrite, resolve: onFirstWrite } =
      Promise.withResolvers<void>();
    const calls = registerSessionAgent(registry, (method, params) => {
      onFirstWrite();
      return recorder.handler(method, params);
    });
    const app = sessionRpcRoutes(registry);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(patternBytes(FILE_CHUNK_BYTES + 1));
        await firstWrite;
        controller.error(new Error("client went away"));
      },
    });

    const response = await app.handle(put("f", body));

    expect(response.status).toBe(400);
    expect(calls.map((c) => c.method)).toEqual([
      "files.write",
      "files.write_abort",
    ]);
  });

  test("a write that times out answers 504 and aborts", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, (method) =>
      method === "files.write" ? new Promise(() => {}) : { ok: true },
    );
    const app = sessionRpcRoutes(registry, { rpcTimeoutMs: 20 });

    const response = await app.handle(put("f", streamOf([patternBytes(3)])));

    expect(response.status).toBe(504);
    expect(calls.map((c) => c.method)).toEqual([
      "files.write",
      "files.write_abort",
    ]);
  });

  test("path is required and overwrite must be 0 or 1", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }));
    const app = sessionRpcRoutes(registry);

    const noPath = await app.handle(
      new Request(`${BASE}/inst-1/files/upload`, { method: "PUT", body: "x" }),
    );
    const badOverwrite = await app.handle(put("f", "x", "&overwrite=yes"));

    expect(noPath.status).toBe(400);
    expect(badOverwrite.status).toBe(400);
    expect(calls).toEqual([]);
  });
  test("invalid upload destinations return 400 without forwarding", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => ({ ok: true }));
    const app = sessionRpcRoutes(registry);

    const response = await app.handle(put("f", "x", "&destination=elsewhere"));

    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("session-rpc-routes: transfer concurrency", () => {
  test("a fifth concurrent transfer is refused until one finishes", async () => {
    const registry = new AgentRegistry();
    const pendingStats: ((result: unknown) => void)[] = [];
    registerSessionAgent(registry, (method) => {
      if (method !== "files.stat") return { ok: true };
      return new Promise((resolve) => pendingStats.push(resolve));
    });
    registerSessionAgent(registry, () => ({ ok: true }), {
      instanceId: "other",
    });
    const app = sessionRpcRoutes(registry);
    const download = (instanceId = "inst-1") =>
      app.handle(new Request(`${BASE}/${instanceId}/files/download?path=f`));

    const inFlight = [download(), download(), download(), download()];
    await Bun.sleep(5);
    expect(pendingStats).toHaveLength(4);

    const refusedDownload = await download();
    const refusedUpload = await app.handle(put("u", "x"));
    expect(refusedDownload.status).toBe(429);
    expect(refusedUpload.status).toBe(429);
    // The cap is per session.
    expect((await app.handle(put("u", "x").clone())).status).toBe(429);
    const otherUpload = await app.handle(
      new Request(`${BASE}/other/files/upload?path=u`, {
        method: "PUT",
        body: "x",
      }),
    );
    expect(otherUpload.status).toBe(200);

    // A directory stat finishes that transfer and frees its slot.
    pendingStats[0]?.({ path: "f", type: "dir", size: 0, mtimeMs: 1 });
    expect((await inFlight[0])?.status).toBe(400);
    const admitted = download();
    await Bun.sleep(5);
    expect(pendingStats).toHaveLength(5);

    for (const resolve of pendingStats.slice(1))
      resolve({ path: "f", type: "dir", size: 0, mtimeMs: 1 });
    await Promise.all([...inFlight, admitted]);
  });

  test("a download the client cancels releases its slot", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(
      registry,
      fileHandler({ big: patternBytes(8 * FILE_CHUNK_BYTES) }),
    );
    const app = sessionRpcRoutes(registry);
    const open = async () => {
      const response = await app.handle(
        new Request(`${BASE}/inst-1/files/download?path=big`),
      );
      expect(response.status).toBe(200);
      return response;
    };

    const first = await Promise.all([open(), open(), open(), open()]);
    const refused = await app.handle(
      new Request(`${BASE}/inst-1/files/download?path=big`),
    );
    expect(refused.status).toBe(429);

    for (const response of first) await response.body?.cancel();
    const again = await Promise.all([open(), open(), open(), open()]);
    for (const response of again) await response.body?.cancel();
  });

  test("a completed download releases its slot", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, fileHandler({ f: patternBytes(100) }));
    const app = sessionRpcRoutes(registry);

    for (let i = 0; i < 6; i++) {
      const response = await app.handle(
        new Request(`${BASE}/inst-1/files/download?path=f`),
      );
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
  });
});
describe("session-rpc-routes: model roles", () => {
  const info = { access: "view", storage: "global", roles: [] };
  const url = `${BASE}/inst-1/model-roles`;

  test("reads model role metadata with the role capability", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(
      registry,
      (method) => (method === "session.model_roles" ? info : { ok: true }),
      { features: ["session.v1", MODEL_ROLES_FEATURE] },
    );
    const response = await sessionRpcRoutes(registry).handle(new Request(url));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(info);
    expect(calls).toEqual([{ method: "session.model_roles", params: {} }]);
  });

  test("writes through the shared control gate and rate limiter", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(
      registry,
      (method, _params) =>
        method === "session.set_model_role"
          ? { ...info, access: "control" }
          : { ok: true },
      { features: ["session.v1", MODEL_ROLES_FEATURE] },
    );
    const app = sessionRpcRoutes(registry);
    const body = JSON.stringify({
      role: "default",
      selector: null,
      scope: "project",
    });
    const response = await app.handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...info, access: "control" });
    expect(calls).toEqual([
      {
        method: "session.set_model_role",
        params: { role: "default", selector: null, scope: "project" },
      },
    ]);

    for (let i = 0; i < 199; i++) {
      expect(
        (
          await app.handle(
            new Request(`${BASE}/inst-1/abort`, { method: "POST" }),
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await app.handle(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          }),
        )
      ).status,
    ).toBe(429);
  });

  test("validates writes and maps extension access and validation errors", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => info, {
      features: ["session.v1", MODEL_ROLES_FEATURE],
    });
    const app = sessionRpcRoutes(registry);
    const malformed = await app.handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "default", selector: 5 }),
      }),
    );
    expect(malformed.status).toBe(400);
    expect(calls).toHaveLength(0);

    const forbiddenRegistry = new AgentRegistry();
    registerSessionAgent(
      forbiddenRegistry,
      () => {
        throw new RpcFault(-32003, "this session is shared view-only");
      },
      { features: ["session.v1", MODEL_ROLES_FEATURE] },
    );
    const forbidden = await sessionRpcRoutes(forbiddenRegistry).handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "default", selector: null }),
      }),
    );
    expect(forbidden.status).toBe(403);

    const invalidRegistry = new AgentRegistry();
    registerSessionAgent(
      invalidRegistry,
      () => {
        throw new RpcFault(-32004, "invalid model selector");
      },
      { features: ["session.v1", MODEL_ROLES_FEATURE] },
    );
    const invalid = await sessionRpcRoutes(invalidRegistry).handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "default", selector: "bad" }),
      }),
    );
    expect(invalid.status).toBe(400);
  });

  test("returns unsupported when the extension lacks the capability", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => info, {
      features: ["session.v1"],
    });
    const response = await sessionRpcRoutes(registry).handle(new Request(url));

    expect(response.status).toBe(501);
    expect(calls).toEqual([]);
  });
});

describe("session-rpc-routes: agent roles", () => {
  const info = { agents: [] };
  const url = `${BASE}/inst-1/agent-roles`;

  test("reads the agent mapping with the capability, even on a view share", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(
      registry,
      (method) => (method === "session.agent_roles" ? info : { ok: true }),
      { features: ["session.v1", AGENT_ROLES_FEATURE] },
    );
    const response = await sessionRpcRoutes(registry).handle(new Request(url));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(info);
    expect(calls).toEqual([{ method: "session.agent_roles", params: {} }]);
  });

  test("is refused when the session lacks the capability", async () => {
    const registry = new AgentRegistry();
    registerSessionAgent(registry, () => info, { features: ["session.v1"] });
    const response = await sessionRpcRoutes(registry).handle(new Request(url));
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("session-rpc-routes: provider login", () => {
  const FEATURES = ["session.v1", AUTH_FEATURE];
  const status = {
    loginId: "l1",
    providerId: "anthropic",
    state: "awaiting_auth",
    url: "https://auth.example.com",
    progress: [],
  };
  const json = (route: string, method: string, body?: unknown) =>
    new Request(`${BASE}/inst-1/${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("forwards each route to its method with no-store responses", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(
      registry,
      (method) => {
        if (method === "session.auth_providers") return { providers: [] };
        if (method === "session.auth_logout")
          return { ok: true, remainingSource: null };
        if (method.startsWith("session.auth_login_input")) return { ok: true };
        if (method === "session.auth_login_cancel") return { ok: true };
        return status;
      },
      { features: FEATURES },
    );
    const app = sessionRpcRoutes(registry);
    const responses = [
      await app.handle(json("auth", "GET")),
      await app.handle(
        json("auth/logins", "POST", { providerId: "anthropic" }),
      ),
      await app.handle(json("auth/logins/l1", "GET")),
      await app.handle(json("auth/logins/l1/input", "POST", { value: "code" })),
      await app.handle(json("auth/logins/l1", "DELETE")),
      await app.handle(json("auth/accounts/anthropic/7", "DELETE")),
    ];

    expect(responses.map((r) => r.status)).toEqual([
      200, 200, 200, 200, 200, 200,
    ]);
    expect(responses.map((r) => r.headers.get("cache-control"))).toEqual(
      Array(6).fill("no-store"),
    );
    expect(await responses[5]?.json()).toEqual({
      ok: true,
      remainingSource: null,
    });
    expect(calls).toEqual([
      { method: "session.auth_providers", params: {} },
      {
        method: "session.auth_login_start",
        params: { providerId: "anthropic" },
      },
      { method: "session.auth_login_status", params: { loginId: "l1" } },
      {
        method: "session.auth_login_input",
        params: { loginId: "l1", value: "code" },
      },
      { method: "session.auth_login_cancel", params: { loginId: "l1" } },
      {
        method: "session.auth_logout",
        params: { providerId: "anthropic", credentialId: 7 },
      },
    ]);
  });

  test("answers 501 without the capability", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => status, {
      features: ["session.v1"],
    });
    const app = sessionRpcRoutes(registry);
    const responses = await Promise.all([
      app.handle(json("auth", "GET")),
      app.handle(json("auth/logins", "POST", { providerId: "anthropic" })),
      app.handle(json("auth/logins/l1", "GET")),
      app.handle(json("auth/logins/l1/input", "POST", { value: "x" })),
      app.handle(json("auth/logins/l1", "DELETE")),
      app.handle(json("auth/accounts/anthropic/1", "DELETE")),
    ]);

    expect(responses.map((r) => r.status)).toEqual(Array(6).fill(501));
    expect(calls).toEqual([]);
  });

  test("rejects malformed bodies and ids before calling the extension", async () => {
    const registry = new AgentRegistry();
    const calls = registerSessionAgent(registry, () => status, {
      features: FEATURES,
    });
    const app = sessionRpcRoutes(registry);
    const responses = await Promise.all([
      app.handle(json("auth/logins", "POST", { providerId: "" })),
      app.handle(json("auth/logins", "POST", { providerId: 5 })),
      app.handle(json("auth/logins/l1/input", "POST", { value: 5 })),
      app.handle(json("auth/logins/l1/input", "POST", {})),
      app.handle(
        json("auth/logins/l1/input", "POST", { value: "x".repeat(100_001) }),
      ),
      app.handle(json("auth/accounts/anthropic/1.5", "DELETE")),
      app.handle(json("auth/accounts/anthropic/abc", "DELETE")),
    ]);

    expect(responses.map((r) => r.status)).toEqual(Array(7).fill(400));
    expect(calls).toEqual([]);
  });

  test("maps view-only and missing-credential errors without echoing the secret", async () => {
    const secret = "sk-secret-value";
    const forbidden = new AgentRegistry();
    registerSessionAgent(
      forbidden,
      () => {
        throw new RpcFault(-32003, "this session is shared view-only");
      },
      { features: FEATURES },
    );
    const denied = await sessionRpcRoutes(forbidden).handle(
      json("auth/logins/l1/input", "POST", { value: secret }),
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(secret);

    const missing = new AgentRegistry();
    const calls = registerSessionAgent(
      missing,
      () => {
        throw new RpcFault(-32001, "credential not found");
      },
      { features: FEATURES },
    );
    const app = sessionRpcRoutes(missing);
    const logout = await app.handle(
      json("auth/accounts/anthropic/9", "DELETE"),
    );
    expect(logout.status).toBe(404);
    const input = await app.handle(
      json("auth/logins/l1/input", "POST", { value: secret }),
    );
    expect(input.status).toBe(404);
    expect(await input.text()).not.toContain(secret);
    expect(calls[1]).toEqual({
      method: "session.auth_login_input",
      params: { loginId: "l1", value: secret },
    });
  });
});
