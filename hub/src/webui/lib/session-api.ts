// Client-side wire types and pure helpers for the hub's per-session REST
// routes (`/api/hosts/:hostId/sessions/:instanceId/...`), which the
// dashboard's Session and Files inspector tabs are built on.

export const SESSION_FEATURE = "session.v1";
export const EXIT_FEATURE = "session.exit.v1";
export const SESSION_FORK_FEATURE = "session.fork.v1";
export const NEEDS_UPDATE_NOTE =
  "Controls need the updated omp-connected extension; restart this session to enable them.";
export const VIEW_ONLY_FILES_NOTE = "Files need a control-shared session.";
export const VIEW_ONLY_CONTROLS_NOTE =
  "This session is shared view-only; controls need a control-shared session.";
export const MAX_COMPACT_INSTRUCTIONS = 4000;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
export const MODEL_ROLES_FEATURE = "session.model_roles.v1";
export const USAGE_FEATURE = "session.usage.v1";
export const FILES_TEMP_UPLOAD_FEATURE = "files.temp_upload.v1";
/** Advertised by sessions whose file API accepts paths outside their folder. */
export const FILES_HOST_PATHS_FEATURE = "files.host_paths.v1";

export interface SessionUsageLimit {
  label: string;
  unit: string;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  usedFraction: number | null;
  status: string | null;
  window: {
    label: string;
    resetsAt: number | null;
    resetLabel: string | null;
  } | null;
}

export interface SessionUsage {
  generatedAt: number;
  reports: Array<{
    provider: string;
    fetchedAt: number | null;
    limits: SessionUsageLimit[];
  }>;
}

export interface RoleModel {
  provider: string;
  id: string;
  name: string;
  thinkingLevels: string[];
}

export interface ModelRoleInfo {
  id: string;
  name: string;
  selector: string | null;
  provenance: string | null;
  globalSelector: string | null;
  projectSelector: string | null;
  resolvedModel: ModelRef | null;
  models: RoleModel[];
}

export interface ModelRolesInfo {
  access: "view" | "control";
  storage: "global" | "project";
  roles: ModelRoleInfo[];
}

export interface ModelRef {
  provider: string;
  id: string;
  name: string;
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
}

export interface SessionInfo {
  cwd: string;
  pid: number;
  sessionName: string | null;
  access: "view" | "control";
  idle: boolean;
  compacting?: boolean;
  model: ModelRef | null;
  thinkingLevel: string | null;
  thinkingLevels: string[];
  contextUsage: ContextUsage | null;
  cacheUsage?: { hitTokens: number; missTokens: number } | null;
  models: ModelRef[];
}

export interface FileEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtimeMs: number;
  target?: "file" | "dir";
}

export interface FileListing {
  path: string;
  entries: FileEntry[];
}

