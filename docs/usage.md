# Using omp-connected

## Features

- **Every session in one place.** Live sessions from all your hosts, grouped by host and labelled with their `ompc` session name. Right-click a session (long-press on touch) and choose **Copy session name** to copy its qualified address, such as `session:user@hub-host`. Choose **Exit session** on a control-shared session to close OMP and its `ompc` tmux instance, after a confirmation prompt.
- **Shared session order.** Drag a session by its handle within a host or project section, or focus the handle and press ArrowUp or ArrowDown. The hub saves one session order for all dashboard tabs and devices; each section shows its sessions in that order. Newly discovered live sessions appear first; temporary host outages do not erase their saved positions.
- **Start or resume on a host.** Click the **+** icon beside a host heading to start a detached `ompc`, or pick past conversations from that host's newest-first history. Click a conversation to select it, Ctrl-click (Cmd-click on Mac) to toggle individual selections, or Shift-click to select a range. The popup excludes conversations already open. Desktop entries show the title and date on one line, with the path below. Hover truncated titles/paths to read them in full, or the date for the session UUID. Path and Name work like `cd <path>; ompc <name>`; Name is the optional suffix after the directory name. Selecting a past conversation prefills the path and any remembered suffix. Names are remembered locally on the host once its updated extension has seen them, older conversations without a saved name leave it blank. The host needs an updated extension in at least one running control-shared session.
  Use the resume button to resume each selected conversation with its own path and remembered name. If selected sessions need the same tmux label, the launcher assigns distinct suffixes. A label already used by a live session causes an error; close that session or retry with another name. Filtering does not clear the selection. If some launches fail, the dialog shows the errors and keeps only those sessions selected for retry. Click **New session** to clear the selection.
  Use **Browse folders** beside Path to open a folder tree, select a folder on the host or create a new one. Folder suggestions appear as you type. Browsing requires an updated extension with a control-shared session on the host; manual path entry remains available on older hosts.
