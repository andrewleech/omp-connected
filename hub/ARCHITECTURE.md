# Architecture

## Module layout

```
src/
  server/   Elysia HTTP + WebSocket server: REST routes, /ws/agent native
            agent-message registry (also the only channel host-level
            Collab discovery has), serves webui/ at "/" and webui/collab
            at "/collab/".
  relay/    src/relay/relay.ts — the Collab terminal-byte relay, started by
            the server on its own port (OMP_HUB_RELAY_PORT, e.g. 7466).
webui/
  (dashboard)   fleet dashboard served at "/".
  collab/       vendored Collab guest client, served at "/collab/".
```

The relay shares the hub process but no state: `src/server/index.ts`
starts it as a separate `Bun.serve()` listener and stops it on shutdown,
and nothing else crosses the boundary. The server only ever hands out
relay connection URLs (`wss://hub-host.your-tailnet.ts.net:7466/...`) inside
`CollabLinkResult.url`, which the browser guest then connects to.
The Collab relay accepts WebSocket messages up to 16 MiB, including the envelope header. Larger messages close the sending connection.

## Agent protocol: `/ws/agent`

One WebSocket connection per `omp-connected` extension instance,
JSON-RPC 2.0 framed. The extension always speaks first with
`agent.register`; after that the server dispatches `agent.*` calls from
the extension (the agent, not the server, drives most calls), and the
server may itself push server-initiated requests over that same connection: `agent.message` when another agent sends to this one, `collab.list`/`collab.link` for host-level Collab discovery through a live connection for the hostId (there is no separate host-registration connection), `host.sessions.*` for history and launching through a capable connection, and `session.*`/`files.*` calls addressed to one specific agent for the dashboard's Session and Files tabs.
All push kinds are JSON-RPC *requests*; the extension's `{result: ...}`/`{error: ...}`
reply, matched on the request's own id, is both the delivery
confirmation and (for collab, host session, session and file calls) the RPC result itself.

```ts
interface JsonRpcRequest<M extends string = string, P = unknown> { jsonrpc: "2.0"; id: string; method: M; params: P; }
interface JsonRpcResult<R = unknown> { jsonrpc: "2.0"; id: string; result: R; }
interface JsonRpcError { jsonrpc: "2.0"; id: string; error: { code: number; message: string }; }

// Extension -> Server, once per connection, must be the first message
// label: optional display label (ompc's tmux session name), /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
// features: optional capabilities the extension serves, at most 32 of /^[a-z][a-z0-9._-]{0,31}$/; absent means []
interface AgentRegisterParams { hostId: string; instanceId: string; pid: number; cwd: string; label?: string; features?: string[]; token: string; }
interface AgentRegisterResult { ok: true; agent: AgentSummary }

// Extension -> Server
interface AgentSendParams { to: string; content: string; replyTo?: string; idempotencyKey: string; }
interface AgentSendResult { ok: true; messageId: string; to: string; recipientOnline: boolean }
interface AgentSendTeamParams { team: string; content: string; replyTo?: string; idempotencyKey: string; }
interface AgentJoinTeamParams { team: string; }
interface AgentLeaveTeamParams { team: string; }
// agent.list_agents, agent.list_teams take no params
interface AgentGetMailboxParams { agent?: string; } // defaults to caller
interface AgentQueryEventsParams { event?: string; since?: number; limit?: number; agent?: string; }
// Sent when a turn starts or ends, or an ask question is raised or answered (and once
// after registering). waiting is true while an ask call is blocked on the user. The hub
// keeps the last values as AgentSummary.busy / .waiting (absent until reported, so older
// extensions have none) and pushes {event: "agent.activity", agentId, busy, waiting} to
// /ws/dashboard on a change. waiting is optional on the wire and defaults to false.
interface AgentActivityParams { busy: boolean; waiting?: boolean; }

// Server -> Extension (server-initiated push; the extension's {result: ...}
// reply is its delivery receipt, matched on the message's own id)
interface AgentMessagePush {
  messageId: string;
  from: string; // registered agent: `${label}:${hostId}`; operator: `operator@<hub-host>`
  fromId?: string; // canonical registered agent ID for exact replies; absent for operator
  fromDisplayName?: string; // registered agent display name, includes instance ID
  to: string; // canonical routing ID
  content: string;
  replyTo?: string;
}

interface AgentSummary {
  id: string; // canonical: `${hostId}:${instanceId}`
  displayName: string; // `${label}:${hostId} (${instanceId})`
  hostId: string; instanceId: string; label: string; // registered label, else basename(cwd); not unique
  features: string[]; // advertised at registration
  busy?: boolean; // mid-turn, once the extension has reported it
  waiting?: boolean; // blocked on an ask question to the user
  status: "online" | "offline";
}

// Server -> Extension (server-initiated call, forwarded to whichever
// agent connection is currently live for the target hostId; the
// extension answers in-process from omp's `omp collab list|link --json`
// implementation (@oh-my-pi/pi-coding-agent/cli/collab-cli) — no subprocess)
interface CollabListParams {}
interface CollabListResult { sessions: HostCollabSession[] }
interface CollabLinkParams { instanceId: string; generation: number; access: "view" | "control"; }
interface CollabLinkResult { access: "view" | "control"; url: string; expiresAt: number }

interface HostCollabSession {
  instanceId: string; generation: number; access: "view" | "control"; pid: number;
  sessionId: string; sessionName: string | null; cwd: string;
  model: { provider: string; id: string } | null; startedAt: number;
  participants: number; relayConnected: boolean; inputRequired: boolean;
  label?: string; // hub-added from the registered agent, absent if none
  features: string[]; // hub-added from the registered agent, [] if none
  ompcLabel?: string; // hub-added: the label the agent explicitly registered (its ompc session name), also while it reconnects within its TTL
}
```

### Session inspection and file transfer (`session.v1`)

An extension that registers with `features: ["session.v1"]` answers the inspector calls for its own omp session. The optional `session.schedule.v1`, `session.exit.v1`, `session.fork.v1`, `session.usage.v1` and `session.todos.v1` features advertise scheduled prompts, graceful session exit, current-head session forking, provider quota reports and the todo list respectively. The hub sends each call to that agent's own connection (`AgentRegistry.callOnAgent`), never to another agent on the same host.

