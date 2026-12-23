// `session.*` and `files.*` requests pushed by omp-hub, answered on behalf of
// the session that owns this process's hub connection.

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type AgentRolesInfo, loadAgentRoles } from "./agent-roles.js";
import {
	type AuthAccount,
	type AuthLoginStatus,
	type AuthPlatform,
	type AuthProvider,
	type LoginManager,
	loadAuthPlatform,
	type McpAuthServer,
} from "./auth-login.js";
import type { FileService } from "./files-rpc.js";
import { RpcCode, RpcError, paramsRecord } from "./protocol.js";
import { type PromptScheduler, ScheduleError, type ScheduledPrompt } from "./scheduled-prompts.js";
import { type TodoPhase, latestTodoPhases } from "./todo-rpc.js";
import type { DestService } from "./transfer/dest-service.js";
import type { TransferHandlers } from "./transfer/rpc.js";

/** Feature flag advertised in `agent.register` for this request set. */
export const SESSION_FEATURE = "session.v1";
/** Advertised alongside SESSION_FEATURE when the session.schedule_prompt,
 *  session.scheduled and session.cancel_scheduled methods are served. */
export const SCHEDULE_FEATURE = "session.schedule.v1";
/** Advertised only by extensions that can gracefully exit their owner session. */
export const EXIT_FEATURE = "session.exit.v1";
/** Advertised only when the running OMP API serves model-role assignment. */
export const MODEL_ROLES_FEATURE = "session.model_roles.v1";
/** Advertised alongside MODEL_ROLES_FEATURE when agent definitions can be mapped to roles. */
export const AGENT_ROLES_FEATURE = "session.agent_roles.v1";
/** Advertised by sessions that expose provider quota reports to control guests. */
export const USAGE_FEATURE = "session.usage.v1";
/** Advertised by sessions that can re-fetch provider model catalogues. */
export const MODEL_REFRESH_FEATURE = "session.refresh_models.v1";
const MODEL_REFRESH_INTERVAL_MS = 60_000;
/** Advertised by sessions that serve `session.todos`, readable with either access level. */
export const TODOS_FEATURE = "session.todos.v1";
/** Advertised by sessions that can fork their current transcript into a new ompc session. */
export const SESSION_FORK_FEATURE = "session.fork.v1";
/** Advertised by sessions that can log providers in and out for the dashboard. */
export const AUTH_FEATURE = "session.auth.v1";
/** `session.auth_login_start` ids with this prefix name an MCP server instead of a model provider. */
const MCP_LOGIN_PREFIX = "mcp:";
/** Advertised by sessions that support uploads to the host temp directory. */
export const FILES_TEMP_UPLOAD_FEATURE = "files.temp_upload.v1";
/** Advertised by sessions whose `files.*` methods accept paths outside the session root. */
export const FILES_HOST_PATHS_FEATURE = "files.host_paths.v1";
/** Advertised when the send worker is installed. */
export const TRANSFER_FEATURE = "session.transfer.v1";
/** Advertised by sessions of a host that can receive transfers; they serve
 *  transfer.helper, transfer.put and transfer.dest.info. */
export const TRANSFER_DEST_FEATURE = "transfer.dest.v1";

/** The transfer features to advertise: sending needs `send`, receiving needs `receive`. */
export function transferFeatures(available: { send: boolean; receive: boolean }): string[] {
	return [...(available.send ? [TRANSFER_FEATURE] : []), ...(available.receive ? [TRANSFER_DEST_FEATURE] : [])];
}

/** Host-level methods answered on behalf of the host, not the session. The hub only
 *  forwards them for an operation it authorised, and the host's fixed transfer limits
 *  bound what they do, so the session's share level does not gate them. */
const DEST_METHODS: readonly string[] = ["transfer.helper", "transfer.put", "transfer.dest.info"];
/** Longest accepted answer to a login prompt, in UTF-16 code units. */
export const MAX_LOGIN_INPUT = 100_000;

export type CollabAccess = "view" | "control";

/** How long a resolved access level answers the gate without a new lookup. */
export const ACCESS_TTL_MS = 5_000;
/** How long the last successful answer survives failed lookups before the
 *  gate falls back to "view". */
export const ACCESS_STALE_MS = 30_000;