/** A failed hub request; `status` is 0 when the hub could not be reached. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function errorMessage(body: unknown, status: number): string {
  if (
    body &&
    typeof body === "object" &&
    typeof (body as { error?: unknown }).error === "string"
  )
    return (body as { error: string }).error;
  return status === 0 ? "Hub unreachable" : `Request failed (${status})`;
}

export async function requestJson<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new ApiError(errorMessage(null, 0), 0);
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new ApiError(errorMessage(body, response.status), response.status);
  return body as T;
}

export function postJson<T>(url: string, body: unknown): Promise<T> {
  return requestJson<T>(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function sessionApiBase(hostId: string, instanceId: string): string {
  return `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(instanceId)}`;
}

export function supportsSessionV1(session: { features?: string[] }): boolean {
  return session.features?.includes(SESSION_FEATURE) ?? false;
}
export function modelRolesApiUrl(hostId: string, instanceId: string): string {
  return `${sessionApiBase(hostId, instanceId)}/model-roles`;
}

export function supportsModelRoles(session: { features?: string[] }): boolean {
  return session.features?.includes(MODEL_ROLES_FEATURE) ?? false;
}

export const AGENT_ROLES_FEATURE = "session.agent_roles.v1";

export interface AgentRoleInfo {
  name: string;
  description: string;
  source: string;
  filePath: string | null;
  disabled: boolean;
  frontmatterModel: string[];
  overrideModel: string | null;
  origin: "override" | "frontmatter" | "session";
  role: string | null;
  patterns: string[];
  resolvedModel: ModelRef | null;
  thinking: string | null;
}

export interface AgentRolesInfo {
  agents: AgentRoleInfo[];
}

export function agentRolesApiUrl(hostId: string, instanceId: string): string {
  return `${sessionApiBase(hostId, instanceId)}/agent-roles`;
}
export function usageApiUrl(hostId: string, instanceId: string): string {
  return `${sessionApiBase(hostId, instanceId)}/usage`;
}

export function supportsSessionUsage(session: {
  features?: string[];
}): boolean {
  return session.features?.includes(USAGE_FEATURE) ?? false;
}

export const MODEL_REFRESH_FEATURE = "session.refresh_models.v1";

export const TODOS_FEATURE = "session.todos.v1";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

export interface SessionTodos {
  phases: TodoPhase[];
}

export function todosApiUrl(hostId: string, instanceId: string): string {
  return `${sessionApiBase(hostId, instanceId)}/todos`;
}

export function supportsTodos(session: { features?: string[] }): boolean {
  return session.features?.includes(TODOS_FEATURE) ?? false;
}

export const AUTH_FEATURE = "session.auth.v1";

export interface AuthAccount {
  credentialId: number;
  label: string;
  detail: string;
  type: "api_key" | "oauth";
  active: boolean;
}

export interface McpAuthServer {
  name: string;
  status: "connected" | "connecting" | "disconnected";
}

export interface AuthProvider {
  id: string;
  name: string;
  available: boolean;
  authenticated: boolean;
  accounts: AuthAccount[];
}

export type AuthLoginState =
  | "starting"
  | "awaiting_auth"
  | "awaiting_input"
  | "done"
  | "failed"
  | "cancelled";

export interface AuthLoginStatus {
  loginId: string;
  providerId: string;
  state: AuthLoginState;
  url?: string;
  launchUrl?: string;
  instructions?: string;
  progress: string[];
  prompt?: { message: string; placeholder?: string; secret: boolean };
  identity?: string;
  error?: string;
}

export function supportsAuth(session: { features?: string[] }): boolean {
  return session.features?.includes(AUTH_FEATURE) ?? false;
}

/** A login that still needs polling until it reaches a final state. */
export function isLoginActive(status: Pick<AuthLoginStatus, "state">): boolean {
  return (
    status.state === "starting" ||
    status.state === "awaiting_auth" ||
    status.state === "awaiting_input"
  );
}

/** Only http(s) links are rendered as anchors; a provider cannot inject other schemes. */
export function isSafeLoginLink(link: string): boolean {
  try {
    const protocol = new URL(link).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

export interface AuthApi {
  /** `mcpServers` is absent from extensions that cannot reauthorize them. */
  list(): Promise<{
    providers: AuthProvider[];
    mcpServers?: McpAuthServer[];
  }>;
  startLogin(providerId: string): Promise<AuthLoginStatus>;
  loginStatus(loginId: string): Promise<AuthLoginStatus>;
  submitInput(loginId: string, value: string): Promise<{ ok: true }>;
  cancelLogin(loginId: string): Promise<{ ok: true }>;
  logout(
    providerId: string,
    credentialId: number,
  ): Promise<{ ok: true; remainingSource: string | null }>;
}

/** REST helpers for the `/auth` routes under one session's API base. */
export function authApi(base: string): AuthApi {
  const noStore = { cache: "no-store" } as const;
  const login = (loginId: string) =>
    `${base}/auth/logins/${encodeURIComponent(loginId)}`;
  return {
    list: () => requestJson(`${base}/auth`, noStore),
    startLogin: (providerId) =>
      requestJson(`${base}/auth/logins`, {
        ...noStore,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId }),
      }),
    loginStatus: (loginId) => requestJson(login(loginId), noStore),
    submitInput: (loginId, value) =>
      requestJson(`${login(loginId)}/input`, {
        ...noStore,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value }),
      }),
    cancelLogin: (loginId) =>
      requestJson(login(loginId), { ...noStore, method: "DELETE" }),
    logout: (providerId, credentialId) =>
      requestJson(
        `${base}/auth/accounts/${encodeURIComponent(providerId)}/${credentialId}`,
        { ...noStore, method: "DELETE" },
      ),
  };
}

