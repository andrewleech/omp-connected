import { type Context, Elysia } from "elysia";
import { AgentCallError, type AgentRegistry } from "./agent-registry";
import { RateLimiter } from "./rate-limit";
import {
  HOST_FOLDERS_FEATURE,
  HOST_SESSIONS_FEATURE,
  HOST_SESSIONS_RESERVED_LABELS_FEATURE,
  type HostMethodParams,
  SESSION_RPC_ERRORS,
} from "./types";

const RPC_TIMEOUT_MS = 30_000;
const HTTP_ERRORS: Record<number, number> = {
  [SESSION_RPC_ERRORS.notFound]: 404,
  [SESSION_RPC_ERRORS.exists]: 409,
  [SESSION_RPC_ERRORS.forbidden]: 403,
  [SESSION_RPC_ERRORS.invalid]: 400,
  [SESSION_RPC_ERRORS.busy]: 409,
  [SESSION_RPC_ERRORS.methodNotFound]: 501,
};

export function hostSessionRoutes(registry: AgentRegistry) {
  // Starting a session launches an OMP process; everything else is a read or
  // a mkdir.
  const startLimiter = new RateLimiter({ max: 20, windowMs: 10_000 });
  const readLimiter = new RateLimiter({ max: 600, windowMs: 10_000 });

  async function call<
    M extends
      | "host.sessions.list"
      | "host.sessions.start"
      | "host.folders.list"
      | "host.folders.mkdir",
  >(
    hostId: string,
    method: M,
    params: HostMethodParams[M],
    set: Context["set"],
    feature: string = HOST_SESSIONS_FEATURE,
  ) {
    const agents = registry
      .listAgents()
      .filter((agent) => agent.hostId === hostId);
    if (agents.length === 0) {
      set.status = 404;
      return { error: `host '${hostId}' not connected` };
    }
    if (!agents.some((agent) => agent.features.includes(feature))) {
      set.status = 501;
      return {
        error:
          feature === HOST_SESSIONS_RESERVED_LABELS_FEATURE
            ? "Restart an OMP session on this host to enable reserved-label session launching."
            : feature === HOST_FOLDERS_FEATURE
              ? "Restart an OMP session on this host to enable folder browsing."
              : "Restart an OMP session on this host to enable dashboard session launching.",
      };
    }
    const isStart = method === "host.sessions.start";
    if (!(isStart ? startLimiter : readLimiter).allow(hostId)) {
      set.status = 429;
      set.headers["retry-after"] = "1";
      return {
        error: isStart
          ? "Rate limit: host session launches (20 per 10s)"
          : "Rate limit: host requests (600 per 10s)",
      };
    }
    try {
      return await registry.callOnHost(
        hostId,
        method,
        params,
        RPC_TIMEOUT_MS,
        feature,
      );
    } catch (error) {
      if (!(error instanceof AgentCallError)) throw error;
      set.status =
        error.kind === "timeout"
          ? 504
          : error.kind === "remote"
            ? (HTTP_ERRORS[error.code ?? 0] ?? 502)
            : 502;
      return { error: error.message };
    }
  }

  return new Elysia({ prefix: "/api/hosts" })
    .get("/:id/folders", ({ params, query, set }) => {
      const path = query.path ?? "";
      if (typeof path !== "string" || path.includes("\0")) {
        set.status = 400;
        return { error: "Provide a valid folder path." };
      }
      return call(
        params.id,
        "host.folders.list",
        { path },
        set,
        HOST_FOLDERS_FEATURE,
      );
    })
    .post("/:id/folders", ({ params, body, set }) => {
      const value =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      if (
        typeof value?.path !== "string" ||
        !value.path ||
        value.path.includes("\0")
      ) {
        set.status = 400;
        return { error: "Provide a valid folder path." };
      }
      return call(
        params.id,
        "host.folders.mkdir",
        { path: value.path },
        set,
        HOST_FOLDERS_FEATURE,
      );
    })
    .get("/:id/session-history", ({ params, set }) =>
      call(params.id, "host.sessions.list", {}, set),
    )
    .post("/:id/sessions", ({ params, body, set }) => {
      const value =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      if (
        typeof value?.cwd !== "string" ||
        !value.cwd.trim() ||
        value.cwd.includes("\0") ||
        typeof value.name !== "string" ||
        value.name.length > 64 ||
        (value.name !== "" &&
          !/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(value.name)) ||
        (value.sessionId !== undefined &&
          (typeof value.sessionId !== "string" ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(value.sessionId))) ||
        (value.reservedLabels !== undefined &&
          (!Array.isArray(value.reservedLabels) ||
            value.reservedLabels.some(
              (label: unknown) =>
                typeof label !== "string" ||
                !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(label),
            )))
      ) {
        set.status = 400;
        return {
          error:
            "Provide a path, a valid ompc name (or blank), and an optional session UUID.",
        };
      }
      return call(
        params.id,
        "host.sessions.start",
        {
          cwd: value.cwd,
          name: value.name,
          ...(value.sessionId === undefined
            ? {}
            : { sessionId: value.sessionId as string }),
          ...(value.reservedLabels === undefined
            ? {}
            : { reservedLabels: value.reservedLabels as string[] }),
        },
        set,
        value.reservedLabels === undefined
          ? HOST_SESSIONS_FEATURE
          : HOST_SESSIONS_RESERVED_LABELS_FEATURE,
      );
    });
}