/** This session's Collab access, as the request gate reads it. */
export interface AccessSource {
	/** The cached level, looked up again once it is older than the TTL. */
	current(): Promise<CollabAccess>;
	/** A fresh lookup, joining one already in flight. */
	refresh(): Promise<CollabAccess>;
}

export interface AccessCacheOptions {
	ttlMs?: number;
	staleMs?: number;
	now?: () => number;
}

/**
 * Caches `lookup`, which resolves this session's access level or undefined
 * when it could not be determined (a registry error, or its own host entry
 * missing from a listing because the query timed out). A failed lookup keeps
 * the last successful answer for up to `staleMs`; with no such answer the
 * level is "view". Failed lookups are cached for the TTL like successful
 * ones, and concurrent callers share one lookup.
 */
export function createAccessCache(
	lookup: () => Promise<CollabAccess | undefined>,
	options: AccessCacheOptions = {},
): AccessSource {
	const ttlMs = options.ttlMs ?? ACCESS_TTL_MS;
	const staleMs = options.staleMs ?? ACCESS_STALE_MS;
	const now = options.now ?? Date.now;
	let known: { access: CollabAccess; at: number } | undefined;
	let checkedAt: number | undefined;
	let inflight: Promise<CollabAccess> | undefined;

	function resolved(): CollabAccess {
		return known !== undefined && now() - known.at <= staleMs ? known.access : "view";
	}

	function refresh(): Promise<CollabAccess> {
		inflight ??= (async () => {
			try {
				const access = await lookup().catch(() => undefined);
				checkedAt = now();
				if (access !== undefined) known = { access, at: checkedAt };
				return resolved();
			} finally {
				inflight = undefined;
			}
		})();
		return inflight;
	}

	return {
		current() {
			if (inflight) return inflight;
			if (checkedAt !== undefined && now() - checkedAt < ttlMs) return Promise.resolve(resolved());
			return refresh();
		},
		refresh,
	};
}

type Model = NonNullable<ExtensionContext["model"]>;

export interface ModelSummary {
	provider: string;
	id: string;
	name: string;
}

export interface SessionInfo {
	cwd: string;
	pid: number;
	sessionName: string | null;
	access: CollabAccess;
	idle: boolean;
	/** A compaction is running; abort cancels it. */
	compacting: boolean;
	model: ModelSummary | null;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	contextUsage: { tokens: number | null; contextWindow: number | null; percent: number | null } | null;
	cacheUsage?: { hitTokens: number; missTokens: number } | null;
	models: ModelSummary[];
}
export interface SessionUsage {
	generatedAt: number;
	reports: Array<{
		provider: string;
		fetchedAt: number | null;
		limits: Array<{
			label: string;
			unit: string;
			used: number | null;
			limit: number | null;
			remaining: number | null;
			usedFraction: number | null;
			status: string | null;
			window: { label: string; resetsAt: number | null; resetLabel: string | null } | null;
		}>;
	}>;
}

export interface SessionRpcDeps {
	pi: Pick<ExtensionAPI, "getThinkingLevel" | "setThinkingLevel" | "setModel" | "getSessionName" | "logger">;
	/** The owner session's current context; undefined before it starts. */
	context: () => ExtensionContext | undefined;
	/** The access level of this session's own Collab host entry. */
	access: AccessSource;
	files: FileService;
	/** The owner session's queue of prompts to send later. */
	scheduler: PromptScheduler;
	/** The owner session's provider login in flight, plus recently finished ones. */
	logins: LoginManager;
	/** OMP's provider registry and logout helpers; loaded on first use when absent. */
	authPlatform?: () => Promise<AuthPlatform>;
	forkCurrentSession: (params: { cwd: string; name: string; sessionFile: string }) => Promise<unknown>;
	/** Whether an automatic compaction is running. */
	compacting?: () => boolean;
	/** `transfer.*` handlers; the methods are unknown while absent. */
	transfer?: TransferHandlers;
	/** `transfer.helper`, `transfer.put` and `transfer.dest.info`; unknown while absent. */
	dest?: DestService;
}

interface ModelRoleConfiguration {
	storage: "global" | "project";
	roles: Array<{
		id: string;
		name: string;
		selector: string | null;
		provenance: string | null;
		globalSelector: string | null;
		projectSelector: string | null;
		resolvedModel: ModelSummary | null;
		models: Array<{ provider: string; id: string; name: string; thinkingLevels: string[] }>;
	}>;
}

