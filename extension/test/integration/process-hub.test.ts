import type { ServerWebSocket } from "bun";
import { afterEach, expect, mock, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

mock.module("../../src/collab-registry.js", () => ({
	getCollabRegistry: async () => ({
		listCollabHosts: async () => [{ instanceId: "inst-1", pid: process.pid, access: "control" }],
	}),
}));

// Imported after mock.module so index.ts binds the stubbed Collab registry.
const { registerOmpConnected } = await import("../../src/index.js");

type Handler = (event?: unknown, context?: unknown) => unknown;
type Tool = { name: string; execute: (id: string, params: unknown) => Promise<{ content: { text: string }[] }> };

/** The slice of ExtensionAPI the extension touches, recording what it registers. */
const busListeners = new Map<string, Set<(data: unknown) => void>>();
function emitBus(channel: string, data: unknown): void {
	for (const listener of busListeners.get(channel) ?? []) listener(data);
}

function fakeSession() {
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, Tool>();
	const anyType = new Proxy({}, { get: () => () => ({}) });
	const names: { current?: string; calls: string[] } = { calls: [] };
	const sent: { message: unknown; options: unknown }[] = [];
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		events: {
			on: (channel: string, listener: (data: unknown) => void) => {
				const listeners = busListeners.get(channel) ?? new Set();
				listeners.add(listener);
				busListeners.set(channel, listeners);
				return () => listeners.delete(listener);
			},
		},
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		getSessionName: () => names.current,
		setSessionName: async (name: string) => {
			names.current = name;
			names.calls.push(name);
		},
		registerMessageRenderer: () => undefined,
		sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
		logger: { warn: () => undefined },
		typebox: { Type: anyType },
	};
	registerOmpConnected(pi as unknown as ExtensionAPI);
	return {
		names,
		sent,
		emit: async (event: string, context?: unknown, payload?: unknown) => handlers.get(event)?.(payload ?? {}, {
			sessionManager: { getSessionId: () => "test-session" },
			...(context as Record<string, unknown> | undefined),
		}),
		identity: async () => JSON.parse((await tools.get("ompc_identity")!.execute("t", {})).content[0].text),
	};
}

const servers: ReturnType<typeof Bun.serve>[] = [];
const savedEnv = { url: process.env.OMP_HUB_URL, token: process.env.OMP_HUB_HOST_TOKEN };

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
	process.env.OMP_HUB_URL = savedEnv.url;
	process.env.OMP_HUB_HOST_TOKEN = savedEnv.token;
	delete (globalThis as Record<symbol, unknown>)[Symbol.for("omp-connected.process-hub")];
});

test("the ompc session title is applied once by the process's first session only", async () => {
	delete process.env.OMP_HUB_URL;
	process.env.OMPC_SESSION_TITLE = "feature-x";
	try {
		const parent = fakeSession();
		const subagent = fakeSession();
		await parent.emit("session_start");
		await subagent.emit("session_start");
		expect(parent.names.calls).toEqual(["feature-x"]);
		expect(subagent.names.calls).toEqual([]);
	} finally {
		delete process.env.OMPC_SESSION_TITLE;
	}
});

test("a subagent in the same process shares the parent's hub registration instead of claiming it again", async () => {
	const registrations: unknown[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response("not found", { status: 404 });
		},
		websocket: {
			message(socket, message) {
				const request = JSON.parse(String(message)) as { id: string; method: string; params: unknown };
				if (request.method !== "agent.register") return;
				registrations.push(request.params);
				socket.send(
					JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true, agent: { id: "host:inst-1" } } }),
				);
			},
		},
	});
	servers.push(server);
	process.env.OMP_HUB_URL = `http://localhost:${server.port}`;
	process.env.OMP_HUB_HOST_TOKEN = "secret-token";

	const parent = fakeSession();
	const subagent = fakeSession();
	await parent.emit("session_start");
	await subagent.emit("session_start");

	expect(registrations).toHaveLength(1);
	expect(registrations[0]).toMatchObject({
		features: expect.arrayContaining(["host.sessions.v1", "host.sessions.reserved-labels"]),
	});
	expect(await subagent.identity()).toMatchObject({ registered: true, id: "host:inst-1" });

	// The subagent finishing must not tear down the parent's connection.
	await subagent.emit("session_shutdown");
	expect(await parent.identity()).toMatchObject({ registered: true });

	await parent.emit("session_shutdown");
});

test("a successful exit request shuts down the owning session after answering the hub", async () => {
	let socket: ServerWebSocket<unknown> | undefined;
	const reply = Promise.withResolvers<unknown>();
	const shutdown = Promise.withResolvers<void>();
	const server = Bun.serve({
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response("not found", { status: 404 });
		},
		websocket: {
			message(client, message) {
				const frame = JSON.parse(String(message)) as { id: string; method?: string; result?: unknown };
				socket = client;
				if (frame.method === "agent.register") {
					client.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true, agent: { id: "host:inst-1" } } }));
				} else if (frame.id === "exit-1") {
					reply.resolve(frame.result);
				}
			},
		},
	});
	servers.push(server);
	process.env.OMP_HUB_URL = `http://localhost:${server.port}`;
	process.env.OMP_HUB_HOST_TOKEN = "secret-token";
	const session = fakeSession();
	await session.emit("session_start", { shutdown: () => shutdown.resolve(), hasUI: false });
	socket?.send(JSON.stringify({ jsonrpc: "2.0", id: "exit-1", method: "session.exit", params: {} }));
	expect(await reply.promise).toEqual({ ok: true });
	await shutdown.promise;
	await session.emit("session_shutdown");
});