- **Rewind or fork from a prompt.** In a writable browser session, right-click a user-authored prompt (long-press on touch) to rewind the idle host to before it, restoring the prompt text and images to the composer, or fork it into a separately named session. Actions are available only when the host is idle and no UI request or command suggestions are open. A fork is a new detached OMP process with its own session file, not a branch of the current conversation. This needs the forked OMP host and Collab guest. See [hub architecture](../hub/ARCHITECTURE.md#collab-rewind-and-fork) for the flow.
- **Send to another host.** Right-click a control-shared session and choose **Send to host** to move the conversation (same UUID) and copy its project files to another host connected to the hub. Data goes through the hub; no ssh or rsync is involved. See [Send a session to another host](#send-a-session-to-another-host). It works with stock OMP on both hosts.
- **Send later.** Hold the Send button for a moment to open the send options. Three of them queue a prompt for later instead, either after a delay, at a time of day or when the agent is idle. The session itself holds the prompt, so it still goes out with the browser closed; a strip above the prompt box counts down to each one and lets you cancel it. Waiting prompts are dropped if the omp session exits.
- **Side request.** The same send options include **Side request** when the browser has control access, the Collab host supports it and no question from the host is waiting. **Start** begins an independent subagent from a snapshot of the current conversation and sends it the text in the prompt box; the main session keeps running and is not steered. The new subagent appears in the Collab subagent panel, where you can read its progress and send follow-ups. The subagent shares the working directory with the main session, so edits from the two can conflict; nothing isolates or locks them. Attached images are sent with the text. The option needs the forked OMP host and Collab guest, and works even when the session does not offer scheduled prompts (then it is the only option).
- **Session panel.** The inspector shows the selected session's working directory, state, model, thinking level and context usage, and lets you search available models before switching, change the thinking level, compact the context or abort a turn. Opening the model search also re-fetches provider model lists in the background; newly released models appear within a few seconds, or the next time you open it.
- **Login tab.** Sign in to model providers, enter API keys and log out. MCP servers that use OAuth are listed first: **Reauth** shows the sign-in link and a box for the address your browser is redirected to. A localhost page that cannot load is expected when the session is on another machine; copy its full address into the box. Needs a control-shared session.
- **Model roles panel.** View effective selectors, resolved models and assignment provenance for built-in and custom roles. Where supported, search eligible models, choose a thinking level and save an explicit global or project assignment, or reset to OMP's automatic and fallback behavior. View-shared sessions are read-only.
- **Agents tab.** The Agents tab, left of Roles in the inspector, lists the session's agent definitions (bundled, user, project and plugin) and, for each, how its model is chosen: the agent file's own `model`, a `task.agentModelOverrides` setting, or the session's model, then the role it expands through, the candidate selectors, the resolved model and thinking level. The role list shows which agents use each role, and the chips link between the two views. It is read-only and uses OMP's own resolver, so it matches what a spawned subagent gets. It lists the working directory of the selected session, so project agents differ between sessions.
- **Todo tab.** The Todo tab, right of Files in the inspector, shows the session's built-in omp todo list, read-only, grouped by phase with a done/total count per phase. Each task has a status marker and hidden status text (pending, in progress, completed, abandoned), so the status does not depend on colour. The list is the latest snapshot on the session's active branch, from the `todo` tool or a `/todo` edit, so it works with stock omp. The tab refreshes every few seconds while it is showing and reads "No todos." when the session has none. Sessions need the updated extension (`session.todos.v1`); view-shared sessions can read it.
- **Model dropdown ordering.** Session and role selectors group models by provider and show model names in descending numeric-aware order, so higher model versions appear first.
- **Files panel.** Browse the session's working directory, download files, preview images, create folders, and upload files (button or drag and drop, up to 256 MB each). Drop files in the upper part of the pane to upload to the current folder, or the lower part to upload to the host's temporary directory. After upload, the file path is copied to the clipboard. File access is confined to the working directory except for uploads to the host temporary directory; both controls and files need a session shared with control access.
- **Images in prompts.** Paste, drop or attach images in a session's prompt box; they're downscaled in the browser to fit a relay frame. This needs the forked Collab guest, see [Fork build](fork.md#fork-build-of-omp).
- **Slash commands.** A writable browser guest can type `/` to autocomplete the host's commands (builtins, skills, extension and custom commands) and run them on the host; the output comes back in a panel under the conversation. Commands that relocate the session or touch the host machine (`/move`, `/wt`, `/stats`, `/trace`, `/browser`, `/computer`, `/session delete`) are not offered. This needs the forked omp on the host and the forked guest in the hub. With stock omp the same text is sent to the agent as an ordinary prompt.
- **Prompt history.** Use ArrowUp/Down in the prompt box, or swipe up/down on touch, to recall earlier user prompts. Moving past the newest prompt restores your unsent draft. This needs the forked Collab guest.
- **Fast joins to long sessions.** The browser joins with the recent end of the conversation and loads earlier history on demand, instead of downloading the whole session first. This needs the forked omp on the host; with stock omp the guest downloads the full snapshot.
- **File viewer.** Clicking a text or PDF file in the Files tab opens a preview with a download button. PDF pages render with PDF.js, and their text can be selected. PDFs start at two-thirds of the viewer's fit width; use **Fit width**, the zoom controls or pinch on touch screens to zoom, with pages rendered again at higher resolution. Markdown and HTML switch between rendered and raw views. Markdown renders referenced and embedded SVG and Mermaid fenced diagrams in the sandboxed preview, and cannot run scripts. **Open in browser** opens the same viewer in a separate tab when the hub has a public origin. HTML can run scripts, load network resources and write to the clipboard in an isolated frame. Preview only HTML files you trust: scripts can change the preview, write to the clipboard and send network requests. The hub rejects cross-origin browser mutations, but this is not user authentication and non-browser clients can omit the Origin header. Static relative script, image, stylesheet, audio and video references resolve through the session file API; URLs with query strings, resources referenced from CSS, dynamic URLs and module imports are not rewritten and may not work. Closing the viewer stops the preview. Other binary files and files over 10 MiB download directly.
- **Working or idle at a glance.** Each session in the dashboard's side list has a dot: pulsing amber while the agent is mid-turn, green when it is idle and waiting for input. It updates live; sessions running an older extension show no dot until restarted.
- **Terminal access.** For a control-shared `ompc` session, the Session tab's **Tools** section has an **Open terminal** button that opens an xterm.js window attached to the session's tmux server, showing the real omp TUI (for `/settings` and other dialogs the Collab view lacks). Sessions need to be restarted after updating the extension to advertise `terminal.v1`; sessions not started through `ompc` have no tmux and no button. It works on every host with no per-host configuration. The hub checks request origins against its public and allowed origins and checks the session's Collab control access, then issues random, short-lived tickets to the host over agent RPC. The hub has no dashboard-user authentication, so these checks do not identify a user. When a direct TLS URL is available, the browser tries it first; otherwise it uses the hub relay. If both direct and relay connections fail, the browser requests a new endpoint and tries the relay again. PTY output uses bounded queues and closes on overflow.
  The terminal toolbar provides one-shot Ctrl and Alt modifiers and an expandable F1–F12 row. Choose **Select text** to select and copy a snapshot of the visible terminal using your browser, then choose **Return to terminal** to resume interaction. The snapshot does not include off-screen scrollback or update with new output. When tmux mouse mode is on, you can also hold Shift while dragging, or Option on a Mac, to select directly in the terminal. **Split** opens a tmux pane beside the current pane on desktop or below it on mobile, independent of the tmux prefix. Pane layout changes are shared with other clients of the tmux session. The split button requires an updated extension and hub.
- **Phone friendly, installable app.** The dashboard has a mobile layout with slide-out session and inspector drawers, and installs as an app (PWA) from Chrome on Android or desktop. When the hub can't be reached, the app shows an offline page instead of a browser error. See [Installing the dashboard as an app](#installing-the-dashboard-as-an-app).
- **Embeddable single-session link.** Right-click a control-shared session and choose **Copy share link** to get a `/s/` URL that shows just that session's full Collab guest, edge to edge, so it can sit in an `<iframe>` on another page served from the hub. The link holds no secret: it names the session by instance id plus its conversation id, directory and `ompc` label, and the page resolves it to the live room on every load. If the omp process has restarted it finds the same conversation or label again, and if nothing is running it starts the session (once per page load, or when you press **Start session**). A session that ends while the page is open is not restarted on its own. Anyone who can reach the hub can open the link with control access, same as the dashboard. See [Embedding a Collab session](embedded_chat.md) for iframe and `postMessage` guidance.
- **Persistent sessions.** `ompc` runs each omp session in its own tmux server, so it survives disconnects and you can reattach from any terminal. A partial name brings up a picker of matching live sessions.
- **Agent-to-agent messaging.** Sessions can list each other, exchange messages and broadcast to teams through the hub.
- **Self-hosted.** One Bun server on your own network (Tailscale works well) with a shared registration token; nothing goes through a third party.

## Use the session launcher

`ompc` is the everyday entry point. It wraps each OMP session in its own
tmux server for persistence and reattach:

```sh
# Start or reattach to a session (named after the current directory)
ompc

# With a suffix
ompc feature-branch

# Detached (for background/agent-spawned sessions)
ompc -d worker
```

When other live sessions extend the requested name (bare `ompc` matches
`<dir>` and `<dir>.*`; `ompc feat` matches `<dir>.feat*`), an interactive
`ompc` lists them with attached/idle state: move with ↑/↓ (or j/k), Enter
selects, q/Esc quits. The highlighted default is the exact name, attaching
to it or creating it if it isn't running. A lone exact match or no match
skips the menu. So does `-d`, or running without a terminal.

## Open the dashboard

Browse to `https://<hub-host>:4816`. Sessions show up as soon as `ompc` starts them, grouped by host; click one to open it.

### Installing the dashboard as an app

The dashboard is a PWA. In Chrome on Android use **Add to Home screen**, then **Install**; desktop Chrome shows an install icon in the address bar. It needs HTTPS with a valid certificate (see [TLS](hosts.md#tls)), and on Android the phone needs internet access while installing so Google can build the app package.

Android registers an installed web app by host, not host and port. If another web app on the hub host is already installed, Chrome treats the dashboard as installed too; give the dashboard its own hostname in that case. [hub/README.md](../hub/README.md#installing-as-an-app-pwa) shows how, using a second Tailscale node.

## Agent messaging

Once two sessions are registered with the same hub, they can exchange messages:

| Tool | Purpose |
|---|---|
| `ompc_identity` | Show this session's agent identity |
| `ompc_list_agents` | List all registered agents |
| `ompc_send_message` | Send a message to another agent |
| `ompc_send_team` | Broadcast to a team |
| `ompc_join_team` / `ompc_leave_team` | Manage team membership |
| `ompc_mailbox` | Fetch recent messages |
| `ompc_events` | Query hub events |

## Send a session to another host

**Send to host** moves one conversation to another host that has a connected `ompc` session and resumes it there with the same conversation UUID. The source OMP process stops, the session files that stock OMP keeps on disk (the journal, its nested subagent transcripts and artifacts, and the image blobs it references) and the project are copied, and a detached `ompc` session resumes the copy at the project path you choose on the destination (by default the source path with the source home replaced by the destination home). All data moves through the hub over the existing host websockets, in 256 KiB chunks; there is no ssh or rsync, and no `omp session` subcommand or OMP fork is involved. The source files stay in place unchanged. The source copy remains resumable, and resuming it later continues a conversation that has diverged from the destination copy. Processes, live subagents, tool sessions, terminal state, provider credentials and hardware connections do not move.

### Availability

There is no configuration file. Every host with omp-connected installed can send and receive. A session offers **Send to host** when `ompc-send` is installed, and a host is offered as a destination while one of its connected `ompc` sessions advertises `transfer.dest.v1`, which needs an installed `ompc-transfer-helper`. Sessions advertise the features when they start, so update the extension and restart running `ompc` sessions on both hosts. A `transfer.json` left over from an earlier version is ignored.

Both hosts must run the updated transfer helper protocol; update omp-connected and restart the connected sessions on both hosts before transferring.

There is no configured total-byte limit. The project archive supports up to 1,000,000 entries and a 64 MiB manifest; project paths are limited to 4,096 bytes, with components up to 255 bytes. The destination project path can be any absolute path the destination user can write, except one that overlaps the destination's own transfer state folder (`${XDG_STATE_HOME:-~/.local/state}/omp-connected/transfers/`). Planning checks free space against the session inventory, but does not scan the project or estimate its size; transferring the project can still run out of space.

### Requirements

- Both hosts: omp-connected installed with `install.sh` (the source needs `ompc-send`; the destination needs `ompc` and `ompc-transfer-helper`). No `rsync` and no ssh access between the hosts are needed.
- Both hosts: stock OMP. Transfer reads and writes the session files that OMP keeps on disk and starts the destination with `ompc`; it calls no `omp session` subcommand and needs no fork. The destination files go where OMP would file a session of that project: the project's directory under `~/.omp/agent/sessions` (this follows `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `OMP_PROFILE` and `XDG_DATA_HOME` the way OMP does) and the image blobs in the `blobs` directory beside it. The journal header's working directory is rewritten to the destination project; nothing else in the journal changes. Nothing locks the session: the stop handshake ends the source OMP process before the files are read, and afterwards the source copy is not changed or marked. The original stays where it is and remains resumable; resuming it diverges from the destination copy.
- The destination host needs at least one connected `ompc` session until its own session has launched. The hub relays every helper request and file chunk to a session on that host. When none is connected, the current step fails with `destination-offline` and can be resumed once a session is back.
- The hub's public origin must be reachable from the source host: the detached worker talks only to the hub and reports progress to it.

### From the dashboard

1. Right-click the session and choose **Send to host**. The item needs control access and a session that advertises transfer, and is disabled while the agent is busy. A session with queued messages, background jobs, scheduled prompts or an unanswered question refuses to stop.
2. Pick a destination host from the dropdown. It lists the hub's connected hosts except the source; a host that cannot receive is shown disabled with a short reason (restart ompc there, omp-connected not installed, or no answer). The project path box holds the whole project path on the destination; it decides which project the session is filed under. It is prefilled with the source project path, with the source home replaced by the destination home (a project outside the source home keeps the same path). Edit it to use another location, which plans again. A path starting with `~/` is expanded against the destination home.
3. The dialog lists the session files that will be sent (name and size), where each goes on the destination, and marks existing session paths that block the send. The project is also copied, but planning does not scan it, estimate its size or find conflicts. An existing destination project is preserved: identical entries are accepted, different files are not overwritten and cause the transfer to fail. The dialog also says "The original stays where it is."
4. If the archive lacks image blobs, the dialog requires an explicit acceptance before sending. Paths the session references outside its archive are listed in a collapsed note and do not block the send. These paths are not rewritten: a referenced file may be copied with the project, but the reference can still point to its old location.
5. After **Send**, the dialog shows progress and how long the source session has been unavailable. Cancel before the import removes staged data; during the import it only requests a stop at the next recorded boundary; after launch it does not undo anything. When the destination session registers, the dashboard selects it and moves the source's custom group membership to it. On failure the dialog shows the recovery actions that fit the state: **Resume transfer**, **Retry launch**, **Roll back transfer** and **Clean up**. If the worker stops reporting, **Abandon** closes the operation on the hub, right away when the worker never reported and otherwise after the operation has been unchanged for 15 minutes. Abandon changes nothing on either host, so the source session may still need `ompc-send recover`. Closing the browser does not cancel the transfer.

### From the command line

```sh
ompc send-to-host
```

`ompc send-to-host` no longer transfers anything. Operation credentials come from the hub, so a command-line send has none. The command prints a message that points to **Send to host** in the dashboard and exits with code 69. The recovery commands below still work.

### Recovery

Each host journals its side of an operation under `${XDG_STATE_HOME:-~/.local/state}/omp-connected/transfers/`. On the source host:

```sh
ompc-send status --operation <id> [--remote]
ompc-send recover --operation <id> --action <resume|retry-launch|rollback|cleanup>
```

`status` prints the journal record and worker progress as JSON; `--remote` also asks the destination through the hub. `resume` continues a failed operation that has not yet reached `published`, for example after a dropped connection, a destination with no connected session or a failed file upload. `retry-launch` resumes once the session files are in place on the destination and never starts a second destination session once the launch was consumed. `rollback` cancels the destination launch and removes the journal and artifacts directory the transfer placed on the destination; it is refused once the destination started and stays blocked while the destination cannot be reached. Copied project files remain, including files copied before a failure; rollback does not undo them. Image blobs the import added stay in the destination's blob directory, where `omp gc` collects them once nothing references them. The source files are never changed, so rollback has nothing to undo there. `cleanup` removes staging on both hosts. After a failure the worker waits up to 24 hours for the dashboard's recovery requests; `ompc-send recover` works at any time. Dashboard operation IDs are the UUIDs listed by `GET /api/transfers`. The hub drops finished operations from that list 14 days after their last update.

### Limits

- A destination that already holds a copy of the session UUID in any project directory blocks planning, and the import never overwrites a session: the plan lists the paths that exist and the transfer is refused until they are removed. To send a session back to a host that still holds its old copy, delete that copy first.
- The source project must exist and be readable. Project files, symlinks and empty directories are copied after the source stops; special files cause an error. Planning does not walk the project, so its size and conflicts with the destination are only discovered during transfer. Existing destination-only content remains, and conflicting entries are never overwritten. Copied project files remain even if the transfer fails or is rolled back.
- The entire project is copied, including hidden and untracked files, Git data and dependencies; ignore files do not filter it. Review it for secrets and large files before sending.
- Nothing locks the session. The worker waits for the session's own OMP process to exit before it reads the files, but it cannot stop another OMP from resuming the source copy later. The original stays where it is; do not resume it during or after a transfer unless you accept a diverged conversation.
- The hub's REST API has no user authentication. Anyone who can reach the dashboard with control access to a session can start a transfer to any connected host that has the transfer helper installed, to any project path that host's user can name. Operation tokens only scope the worker to one operation and its bound destination host. Run the hub only on a trusted network.
- The destination runs the session in the project folder with that project's configuration and extensions. Dependencies may need rebuilding on a different architecture.
- Nothing installs OMP or credentials on the destination. Messages addressed to the old agent are not forwarded. To return a session, delete its old copy on the original host and send it back with a new transfer.