```ts
"session.info" {} -> { cwd; pid; sessionName; access: "view" | "control"; idle; model; thinkingLevel; thinkingLevels: string[]; contextUsage; cacheUsage?: { hitTokens: number; missTokens: number } | null; models }
"session.usage" {} -> { generatedAt; reports: { provider; fetchedAt; limits: { label; unit; used; limit; remaining; usedFraction; status; window }[] }[] }
"session.todos" {} -> { phases: { name; tasks: { content; status: "pending" | "in_progress" | "completed" | "abandoned" }[] }[] }  // advertised as session.todos.v1; readable with either access level
"session.abort" {} -> { ok: true }
"session.exit" {} -> { ok: true }  // shuts down OMP after its reply is sent; an ompc tmux server exits with its only pane
"session.fork" { name } -> { ok: true; label }  // snapshots this idle session's current head into a new ompc session
"session.compact" { instructions?: string } -> { ok: true }  // starts compaction; busy while the session is working
"session.set_model" { provider: string; id: string } -> { ok: true }
"session.set_thinking" { level: string } -> { ok: true }
"session.refresh_models" {} -> { ok: true }  // advertised as session.refresh_models.v1; re-fetches provider catalogues in the background, at most once a minute
"files.list" { path } -> { path; entries: { name; type: "file" | "dir" | "symlink" | "other"; size; mtimeMs; target?: "file" | "dir" }[] }
"files.stat" { path } -> { path; type; size; mtimeMs }  // a symlink reports its resolved target's size and mtime
"files.read" { path; offset; length <= 262144; expect?: { size; mtimeMs } } -> { data: base64; size; mtimeMs; eof }
"files.write" { path; uploadId; offset; data: base64; final; overwrite } -> { ok: true; path; size }
"files.write_abort" { path; uploadId } -> { ok: true }
"files.mkdir" { path } -> { ok: true }
```

`cacheUsage` gives token counts from the newest assistant response on the active branch after the latest compaction: hits are cache reads and misses are input plus cache writes. It is null when the response is unavailable, incomplete, aborted or an error, or when its token counts are invalid. It does not use an older response. The field is absent from older extensions.

`session.todos` returns the session's built-in omp todo list, `phases: { name; tasks: { content; status: "pending" | "in_progress" | "completed" | "abandoned" }[] }[]`, empty when the session has none. The extension replays the active branch of the session journal and takes the latest durable snapshot: a successful `todo` tool result whose `details.op` is not `view` and which carries a `details.phases` array, or a `user_todo_edit` custom entry from the `/todo` command with a `phases` array in its data. Errored results and `view` reads never replace the list. An empty `phases` array in a later snapshot clears the list. The retired `blocked` status reads as `pending`. The dashboard's Todo tab polls it while the tab is showing.

Paths are POSIX. Relative `files.*` paths start at the session's working directory at start (realpath'd); absolute and `~/` paths reach any file the session's user can, and are advertised as `files.host_paths.v1`. Temp uploads stay inside the host temp directory. NUL bytes are refused. `session.info`, `session.todos` and `session.model_roles` are readable with either access level; every other method, including `session.usage`, needs the session's own Collab share to have `control` access. Usage reports contain quota details but omit account identities and provider-specific raw payloads. `session.exit` calls OMP's graceful shutdown after the RPC reply has been sent, so the dashboard receives an answer before the session disconnects. Uploads go to a temp file `.<name>.omp-upload-<uploadId>` next to the target and are renamed into place on the final chunk; unfinished uploads are discarded after 10 minutes without a chunk and when the session shuts down.
Error codes and their REST mapping: -32001 not found (404), -32002 exists (409), -32003 forbidden (403), -32004 invalid (400), -32005 changed during a download (409), -32006 busy (409), -32601 unknown method (501), anything else 502. A call with no reply in 15 s answers 504.



### Model roles (`session.model_roles.v1`)

The extension advertises `session.model_roles.v1` only when its running OMP context exposes both `ctx.models.roles()` and `ctx.models.setRole()`. It returns the OMP-owned role catalog and model eligibility unchanged, adding the current share access level. Older OMP runtimes therefore remain usable for the rest of the session inspector without exposing model-role writes.

```ts
"session.model_roles" {} -> { access: "view" | "control"; storage: "global" | "project"; roles: ModelRoleInfo[] }
"session.set_model_role" { role: string; selector: string | null; scope?: "global" | "project" } -> ModelRolesInfo
```

`session.usage.v1` adds a read-only `GET /api/hosts/:id/sessions/:instanceId/usage` endpoint. The inspector opens it from the Usage button beside Compact and shows the provider windows in a dialog.
`session.refresh_models.v1` adds `POST /api/hosts/:id/sessions/:instanceId/refresh-models`. The inspector calls it when the model search gains focus and does not wait for the catalogues.
`session.auth.v1` adds provider login and logout for the session's credential store, and OAuth reauthorization of the session's HTTP and SSE MCP servers. Every route needs `control` access (account labels are exposed) and answers `cache-control: no-store`; request bodies and pasted codes or API keys are never logged or echoed.

```ts
"session.auth_providers" {} -> { providers: { id; name; available; authenticated; accounts: { credentialId; label; detail; type: "api_key" | "oauth"; active }[] }[]; mcpServers?: { name; status: "connected" | "connecting" | "disconnected" }[] }
"session.auth_login_start" { providerId } -> AuthLoginStatus  // providerId "mcp:<name>" reauthorizes an MCP server; one login in flight per session (-32006); unknown provider or server -32004
"session.auth_login_status" { loginId } -> AuthLoginStatus  // -32001 when unknown; finished logins stay queryable for 5 minutes
"session.auth_login_input" { loginId; value } -> { ok: true }  // answers the pending prompt; -32004 when none is pending
"session.auth_login_cancel" { loginId } -> { ok: true }  // idempotent
"session.auth_logout" { providerId; credentialId } -> { ok: true; remainingSource: string | null }  // -32001 when missing
// AuthLoginStatus = { loginId; providerId; state: "starting" | "awaiting_auth" | "awaiting_input" | "done" | "failed" | "cancelled"; url?; launchUrl?; instructions?; progress: string[]; prompt?: { message; placeholder?; secret }; identity?; error? }
```

Anthropic and Codex redirect to a localhost callback on the session's host; the user copies the failed page's URL and submits it as the prompt answer.
`ModelRoleInfo` contains the role id/name, effective selector and provenance, global/project selectors, resolved model, and eligible models with their thinking levels. A null selector resets the assignment. Reads are allowed with view access; writes require control access and are limited to 20 per 10 seconds per session. OMP owns selector validation, role resolution, fallback behavior, and persistence.

### Agent roles (`session.agent_roles.v1`)

