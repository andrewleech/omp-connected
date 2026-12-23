import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Component } from "@oh-my-pi/pi-tui";
import { LoginManager } from "./auth-login.js";
import { getCollabRegistry } from "./collab-registry.js";
import { FileService } from "./files-rpc.js";
import { HOST_FOLDERS_FEATURE, HostFolders } from "./host-folders.js";
import { HOST_SESSIONS_FEATURE, HOST_SESSIONS_RESERVED_LABELS_FEATURE, HostSessions } from "./host-sessions.js";
import { type AgentSummary, HubTransport } from "./hub-transport.js";
import { RpcCode, RpcError } from "./protocol.js";
import { AGENT_MESSAGE_TYPE, type AgentMessage, formatInboundMessage, isReservedIdentity } from "./provenance.js";
import { PromptScheduler, type ScheduledPrompt } from "./scheduled-prompts.js";
import {
	createAccessCache,
	createSessionRpc,
	EXIT_FEATURE,
	FILES_TEMP_UPLOAD_FEATURE,
	FILES_HOST_PATHS_FEATURE,
	AUTH_FEATURE,
	AGENT_ROLES_FEATURE,
	MODEL_ROLES_FEATURE,
	SCHEDULE_FEATURE,
	SESSION_FEATURE,
	SESSION_FORK_FEATURE,
	USAGE_FEATURE,
	MODEL_REFRESH_FEATURE,
	TODOS_FEATURE,
	supportsModelRoles,
	transferFeatures,
	type SessionRequestHandler,
} from "./session-rpc.js";
import { TerminalService, TERMINAL_FEATURE, TERMINAL_SPLIT_FEATURE } from "./terminal.js";
import { type DestService, createDestService, isDestAvailable } from "./transfer/dest-service.js";
import {
	type TransferRpc,
	clearArrivalEnv,
	createTransferRpc,
	isTransferAvailable,
	writeArrivalRecord,
} from "./transfer/rpc.js";

const DISCOVERY_ATTEMPTS = 10;
const DISCOVERY_INTERVAL_MS = 1_000;
const REGISTER_BACKOFF_MIN_MS = 1_000;
const REGISTER_BACKOFF_MAX_MS = 30_000;
const SEND_RETRY_ATTEMPTS = 3;
const SEND_RETRY_BASE_MS = 500;
const SCHEDULED_STATUS_KEY = "omp-connected-scheduled";

/** Mirrors ompc's session-name rule and the hub's label validation. */
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff from 1s to 30s, +/-20% jitter so many sessions
 *  reconnecting to a recovering hub don't all retry in lockstep. */
function jitteredBackoff(attempt: number): number {
	const base = Math.min(REGISTER_BACKOFF_MIN_MS * 2 ** attempt, REGISTER_BACKOFF_MAX_MS);
	return base * (0.8 + Math.random() * 0.4);
}

/** Hub identity is per process: `discoverInstanceId` matches on `process.pid`,
 *  and in-process subagents run this extension's `session_start` too. Were
 *  each extension instance to register, every subagent would claim the
 *  parent's identity, the hub would close the other socket on each claim,
 *  and the two would reconnect into each other forever. So one connection is
 *  shared across every instance in the process, owned by the first session
 *  to start (the top-level one); subagents reuse it. */
interface ProcessHub {
	owner?: ExtensionAPI;
	transport?: HubTransport;
	identity?: AgentSummary;
	instanceId?: string;
	shuttingDown: boolean;
	registering: boolean;
	titled?: boolean;
	/** Set once the destination arrival record has been handled for this process. */
	arrived?: boolean;
}

const PROCESS_HUB = Symbol.for("omp-connected.process-hub");

