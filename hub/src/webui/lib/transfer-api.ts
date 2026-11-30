// Client for the hub's send-to-host routes. Session scoped calls
// (`destinations`, `plan`, `commit`) go to
// `/api/hosts/:host/sessions/:instance/transfer/...`; operation calls to
// `/api/transfers`. Wire types mirror hub/src/server/types.ts. `preflight`
// is produced by the extension, so it is normalised here and every field
// the dashboard shows is optional on the wire.

import { ApiError, sessionApiBase } from "./session-api";

export const TRANSFER_FEATURE = "session.transfer.v1";
/** A worker silent this long can be abandoned (mirrors the hub's limit). */
export const TRANSFER_ABANDON_AFTER_MS = 15 * 60 * 1000;

export const TRANSFER_STATES = [
  "prepared",
  "source-stopping",
  "source-stopped",
  "staged",
  "publishing",
  "published",
  "destination-starting",
  "completed",
  "aborting",
  "rolled-back",
] as const;
export type TransferState = (typeof TRANSFER_STATES)[number];
export const TRANSFER_RECOVER_ACTIONS = [
  "resume",
  "retry-launch",
  "rollback",
  "cleanup",
] as const;
export type TransferRecoverAction = (typeof TRANSFER_RECOVER_ACTIONS)[number];

/** A hub host that may receive the session. */
export interface TransferDestination {
  hostId: string;
  label: string;
  available: boolean;
  /** Why an unavailable host cannot receive. */
  reason?: string;
  home?: string;
}

export interface TransferCommand {
  seq: number;
  type: "cancel" | "recover";
  payload: Record<string, unknown>;
  createdAt: string;
  ackedAt?: string;
}

/** One operation as the hub exposes it (no secrets). */
export interface TransferView {
  id: string;
  sessionId: string;
  host: string;
  instance: string;
  destination: string;
  state: TransferState;
  lastConfirmedState: TransferState;
  history: { state: TransferState; at: string; detail?: string }[];
  error?: { code: string; message: string; at: string };
  planDigest: string;
  progress?: Record<string, unknown>;
  workerStarted: boolean;
  createdAt: string;
  updatedAt: string;
  commands: TransferCommand[];
  finished: boolean;
}

export interface PlanRequest {
  destination: string;
  destinationPath?: string;
}

export interface CommitRequest {
  destination: string;
  planId: string;
  planDigest: string;
  acceptIncomplete: boolean;
  /** Sent only when the user edited the path. */
  destinationPath?: string;
}

/** One group of session files the transfer copies. */
export interface PlanFile {
  kind: "journal" | "artifacts" | "images";
  name: string;
  bytes: number;
  count: number;
}

/** What the plan dialog shows, normalised from the extension's answer. */
export interface TransferPlanView {
  planId: string;
  digest: string;
  /** The full project path on the destination the plan was made for. */
  destinationPath: string;
  /** Home directory on the destination host; empty when unknown. */
  destinationHome: string;
  sourceProject: string;
  destinationProject: string;
  sessionId: string;
  title: string;
  launcherName: string;
  children: number | null;
  archiveBytes: number | null;
  archiveEstimated: boolean;
  /** The source session is still running. */
  live: boolean;
  /** Whether the project folder exists on the destination; null when unknown. */
  projectExists: boolean | null;
  files: PlanFile[];
  /** Absolute destination paths of the journal, artifacts folder and images folder. */
  landing: { journal: string; artifacts: string; blobs: string };
  /** Destination paths that already exist; any of them blocks the transfer. */
  existing: string[];
  missingBlobs: string[];
  externalReferences: string[];
  skippedSymlinks: string[];
  acceptIncompleteRequired: boolean;
  warnings: string[];
  /** Plain information lines from the extension; shown without warning style. */
  notes: string[];
  blockers: string[];
  runtimeVersion: string;
  runtimeCompatible: boolean | null;
  freeBytes: number | null;
}

export type TransferErrorKind =
  | "duplicate"
  | "unsupported"
  | "rate-limited"
  | "forbidden"
  | "not-found"
  | "timeout"
  | "invalid"
  | "unreachable"
  | "server";

export class TransferApiError extends ApiError {
  constructor(
    message: string,
    status: number,
    readonly kind: TransferErrorKind,
    /** Milliseconds the hub asked the client to wait (429). */
    readonly retryAfterMs?: number,
    readonly code?: string,
    /** The operation a failed commit left behind, when the hub names one. */
    readonly operationId?: string,
  ) {
    super(message, status);
  }
}