export interface RequestTicket {
  readonly seq: number;
  readonly key: string;
}

/**
 * Orders overlapping reads of one view. Every request takes a ticket; a
 * response is applied only if it belongs to the view's current key and no
 * newer ticket's response has been applied yet, so a slow older response can
 * never overwrite a newer one. An older response that arrives first is still
 * applied, which keeps a view fresh even when every request outlives the
 * polling interval.
 */
export class LatestResponseGate {
  #issued = 0;
  #applied = 0;

  begin(key: string): RequestTicket {
    this.#issued += 1;
    return { seq: this.#issued, key };
  }

  accept(ticket: RequestTicket, currentKey: string | null): boolean {
    if (ticket.key !== currentKey || ticket.seq <= this.#applied) return false;
    this.#applied = ticket.seq;
    return true;
  }

  /** Discards every response to a ticket issued before this call. */
  invalidate(): void {
    this.#applied = this.#issued;
  }
}

export interface ModelGroup {
  provider: string;
  models: ModelRef[];
}

/**
 * Models grouped by provider (providers sorted, models in listed order). The
 * current model is included even when it is missing from `models`, so the
 * selector always shows what the session is really using.
 */
export function groupModels(
  models: ModelRef[],
  current: ModelRef | null,
): ModelGroup[] {
  const all =
    current &&
    !models.some(
      (model) => model.provider === current.provider && model.id === current.id,
    )
      ? [current, ...models]
      : models;
  const groups = new Map<string, ModelRef[]>();
  for (const model of all) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, entries]) => ({ provider, models: entries }));
}

/** A `<select>` value naming a model; model ids may themselves contain `/`. */
export function modelValue(model: Pick<ModelRef, "provider" | "id">): string {
  return JSON.stringify([model.provider, model.id]);
}

export function parseModelValue(
  value: string,
): { provider: string; id: string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    )
      return { provider: parsed[0], id: parsed[1] };
  } catch {
    // not a model value
  }
  return null;
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(Math.round(count));
  const [scaled, unit] =
    count < 999_500 ? [count / 1000, "k"] : [count / 1_000_000, "M"];
  const text = scaled < 10 ? scaled.toFixed(1) : String(Math.round(scaled));
  return `${text.replace(/\.0$/, "")}${unit}`;
}

/** Bar fill (0-100, or null when unknown) and a label for context usage. */
export function contextSummary(usage: ContextUsage | null): {
  percent: number | null;
  text: string;
} {
  if (!usage) return { percent: null, text: "Unknown" };
  const { tokens, contextWindow } = usage;
  const raw =
    usage.percent ??
    (tokens !== null && contextWindow ? (tokens / contextWindow) * 100 : null);
  const percent = raw === null ? null : Math.min(100, Math.max(0, raw));
  if (tokens === null && contextWindow === null)
    return {
      percent,
      text: percent === null ? "Unknown" : `${Math.round(percent)}%`,
    };
  const used = tokens === null ? "?" : formatTokens(tokens);
  const window = contextWindow === null ? "?" : formatTokens(contextWindow);
  const suffix = percent === null ? "" : ` (${Math.round(percent)}%)`;
  return { percent, text: `${used} / ${window} tokens${suffix}` };
}
