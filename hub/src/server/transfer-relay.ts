// Send-to-host relay support. The source worker talks only to the hub; the
// hub relays helper requests and file chunks to an agent on the destination
// host. This module holds the pieces the relay routes share: request
// checks, the per-operation put accounting, and the short-lived credential
// the hub issues for one plan request.

import { randomUUID } from "node:crypto";
import { matchesVerifier, newSecret, verifierOf } from "./transfer-store";
import { TRANSFER_PLAN_TOKEN_TTL_MS } from "./types";

/** `ompc-transfer-helper` operations a worker may relay with an operation token. */
export const HELPER_OPS: readonly string[] = [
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
];
/** The only operations a plan credential relays. */
export const PLAN_HELPER_OPS: readonly string[] = ["hello", "inspect"];
/** Prefix that tells a plan credential id from an operation id (a UUID). */
export const PLAN_ID_PREFIX = "plan-";
/** Byte cap of one relayed helper request (its JSON), the destination's own limit. */
export const MAX_HELPER_REQUEST = 1024 * 1024;
/** Files one operation may stage. */
export const MAX_STAGED_FILES = 100_000;
/** Helper calls in flight to one destination host. */
export const HELPER_CALLS_PER_HOST = 4;
const MAX_STAGE_PATH = 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects them
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** A stage path that is relative, without `..` segments or control characters. */
export function isStagePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value.length <= MAX_STAGE_PATH &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !CONTROL_CHARS.test(value) &&
    value.split("/").every((part) => part !== ".." && part !== "")
  );
}

/**
 * The request body as bytes, or undefined once it exceeds `max`. The stream
 * is cancelled at the first byte over the limit.
 */
export async function readLimited(
  request: Request,
  max: number,
): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > max)
    return undefined;
  const reader = request.body?.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  if (reader)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        reader.cancel().catch(() => {});
        return undefined;
      }
      parts.push(value);
    }
  return Buffer.concat(parts);
}

/** The JSON of a request body, `{ value: undefined }` for an empty one, or
 *  undefined when it is not valid JSON. */
export function parseJsonBytes(
  bytes: Uint8Array,
): { value: unknown } | undefined {
  if (bytes.length === 0) return { value: undefined };
  try {
    return { value: JSON.parse(Buffer.from(bytes).toString("utf8")) };
  } catch {
    return undefined;
  }
}

/**
 * Per-operation put state: at most one chunk in flight, the bytes staged so
 * far, and the files staged. Staged bytes are counted per file as the
 * furthest offset written, so a file sent again from offset 0 does not
 * count twice.
 */
export class PutLedger {
  private inflight = new Set<string>();
  private files = new Map<string, Map<string, number>>();
  private totals = new Map<string, number>();

  constructor(private readonly maxFiles: number = MAX_STAGED_FILES) {}

  /** Claims the operation's put slot; the release function is idempotent. */
  begin(operationId: string): (() => void) | undefined {
    if (this.inflight.has(operationId)) return undefined;
    this.inflight.add(operationId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inflight.delete(operationId);
    };
  }

  /** The operation's staged total if a chunk ending at `end` were written. */
  projected(operationId: string, stagePath: string, end: number): number {
    const known = this.files.get(operationId)?.get(stagePath) ?? 0;
    return (this.totals.get(operationId) ?? 0) + Math.max(0, end - known);
  }

  /** True when staging `stagePath` would exceed the file-count cap. */
  exceedsFileCap(operationId: string, stagePath: string): boolean {
    const files = this.files.get(operationId);
    return !!files && !files.has(stagePath) && files.size >= this.maxFiles;
  }

  record(operationId: string, stagePath: string, end: number): void {
    const total = this.projected(operationId, stagePath, end);
    const files = this.files.get(operationId) ?? new Map<string, number>();
    files.set(stagePath, Math.max(end, files.get(stagePath) ?? 0));
    this.files.set(operationId, files);
    this.totals.set(operationId, total);
  }

  forget(operationId: string): void {
    this.files.delete(operationId);
    this.totals.delete(operationId);
  }
}

export type SlotDenied = "operation" | "host";

/** Helper calls in flight: one per operation (or plan credential), and a
 *  small number per destination host. */
export class HelperSlots {
  private keys = new Set<string>();
  private hosts = new Map<string, number>();

  constructor(private readonly perHost: number = HELPER_CALLS_PER_HOST) {}

  /** Claims a slot, or says which limit denied it. The release function is idempotent. */
  begin(key: string, host: string): (() => void) | SlotDenied {
    if (this.keys.has(key)) return "operation";
    const active = this.hosts.get(host) ?? 0;
    if (active >= this.perHost) return "host";
    this.keys.add(key);
    this.hosts.set(host, active + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.keys.delete(key);
      const left = (this.hosts.get(host) ?? 1) - 1;
      if (left <= 0) this.hosts.delete(host);
      else this.hosts.set(host, left);
    };
  }
}

export interface PlanCredentialInput {
  host: string;
  instance: string;
  destination: string;
  /** The destination agent the credential relays to. */
  agent: string;
}

export interface PlanGrant {
  id: string;
  token: string;
  expiresAt: number;
}

export type PlanCheck =
  | { destination: string; agent: string; host: string; instance: string }
  | "invalid"
  | "expired";

interface PlanEntry extends PlanCredentialInput {
  verifier: string;
  expiresAt: number;
}

/** Short-lived relay credentials for plan requests; memory only. */
export class PlanCredentials {
  private entries = new Map<string, PlanEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(input: PlanCredentialInput): PlanGrant {
    this.prune();
    const id = `${PLAN_ID_PREFIX}${randomUUID()}`;
    const token = newSecret();
    const expiresAt = this.now() + TRANSFER_PLAN_TOKEN_TTL_MS;
    this.entries.set(id, { ...input, verifier: verifierOf(token), expiresAt });
    return { id, token, expiresAt };
  }

  /** The binding of a plan credential; expiry is only reported for a correct token. */
  check(id: string, token: string): PlanCheck {
    const entry = this.entries.get(id);
    if (!entry || !matchesVerifier(token, entry.verifier)) return "invalid";
    if (this.now() >= entry.expiresAt) return "expired";
    const { destination, agent, host, instance } = entry;
    return { destination, agent, host, instance };
  }

  private prune(): void {
    const now = this.now();
    for (const [id, entry] of this.entries)
      if (now >= entry.expiresAt) this.entries.delete(id);
  }
}
