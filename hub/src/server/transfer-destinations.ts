// The send-to-host destination list. The hub offers its live hosts (a
// hostId with at least one connected agent), except the source host. A host
// can receive a transfer when one of its connected sessions advertises
// `transfer.dest.v1`; the list asks that session for `transfer.dest.info`
// (home directory, whether the helper is installed) and caches the answer
// for a short time, failures
// included, so the dropdown does not query every host on each open.
//
// Everything the list shows that came from a host is either validated data
// (`home`, only for a usable host) or a fixed reason string; a host's own
// error text never reaches the dashboard.

import type { AgentRegistry } from "./agent-registry";
import {
  TRANSFER_DEST_FEATURE,
  type TransferDestInfo,
  type TransferDestination,
} from "./types";

export const DEST_INFO_TIMEOUT_MS = 10_000;
export const DEST_CACHE_MS = 30_000;
const MAX_HOME = 4096;
const NO_FEATURE_REASON = "restart ompc there";
const NO_HELPER_REASON = "omp-connected not installed";
const NO_ANSWER_REASON = "no answer";

/**
 * The live agent on `hostId` that serves destination calls: the one
 * advertising `transfer.dest.v1` that has been connected longest (the one
 * `callOnHost` would pick), or undefined.
 */
export function destAgentOf(
  registry: AgentRegistry,
  hostId: string,
): string | undefined {
  let chosen: { id: string; connectedAt: string } | undefined;
  for (const agent of registry.listAgents()) {
    if (
      agent.hostId !== hostId ||
      !agent.features.includes(TRANSFER_DEST_FEATURE)
    )
      continue;
    if (!chosen || agent.connectedAt < chosen.connectedAt) chosen = agent;
  }
  return chosen?.id;
}

/** True when a live agent on `hostId` advertises `transfer.dest.v1`. */
export function hostAdvertisesDest(
  registry: AgentRegistry,
  hostId: string,
): boolean {
  return destAgentOf(registry, hostId) !== undefined;
}

type InfoResult = { info: TransferDestInfo } | { reason: string };

/** The validated reply of `transfer.dest.info`, or undefined. `hostId` must
 *  be the host that was queried. */
function parseInfo(
  value: unknown,
  queried: string,
): TransferDestInfo | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { home, hostId, hasHelper } = value as Record<string, unknown>;
  if (
    typeof home !== "string" ||
    home === "" ||
    home.length > MAX_HOME ||
    typeof hostId !== "string" ||
    typeof hasHelper !== "boolean"
  )
    return undefined;
  if (hostId !== queried) return undefined;
  return { home, hostId, hasHelper };
}

export interface DestinationDirectoryOptions {
  infoTimeoutMs?: number;
  cacheMs?: number;
  now?: () => number;
}

export class DestinationDirectory {
  private readonly infoTimeoutMs: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private cache = new Map<
    string,
    { at: number; result: Promise<InfoResult> }
  >();

  constructor(
    private readonly registry: AgentRegistry,
    options: DestinationDirectoryOptions = {},
  ) {
    this.infoTimeoutMs = options.infoTimeoutMs ?? DEST_INFO_TIMEOUT_MS;
    this.cacheMs = options.cacheMs ?? DEST_CACHE_MS;
    this.now = options.now ?? Date.now;
  }

  /** Every live host but `sourceHost`, usable ones and unusable ones with a reason. */
  list(sourceHost: string): Promise<TransferDestination[]> {
    const live = this.registry.listHostIds();
    for (const hostId of this.cache.keys())
      if (!live.includes(hostId)) this.cache.delete(hostId);
    return Promise.all(
      live
        .filter((hostId) => hostId !== sourceHost)
        .map((hostId) => this.describe(hostId)),
    );
  }

  private async describe(hostId: string): Promise<TransferDestination> {
    const base = { hostId, label: hostId };
    if (!hostAdvertisesDest(this.registry, hostId))
      return { ...base, available: false, reason: NO_FEATURE_REASON };
    const result = await this.info(hostId);
    if ("reason" in result)
      return { ...base, available: false, reason: result.reason };
    const { info } = result;
    if (!info.hasHelper)
      return { ...base, available: false, reason: NO_HELPER_REASON };
    return { ...base, available: true, home: info.home };
  }

  private info(hostId: string): Promise<InfoResult> {
    const hit = this.cache.get(hostId);
    const now = this.now();
    if (hit && now - hit.at < this.cacheMs) return hit.result;
    const result = this.query(hostId);
    this.cache.set(hostId, { at: now, result });
    return result;
  }

  private async query(hostId: string): Promise<InfoResult> {
    try {
      const reply = await this.registry.callOnHost(
        hostId,
        "transfer.dest.info",
        {},
        this.infoTimeoutMs,
        TRANSFER_DEST_FEATURE,
      );
      const info = parseInfo(reply, hostId);
      return info ? { info } : { reason: NO_ANSWER_REASON };
    } catch {
      return { reason: NO_ANSWER_REASON };
    }
  }
}
