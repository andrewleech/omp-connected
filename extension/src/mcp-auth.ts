// `/mcp reauth` driven from the dashboard, through OMP's own reauth engine.
// A compiled omp binary bundles the `mcp/*` subpaths, so `MCPManager.instance()`
// is the manager the session itself uses.

import type { AuthPlatform } from "./auth-login.js";

interface McpServerConfig {
	type?: string;
	url?: string;
	auth?: { type?: string };
}

interface McpManager {
	getAllServerNames(): string[];
	getServerConfig(name: string): McpServerConfig | undefined;
	getConnectionStatus(name: string): "connected" | "connecting" | "disconnected";
	getSource(name: string): { level?: string } | undefined;
}

export async function loadMcpAuth(): Promise<Pick<AuthPlatform, "mcpServers" | "reauthorizeMcp">> {
	const [{ MCPManager }, reauth, credentials] = await Promise.all([
		import("@oh-my-pi/pi-coding-agent/mcp/manager") as unknown as Promise<{
			MCPManager: { instance(): McpManager | undefined };
		}>,
		import("@oh-my-pi/pi-coding-agent/mcp/oauth-reauth") as unknown as Promise<{
			findMcpServerForAuth(
				name: string,
				cwd: string,
				manager: McpManager,
				options: { enableProjectConfig: boolean },
			): Promise<object | null>;
			reauthorizeMcpServer(name: string, found: object, options: object): Promise<{ config: McpServerConfig }>;
			reconnectMcpManagerServer(
				manager: McpManager,
				name: string,
				config: McpServerConfig,
			): Promise<"connected" | "connecting" | "disconnected" | undefined>;
		}>,
		import("@oh-my-pi/pi-coding-agent/mcp/oauth-credentials") as unknown as Promise<{
			lookupMcpOAuthCredentialForServer(authStorage: unknown, auth: unknown, url: string | undefined): unknown;
		}>,
	]);
	return {
		mcpServers(ctx) {
			const manager = MCPManager.instance();
			if (!manager) return [];
			const { authStorage } = ctx.modelRegistry;
			return manager.getAllServerNames().flatMap((name) => {
				const config = manager.getServerConfig(name);
				if (config?.type !== "http" && config?.type !== "sse") return [];
				const status = manager.getConnectionStatus(name);
				// A connected server with no OAuth sign-in is anonymous or uses a static key.
				const usesOAuth =
					status !== "connected" ||
					config.auth?.type === "oauth" ||
					!!credentials.lookupMcpOAuthCredentialForServer(authStorage, config.auth, config.url);
				return usesOAuth ? [{ name, status }] : [];
			});
		},
		async reauthorizeMcp(ctx, name, callbacks) {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("this session has no MCP servers");
			const found = await reauth.findMcpServerForAuth(name, ctx.cwd, manager, {
				// A server loaded from user config must not resolve to a project entry the session opted out of.
				enableProjectConfig: manager.getSource(name)?.level !== "user",
			});
			if (!found) throw new Error(`MCP server '${name}' is not configured`);
			const { config } = await reauth.reauthorizeMcpServer(name, found, {
				authStorage: ctx.modelRegistry.authStorage,
				mcpManager: manager,
				cwd: ctx.cwd,
				signal: callbacks.signal,
				onAuth: callbacks.onAuth,
				onProgress: callbacks.onProgress,
				onManualCodeInput: callbacks.onManualCodeInput,
			});
			callbacks.onProgress("Signed in; reconnecting the server…");
			const state = await reauth.reconnectMcpManagerServer(manager, name, config);
			callbacks.onProgress(
				state === "connected"
					? "Server connected."
					: `Server ${state ?? "not reloaded"}; restart the session if its tools do not return.`,
			);
		},
	};
}