export function transferErrorKind(status: number): TransferErrorKind {
  switch (status) {
    case 0:
      return "unreachable";
    case 400:
      return "invalid";
    case 403:
      return "forbidden";
    case 404:
      return "not-found";
    case 409:
      return "duplicate";
    case 429:
      return "rate-limited";
    case 501:
      return "unsupported";
    case 504:
      return "timeout";
    default:
      return "server";
  }
}

/** Seconds or an HTTP date, as `Retry-After` allows; undefined when absent or invalid. */
export function retryAfterMs(
  header: string | null,
  now = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** The text shown for a failed request; the hub's own message when it sent one. */
export function transferErrorMessage(
  kind: TransferErrorKind,
  hubMessage: string | undefined,
  retryMs?: number,
): string {
  switch (kind) {
    case "rate-limited": {
      const wait =
        retryMs === undefined
          ? ""
          : ` Try again in ${Math.ceil(retryMs / 1000)}s.`;
      return `Too many requests.${wait}`;
    }
    case "unsupported":
      return hubMessage || "This session needs an update. Restart it.";
    case "duplicate":
      return hubMessage || "A transfer is already running for this session.";
    case "forbidden":
      return hubMessage || "You need control access to send this session.";
    case "timeout":
      return hubMessage || "The session did not answer in time. Try again.";
    case "unreachable":
      return "Hub unreachable";
    case "not-found":
      return hubMessage || "Not found. The session may have disconnected.";
    default:
      return hubMessage || "Request failed";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

const FILE_KINDS: readonly string[] = ["journal", "artifacts", "images"];

/**
 * The plan dialog's view of a `transfer.plan` answer. Throws a
 * `TransferApiError` of kind `invalid` when the answer lacks a plan id or
 * digest, since a commit cannot be bound to such a plan.
 */
export function parsePlanResult(raw: unknown): TransferPlanView {
  const result = isObject(raw) ? raw : {};
  const pre = isObject(result.preflight) ? result.preflight : {};
  const planId = str(result.planId);
  const digest = str(result.digest);
  if (!planId || !digest)
    throw new TransferApiError(
      "The host sent an incomplete plan.",
      502,
      "invalid",
    );
  const landing = isObject(pre.landing) ? pre.landing : {};
  const files = objects(pre.files)
    .filter((file) => FILE_KINDS.includes(str(file.kind)))
    .map(
      (file): PlanFile => ({
        kind: file.kind as PlanFile["kind"],
        name: str(file.name),
        bytes: num(file.bytes) ?? 0,
        count: num(file.count) ?? 0,
      }),
    );
  const missingBlobs = strings(pre.missingBlobs);
  const externalReferences = strings(pre.externalReferences);
  const skippedSymlinks = strings(pre.skippedSymlinks);
  // The full project path on the destination; the extension may report it
  // beside the preflight or inside it.
  const destinationPath =
    str(result.destinationPath) ||
    str(pre.destinationPath) ||
    str(pre.destinationProject);
  return {
    planId,
    digest,
    destinationPath,
    destinationHome: str(result.destinationHome) || str(pre.destinationHome),
    sourceProject: str(pre.sourceProject),
    destinationProject: str(pre.destinationProject) || destinationPath,
    sessionId: str(pre.sessionId),
    title: str(pre.title),
    launcherName: str(pre.launcherName),
    children: num(pre.children),
    archiveBytes: num(pre.archiveBytes),
    archiveEstimated: pre.archiveEstimated === true,
    live: pre.live === true,
    projectExists:
      typeof pre.projectExists === "boolean" ? pre.projectExists : null,
    files,
    landing: {
      journal: str(landing.journal),
      artifacts: str(landing.artifacts),
      blobs: str(landing.blobs),
    },
    existing: strings(pre.existing),
    missingBlobs,
    externalReferences,
    skippedSymlinks,
    acceptIncompleteRequired:
      typeof pre.acceptIncompleteRequired === "boolean"
        ? pre.acceptIncompleteRequired
        : missingBlobs.length > 0,
    warnings: strings(pre.warnings),
    notes: strings(pre.notes),
    blockers: strings(pre.blockers),
    runtimeVersion: str(pre.runtimeVersion),
    runtimeCompatible:
      typeof pre.runtimeCompatible === "boolean" ? pre.runtimeCompatible : null,
    freeBytes: num(pre.freeBytes),
  };
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface TransferApi {
  destinations(host: string, instance: string): Promise<TransferDestination[]>;
  plan(
    host: string,
    instance: string,
    request: PlanRequest,
  ): Promise<TransferPlanView>;
  commit(
    host: string,
    instance: string,
    request: CommitRequest,
  ): Promise<{ operationId: string }>;
  list(): Promise<TransferView[]>;
  get(id: string): Promise<TransferView>;
  cancel(id: string): Promise<TransferView>;
  recover(id: string, action: TransferRecoverAction): Promise<TransferView>;
  /** Closes an operation whose worker is gone; 409 when it is not. */
  abandon(id: string): Promise<TransferView>;
}

const JSON_HEADERS = { "content-type": "application/json" };

/**
 * REST helpers for the transfer routes. `fetchImpl` defaults to the global
 * `fetch`, looked up per call so a test can replace it.
 */
export function createTransferApi(
  fetchImpl: FetchLike = (input, init) => globalThis.fetch(input, init),
): TransferApi {
  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(url, { cache: "no-store", ...init });
    } catch {
      throw new TransferApiError(
        transferErrorMessage("unreachable", undefined),
        0,
        "unreachable",
      );
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const kind = transferErrorKind(response.status);
      const wait = retryAfterMs(response.headers.get("retry-after"));
      const hubMessage =
        isObject(body) && typeof body.error === "string"
          ? body.error
          : undefined;
      throw new TransferApiError(
        transferErrorMessage(kind, hubMessage, wait),
        response.status,
        kind,
        wait,
        isObject(body) && typeof body.code === "string" ? body.code : undefined,
        isObject(body) && typeof body.operationId === "string"
          ? body.operationId
          : undefined,
      );
    }
    return body as T;
  }
  const post = (url: string, body?: unknown): Promise<unknown> =>
    call(url, {
      method: "POST",
      ...(body === undefined
        ? {}
        : { headers: JSON_HEADERS, body: JSON.stringify(body) }),
    });
  const scoped = (host: string, instance: string, route: string): string =>
    `${sessionApiBase(host, instance)}/transfer/${route}`;
  const operation = (id: string): string =>
    `/api/transfers/${encodeURIComponent(id)}`;

  return {
    async destinations(host, instance) {
      const raw = await post(scoped(host, instance, "destinations"), {});
      // The hub answers with the list itself; a wrapping object is accepted too.
      const list = Array.isArray(raw)
        ? raw
        : isObject(raw)
          ? raw.destinations
          : [];
      return objects(list)
        .filter((item) => typeof item.hostId === "string" && item.hostId !== "")
        .map(
          (item): TransferDestination => ({
            hostId: str(item.hostId),
            label: str(item.label) || str(item.hostId),
            available: item.available === true,
            ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
            ...(typeof item.home === "string" ? { home: item.home } : {}),
          }),
        );
    },
    async plan(host, instance, request) {
      return parsePlanResult(
        await post(scoped(host, instance, "plan"), {
          destination: request.destination,
          ...(request.destinationPath === undefined
            ? {}
            : { destinationPath: request.destinationPath }),
        }),
      );
    },
    async commit(host, instance, request) {
      const raw = await post(scoped(host, instance, "commit"), {
        destination: request.destination,
        planId: request.planId,
        planDigest: request.planDigest,
        acceptIncomplete: request.acceptIncomplete,
        ...(request.destinationPath === undefined
          ? {}
          : { destinationPath: request.destinationPath }),
      });
      const operationId = isObject(raw) ? str(raw.operationId) : "";
      if (!operationId)
        throw new TransferApiError(
          "The hub did not return an operation id",
          502,
          "invalid",
        );
      return { operationId };
    },
    list: () => call<TransferView[]>("/api/transfers"),
    get: (id) => call<TransferView>(operation(id)),
    cancel: (id) => post(`${operation(id)}/cancel`) as Promise<TransferView>,
    recover: (id, action) =>
      post(`${operation(id)}/recover`, { action }) as Promise<TransferView>,
    abandon: (id) => post(`${operation(id)}/abandon`) as Promise<TransferView>,
  };
}