interface ModelRoleApi {
	roles(): ModelRoleConfiguration | Promise<ModelRoleConfiguration>;
	setRole(role: string, selector: string | null, scope?: "global" | "project"): ModelRoleConfiguration | Promise<ModelRoleConfiguration>;
}

function roleApi(ctx: ExtensionContext | undefined): ModelRoleApi | undefined {
	const models = ctx?.models as (ExtensionContext["models"] & Partial<ModelRoleApi>) | undefined;
	if (typeof models?.roles !== "function" || typeof models.setRole !== "function") return undefined;
	return models as ModelRoleApi;
}

export function supportsModelRoles(ctx: ExtensionContext | undefined): boolean {
	return roleApi(ctx) !== undefined;
}
function modelRoleErrorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return undefined;
	return typeof error.code === "string" ? error.code : undefined;
}
/** Handles one pushed request; throws RpcError for contract failures. */
export type SessionRequestHandler = (method: string, params: unknown) => Promise<unknown>;

/**
 * Thinking levels the model accepts, as omp's own selectors offer them:
 * "off" plus the efforts baked into the model's catalog entry
 * (`model.thinking.efforts`, the field omp's `getSupportedEfforts` reads).
 * Empty when the model has no controllable thinking.
 */
export function thinkingLevelsFor(model: Model | undefined): string[] {
	if (!model?.reasoning) return [];
	const efforts = model.thinking?.efforts ?? [];
	return efforts.length === 0 ? [] : ["off", ...efforts];
}

function summarise(model: Model): ModelSummary {
	return { provider: model.provider, id: model.id, name: model.name ?? model.id };
}

function finiteOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function latestCacheUsage(ctx: ExtensionContext): SessionInfo["cacheUsage"] {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction") return null;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (entry.message.stopReason === "aborted" || entry.message.stopReason === "error") return null;
		const usage = entry.message.usage;
		if (!usage) return null;
		const { input, cacheRead, cacheWrite } = usage;
		if (![input, cacheRead, cacheWrite].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) return null;
		const missTokens = input + cacheWrite;
		return Number.isFinite(missTokens) ? { hitTokens: cacheRead, missTokens } : null;
	}
	return null;
}