test("the owning session stays busy until its detached subagent finishes", async () => {
	const activity: unknown[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response("not found", { status: 404 });
		},
		websocket: {
			message(socket, message) {
				const request = JSON.parse(String(message)) as { id: string; method: string; params: unknown };
				if (request.method === "agent.activity") activity.push(request.params);
				const result = request.method === "agent.register" ? { ok: true, agent: { id: "host:inst-1" } } : { ok: true };
				socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
			},
		},
	});
	servers.push(server);
	process.env.OMP_HUB_URL = `http://localhost:${server.port}`;
	process.env.OMP_HUB_HOST_TOKEN = "secret-token";
	const settled = () => Bun.sleep(100);

	const parent = fakeSession();
	const subagent = fakeSession();
	await parent.emit("session_start");
	await subagent.emit("session_start");
	await settled();
	expect(activity).toEqual([{ busy: false, waiting: false, compacting: false }]);

	await parent.emit("agent_start");
	emitBus("task:subagent:lifecycle", { id: "child-1", agent: "worker", status: "started", detached: true });
	await parent.emit("agent_end");
	await settled();
	expect(activity).toEqual([
		{ busy: false, waiting: false, compacting: false },
		{ busy: true, waiting: false, compacting: false },
		{ busy: true, waiting: false, compacting: false },
		{ busy: true, waiting: false, compacting: false },
	]);

	emitBus("task:subagent:lifecycle", { id: "child-1", agent: "worker", status: "completed", detached: true });
	await settled();
	expect(activity.at(-1)).toEqual({ busy: false, waiting: false, compacting: false });

	await parent.emit("session_shutdown");
});

test("an ask tool call reports waiting until it ends", async () => {
	const activity: unknown[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request, srv) {
			return srv.upgrade(request) ? undefined : new Response("no");
		},
		websocket: {
			message(socket, message) {
				const request = JSON.parse(String(message)) as { id: string; method: string; params: unknown };
				if (request.method === "agent.activity") activity.push(request.params);
				const result = request.method === "agent.register" ? { ok: true, agent: { id: "host:inst-1" } } : { ok: true };
				socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
			},
		},
	});
	servers.push(server);
	process.env.OMP_HUB_URL = `http://localhost:${server.port}`;
	process.env.OMP_HUB_HOST_TOKEN = "secret-token";
	const settled = () => Bun.sleep(100);

	const session = fakeSession();
	await session.emit("session_start");
	await settled();
	await session.emit("agent_start");
	await session.emit("tool_execution_start", undefined, { toolName: "bash", toolCallId: "t0" });
	await session.emit("tool_execution_start", undefined, { toolName: "ask", toolCallId: "t1" });
	await session.emit("tool_execution_end", undefined, { toolName: "ask", toolCallId: "t1" });
	await settled();

	expect(activity.slice(-3)).toEqual([
		{ busy: true, waiting: false, compacting: false },
		{ busy: true, waiting: true, compacting: false },
		{ busy: true, waiting: false, compacting: false },
	]);
	await session.emit("session_shutdown");
});

test("an automatic compaction is reported to the hub from start to end", async () => {
	const activity: unknown[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request, srv) {
			return srv.upgrade(request) ? undefined : new Response("no");
		},
		websocket: {
			message(socket, message) {
				const request = JSON.parse(String(message)) as { id: string; method: string; params: unknown };
				if (request.method === "agent.activity") activity.push(request.params);
				const result = request.method === "agent.register" ? { ok: true, agent: { id: "host:inst-1" } } : { ok: true };
				socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
			},
		},
	});
	servers.push(server);
	process.env.OMP_HUB_URL = `http://localhost:${server.port}`;
	process.env.OMP_HUB_HOST_TOKEN = "secret-token";

	const session = fakeSession();
	await session.emit("session_start");
	await Bun.sleep(100);
	await session.emit("auto_compaction_start", undefined, { reason: "threshold" });
	await session.emit("auto_compaction_end", undefined, { aborted: true });
	await Bun.sleep(100);

	expect(activity.slice(-2)).toEqual([
		{ busy: false, waiting: false, compacting: true },
		{ busy: false, waiting: false, compacting: false },
	]);
	await session.emit("session_shutdown");
});

test("an inbound agent message starts a turn on an idle session and rides along on a busy one", async () => {
	let socket: { send(data: string): void } | undefined;
	const server = Bun.serve({
		port: 0,
		fetch(request, srv) {
			return srv.upgrade(request) ? undefined : new Response("no");
		},
		websocket: {
			open(ws) {
				socket = ws;
			},
			message(ws, message) {
				const request = JSON.parse(String(message)) as { id: string; method: string };
				const result = request.method === "agent.register" ? { ok: true, agent: { id: "host:inst-1" } } : { ok: true };
				ws.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
			},
		},
	});
	servers.push(server);
	process.env.OMP_HUB_URL = `http://localhost:${server.port}`;
	process.env.OMP_HUB_HOST_TOKEN = "secret-token";
	const push = (id: string) =>
		socket?.send(
			JSON.stringify({
				jsonrpc: "2.0",
				id,
				method: "agent.message",
				params: { messageId: id, from: "peer", to: "host:inst-1", type: "message", content: id, timestamp: "now" },
			}),
		);

	const session = fakeSession();
	let idle = true;
	await session.emit("session_start", { isIdle: () => idle });
	await Bun.sleep(100);
	push("m1");
	await Bun.sleep(100);
	idle = false;
	push("m2");
	await Bun.sleep(100);

	expect(session.sent.map((entry) => entry.options)).toEqual([{ triggerTurn: true }, { deliverAs: "aside" }]);
	await session.emit("session_shutdown");
});