export function registerOmpConnected(pi: ExtensionAPI): void {
	const scope = globalThis as { [PROCESS_HUB]?: ProcessHub };
	scope[PROCESS_HUB] ??= { shuttingDown: false, registering: false };
	const hub = scope[PROCESS_HUB];
	// ompc exports its tmux session name (`<dir>` or `<dir>.<suffix>`); the hub
	// uses it as this session's display label instead of basename(cwd).
	const ompcSession = LABEL_PATTERN.test(process.env.OMPC_SESSION ?? "") ? process.env.OMPC_SESSION : undefined;

	pi.registerMessageRenderer(AGENT_MESSAGE_TYPE, (message) => {
		const details = message.details as { from?: unknown; type?: unknown } | undefined;
		const from = typeof details?.from === "string" ? details.from : "unknown agent";
		const type = details?.type === "reply" ? "reply" : "message";
		const component: Component = { render: (width) => [`${type} from ${from}`.slice(0, width)] };
		return component;
	});

	// An idle session must start a turn: `deliverAs: "aside"` on an idle session
	// folds the message into context without a turn after any user interrupt
	// (Esc), so the recipient would never see it until prompted. A busy session
	// takes the message at its next step boundary without being interrupted.
	function handleInbound(message: AgentMessage): void {
		const formatted = formatInboundMessage(message);
		if (ownerContext?.isIdle()) pi.sendMessage(formatted, { triggerTurn: true });
		else pi.sendMessage(formatted, { deliverAs: "aside" });
	}

	// Owner-only state: the transport is created by the owner session (see
	// ProcessHub), so hub-pushed session/files requests reach this closure only
	// in the owner and act on the owner's context.
	let ownerContext: ExtensionContext | undefined;
	let files: FileService | undefined;
	let sessionRpc: SessionRequestHandler | undefined;
	let scheduler: PromptScheduler | undefined;
	let terminal: TerminalService | undefined;
	let logins: LoginManager | undefined;
	let transfer: TransferRpc | undefined;
	let dest: DestService | undefined;
	const hostSessions = new HostSessions({
		listHistory: async () => {
			const { SessionManager } = await import("@oh-my-pi/pi-coding-agent");
			return SessionManager.listAll();
		},
		newSessionDir: async (cwd) => {
			const { SessionManager } = await import("@oh-my-pi/pi-coding-agent");
			return SessionManager.getDefaultSessionDir(cwd);
		},
		isSessionOpen: async (id) => {
			const { tryAcquireSessionLease } = await import("@oh-my-pi/pi-coding-agent");
			const lease = tryAcquireSessionLease(id);
			if (!lease) return true;
			lease.release();
			return false;
		},
		acquireLaunchLock: async () => {
			const { tryAcquireSessionLease } = await import("@oh-my-pi/pi-coding-agent");
			const lease = tryAcquireSessionLease("omp-connected-host-launch");
			return lease ? () => lease.release() : undefined;
		},
		listOpen: async () => {
			const registry = await getCollabRegistry();
			if (!registry) throw new RpcError(RpcCode.Internal, "Collab registry not available");
			return registry.listCollabHosts();
		},
		currentSessionId: () => ownerContext?.sessionManager.getSessionId(),
	});
	const hostFolders = new HostFolders(async () => {
		const registry = await getCollabRegistry();
		if (!registry) throw new RpcError(RpcCode.Internal, "Collab registry not available");
		return registry.listCollabHosts();
	});
	function rememberSession(ctx: ExtensionContext): void {
		void hostSessions.remember(ctx.sessionManager.getSessionId(), process.cwd(), ompcSession).catch((error) => {
			pi.logger.warn("omp-connected: could not remember the ompc session name", {
				err: error instanceof Error ? error.message : String(error),
			});
		});
	}
	/** True between the owner's agent_start and agent_end. */
	let busy = false;
	/** True between an auto-compaction's start and end events. */
	let compacting = false;
	/** Tool call ids of `ask` calls still waiting for the user's answer. */
	const asking = new Set<string>();
	const activeSubagents = new Set<string>();
	let unsubscribeSubagentLifecycle: (() => void) | undefined;

	function trackSubagentLifecycle(data: unknown): void {
		if (typeof data !== "object" || data === null) return;
		const payload = data as { id?: unknown; status?: unknown };
		if (typeof payload.id !== "string") return;
		if (payload.status === "started") activeSubagents.add(payload.id);
		else if (
			payload.status === "completed" ||
			payload.status === "failed" ||
			payload.status === "aborted"
		) {
			activeSubagents.delete(payload.id);
		} else return;
		reportActivity();
	}

	/** Tells the hub whether a turn or any child task is running, and whether
	 *  the owner is blocked on a question. The hub keeps the last value and
	 *  registration re-sends it after a reconnect. */
	function reportActivity(): void {
		if (!hub.transport || !hub.identity) return;
		hub.transport.request("agent.activity", { busy: busy || activeSubagents.size > 0, waiting: asking.size > 0, compacting }).catch(() => {});
	}

	function showScheduled(prompts: readonly ScheduledPrompt[]): void {
		const ctx = ownerContext;
		if (!ctx?.hasUI) return;
		const next = prompts[0];
		const nextAt = next?.whenIdle
			? "when idle"
			: next
				? `next at ${new Date(next.fireAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
				: "";
		ctx.ui.setStatus(
			SCHEDULED_STATUS_KEY,
			next ? `${prompts.length} scheduled prompt${prompts.length === 1 ? "" : "s"}, ${nextAt}` : undefined,
		);
	}

	/** Drops the waiting prompts, telling the host user when there were any. */
	function dropScheduled(reason: string): void {
		const dropped = scheduler?.clear() ?? 0;
		if (dropped > 0) {
			ownerContext?.ui.notify(
				`omp-connected: ${dropped} scheduled prompt${dropped === 1 ? " was" : "s were"} dropped because ${reason}`,
				"warning",
			);
		}
	}

	async function handleHubRequest(
		method: string,
		params: unknown,
		afterReply: (callback: () => void) => void,
	): Promise<unknown> {
		if (method === "terminal.open") {
			if (!terminal) throw new RpcError(RpcCode.MethodNotFound, "terminal is unavailable for this session");
			return terminal.open(params);
		}
		if (method === "host.sessions.list") return hostSessions.list();
		if (method === "host.sessions.start") return hostSessions.start(params);
		if (method === "host.folders.list") return hostFolders.list(params);
		if (method === "host.folders.mkdir") return hostFolders.mkdir(params);
		if (!sessionRpc) throw new RpcError(RpcCode.Internal, "the session is not ready");
		const result = await sessionRpc(method, params);
		if (method === "session.exit") {
			const ctx = ownerContext;
			if (ctx) afterReply(() => ctx.shutdown());
		}
		return result;
	}

	/** This session's Collab access, cached for the request gate. The lookup
	 *  yields "control" only when its own host entry publishes control access.
	 *  A listing without that entry reads as "view": it is what a stopped or
	 *  re-publishing share looks like, and the registry cannot tell that apart
	 *  from a query that missed its deadline. Only a failed registry read is
	 *  undefined, which keeps the last known level for a short while. */
	const ownAccess = createAccessCache(async () => {
		try {
			const hosts = (await (await getCollabRegistry())?.listCollabHosts()) ?? [];
			const mine = hosts.find((host) => host.pid === process.pid);
			return mine?.access === "control" ? "control" : "view";
		} catch (error) {
			pi.logger.warn("omp-connected: could not read this session's Collab access", {
				err: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	});

	function ensureTransport(hubUrl: string, token: string): HubTransport {
		hub.transport ??= new HubTransport(hubUrl, token, handleInbound, handleTransportClose, handleHubRequest);
		return hub.transport;
	}

	function handleTransportClose(): void {
		hub.identity = undefined;
		hub.transport = undefined;
		const instanceId = hub.instanceId;
		if (hub.shuttingDown || hub.registering || !instanceId) return;
		const hubUrl = process.env.OMP_HUB_URL;
		const token = process.env.OMP_HUB_HOST_TOKEN;
		if (!hubUrl || !token) return;
		const hostId = `${os.userInfo().username}@${os.hostname()}`;
		// Never reconnect instantly: if something else holds this identity, the
		// hub closes whichever socket registered first, and two instant
		// reconnectors would flood the hub (and every dashboard) with events.
		void sleep(jitteredBackoff(0)).then(() => registerWithBackoff(hostId, instanceId, hubUrl, token));
	}

	async function registerWithBackoff(hostId: string, instanceId: string, hubUrl: string, token: string): Promise<void> {
		if (hub.registering || hub.identity) return;
		hub.registering = true;
		try {
			for (let attempt = 0; !hub.shuttingDown; attempt += 1) {
				try {
					const result = await ensureTransport(hubUrl, token).register({
						hostId,
						instanceId,
						pid: process.pid,
						cwd: process.cwd(),
						label: ompcSession,
						features: [
							SESSION_FEATURE,
							FILES_TEMP_UPLOAD_FEATURE,
							FILES_HOST_PATHS_FEATURE,
							SCHEDULE_FEATURE,
							EXIT_FEATURE,
							SESSION_FORK_FEATURE,
							HOST_SESSIONS_FEATURE,
							HOST_SESSIONS_RESERVED_LABELS_FEATURE,
							HOST_FOLDERS_FEATURE,
							USAGE_FEATURE,
							MODEL_REFRESH_FEATURE,
							TODOS_FEATURE,
							AUTH_FEATURE,
							...transferFeatures({ send: transfer !== undefined, receive: dest !== undefined }),
							...(terminal ? [TERMINAL_FEATURE, TERMINAL_SPLIT_FEATURE] : []),
							...(supportsModelRoles(ownerContext) ? [MODEL_ROLES_FEATURE, AGENT_ROLES_FEATURE] : []),
						],
					});
					hub.identity = result.agent;
					reportActivity();
					return;
				} catch (error) {
					pi.logger.warn("omp-connected: registration attempt failed, retrying", {
						err: error instanceof Error ? error.message : String(error),
					});
					await sleep(jitteredBackoff(attempt));
				}
			}
		} finally {
			hub.registering = false;
		}
	}

	/** OMP does not expose an extension-facing `instanceId` accessor; the
	 *  Collab host publishes its own snapshot to the local registry
	 *  asynchronously after the relay connects, so this session's PID may
	 *  not appear immediately at extension-init time. Poll with a bounded
	 *  timeout rather than assume it is there on the first check. */
	async function discoverInstanceId(): Promise<string | undefined> {
		const registry = await getCollabRegistry();
		if (!registry) {
			pi.logger.warn("omp-connected: could not load omp's Collab CLI module; agent messaging disabled");
			return undefined;
		}
		for (let attempt = 0; attempt < DISCOVERY_ATTEMPTS; attempt += 1) {
			const hosts = await registry.listCollabHosts();
			const mine = hosts.find((h) => h.pid === process.pid);
			if (mine) return mine.instanceId;
			await sleep(DISCOVERY_INTERVAL_MS);
		}
		return undefined;
	}

	/** Sets the OMP session name to the ompc suffix, as `/rename` would. */
	async function applyLauncherTitle(): Promise<void> {
		const title = process.env.OMPC_SESSION_TITLE;
		if (!title || !LABEL_PATTERN.test(title) || pi.getSessionName() === title) return;
		try {
			await pi.setSessionName(title);
		} catch (error) {
			pi.logger.warn("omp-connected: could not set the session name", {
				err: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Tells a transfer worker on this host that the launched session started. Best effort. */
	async function recordArrival(ctx: ExtensionContext): Promise<void> {
		try {
			await writeArrivalRecord({
				sessionId: ctx.sessionManager.getSessionId(),
				cwd: ctx.sessionManager.getCwd(),
				hostId: `${os.userInfo().username}@${os.hostname()}`,
				label: ompcSession,
			});
		} catch (error) {
			pi.logger.warn("omp-connected: could not write the transfer arrival record", {
				err: error instanceof Error ? error.message : String(error),
			});
		} finally {
			clearArrivalEnv();
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		// Only the process's first session (the top-level one) takes the name;
		// in-process subagents also run this handler.
		if (!hub.titled) {
			hub.titled = true;
			await applyLauncherTitle();
		}
		if (!hub.arrived) {
			hub.arrived = true;
			await recordArrival(ctx);
		}
		const hubUrl = process.env.OMP_HUB_URL;
		const token = process.env.OMP_HUB_HOST_TOKEN;
		if (!hubUrl || !token) return; // graceful no-op if not configured
		// A subagent (or any later session in this process) shares the owner's
		// connection; see ProcessHub.
		if (hub.owner && hub.owner !== pi) return;
		hub.owner = pi;
		activeSubagents.clear();
		unsubscribeSubagentLifecycle?.();
		unsubscribeSubagentLifecycle = pi.events.on("task:subagent:lifecycle", trackSubagentLifecycle);
		hub.shuttingDown = false;
		ownerContext = ctx;
		rememberSession(ctx);
		await files?.dispose();
		files = undefined;
		sessionRpc = undefined;
		transfer?.dispose();
		transfer = undefined;
		dest = undefined;
		logins?.clear();
		logins = new LoginManager({
			onAfterSuccessError: (error) => {
				pi.logger.warn("omp-connected: refreshing models after a dashboard login failed", {
					err: error instanceof Error ? error.message : String(error),
				});
			},
		});
		scheduler = new PromptScheduler({
			isIdle: () => !busy,
			send: async (text, afterPrevious) => {
				// It was queued under a control share; a share since made view-only
				// (or stopped) must not still run it.
				if ((await ownAccess.refresh()) !== "control") {
					throw new Error("the session is no longer shared with control access, so it was dropped");
				}
				const current = ownerContext;
				if (!current) throw new Error("the session is not ready");
				// An explicit deliverAs never starts a turn, so only a busy session
				// (or a prompt queued behind one sent a moment ago) takes followUp.
				if (afterPrevious || !current.isIdle()) pi.sendUserMessage(text, { deliverAs: "followUp" });
				else pi.sendUserMessage(text);
			},
			onError: (prompt, error) => {
				const message = error instanceof Error ? error.message : String(error);
				pi.logger.warn("omp-connected: a scheduled prompt could not be sent", { id: prompt.id, err: message });
				ownerContext?.ui.notify(`omp-connected: a scheduled prompt could not be sent: ${message}`, "error");
			},
			onChange: showScheduled,
		});
		terminal?.close();
		terminal = ompcSession ? new TerminalService(ompcSession) : undefined;
		terminal?.prepareDirect();
		try {
			const service = await FileService.open(process.cwd());
			files = service;
			const transferAvailable = isTransferAvailable();
			const destAvailable = isDestAvailable();
			const transferHostId = `${os.userInfo().username}@${os.hostname()}`;
			if (transferAvailable) {
				transfer = createTransferRpc({
					context: () => ownerContext,
					sessionName: () => pi.getSessionName() ?? undefined,
					hostId: transferHostId,
					instanceId: () => hub.instanceId,
					launcherName: ompcSession,
					shutdown: () => ownerContext?.shutdown(),
					extraBlockers: () => [
						...((scheduler?.list().length ?? 0) > 0 ? ["scheduled prompts are waiting"] : []),
						...(asking.size > 0 ? ["the session is waiting for an answer to a question"] : []),
					],
					hubUrl: () => process.env.OMP_HUB_URL,
					logger: pi.logger,
				});
			}
			if (destAvailable) dest = createDestService({ hostId: transferHostId, logger: pi.logger });
			sessionRpc = createSessionRpc({
				pi,
				context: () => ownerContext,
				access: ownAccess,
				files: service,
				scheduler,
				logins,
				forkCurrentSession: (params) => hostSessions.forkCurrent(params),
				compacting: () => compacting,
				transfer,
				dest,
			});
		} catch (error) {
			pi.logger.warn("omp-connected: could not resolve the session directory; session controls disabled", {
				err: error instanceof Error ? error.message : String(error),
			});
		}

		const hostId = `${os.userInfo().username}@${os.hostname()}`;
		if (isReservedIdentity(hostId)) {
			pi.logger.warn(`omp-connected: hostId '${hostId}' is reserved; skipping agent registration`);
			return;
		}

		const instanceId = await discoverInstanceId();
		if (!instanceId) {
			pi.logger.warn("omp-connected: could not discover this session's Collab instanceId; agent messaging disabled");
			return;
		}
		hub.instanceId = instanceId;
		await registerWithBackoff(hostId, instanceId, hubUrl, token);
	});

	pi.on("agent_start", () => {
		if (hub.owner !== pi) return;
		busy = true;
		reportActivity();
	});
	pi.on("agent_end", () => {
		if (hub.owner !== pi) return;
		busy = false;
		asking.clear();
		reportActivity();
		scheduler?.onIdle();
	});
	pi.on("tool_execution_start", (event) => {
		if (hub.owner !== pi || event.toolName !== "ask") return;
		asking.add(event.toolCallId);
		reportActivity();
	});
	pi.on("tool_execution_end", (event) => {
		if (hub.owner !== pi || !asking.delete(event.toolCallId)) return;
		reportActivity();
	});
	pi.on("auto_compaction_start", () => {
		if (hub.owner !== pi) return;
		compacting = true;
		reportActivity();
	});
	pi.on("auto_compaction_end", () => {
		if (hub.owner !== pi) return;
		compacting = false;
		reportActivity();
	});

	// Keep the owner's context current across in-process session changes.
	const trackContext = (_event: unknown, ctx: ExtensionContext) => {
		if (hub.owner === pi) {
			ownerContext = ctx;
			rememberSession(ctx);
		}
	};
	pi.on("session_switch", (event, ctx) => {
		if (hub.owner !== pi) return;
		// A prompt queued for one conversation must not land in another.
		dropScheduled("the session was switched");
		logins?.clear();
		trackContext(event, ctx);
	});
	pi.on("session_branch", trackContext);
	pi.on("session_tree", trackContext);

	pi.on("session_shutdown", async () => {
		if (hub.owner !== pi) return;
		hub.owner = undefined;
		unsubscribeSubagentLifecycle?.();
		unsubscribeSubagentLifecycle = undefined;
		activeSubagents.clear();
		busy = false;
		compacting = false;
		asking.clear();
		hub.shuttingDown = true;
		transfer?.dispose();
		transfer = undefined;
		dest = undefined;
		terminal?.close();
		terminal = undefined;
		hub.transport?.close();
		hub.transport = undefined;
		const pending = files;
		dropScheduled("the session is shutting down");
		logins?.clear();
		logins = undefined;
		scheduler = undefined;
		ownerContext = undefined;
		sessionRpc = undefined;
		files = undefined;
		await pending?.dispose();
	});

	function requireTransport(): HubTransport {
		if (!hub.transport || !hub.identity)
			throw new Error("omp-connected: not registered with the agent messaging hub yet");
		return hub.transport;
	}

	/** `agent.send`/`agent.send_team` carry a client-supplied idempotency
	 *  key specifically so a request can be retried verbatim after a
	 *  dropped connection without risking a duplicate message — retry here,
	 *  at the point that owns the key, rather than leaving it to the model
	 *  to notice a tool error and call again with a fresh (non-deduplicated)
	 *  key. */
	async function requestWithRetry(method: string, params: Record<string, unknown>): Promise<unknown> {
		let lastError: unknown;
		for (let attempt = 0; attempt < SEND_RETRY_ATTEMPTS; attempt += 1) {
			try {
				return await requireTransport().request(method, params);
			} catch (error) {
				lastError = error;
				if (attempt < SEND_RETRY_ATTEMPTS - 1) await sleep(SEND_RETRY_BASE_MS * 2 ** attempt);
			}
		}
		throw lastError;
	}

	const Type = pi.typebox.Type;

	pi.registerTool({
		name: "ompc_identity",
		label: "OMP Connected Identity",
		description:
			"Return this session's current agent-messaging identity, once registered with the hub. displayName is an `ompc(label:host#instance)` address: paste it verbatim to refer to this session; id is the canonical routing ID.",
		parameters: Type.Object({}),
		approval: "read",
		async execute() {
			if (!hub.identity) return { content: [{ type: "text", text: JSON.stringify({ registered: false }) }] };
			return { content: [{ type: "text", text: JSON.stringify({ registered: true, ...hub.identity }) }] };
		},
	});

	pi.registerTool({
		name: "ompc_send_message",
		label: "OMP Connected Send Message",
		description:
			"Send an agent-to-agent message through omp-hub. The session registers automatically at startup; do not use this tool for a user prompt.",
		parameters: Type.Object({
			to: Type.String(),
			content: Type.String(),
			reply_to: Type.Optional(Type.String()),
		}),
		approval: "write",
		async execute(_toolCallId, params) {
			const data = await requestWithRetry("agent.send", {
				to: params.to,
				content: params.content,
				idempotencyKey: crypto.randomUUID(),
				...(params.reply_to ? { replyTo: params.reply_to } : {}),
			});
			return { content: [{ type: "text", text: JSON.stringify(data) }] };
		},
	});

	type HubMethod =
		| "agent.send_team"
		| "agent.join_team"
		| "agent.leave_team"
		| "agent.list_agents"
		| "agent.list_teams"
		| "agent.get_mailbox"
		| "agent.query_events";

	const registerHubTool = (
		name: string,
		label: string,
		method: HubMethod,
		parameters: ReturnType<typeof Type.Object>,
	) => {
		const readOnly =
			method === "agent.list_agents" ||
			method === "agent.list_teams" ||
			method === "agent.get_mailbox" ||
			method === "agent.query_events";
		pi.registerTool({
			name,
			label,
			description: `Call omp-hub ${method}. Agents are addressed as \`ompc(label:host)\` or \`ompc(label:host#instance)\`; pass these verbatim from displayName/from. Use fromId for exact replies when present.`,
			parameters,
			approval: readOnly ? "read" : "write",
			async execute(_toolCallId, params) {
				const fields = { ...(params as Record<string, unknown>) };
				if (method === "agent.send_team") {
					fields.idempotencyKey = crypto.randomUUID();
					if (fields.reply_to !== undefined) {
						fields.replyTo = fields.reply_to;
						fields.reply_to = undefined;
					}
					const data = await requestWithRetry(method, fields);
					return { content: [{ type: "text", text: JSON.stringify(data) }] };
				}
				if (method === "agent.query_events" && fields.filter !== undefined) {
					fields.event = fields.filter;
					fields.filter = undefined;
				}
				const data = await requireTransport().request(method, fields);
				return { content: [{ type: "text", text: JSON.stringify(data) }] };
			},
		});
	};

	registerHubTool(
		"ompc_send_team",
		"OMP Connected Send Team",
		"agent.send_team",
		Type.Object({ team: Type.String(), content: Type.String(), reply_to: Type.Optional(Type.String()) }),
	);
	registerHubTool("ompc_join_team", "OMP Connected Join Team", "agent.join_team", Type.Object({ team: Type.String() }));
	registerHubTool(
		"ompc_leave_team",
		"OMP Connected Leave Team",
		"agent.leave_team",
		Type.Object({ team: Type.String() }),
	);
	registerHubTool("ompc_list_agents", "OMP Connected List Agents", "agent.list_agents", Type.Object({}));
	registerHubTool("ompc_list_teams", "OMP Connected List Teams", "agent.list_teams", Type.Object({}));
	registerHubTool(
		"ompc_mailbox",
		"OMP Connected Mailbox",
		"agent.get_mailbox",
		Type.Object({ agent: Type.Optional(Type.String()) }),
	);
	registerHubTool(
		"ompc_events",
		"OMP Connected Hub Events",
		"agent.query_events",
		Type.Object({
			filter: Type.Optional(Type.String()),
			since: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
			agent: Type.Optional(Type.String()),
		}),
	);
}

export { formatInboundMessage, isReservedIdentity };
export default registerOmpConnected;