export function createSessionRpc(deps: SessionRpcDeps): SessionRequestHandler {
	const { pi, files } = deps;
	/** Set while a compaction this handler started is running. */
	let compacting = false;
	const authPlatform = deps.authPlatform ?? loadAuthPlatform;
	let modelRefreshAfter = 0;

	function loginIdParam(params: unknown): string {
		const { loginId } = paramsRecord(params);
		if (typeof loginId !== "string" || loginId === "") {
			throw new RpcError(RpcCode.Invalid, "loginId must be a non-empty string");
		}
		return loginId;
	}

	function requireContext(): ExtensionContext {
		const ctx = deps.context();
		if (!ctx) throw new Error("the session is not ready");
		return ctx;
	}

	const handlers: Record<string, (params: unknown) => unknown> = {
		async "session.info"(): Promise<SessionInfo> {
			const ctx = requireContext();
			const model = ctx.model;
			const usage = ctx.getContextUsage();
			return {
				cwd: files.root,
				pid: process.pid,
				sessionName: pi.getSessionName() ?? null,
				// The dashboard polls this, so it keeps the gate's cached level current.
				access: await deps.access.refresh(),
				idle: ctx.isIdle(),
				compacting: compacting || deps.compacting?.() === true,
				model: model ? summarise(model) : null,
				thinkingLevel: pi.getThinkingLevel() ?? null,
				thinkingLevels: thinkingLevelsFor(model),
				contextUsage: usage
					? {
							tokens: finiteOrNull(usage.tokens),
							contextWindow: finiteOrNull(usage.contextWindow),
							percent: finiteOrNull(usage.percent),
						}
					: null,
				cacheUsage: latestCacheUsage(ctx),
				models: ctx.models.list().map(summarise),
			};
		},
		async "session.usage"(): Promise<SessionUsage> {
			const ctx = requireContext();
			const reports =
				(await ctx.modelRegistry.authStorage.usage.reports({
					baseUrlResolver: (provider) => ctx.modelRegistry.getProviderBaseUrl(provider),
				})) ?? [];
			return {
				generatedAt: Date.now(),
				// Provider identity metadata and raw payloads can include account details;
				// return only quota values needed by the dashboard.
				reports: reports.map((report) => ({
					provider: report.provider,
					fetchedAt: finiteOrNull(report.fetchedAt),
					limits: report.limits.map((limit) => {
						const amount = limit.amount;
						const fraction =
							amount.usedFraction ??
							(amount.used !== undefined && amount.limit !== undefined && amount.limit > 0
								? amount.used / amount.limit
								: amount.unit === "percent" && amount.used !== undefined
									? amount.used / 100
									: amount.remainingFraction !== undefined
										? Math.max(0, 1 - amount.remainingFraction)
										: null);
						return {
							label: limit.label,
							unit: amount.unit,
							used: finiteOrNull(amount.used),
							limit: finiteOrNull(amount.limit),
							remaining: finiteOrNull(amount.remaining),
							usedFraction: finiteOrNull(fraction),
							status: limit.status ?? null,
							window: limit.window
								? {
										label: limit.window.label,
										resetsAt: finiteOrNull(limit.window.resetsAt),
										resetLabel: limit.window.resetLabel ?? null,
									}
								: null,
						};
					}),
				})),
			};
		},
		async "session.auth_providers"(): Promise<{ providers: AuthProvider[]; mcpServers: McpAuthServer[] }> {
			const ctx = requireContext();
			const platform = await authPlatform();
			const { keys } = ctx.modelRegistry.authStorage;
			// Login aliases share one credential store; list its accounts once.
			const accountsByStore = new Map<string, AuthAccount[]>();
			const providers: AuthProvider[] = [];
			for (const info of platform.providers()) {
				const store = info.storeCredentialsAs ?? info.id;
				let accounts = accountsByStore.get(store);
				if (!accounts) {
					accounts = await platform.listAccounts(ctx, store).catch((error: unknown) => {
						pi.logger.warn("omp-connected: could not list stored accounts for a provider", {
							provider: store,
							err: error instanceof Error ? error.message : String(error),
						});
						return [];
					});
					accountsByStore.set(store, accounts);
				}
				providers.push({
					id: info.id,
					name: info.name,
					available: info.available,
					authenticated: accounts.length > 0 || keys.source(store) !== undefined,
					accounts,
				});
			}
			return { providers, mcpServers: platform.mcpServers(ctx) };
		},
		async "session.auth_login_start"(params): Promise<AuthLoginStatus> {
			const { providerId } = paramsRecord(params);
			if (typeof providerId !== "string" || providerId === "") {
				throw new RpcError(RpcCode.Invalid, "providerId must be a non-empty string");
			}
			const ctx = requireContext();
			const platform = await authPlatform();
			if (providerId.startsWith(MCP_LOGIN_PREFIX)) {
				const name = providerId.slice(MCP_LOGIN_PREFIX.length);
				if (!platform.mcpServers(ctx).some((server) => server.name === name)) {
					throw new RpcError(RpcCode.Invalid, `unknown MCP server '${name}'`);
				}
				return deps.logins.start({
					providerId,
					manualCodeInput: true,
					run: async (callbacks) => {
						await platform.reauthorizeMcp(ctx, name, callbacks);
						return undefined;
					},
				});
			}
			const info = platform.providers().find((provider) => provider.id === providerId);
			if (!info) throw new RpcError(RpcCode.Invalid, `unknown provider '${providerId}'`);
			if (!info.available) throw new RpcError(RpcCode.Invalid, `login for '${providerId}' is not available`);
			const { authStorage } = ctx.modelRegistry;
			return deps.logins.start({
				providerId,
				manualCodeInput: platform.pasteCodeProviders.has(providerId),
				run: (callbacks) => authStorage.oauth.login(providerId, callbacks),
				// A provider-scoped online refresh makes the new credential re-run model discovery.
				afterSuccess: () =>
					ctx.modelRegistry.refreshProvider(platform.credentialProvider(providerId), "online"),
			});
		},
		"session.auth_login_status"(params): AuthLoginStatus {
			return deps.logins.status(loginIdParam(params));
		},
		"session.auth_login_input"(params) {
			const { value } = paramsRecord(params);
			if (typeof value !== "string" || value.length > MAX_LOGIN_INPUT) {
				throw new RpcError(RpcCode.Invalid, `value must be a string of at most ${MAX_LOGIN_INPUT} characters`);
			}
			deps.logins.input(loginIdParam(params), value);
			return { ok: true };
		},
		"session.auth_login_cancel"(params) {
			deps.logins.cancel(loginIdParam(params));
			return { ok: true };
		},
		async "session.auth_logout"(params) {
			const { providerId, credentialId } = paramsRecord(params);
			if (
				typeof providerId !== "string" ||
				providerId === "" ||
				typeof credentialId !== "number" ||
				!Number.isInteger(credentialId)
			) {
				throw new RpcError(RpcCode.Invalid, "providerId must be a non-empty string and credentialId an integer");
			}
			const { removed, remainingSource } = await (await authPlatform()).logout(
				requireContext(),
				providerId,
				credentialId,
			);
			if (!removed) throw new RpcError(RpcCode.NotFound, "that credential is no longer stored");
			return { ok: true, remainingSource: remainingSource ?? null };
		},
		"session.abort"() {
			requireContext().abort();
			return { ok: true };
		},
		"session.exit"() {
			requireContext();
			return { ok: true };
		},
		async "session.fork"(params): Promise<unknown> {
			const { name } = paramsRecord(params);
			if (typeof name !== "string") throw new RpcError(RpcCode.Invalid, "name is required");
			const ctx = requireContext();
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				throw new RpcError(RpcCode.Busy, "the session is working or has queued prompts");
			}
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) throw new RpcError(RpcCode.Invalid, "the current session is not persisted");
			return deps.forkCurrentSession({
				cwd: ctx.sessionManager.getCwd(),
				name,
				sessionFile,
			});
		},

		"session.compact"(params) {
			const { instructions } = paramsRecord(params);
			if (instructions !== undefined && typeof instructions !== "string") {
				throw new RpcError(RpcCode.Invalid, "instructions must be a string");
			}
			const ctx = requireContext();
			if (!ctx.isIdle()) {
				throw new RpcError(RpcCode.Busy, "the session is working; wait for it to finish or abort it first");
			}
			if (compacting) throw new RpcError(RpcCode.Busy, "a compaction is already running");
			compacting = true;
			// Compaction runs for as long as a model turn; reply once it has started.
			void Promise.resolve()
				.then(() => ctx.compact(instructions?.trim() ? instructions : undefined))
				.catch((error: unknown) => {
					pi.logger.warn("omp-connected: compaction requested through omp-hub failed", {
						err: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => {
					compacting = false;
				});
			return { ok: true };
		},
		"session.refresh_models"() {
			const { modelRegistry } = requireContext();
			if (Date.now() >= modelRefreshAfter) {
				modelRefreshAfter = Number.POSITIVE_INFINITY;
				// Discovery can take seconds; later `session.info` polls pick up the result.
				void modelRegistry
					.refresh("online")
					.catch((error: unknown) => {
						pi.logger.warn("omp-connected: model refresh requested through omp-hub failed", {
							err: error instanceof Error ? error.message : String(error),
						});
					})
					.finally(() => {
						modelRefreshAfter = Date.now() + MODEL_REFRESH_INTERVAL_MS;
					});
			}
			return { ok: true };
		},
		async "session.set_model"(params) {
			const { provider, id } = paramsRecord(params);
			if (typeof provider !== "string" || typeof id !== "string") {
				throw new RpcError(RpcCode.Invalid, "provider and id must be strings");
			}
			const model = requireContext()
				.models.list()
				.find((candidate) => candidate.provider === provider && candidate.id === id);
			if (!model) throw new RpcError(RpcCode.NotFound, `no available model ${provider}/${id}`);
			if (!(await pi.setModel(model))) {
				throw new RpcError(RpcCode.Invalid, `no API key is available for ${provider}/${id}`);
			}
			return { ok: true };
		},
		"session.set_thinking"(params) {
			const { level } = paramsRecord(params);
			const levels = thinkingLevelsFor(requireContext().model);
			if (typeof level !== "string" || !levels.includes(level)) {
				throw new RpcError(
					RpcCode.Invalid,
					levels.length === 0
						? "the current model does not support thinking levels"
						: `level must be one of: ${levels.join(", ")}`,
				);
			}
			pi.setThinkingLevel(level as Parameters<typeof pi.setThinkingLevel>[0]);
			return { ok: true };
		},
		"session.schedule_prompt"(params): ScheduledPrompt {
			const { text, delayMs, whenIdle } = paramsRecord(params);
			if (
				typeof text !== "string" ||
				typeof delayMs !== "number" ||
				(whenIdle !== undefined && typeof whenIdle !== "boolean")
			) {
				throw new RpcError(RpcCode.Invalid, "text and delayMs are required; whenIdle must be a boolean");
			}
			requireContext();
			try {
				return deps.scheduler.add(text, delayMs, whenIdle === true);
			} catch (error) {
				if (error instanceof ScheduleError) throw new RpcError(RpcCode.Invalid, error.message);
				throw error;
			}
		},
		"session.scheduled"(): { prompts: ScheduledPrompt[] } {
			return { prompts: deps.scheduler.list() };
		},
		"session.cancel_scheduled"(params) {
			const { id } = paramsRecord(params);
			if (typeof id !== "string") throw new RpcError(RpcCode.Invalid, "id must be a string");
			if (!deps.scheduler.cancel(id)) throw new RpcError(RpcCode.NotFound, "no such scheduled prompt; it may have been sent already");
			return { ok: true };
		},
		async "session.model_roles"(): Promise<ModelRoleConfiguration & { access: CollabAccess }> {
			const api = roleApi(requireContext());
			if (!api) throw new RpcError(RpcCode.MethodNotFound, "this OMP version does not support model roles");
			return { ...(await api.roles()), access: await deps.access.current() };
		},
		"session.todos"(): { phases: TodoPhase[] } {
			return { phases: latestTodoPhases(requireContext().sessionManager.getBranch()) };
		},
		async "session.agent_roles"(): Promise<AgentRolesInfo> {
			return loadAgentRoles(requireContext());
		},
		async "session.set_model_role"(params): Promise<ModelRoleConfiguration & { access: CollabAccess }> {
			const { role, selector, scope } = paramsRecord(params);
			if (
				typeof role !== "string" ||
				role.length === 0 ||
				!(selector === null || typeof selector === "string") ||
				(scope !== undefined && scope !== "global" && scope !== "project")
			) {
				throw new RpcError(RpcCode.Invalid, "role, selector, and optional scope are invalid");
			}
			const api = roleApi(requireContext());
			if (!api) throw new RpcError(RpcCode.MethodNotFound, "this OMP version does not support model roles");
			try {
				return {
					...(await api.setRole(role, selector, scope)),
					access: await deps.access.current(),
				};
			} catch (error) {
				const code = modelRoleErrorCode(error);
				if (code === "unknown_role") {
					throw new RpcError(RpcCode.NotFound, error instanceof Error ? error.message : String(error));
				}
				if (["invalid_selector", "invalid_scope", "ineligible_model", "unsupported_thinking_level"].includes(code ?? "")) {
					throw new RpcError(RpcCode.Invalid, error instanceof Error ? error.message : String(error));
				}
				throw error;
			}
		},
		"files.list": (params) => files.list(params),
		"files.stat": (params) => files.stat(params),
		"files.read": (params) => files.read(params),
		"files.write": (params) => files.write(params),
		"files.write_abort": (params) => files.writeAbort(params),
		"files.mkdir": (params) => files.mkdir(params),
		...(deps.transfer
			? {
					"transfer.plan": (params: unknown) => deps.transfer?.plan(params),
					"transfer.commit": (params: unknown) => deps.transfer?.commit(params),
				}
			: {}),
		...(deps.dest
			? {
					"transfer.helper": (params: unknown) => deps.dest?.helper(params),
					"transfer.put": (params: unknown) => deps.dest?.put(params),
					"transfer.dest.info": (params: unknown) => deps.dest?.info(params),
				}
			: {}),
	};

	return async (method, params) => {
		const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
		if (!handler) throw new RpcError(RpcCode.MethodNotFound, `unknown method '${method}'`);
		if (
			method !== "session.info" &&
			method !== "session.todos" &&
			method !== "session.model_roles" &&
			method !== "session.agent_roles" &&
			!DEST_METHODS.includes(method) &&
			(await deps.access.current()) !== "control"
		) {
			throw new RpcError(RpcCode.Forbidden, "this session is shared view-only");
		}
		return handler(params);
	};
}