Advertised together with `session.model_roles.v1`. `"session.agent_roles" {} -> { agents: AgentRoleInfo[] }`: one entry per agent definition discovered for the session's working directory, with `origin` (`override` for `task.agentModelOverrides`, `frontmatter` for the agent file's `model`, `session` when it inherits the spawning session's model), the `role` the selector expanded from (null for a literal model), the expanded `patterns`, the `resolvedModel` and the `thinking` level an explicit suffix or the agent's `thinkingLevel` asks for. The extension takes this from OMP's own `resolveAgentModelSelection`/`resolveModelOverride`, so plan-mode rewriting and per-spawn `model` arguments, which only exist at spawn time, are not reflected.




### Scheduled prompts (`session.schedule.v1`)

An extension that also advertises `session.schedule.v1` holds prompts queued from the dashboard and sends them to its own session through the same prompt path (queued as a follow-up while the session is busy). A prompt can wait for a time delay or for the session to become idle. An idle-triggered prompt sends on the next idle transition, or immediately if the session is already idle. The session keeps the queue in memory: prompts survive the dashboard closing and the hub restarting, and are dropped (with a notice in the TUI) when the session switches to another conversation or shuts down. The TUI status line shows how many prompts are waiting and the next time or idle trigger.

```ts
"session.schedule_prompt" { text: string; delayMs: number; whenIdle?: true } -> { id; text; fireAt; createdAt; whenIdle?: true }  // whenIdle requires delayMs 0
"session.scheduled" {} -> { prompts: { id; text; fireAt; createdAt; whenIdle?: true }[] }  // soonest first
"session.cancel_scheduled" { id } -> { ok: true }  // -32001 once it has been sent
```

Without `whenIdle`, `delayMs` is a whole number of milliseconds up to 7 days. The session re-reads the wall clock at least once a minute, so a host that sleeps through a due time sends the prompt when it wakes. `text` is at most 100,000 characters, and at most 20 prompts can wait per session. All three methods need `control` access, like the other methods.

### Send options popover (`lib/scheduled-send.ts`)

Holding the Collab guest's Send button opens a popover on the same-origin guest document. The scheduling modes (In, At, When idle) use the `session.schedule.v1` calls above and need that feature. The Side request mode needs no hub call: it uses the guest's embed API `window.ompCollabGuest` (`sideRequests` getter and `submitSideRequest()`), which starts an independent subagent over the Collab protocol and owns the draft. `sideRequests` is true only while the guest is live, writable, the host advertises support and no host question is pending. The popover reads it live: the mode is offered only when it is true on open, Start is disabled with a message when it turns false while the popover is open, and it is checked again on submit. Success closes the popover; a rejection shows the message inline, keeps the popover open and leaves the draft untouched. The subagent shares the working directory with the session.

`attachScheduledSend` is attached to every control-access frame. A session without `session.schedule.v1` gets no strip and no polling, and the popover shows only Side request. If neither scheduling nor side requests are available, a held Send sends as usual. Attached images (`.sh-attachment`) disable the scheduling modes; a side request sends them with the draft.

### Host session history and launching (`host.sessions.v1`)

A capable connected extension answers host-wide history and launch requests. The hub chooses the longest-connected agent advertising `host.sessions.v1` for history and launches without reservations, and `host.sessions.reserved-labels` for launches with `reservedLabels`, including an empty list. The extension requires a local control share, reads OMP's own history, excludes open conversation UUIDs (including ownership leases without a Collab share), and resolves a selected UUID to its local journal before launching. A host with no connected extension cannot be started remotely.

```ts
"host.sessions.list" {} -> { sessions: { sessionId; cwd; title; modifiedAt; name?: string }[] }
"host.sessions.start" { cwd; name; sessionId?: string; reservedLabels?: string[] } -> { ok: true; label }
```

`modifiedAt` is epoch milliseconds, history is newest-first, and `name` is the remembered `ompc` suffix, not the conversation title. Path accepts an absolute directory or `~/...`; a blank name starts with the directory's bare `ompc` name. The combined directory basename and suffix must meet the launcher's 64-character name rule. `reservedLabels` is an optional list of full labels, each with the same label format as the result. If the requested label is reserved, the extension tries suffixes starting at 2, truncating the requested name if necessary to fit; a blank name uses the number alone. It returns the label actually launched, or an invalid-parameter error if no suffix can fit. The dashboard supplies labels from earlier successful launches in a batch. These are client-provided reservations, not a host-wide lock or a live tmux listing. Detached `ompc --new` still returns 409 for a live name collision, and selecting a conversation already open or starting also returns 409. A new conversation bypasses OMP's configured auto-resume. Successful launch means tmux accepted the process; its extension then registers through the normal flow.

Older extensions may ignore `reservedLabels`, so the hub returns 501 when no connected extension advertises `host.sessions.reserved-labels` instead of forwarding the request to an older extension. A new extension accepts requests from older hubs that omit the field and preserves their requested name.

Folder browsing uses the `host.folders.v1` capability. `host.folders.list { path }` returns `{ path, entries }`, where `path` is the resolved directory and `entries` contains sorted directory names, including directory symlinks. An empty path lists the host home directory; paths otherwise must be absolute or start with `~/`. `host.folders.mkdir { path }` creates one directory and returns `{ ok: true }`. Both require a local control share.

`GET /api/hosts/:id/folders?path=...` and `POST /api/hosts/:id/folders` with `{ path }` route these requests to a capable extension. The GET path defaults to empty. Hosts without a capable extension return 501; the RPC error mapping also applies. Folder requests share a separate host limit of 60 per 10 seconds.

The session list's **Fork session** action targets one specific session instance through the `session.fork.v1` capability, rather than the host-wide history launcher. The extension requires control access, an idle session with no queued prompts, and a persisted session file, then starts `ompc --detach --new <suffix> --fork <session-file>`. OMP's built-in `--fork` creates a new session from the complete current head; the source session remains active and unchanged. The context-menu action is disabled for view-only, busy or older sessions.

REST: `GET /api/hosts/:id/session-history` and `POST /api/hosts/:id/sessions` expose those results and parameters. Each host allows 20 session launches per 10 seconds; session history and folder requests together allow 600. RPCs have a 30-second deadline. A disconnected host answers 404, no capable extension answers 501, and remote errors use the session RPC HTTP mapping.
`POST /api/hosts/:id/sessions/:instanceId/fork` sends a named current-head fork request to that exact session instance and requires `session.fork.v1`.

**No independent identity check.** `agent.register` is token-gated
only: `hostId`, `instanceId`, `cwd`, and `label` are the extension's own
claim, used directly (`label`, else `cwd`, for the agent's display label). There is no second,
independent connection to confirm them against — unlike the Collab
relay's own trust model, this registry does not require a claimed
session to be independently observable elsewhere before admitting it.
Accepting the shared token is accepting the identity claim that comes
with it.

REST routes built on top of the same live registry:

- `GET /api/hosts` → `{ hostId: string }[]` — hostIds with at least one
  currently-connected agent. A host with zero connected agents has
  nothing that can answer collab.list/collab.link and does not appear
  here.
- `GET /api/hosts/:id/collab` → `{ sessions: HostCollabSession[] }` —
  forwards a `collab.list` call to any one agent connection currently
  live for that hostId, and adds each session's registered agent `label`.
- `POST /api/hosts/:id/collab/:instanceId/link` `{ generation, access }` →
  `{ access, url, expiresAt }` — forwards a `collab.link` call the same
  way.
- `/api/hosts/:id/sessions/:instanceId/...`: the `session.v1` calls for the agent `${id}:${instanceId}`: 404 when it isn't connected, 501 when it didn't advertise the required feature (`session.schedule.v1` for scheduling, `session.exit.v1` for exit, `session.fork.v1` for forking, `session.model_roles.v1` for role editing, `session.usage.v1` for provider usage, `session.todos.v1` for the todo list, `session.auth.v1` for provider login, otherwise `session.v1`).
  - `GET info`, `POST abort`, `POST exit`, `POST fork` `{ name }`, `POST compact` `{ instructions? }`, `POST model` `{ provider, id }`, `POST thinking` `{ level }`, `GET usage`, `GET todos` (`session.todos.v1`).
  - `GET model-roles` returns ModelRolesInfo; `POST model-roles` `{ role, selector, scope? }` returns fresh ModelRolesInfo. GET permits view shares; POST requires control.
  - `GET agent-roles` returns AgentRolesInfo (`session.agent_roles.v1`); like `model-roles` GET it permits view shares.
  - `session.auth.v1`: `GET auth` returns `{ providers, mcpServers? }`; `POST auth/logins` `{ providerId }` starts a login; `GET auth/logins/:loginId` returns its status; `POST auth/logins/:loginId/input` `{ value }` (string, at most 100,000 characters) answers the pending prompt; `DELETE auth/logins/:loginId` cancels; `DELETE auth/accounts/:providerId/:credentialId` logs out one credential. Login starts, input, cancel and logout share the control rate limit.
  - `GET usage` returns quota windows for configured providers and requires control access.
  - `GET files?path=` lists a directory, `POST files/mkdir` `{ path }` creates one.
  - `GET files/download?path=[&inline=1]` streams a file as `files.read` chunks of 256 KiB, each checked against the size and mtime of the initial `files.stat`, so a file that changes mid-download errors the stream instead of mixing versions. Responses carry `content-security-policy: sandbox` and `nosniff`. The `inline=1` option permits inline raster images and text; inline HTML also has a restrictive resource policy and cannot run scripts.
  - `PUT files/upload?path=&overwrite=0|1` streams the raw body into `files.write` chunks of 256 KiB, awaiting each before reading on; over 256 MiB answers 413 and aborts the upload.
- Control actions (abort, exit, fork, compact, model, thinking, role writes, mkdir, queueing or cancelling a scheduled prompt, and login start, input, cancel and logout) are limited to 200 requests per 10 s per session, and each session has at most 4 transfers in flight; both answer 429.
- `GET /api/agents` → `{ agents: AgentSummary[] }`.
- `/api/groups`: dashboard session groups, see [Session groups](#session-groups).
- `POST /api/agents/:id/send` `{ content, replyTo?, idempotencyKey }` →
  sends as `operator@<hub-host>` (dashboard-only; the dashboard is never
  a registered agent connection, so it can only send as this reserved
  principal, never spoof a real agent's identity); `:id` accepts the
  canonical ID `${hostId}:${instanceId}`, the qualified address
  `ompc(${label}:${hostId})`, the instance address
  `ompc(${label}:${hostId}#${instanceId})` (also the `displayName`), or an
  unambiguous label; the `ompc(...)` wrapper is optional on input. Ambiguous
  addresses return every matching display name and canonical ID.
- `GET /` — the fleet dashboard webui.
- `GET /manifest.webmanifest`, `GET /sw.js` — PWA manifest and service
  worker, served `cache-control: no-cache` (outside the static plugin's
  day-long max-age) so installed clients pick up changes. `sw.js` only
  intercepts top-level navigations, falling back to a cached
  `/offline.html` when the hub is unreachable.
- `/collab/` — the vendored Collab guest client.

## Session groups

The custom groups ("projects") in the dashboard's session rail live on the hub, so every dashboard tab and device shows the same groups. The selected session and inspector pane stay in each browser's `localStorage`.

```ts
interface SessionGroup { id: string; name: string; sessions: string[] } // sessions: member keys
interface SessionGroupList { revision: number; groups: SessionGroup[]; order: string[] } // order: member keys
```

A member key is `${hostId}:label:${ompcLabel}` when the session's agent explicitly registered a label (its ompc session name, which tmux keeps unique per host), else `${hostId}:instance:${instanceId}`. The cwd-derived `label` never keys a group, as sessions in one directory share it. A key has no Collab generation, so a session keeps its group when its room is hosted again, and an ompc session keeps it across omp restarts. The dashboard builds the keys (`groupMemberKey` in `webui/lib/workspace.ts`); the hub checks their shape. A session is in at most one group.

`order` is one shared sequence of member keys across all hosts and groups. Each rail section filters this sequence to its own sessions; ordering does not change group membership. A successful host Collab listing adds newly discovered identities at the head, newest first, without moving known identities. Repeated listings are idempotent, and failed listings or disconnected hosts do not remove keys. When an instance key becomes a label key, the hub preserves its position.

Each rail row has a drag handle for mouse and touch; with the handle focused, ArrowUp and ArrowDown move the session for keyboard access. These actions reorder within the visible section by moving a session relative to another session in the shared sequence.

The session's name must not drop out of its key while its agent reconnects:

- The registry keeps a disconnected agent's entry, and so its `ompcLabel`, for its 5-minute TTL; `/api/hosts/:id/collab` reports it from there.
- A dashboard keeps the `ompcLabel` it last saw for a host and instance while the listing lacks it (as after a hub restart, until the agent registers again).
- The hub stores an instance key as the label key when it knows the name, and when an agent registers with a name it re-keys the instance key it is grouped by (pushed like any change). That assignment is the newer one, so the label key leaves any other group. An assignment made while the name was unknown is therefore kept.

REST routes, one per dashboard action, so edits from several dashboards each apply to the current list instead of replacing it. Each answers the new `SessionGroupList`:

- `GET /api/groups`.
- `POST /api/groups` `{ name, session? }` adds a group at the end, moving `session` into it when given; the answer also has the new `group`.
- `POST /api/groups/assign` `{ session, groupId }` moves a session into a group, or out of every group for `groupId: null`. An unknown group answers 404.
- `POST /api/groups/reorder` `{ session, anchor, position: "before" | "after" }` moves `session` relative to `anchor` in the shared order.
- `DELETE /api/groups/:id` deletes a group and ungroups its sessions; 404 when unknown. The rail's custom group headings have a delete button.
- `POST /api/groups/import` `{ groups: { name, sessions }[] }` replaces an empty list; 409 once the hub has any group. The dashboard uses it once to upload groups it kept in `localStorage` before the hub stored them, translating their `host:instance:generation` members through the current session listing and dropping members no listed session matches. While an unmatched member's host is connected but has not listed successfully, it waits and retries after each session load; members of hosts that are not connected are dropped. A group change in that tab runs the import first without waiting, so the tab's own change never makes the hub refuse it. The local copy is removed once imported, or when the hub already had groups from elsewhere (409 or a non-empty list) before the attempt.

Names are trimmed and must be 1-64 characters without control characters; there are at most 100 groups and 1000 grouped sessions. Invalid input answers 400. Writes share one limit of 300 per 10 s (429), as the dashboard has no per-user identity. A failed save answers 500 and leaves the groups unchanged.

After every change the hub pushes `{ event: "groups.changed", revision, groups, order }` to `/ws/dashboard`. `revision` increments with every change, so a dashboard ignores a list older than the one it shows. It loads the list at start and again after its event socket reconnects, then accepts any revision, as a restarted hub with a new state file counts from 0.

State file: `session-groups.json` in `OMP_HUB_STATE_DIR` (default `$XDG_STATE_HOME/omp-hub`, else `~/.local/state/omp-hub`), `{ version: 1, revision, groups, order }`. Each change is written to a temp file, synced and renamed over it. A missing file means no groups or saved order. An invalid file is renamed to `session-groups.json.corrupt-<ms>` and logged, and the hub starts with no groups or saved order.

## Collab rewind and fork

On the forked Collab guest and OMP host, a writable browser guest can act on an eligible prompt in the transcript. Eligibility is limited to user-authored prompt entries on the active branch.

The browser offers actions only when the guest has write access, the host is idle, and no UI request or command suggestions are open; the host independently checks write access, session state and the active branch. The guest's context menu is opened by right-click or long-press. Rewind requests travel through the Collab host protocol, and the host applies the same branch navigation used by the local rewind selector. On success the host moves its active branch to before the selected prompt and returns that prompt's text and images to the requesting guest's composer. The host's leaf updates are sent to guests so their transcript follows the active branch.

Fork creates a separate named session, not another branch in the existing conversation. The host copies the selected branch through the selected prompt into a distinct session file, then launches `ompc --detach --new <name> --resume <session-file>`. The new process owns that file; the original process and session file remain unchanged. Once the new session's extension registers it, the hub's normal registration and Collab discovery flow makes it selectable in the dashboard.

```mermaid
sequenceDiagram
    actor Guest as Browser guest
    participant Web as collab-web
    participant Host as OMP Collab host
    participant SM as SessionManager
    participant Launcher as ompc
    participant Hub as Hub registry

    Guest->>Web: Context menu on eligible prompt
    alt Rewind
        Web->>Host: rewind(entryId)
        Host->>SM: Navigate active branch before prompt
        SM-->>Host: Prompt text and images
        Host-->>Web: leaf update
        Host-->>Web: rewind-result(draft, images)
    else Fork
        Web->>Host: fork(entryId, name)
        Host->>SM: Copy selected branch through prompt
        SM-->>Host: New session file
        Host->>Launcher: --detach --new name --resume session-file
        Launcher->>Hub: New process registers session
        Hub-->>Web: Session appears through discovery
    end
```

### Copy reference

The same context menu offers **Copy reference** to any guest, including view-only ones and while the host is busy. It copies plain text the user pastes into the session's own agent:

```
omp message reference
session: <ompc session name>
role: assistant
preview: <first ~100 characters>
read: history://current/entry/<entryId>?session=<sessionUuid>&leaf=<leafId>
```

The ompc name comes from a `label` query parameter the dashboard adds to the guest iframe URL (`collabFrameUrl`, outside the fragment, so it never carries the capability); the line is omitted without it. `leaf` is the last entry of the branch the guest was showing, so the reference still resolves after a rewind.

The agent reads the URL with its `read` tool. `history://current/entry/<id>` returns the entry and a window of entries either side along the path root to `leaf` (`before`/`after`, default 6, at most 50), including compaction boundaries and so context from before the session's last compaction. The header gives the window's first and last entry ids and `hasEarlier`/`hasLater`, and `Earlier:`/`Later:` lines give ready-to-read URLs for the next window in each direction. A `session` that is not the caller's own session is refused. It needs no setting; only `history://current/full` depends on `compaction.experimentalContextManagement`.

The host and hub are deployment roles, not fixed machines; examples in
deployment documentation use placeholder hostnames such as
`hub.example.test` and `host-a.example.test`.

## Web terminal (`terminal.v1`)

An extension with a tmux-backed `OMPC_SESSION` advertises `terminal.v1`. The dashboard shows the Terminal action only for sessions with that feature and control access. The route `POST /api/agents/:id/terminal` accepts the configured public origin (or the request's own origin when no public origin is configured) and configured allowed origins. It verifies the agent is live and advertises the feature, then asks the host for `collab.list`; only a session with control access can open a terminal. These checks do not authenticate a dashboard user; the hub has no dashboard authentication.

The hub creates a random 32-byte base64url relay ticket with a 30-second expiry and sends it with the client's `Origin` to the extension through `terminal.open` on `/ws/agent`. If a direct TLS listener is already available, the extension returns a separate direct ticket in the same single-use capability group. The browser tries the direct URL and direct ticket first, then tries the original relay ticket. If that fails, it requests a new endpoint and retries through the relay.

The extension connects outbound to `/ws/terminal/host`; the browser connects to `/ws/terminal/client`. Each relay peer sends a binary hello with protocol version and relay ticket; the hub responds to both with an accepted hello carrying version and status, then relays terminal frames. Client requests and relay websocket upgrades use the configured public origin, the request's own origin when the public origin is unset, or a configured allowed origin. The direct websocket accepts the configured hub origin or the client origin associated with an unexpired capability. Each agent has a limit of four active terminal requests and 20 requests per 10 seconds.

The extension claims a direct or relay ticket once across the capability group, attaches `tmux -L <OMPC_SESSION> attach-session` to a PTY, and streams input, output and resize frames. The browser acknowledges output after xterm.js processes it. Bun's PTY output callback cannot pause reads, so the extension uses bounded queues and closes on overflow rather than pausing the PTY. Websocket backpressure limits also close overflowing connections. Closing a browser terminal detaches that PTY; tmux itself remains running. Reconnect is user-triggered.
The relay also accepts client split frames (type 6, one byte: 1 for horizontal or 0 for vertical) and host split-error frames (type 7, UTF-8 text). The dashboard shows the split control only when the extension advertises `terminal.split.v1`; the extension resolves the attached client's active tmux pane before splitting it. Both direct and relayed connections use these frames.

The extension starts attempting Tailscale certificate setup when its terminal service starts. A terminal request retries setup when needed but does not wait for an attempt already in progress; it includes a direct URL and ticket only when the listener is available. The direct route carries terminal data between browser and host without the hub relay. See `extension/ARCHITECTURE.md` for host behavior.

## Send to host (`session.transfer.v1`, `transfer.dest.v1`)

The hub does not move sessions. It lists the destination hosts, forwards planning and commit requests to the source session's extension, issues the credentials for the detached worker that does the transfer, records progress, relays cancel and recovery requests to that worker, and can close an operation whose worker is gone. It is also the only data path: the worker talks only to the hub, and the hub relays helper requests and file chunks to an extension on the destination host. There is no ssh and no rsync, and the two hosts never connect to each other. The hub holds one chunk at a time and stores no file data. See `extension/ARCHITECTURE.md` for the worker, the destination service, the helper and the journals.

The transfer needs no OMP fork and copies the project as well as the omp session files (the journal, its artifacts folder and the images it references). Planning inventories only the session and checks the source project is accessible; the project tree is packed after the source stops. The destination preserves existing project content, accepts identical entries and fails on conflicts rather than overwriting them. Copied project files remain after failure or rollback. The hub only relays requests. Operation states are `prepared`, `source-stopping`, `source-stopped`, `staged`, `publishing`, `published`, `destination-starting`, `completed`, `aborting` and `rolled-back`. The source session files are never changed after the stop, so a transfer leaves a resumable source copy that diverges from the destination copy if it is resumed.

Code: `src/server/transfer-routes.ts` (REST and relay routes), `src/server/transfer-destinations.ts` (destination list), `src/server/transfer-relay.ts` (relay checks, put and helper slots, plan credentials), `src/server/transfer-store.ts` (operation records and credentials), `webui/lib/transfer-api.ts` and `webui/lib/transfer-dialog.ts` (dashboard).

### Extension RPC

Two features are involved. An extension advertises `session.transfer.v1` when `ompc-send` is installed. It advertises `transfer.dest.v1` when `ompc-transfer-helper` is installed. Both are decided when the session starts; there is no configuration file.

Source side: the hub sends these methods to the one agent `${hostId}:${instanceId}` and a missing feature answers 501 (restart the session to pick up an updated extension). The extension requires control access.

```ts
"transfer.plan" { destination; destinationPath?: string; planCredential: { id; token; expiresAt; hubUrl } } -> { planId; digest; destinationPath; destinationHome; preflight }
"transfer.commit" { planId; planDigest; destination; destinationPath?: string; acceptIncomplete: boolean; operation: { id; token; renewalSecret; hubUrl } } -> { operationId }
```

`destination` is a hub host id. `destinationPath` is the full project path on the destination, absolute or `~/...` (the worker expands `~` against the destination home); it is never joined under the home. It decides where the project is copied and the session is filed. Without one, the default is the source project path with the source home replaced by the destination home, or the same absolute path when the project is outside the source home. The result's `destinationPath` is the default or the validated custom path. Deadlines: 120 s for `plan` (it inspects the session and the destination, not the project tree), 60 s for `commit`.

The `preflight` of a plan result holds `sessionId`, `title`, `launcherName`, `sourceProject`, `destinationProject`, `destinationHostId`, `destinationHome`, `projectExists`, `live`, `children`, `archiveBytes`, `archiveEstimated`, `files` (`{ kind: "journal" | "artifacts" | "images", name, bytes, count }`), `landing` (`{ journal, artifacts, blobs }`, absolute destination paths), `existing` (destination paths that already exist; any of them blocks the transfer), `missingBlobs`, `externalReferences`, `skippedSymlinks`, `acceptIncompleteRequired`, `warnings`, `notes` (plain information lines), `blockers`, `runtimeVersion`, `runtimeCompatible` and `freeBytes`. The hub does not interpret it. The dashboard treats every field as optional and shows `warnings`, `notes` and `blockers` as sent.
The archive size and free-space preflight concern the session inventory only; project size and destination project conflicts are unknown until execution. An inaccessible source project blocks the plan.

Project copying does not apply ignore filters: hidden files, untracked files, Git data and dependencies are included.

Destination side: the hub sends these to the longest-connected agent of the destination host that advertises `transfer.dest.v1` (`AgentRegistry.callOnHost` with the feature). The session's share level does not gate them.

```ts
"transfer.dest.info" {} -> { home; hostId; hasHelper: boolean; reason?: string } /* the hub ignores reason */
"transfer.helper" { request: { op; ... } } -> the helper's reply object, { ok: true, ... } or { ok: false, code, message }
"transfer.put" { operationId; stagePath; offset; data /* base64, at most 256 KiB */; final; sha256?; mode? } -> { ok: true; size }
```

Deadlines: 10 s for `dest.info`, 11 minutes for `helper`, 60 s for `put`. `mode` is the source file's permission bits (0 to 511); the destination applies `(mode & 0o777) | 0o600`. The destination extension passes a helper request through unchanged, and refuses a put unless the operation's stage directory exists and the chunk fits the total the worker declared with `stage-dir`.

### REST

Dashboard side. These share the mutation-origin check and a limit of 200 requests per 10 s (per agent for the session routes, per host instance for cancel and recover); there is no per-user authentication, so access follows the other session controls.

- `POST /api/hosts/:id/sessions/:instanceId/transfer/destinations` returns `TransferDestination[]`, `{ hostId, label, available, reason?, home? }`. The hub builds it from its registry, not from the source extension. The source session must be live and advertise `session.transfer.v1`. The list holds every host with a connected agent except the source host. A host is `available` only when one of its connected agents advertises `transfer.dest.v1` and answers `transfer.dest.info` with `hasHelper: true`; otherwise it is listed with a short `reason`: `restart ompc there` (no connected session advertises the feature), `omp-connected not installed` (the helper is missing) or `no answer` (the host did not answer, failed, sent an invalid reply or reported another host id). `transfer.dest.info` answers, failures included, are cached for 30 s per host.
- `.../transfer/plan` `{ destination, destinationPath? }` and `.../transfer/commit` `{ destination, destinationPath?, planId, planDigest, acceptIncomplete? }`. `destination` is a host id different from the source host, and one of its agents must advertise `transfer.dest.v1`, else the answer is 503 with `code: "destination-offline"`. Extension error codes map to HTTP like the other session calls (not found 404, exists 409, forbidden 403, invalid 400, changed 409, busy 409, unknown method 501); no reply in time answers 504 and anything else 502.
- `GET /api/transfers` and `GET /api/transfers/:id` return `TransferView` objects, which carry no verifiers or secrets.
- `POST /api/transfers/:id/cancel` and `POST /api/transfers/:id/recover` `{ action: "resume" | "retry-launch" | "rollback" | "cleanup" }` append a command for the worker and return the updated view. An identical unacknowledged command is not queued twice. Cancel on a terminal operation answers 409, and so does any command on an operation whose worker has finished.
- `POST /api/transfers/:id/abandon` closes an operation that nobody drives and returns the updated view. It is accepted only for an operation that is neither terminal nor finished and whose worker never reported, or whose record (events, command acknowledgements, token renewals) has not changed for 15 minutes; anything else answers 409. The record becomes `rolled-back` with the error `abandoned`, finished, with both credentials revoked. Abandon changes only the hub's record and contacts neither host, so staged or imported data on the destination may still need `ompc-send recover` on the source host.

`plan` issues a plan credential for the request and passes it to `transfer.plan` as `planCredential`. The credential has an id `plan-<uuid>` and a random token, lives 5 minutes, exists only in hub memory (as a SHA-256 verifier) and is bound to the source host, source instance and destination host. It authorises `hello` and `inspect` through the helper relay and nothing else, and never a put. A request relayed with a plan credential may carry `sessionId`, `projectPath` and `exclude` (the read-only `inspect` fields) but not `operationId`; an `operationId` answers 400 `plan-request-identity`. Failure messages have the token redacted.

`commit` looks up the session's UUID through the host's `collab.list`, creates the operation in the store (a random id plus the secrets below), then calls `transfer.commit` with the secrets and `hubUrl` (the configured public origin, else the request's origin; the extension uses its own `OMP_HUB_URL` for the worker when that is set). It answers `{ operationId }`. The secrets exist only in that RPC and are never returned to the browser or logged; failure messages have them redacted. The hub refuses with 409 while another unfinished operation exists for the same session UUID or the same host instance. If the RPC fails, the outcome depends on what is known. A worker that already reported owns the operation, so the commit counts as made and the answer is `{ operationId }`. An error reply from the extension means nothing started, and the operation is removed. With no reply (timeout, disconnect) the worker may have been launched: the operation stays, and the error answer names it as `operationId` so it can be abandoned later.

`commit` also checks the destination as `plan` does, stores the destination host id with the operation and passes `destination` and `destinationPath` to `transfer.commit`. The extension refuses a destination or path that differs from the plan.

Worker side, `Authorization: Bearer <token>`:

- `POST /api/transfers/:id/worker/events` `{ state, detail?, error?, progress? }`
- `GET /api/transfers/:id/worker/commands?after=<n>` returns `{ commands: { seq, type, payload }[] }`, the unacknowledged commands after `n`
- `POST /api/transfers/:id/worker/commands/:seq/ack`
- `POST /api/transfers/:id/worker/renew` with `Bearer <renewalSecret>` returns `{ token, expiresAt }` (`cache-control: no-store`)
- `POST /api/transfers/:id/worker/finish` revokes the renewal secret
- `POST /api/transfers/:id/worker/helper` `{ request, destination? }` returns `{ reply }`, the helper's reply object
- `POST /api/transfers/:id/worker/put?stagePath=&offset=&final=0|1&sha256=&mode=&destination=` with one raw chunk as the body, returns `{ ok: true, size }`

Worker routes are not rate limited; a worker sends no `Origin` header, so the origin check does not block it. A wrong or expired token answers 401 with `code` `token-invalid` or `token-expired` and a `WWW-Authenticate` header; a wrong or revoked renewal secret answers 401 `renewal-invalid`.

### Relay

`helper` and `put` are the only routes that reach another host. Both resolve the destination from the operation, not from the request: an optional `destination` in the request must equal the operation's bound host, else 403 `destination-mismatch`. An operation token works while the operation is unfinished (409 `finished` afterwards). A plan credential id takes the place of the operation id in the path.

- `helper`: `request.op` must be in the allowlist `hello`, `inspect`, `prepare`, `stage-dir`, `stage-status`, `import-session`, `rollback`, `launch`, `cancel-launch`, `verify-arrival`, `status`, `complete` and `cleanup`, else 400. A plan credential relays only `hello` and `inspect`; any other op answers 403 `op-not-allowed`. The request is limited to 4 MiB of JSON (413).
- `put`: only an operation token; a plan credential answers 403 `plan-credential`. `stagePath` must be relative, without `..` segments, empty segments, backslashes or control characters. `offset` is a non-negative integer, `final` is 0 or 1, `sha256` is 64 hex characters and `mode` is 0 to 511. The body is read under a limit of 256 KiB (413 `chunk-too-large`). One put per operation may be in flight; another answers 429 `put-in-flight` with `Retry-After: 1`. The hub does not limit the total bytes or the number of files of an operation.
- Failures of the relayed call: no connected agent on the destination host that advertises `transfer.dest.v1`, or a disconnect, answers 503 `destination-offline`; no reply in time answers 504 `destination-timeout`; an error from the destination extension keeps its mapped status with `code: "destination-error"`. Tokens are redacted from messages.

### Store and credentials

`TransferStore` keeps one record per operation in `transfers.json` in the hub state directory (`OMP_HUB_STATE_DIR`). Writes are atomic (temp file, fsync, rename). A file that does not parse is renamed to `transfers.json.corrupt-<time>`, like the session group file, and the hub starts with no transfers. Records survive a hub restart, so progress and recovery continue. Finished terminal operations are pruned 14 days after their last update, when the file loads and when a new operation is created. A record holds the session UUID, source host and instance, destination host id, state, last confirmed state, history (the last 200 entries), error, plan digest, project mode, whether the worker has reported, the worker's latest progress report (at most 8192 characters), the command queue and the credential verifiers.

Two secrets of 32 random bytes (base64url) are created with each operation. The worker token lasts 10 minutes. The renewal secret obtains the next token until the worker calls `finish`; the store clears its verifier then. The store keeps only SHA-256 verifiers and compares them in constant time, so a restarted hub can authenticate a worker with no source extension connected. A terminal state (`completed`, `rolled-back`) never changes through a worker event; until the worker finishes, such an event still records `error` and `progress` (recovery reporting), and afterwards it is ignored. A state change, or an event with neither error nor progress, clears the recorded error and sets the last confirmed state; an event that repeats the state and carries only `progress` leaves both alone, and an event that changes nothing writes nothing. The store refuses new commands once the operation is finished.

Every change to a record broadcasts `{ "event": "transfer.changed", "transfer": TransferView }` on `/ws/dashboard` to all connected dashboards. Token renewal does not broadcast.

### Dashboard

- `transfer-api.ts` is the REST client. It normalises the extension's `preflight` answer (every field optional on the wire) into one `TransferPlanView` for the dialog and classifies failures (hub unreachable, rate limited, unsupported, and so on).
- `transfer-dialog.ts` holds the logic as pure functions and a `TransferDialog` class. `sendToHostMenuState` enables the **Send to host** context menu item only for a control-shared session whose agent advertises `session.transfer.v1` and is not busy. `reduceDialog` is the step machine: destination, planning, plan, committing, progress. The destination step has a dropdown of hosts and a **Project path on destination** field. Choosing a host fills a default path and plans with no path; the plan's path replaces it when the plan answers. The field re-plans 500 ms after the last edit, and a typed path is sent unchanged in plan and commit requests. The plan lists session files, their destination paths, existing session paths, blockers, warnings and notes. It explains that project files are copied at send time, their size and conflicts are not checked during planning, existing files are not overwritten, and copied project files remain after rollback. Missing images require acceptance; external references are a collapsed warning and do not block sending. **Send to <host>** is disabled while planning runs, while the plan has blockers or existing session paths, and until a required acceptance is ticked. The progress view shows the state timeline, source downtime, recovery buttons and what **Cancel** does.
- Recovery buttons appear for an unsettled operation with an error: before publication and while publishing **Resume transfer**, **Roll back transfer** and **Clean up**; once published (`published`, `destination-starting`) **Retry launch** and **Roll back transfer**; while aborting **Roll back transfer** and **Clean up**. A rolled-back or completed operation offers **Clean up**. **Cancel** before `published` asks the worker to stop at its next safe point; later it cannot undo the destination start. **Abandon** (with a confirmation) appears when the hub would accept it: the worker never reported, or the record has been unchanged for 15 minutes. The dialog re-checks this on a timer because a silent worker sends no events.
- A commit that fails without a definite answer (hub unreachable, timeout, server error) keeps its hand-off record under a `pending:` key. On the next load the dialog adopts the newest operation for that session created since, or drops the record after 10 minutes with none.
- `TransferDialog` follows an operation through `transfer.changed` events and by polling `GET /api/transfers/:id`, with backoff from 2 s to 15 s while the hub is unreachable. It stores a hand-off record per started operation in `localStorage` (`omp-hub-transfer-handoffs/v1`, 24 hour TTL) and re-attaches to running operations at page load.
- `app.ts` adds the menu item, routes `transfer.changed` to the dialog, and handles the hand-off. After `completed` it polls the session list every 3 s until the destination registers, selects it only if the user is still on the source session, and moves the source's custom group membership to it. If the destination has not registered after 5 minutes, it shows a warning and drops the hand-off.

## Security model

- **Shared-secret agent registration, self-attested identity.**
  `AgentRegisterParams.token` must match `OMP_HUB_HOST_TOKEN`, configured
  identically on the server and in every interactive OMP session's
  environment. If it doesn't match, registration is rejected and the
  socket is closed immediately. A session reachable on the tailnet is
  not implicitly trusted; only the shared token admits it — but the
  token is a single fleet-wide secret, not scoped per host or session,
  so it authenticates "some session in the fleet," not "this specific
  hostId/instanceId." Anything holding the token can register under any
  claimed identity.
- **Capability URLs stay client-side only.** The `url` returned by
  `collab.link` (a short-TTL, capability-bearing relay URL) is handed to the
  browser and lives only in the URL fragment (`#...`), which is never sent
  to any server in an HTTP request line and is excluded from all
  server-side request/access logging. The server itself never logs the
  URLs it mints.
- **Short-TTL links.** Every `CollabLinkResult.expiresAt` is a near-term
  timestamp; expired links are rejected by the relay on connect. A fresh
  link must be requested (and freshly authorized by the host) for each new
  guest session — links are not long-lived bearer tokens.
- **Session controls and files follow the Collab share.** The dashboard's `session.v1` routes have no authentication of their own beyond reaching the hub, like the rest of the REST API. What they can do is decided by the omp session: `session.info`, `session.todos` and `session.model_roles` work with either access level, while provider usage and all controls require `control`. File access is confined to the session's working directory by realpath. Downloads carry `content-security-policy: sandbox` and `x-content-type-options: nosniff`. The viewer renders PDFs from fetched bytes with the bundled PDF.js canvas and selectable-text layers. PDFs start at two-thirds fit width; the Fit width control scales them to the available width, while zoom controls and touch pinch trigger high-resolution rerendering. It renders Markdown in an opaque-origin sandbox without scripts. HTML previews run scripts and load network resources in an opaque-origin sandbox without same-origin access, forms or popups. Scripts can change the preview, write to the clipboard and send network requests. Browser mutations and hub WebSocket upgrades require the hub origin or configured public origin; clients without an Origin header remain allowed. This is not authentication and does not restrict non-browser clients. The separate browser viewer uses the same isolation.
- **HTML module limitation.** Relative classic scripts can load through the file download endpoint, but relative ES module scripts cannot: browsers require CORS for modules, and allowing the opaque `null` origin would let other untrusted pages read session files. Module imports within downloaded scripts also do not resolve against the original file path.
- **Send to host.** The transfer routes have no user authentication, like the other dashboard routes, so anyone who reaches the hub with control access to a session can start a transfer to any connected host that has the transfer helper installed; destination paths are not restricted. The worker credentials limit a worker to one operation and its destination host; they do not identify a person. A token lasts 10 minutes and the renewal secret works until the worker finishes. A plan credential lasts 5 minutes and relays only `hello` and `inspect`. The hub keeps only SHA-256 verifiers of all three. The relay stores no file data, but every archive and project file passes through the hub process, so the hub is trusted with them; use TLS between the hosts and the hub. Deployments with untrusted dashboard users need dashboard authentication before they use the hub.

## Scope

- This server does not launch, mirror, or otherwise manage OMP sessions
  itself. The local `omp` CLI (via the `omp-connected` extension loaded
  inside it) owns that; this server only ever talks to a *registered*
  agent's existing session through `/ws/agent`.
- Its own registry (agents, Collab sessions, brokered links) is fully
  independent and does not merge with, read, or depend on any other
  service's state. Its persistent state is the session group file and `transfers.json`.