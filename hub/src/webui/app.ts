// The OMP fleet dashboard shell.
//
// The dashboard socket only ever receives agent registration, activity and
// session group changes (see dashboard-events.ts) — never a generic
// heartbeat — so there is no broadcast-storm to defend against here.
// Collab session state (what's running on a host) is polled on a fixed
// interval instead of being pushed, since this server only ever learns
// it by RPC-polling a host itself.

import "@xterm/xterm/css/xterm.css";
import { AuthPane } from "./lib/auth-pane";
import {
  attachCollabFileLinks,
  attachUnsupportedFileDrop,
  customizeCollabFrame,
} from "./lib/collab-frame";
import { collabFrameUrl } from "./lib/collab-link";
import { ensureCollabName } from "./lib/collab-name";
import { CollabTailViewer } from "./lib/collab-tail";
import { copyText, el } from "./lib/dom";
import { type EdgeSwipeOptions, attachEdgeSwipe } from "./lib/edge-swipe";
import { FileViewer } from "./lib/file-viewer";
import { FilesPane } from "./lib/files-pane";
import {
  isNotifiable,
  readOptIns,
  showNotification,
  writeOptIns,
} from "./lib/idle-notify";
import { ModelRolesPane } from "./lib/model-roles-pane";
import {
  SCHEDULE_FEATURE,
  attachScheduledSend,
  scheduleApi,
} from "./lib/scheduled-send";
import {
  EXIT_FEATURE,
  SESSION_FORK_FEATURE,
  sessionApiBase,
  supportsAuth,
} from "./lib/session-api";
import { SessionLauncher } from "./lib/session-launcher";
import { SessionPane } from "./lib/session-pane";
import { buildShareUrl } from "./lib/share-link";
import { TerminalWindow } from "./lib/terminal";
import { TodoPane } from "./lib/todo-pane";
import type { TransferView } from "./lib/transfer-api";
import {
  type Handoff,
  MENU_LABEL,
  TransferDialog,
  dropHandoff,
  findDestinationSession,
  readHandoffs,
  sendToHostMenuState,
  shouldSelectDestination,
} from "./lib/transfer-dialog";
import {
  type CollabSession,
  INSPECTOR_PANES,
  type InspectorPane,
  type WorkspaceGroup,
  canRequestAccess,
  defaultRequestedAccess,
  dropLegacyGroups,
  groupMemberKey,
  groupSessions,
  keepKnownOmpcLabels,
  legacyGroupsForImport,
  readLegacyGroups,
  readWorkspace,
  resolveRememberedSession,
  sessionKey,
  sessionLabel,
  workspaceSignature,
  writeWorkspace,
} from "./lib/workspace";

const SESSION_POLL_MS = 15_000;
const AGENT_EVENT_REFRESH_MS = 1_000;
// How often sessions are re-listed while a completed transfer's destination
// has not registered, and how long that wait lasts.
const HANDOFF_POLL_MS = 3_000;
const HANDOFF_WAIT_MS = 5 * 60 * 1000;
// How long a Collab room stays connected after the user switches away.
const POOL_TTL_MS = 6 * 60 * 60 * 1000;
// Upper bound on connected rooms, the selected one included; each holds a
// Collab guest or tail viewer with its decrypted transcript.
const POOL_MAX = 10;

interface HostSummary {
  hostId: string;
}

/** GET /api/groups, POST /api/groups* answers and `groups.changed` events. */
interface GroupList {
  revision: number;
  groups: WorkspaceGroup[];
  order: string[];
}

// Only identity and activity are consumed by the session rail.
interface AgentSummary {
  id: string;
  busy?: boolean;
  waiting?: boolean;
  compacting?: boolean;
}

function displayName(session: CollabSession): string {
  return session.sessionName || session.sessionId || session.instanceId;
}

interface ContextMenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** Why the item is disabled; shown under its label. */
  reason?: string;
}

let activeContextMenu: HTMLElement | null = null;

function closeContextMenu(): void {
  activeContextMenu?.remove();
  activeContextMenu = null;
}

function openContextMenu(x: number, y: number, items: ContextMenuItem[]): void {
  closeContextMenu();
  const menu = el("ul", { className: "ctx-menu" });
  for (const item of items) {
    const li = el("li", { className: item.danger ? "ctx-danger" : "" });
    const button = el("button", {
      type: "button",
      text: item.label,
      disabled: item.disabled,
      title: item.disabled ? item.reason : undefined,
    }) as HTMLButtonElement;
    button.onclick = () => {
      closeContextMenu();
      item.onSelect();
    };
    li.append(button);
    menu.append(li);
  }
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  activeContextMenu = menu;
}

// Outside-dismissal uses `pointerdown` (capture phase) rather than `click`:
// the `contextmenu` event that opens a menu never itself produces a `click`,
// but the touch gesture ending a long-press does, which would otherwise
// close a just-opened menu before the user can tap an item.
document.addEventListener(
  "pointerdown",
  (event) => {
    if (activeContextMenu?.contains(event.target as Node)) return;
    closeContextMenu();
  },
  true,
);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeContextMenu();
});
window.addEventListener("resize", closeContextMenu);
window.addEventListener("scroll", closeContextMenu, true);
// Taps inside the Collab iframe never reach this document's pointerdown, but
// they move focus away from it.
window.addEventListener("blur", closeContextMenu);

/**
 * Fallback long-press trigger for touch devices whose browser does not
 * dispatch a native `contextmenu` event on press-and-hold (older iOS
 * Safari). Cancels on release or once the finger moves past a small
 * threshold, so it never fires mid-scroll.
 */
function attachLongPress(
  target: HTMLElement,
  onTrigger: (x: number, y: number) => void,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | null = null;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    start = null;
  };
  target.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch") return;
    start = { x: event.clientX, y: event.clientY };
    const { clientX, clientY } = event;
    timer = setTimeout(() => {
      onTrigger(clientX, clientY);
      cancel();
    }, 550);
  });
  target.addEventListener("pointermove", (event) => {
    if (!start) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10)
      cancel();
  });
  target.addEventListener("pointerup", cancel);
  target.addEventListener("pointercancel", cancel);
}

async function loadPublicOrigin(): Promise<string | null> {
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    if (!response.ok) return null;
    const config: { publicOrigin?: unknown } = await response.json();
    if (typeof config.publicOrigin !== "string") return null;
    const url = new URL(config.publicOrigin);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

const publicOrigin = loadPublicOrigin();

function createDashboard(root: HTMLElement): void {
  const notifyOptIn = readOptIns(localStorage);
  const state = {
    ...readWorkspace(localStorage),
    groups: [] as WorkspaceGroup[],
    order: [] as string[],
    hosts: [] as HostSummary[],
    sessions: [] as CollabSession[],
    selectedSession: null as CollabSession | null,
    selectedAccess: null as "view" | "control" | null,
    agents: [] as AgentSummary[],
  };
  // Revision of state.groups; -1 accepts the next list whatever its revision.
  let groupsRevision = -1;
  let groupsEpoch = 0;
  let railDragging = false;
  let railRenderPending = false;
  // Hosts whose latest session listing succeeded.
  let listedHosts = new Set<string>();
  let lastWorkspaceSignature: string | null | undefined;
  let collabRequest = 0;
  // Connected Collab rooms by session key. A room stays connected (hidden)
  // after the user switches away, so returning to it is instant, and is
  // closed once unused for POOL_TTL_MS.
  interface PoolEntry {
    key: string;
    access: "view" | "control";
    session: CollabSession;
    el: HTMLElement;
    viewer: CollabTailViewer | null;
    frame: HTMLIFrameElement | null;
    url: string;
    lastUsed: number;
  }
  const pool = new Map<string, PoolEntry>();
  const poolEl = el("div", { className: "collab-pool" });
  function poolEntryForFrame(frame: HTMLIFrameElement): PoolEntry | null {
    for (const entry of pool.values()) if (entry.frame === frame) return entry;
    return null;
  }
  function disposePoolEntry(key: string): void {
    const entry = pool.get(key);
    if (!entry) return;
    pool.delete(key);
    entry.viewer?.destroy();
    entry.el.remove();
  }
  function sweepPool(): void {
    const now = Date.now();
    for (const entry of [...pool.values()])
      if (entry.key !== state.selected && now - entry.lastUsed > POOL_TTL_MS)
        disposePoolEntry(entry.key);
  }
  // A tail viewer whose socket closed never reconnects; a control iframe
  // handles its own reconnects.
  function roomUsable(entry: PoolEntry | undefined | null): boolean {
    return !!entry && (entry.viewer ? entry.viewer.live : true);
  }
  // Keeps the pool within POOL_MAX by closing the least recently used rooms
  // other than the selected one.
  function trimPool(): void {
    const idle = [...pool.values()]
      .filter((entry) => entry.key !== state.selected)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    while (pool.size > POOL_MAX && idle.length > 0)
      disposePoolEntry((idle.shift() as PoolEntry).key);
  }
  // Shows only the selected room. The current iframe alone carries
  // data-collab-frame so that attribute always names the visible one.
  function syncPoolVisibility(): void {
    for (const entry of pool.values()) {
      const active = entry.key === state.selected;
      entry.el.style.display = active ? "" : "none";
      if (entry.frame) {
        if (active) entry.frame.dataset.collabFrame = "";
        else delete entry.frame.dataset.collabFrame;
      }
    }
  }
  window.setInterval(sweepPool, 60_000);
  let leftDrawerOpen = false;
  let rightDrawerOpen = false;
  let drawerTrigger: HTMLElement | null = null;
  const launcher = new SessionLauncher((label) => {
    showStatus(`Started ${label}; waiting for it to register…`, "ok");
    void pollSessions().catch((error: unknown) =>
      showStatus((error as Error).message, "warning"),
    );
  });
  const transferDialog = new TransferDialog({
    showStatus,
    isBusy: (session) =>
      state.agents.find(
        (agent) => agent.id === `${session.host_id}:${session.instanceId}`,
      )?.busy === true,
    storage: localStorage,
    onCompleted: registerHandoff,
  });
  // Completed transfers waiting for their destination and hub snapshot.
  const pendingHandoffs = new Map<
    string,
    { handoff: Handoff; since: number; warned?: boolean }
  >();
  const handoffsInFlight = new Set<string>();
  let handoffTimer: number | undefined;
  function registerHandoff(transfer: TransferView): void {
    const handoff = readHandoffs(localStorage).find(
      (candidate) => candidate.transferId === transfer.id,
    );
    if (!handoff || pendingHandoffs.has(transfer.id)) return;
    pendingHandoffs.set(transfer.id, { handoff, since: Date.now() });
    applyHandoffs();
    if (pendingHandoffs.size > 0 && handoffTimer === undefined)
      handoffTimer = window.setInterval(
        () => void pollSessions().catch(() => {}),
        HANDOFF_POLL_MS,
      );
  }
  // Move the destination beside the source before transferring its group.
  function applyHandoffs(): void {
    for (const [id, pending] of pendingHandoffs) {
      const { handoff, since } = pending;
      const destination = findDestinationSession(state.sessions, handoff);
      if (!destination) {
        if (!pending.warned && Date.now() - since > HANDOFF_WAIT_MS) {
          pending.warned = true;
          showStatus(
            "The destination session did not register. Check the destination host.",
            "warning",
          );
        }
        continue;
      }
      if (handoffsInFlight.has(id)) continue;
      const newKey = groupMemberKey(destination);
      if (
        !state.order.includes(handoff.memberKey) ||
        !state.order.includes(newKey)
      )
        continue;
      handoffsInFlight.add(id);
      void (async () => {
        try {
          await mutateGroups("/reorder", {
            session: newKey,
            anchor: handoff.memberKey,
            position: "before",
          });
          const sourceGroup = state.groups.find((group) =>
            group.sessions.includes(handoff.memberKey),
          );
          if (sourceGroup) {
            if (!sourceGroup.sessions.includes(newKey))
              await mutateGroups("/assign", {
                session: newKey,
                groupId: sourceGroup.id,
              });
            await mutateGroups("/assign", {
              session: handoff.memberKey,
              groupId: null,
            });
          }
          pendingHandoffs.delete(id);
          dropHandoff(localStorage, id);
          if (shouldSelectDestination(state.selectedSession, handoff))
            selectSession(destination);
          showStatus(`Session continues on ${destination.host_id}`, "ok");
          if (pendingHandoffs.size === 0) {
            clearInterval(handoffTimer);
            handoffTimer = undefined;
          }
        } catch (error) {
          showStatus((error as Error).message, "warning");
        } finally {
          handoffsInFlight.delete(id);
        }
      })();
    }
  }
  const terminalWindow = new TerminalWindow();
  const sessionPane = new SessionPane({
    showStatus,
    openTerminal: (session) => void terminalWindow.open(session),
  });
  const filesPane = new FilesPane(
    { showStatus },
    (session) => sessionPane.cwdFor(session),
    publicOrigin,
  );
  const modelRolesPane = new ModelRolesPane({ showStatus }, (pane) => {
    state.inspector = pane;
    persist();
    render();
  });
  const authPane = new AuthPane({ showStatus });
  const todoPane = new TodoPane();
  let inspectorShell:
    | { tabs: Map<InspectorPane, HTMLButtonElement>; body: HTMLElement }
    | undefined;

  function isCompactLayout(): boolean {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  function setDrawer(
    drawer: "left" | "right",
    open: boolean,
    trigger?: HTMLElement,
  ): void {
    if (drawer === "left") leftDrawerOpen = open;
    else rightDrawerOpen = open;
    closeContextMenu();
    if (open && trigger) drawerTrigger = trigger;
    root.dataset.leftDrawerOpen = String(leftDrawerOpen);
    root.dataset.rightDrawerOpen = String(rightDrawerOpen);
    root
      .querySelector<HTMLButtonElement>("[data-session-drawer-toggle]")
      ?.setAttribute("aria-expanded", String(leftDrawerOpen));
    root
      .querySelector<HTMLButtonElement>("[data-inspector-drawer-toggle]")
      ?.setAttribute("aria-expanded", String(rightDrawerOpen));
    const compact = isCompactLayout();
    for (const [selector, isOpen] of [
      ["[data-session-rail]", leftDrawerOpen],
      ["[data-inspector]", rightDrawerOpen],
    ] as const) {
      const panel = root.querySelector<HTMLElement>(selector);
      if (!panel) continue;
      panel.toggleAttribute("inert", compact && !isOpen);
      if (compact && !isOpen) panel.setAttribute("aria-hidden", "true");
      else panel.removeAttribute("aria-hidden");
    }
    const backdrop = root.querySelector<HTMLButtonElement>(
      "[data-drawer-backdrop]",
    );
    if (backdrop) backdrop.hidden = !leftDrawerOpen && !rightDrawerOpen;
    if (!open && !leftDrawerOpen && !rightDrawerOpen) {
      drawerTrigger?.focus();
      drawerTrigger = null;
    }
    if (open) {
      requestAnimationFrame(() => {
        root
          .querySelector<HTMLButtonElement>(
            drawer === "left"
              ? "[data-session-drawer-close]"
              : "[data-inspector-drawer-close]",
          )
          ?.focus({ preventScroll: true });
      });
    }
  }

  function closeDrawers(): void {
    if (!leftDrawerOpen && !rightDrawerOpen) return;
    leftDrawerOpen = false;
    rightDrawerOpen = false;
    setDrawer("left", false);
  }

  function edgeSwipeOptions(offsetX: () => number): EdgeSwipeOptions {
    return {
      offsetX,
      viewportWidth: () => window.innerWidth,
      enabled: isCompactLayout,
      drawers: () => ({ left: leftDrawerOpen, right: rightDrawerOpen }),
      onSwipe: (action) => {
        const toggle = root.querySelector<HTMLElement>(
          action.endsWith("left")
            ? "[data-session-drawer-toggle]"
            : "[data-inspector-drawer-toggle]",
        );
        setDrawer(
          action.endsWith("left") ? "left" : "right",
          action.startsWith("open"),
          toggle ?? undefined,
        );
      },
    };
  }

  function persist(): void {
    writeWorkspace(localStorage, {
      version: 1,
      selected: state.selected,
      inspector: state.inspector,
    });
  }

  function showStatus(message: string, kind = ""): void {
    const status = root.querySelector("[data-status]");
    if (!status) return;
    status.textContent = message;
    status.className = `status ${kind}`;
  }

  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(path, init);
    const body = await response.json().catch(() => ({}));
    if (!response.ok)
      throw Object.assign(
        new Error(
          typeof body.error === "string"
            ? body.error
            : `Request failed (${response.status})`,
        ),
        { status: response.status },
      );
    return body as T;
  }

  // Each host's list is applied as soon as it arrives, so one slow host
  // never holds back the sessions of the others. A host whose listing is
  // pending or fails keeps its previous list, and a selection on that host is
  // never swapped for another session: only a host that answers without the
  // session can retire it.
  async function loadSessions(): Promise<void> {
    const byHost = new Map<string, CollabSession[]>();
    for (const host of state.hosts) byHost.set(host.hostId, []);
    for (const session of state.sessions)
      byHost.get(session.host_id)?.push(session);
    const settledHosts = new Set<string>();
    const listed = new Set<string>();
    const apply = (): void => {
      state.sessions = state.hosts.flatMap(
        (host) => byHost.get(host.hostId) ?? [],
      );
      // Rooms of sessions a responsive host no longer lists are gone.
      const known = new Set(state.sessions.map(sessionKey));
      for (const entry of [...pool.values()])
        if (
          entry.key !== state.selected &&
          listed.has(entry.session.host_id) &&
          !known.has(entry.key)
        )
          disposePoolEntry(entry.key);
      reconcileSelection();
      render();
    };
    await Promise.all(
      state.hosts.map(async (host) => {
        try {
          const result = await json<{ sessions: CollabSession[] }>(
            `/api/hosts/${encodeURIComponent(host.hostId)}/collab`,
          );
          byHost.set(
            host.hostId,
            keepKnownOmpcLabels(
              byHost.get(host.hostId) ?? [],
              result.sessions.map((session) => ({
                ...session,
                host_id: host.hostId,
              })),
            ),
          );
          listed.add(host.hostId);
          // The hub records identities before the listing returns. Reload in
          // case its change event arrived before the socket opened.
          void loadGroups().catch((error: unknown) =>
            showStatus((error as Error).message, "warning"),
          );
        } catch (error) {
          // A rate-limited listing is retried by the next poll.
          const retried =
            error instanceof Error &&
            "status" in error &&
            error.status === 429;
          if (!retried)
            showStatus(
              `${host.hostId}: ${(error as Error).message}`,
              "warning",
            );
        }
        settledHosts.add(host.hostId);
        if (settledHosts.size < state.hosts.length) apply();
      }),
    );
    listedHosts = listed;
    apply();
    applyHandoffs();
    void importLegacyGroups().catch(() => {});
  }

  function reconcileSelection(): void {
    const remembered = resolveRememberedSession(state.sessions, state.selected);
    // Only a session the user picked is shown. One missing from the listing
    // (room relaunching, host late or offline, session exited) stays shown,
    // or the workspace stays empty; switching to a session the user did not
    // pick would be confusing.
    if (!remembered) return;
    if (
      state.selectedSession &&
      sessionKey(state.selectedSession) === sessionKey(remembered)
    ) {
      // Same room as before this refresh: only update its polled fields
      // (participants, etc.); selectSession() would blank and reload the
      // live iframe for no reason.
      state.selectedSession = remembered;
      return;
    }
    selectSession(remembered);
  }

  async function refresh(): Promise<void> {
    showStatus("Refreshing fleet…");
    state.hosts = await json<HostSummary[]>("/api/hosts");
    await loadSessions();
    render();
    showStatus(
      `${state.sessions.length} Collab session${state.sessions.length === 1 ? "" : "s"} available`,
      "ok",
    );
  }
  async function pollSessions(): Promise<void> {
    // Re-fetch hosts too: a host that registers after page load must appear
    // without a manual reload.
    state.hosts = await json<HostSummary[]>("/api/hosts");
    await loadSessions();
    render();
  }

  function selectSession(session: CollabSession): void {
    const request = ++collabRequest;
    const key = sessionKey(session);
    // A different session invalidates every in-flight capability result.
    const previous = state.selected && pool.get(state.selected);
    if (previous) previous.lastUsed = Date.now();
    // A relaunched room has a new key; its old rooms would only retry.
    const instancePrefix = `${session.host_id}:${session.instanceId}:`;
    for (const entry of [...pool.values()])
      if (entry.key !== key && entry.key.startsWith(instancePrefix))
        disposePoolEntry(entry.key);
    sweepPool();
    state.selected = key;
    unseenIdle.delete(`${session.host_id}:${session.instanceId}`);
    state.selectedSession = session;
    const cached = pool.get(key);
    if (
      cached &&
      cached.access === defaultRequestedAccess(session) &&
      roomUsable(cached)
    ) {
      // A recently used room is still connected; show it as is.
      cached.lastUsed = Date.now();
      cached.session = session;
      state.selectedAccess = cached.access;
      persist();
      render();
      return;
    }
    disposePoolEntry(key);
    state.selectedAccess = null;
    persist();
    render();
    void openCollab(defaultRequestedAccess(session), request);
  }

  function applyGroups(list: GroupList, epoch = groupsEpoch): void {
    if (epoch !== groupsEpoch || list.revision <= groupsRevision) return;
    groupsRevision = list.revision;
    state.groups = list.groups;
    state.order = list.order;
    const rail = root.querySelector("[data-session-rail]");
    if (rail) renderRail(rail);
    applyHandoffs();
  }

  async function loadGroups(): Promise<void> {
    const epoch = groupsEpoch;
    applyGroups(await json<GroupList>("/api/groups"), epoch);
  }

  async function mutateGroups(
    path: string,
    body?: unknown,
    method = "POST",
  ): Promise<void> {
    // A change from this tab must not reach an empty hub before this
    // browser's legacy groups, or their import would be refused.
    await importLegacyGroups(true);
    const epoch = groupsEpoch;
    const list = await json<GroupList>(`/api/groups${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (epoch !== groupsEpoch)
      throw new Error("Hub reconnected during group update. Retry.");
    applyGroups(list, epoch);
  }

  async function changeGroups(
    path: string,
    body?: unknown,
    method = "POST",
  ): Promise<void> {
    try {
      await mutateGroups(path, body, method);
    } catch (error) {
      showStatus((error as Error).message, "warning");
    }
  }

  function setGroup(session: CollabSession, groupId: string | null): void {
    void changeGroups("/assign", { session: groupMemberKey(session), groupId });
  }

  // Uploads groups this browser kept before the hub stored them, once, into
  // a hub with no groups. It waits while a connected host has not listed
  // (see legacyGroupsForImport) and is retried after every session load; a
  // group change in this tab runs it first without waiting. The local copy
  // goes once imported, or when the hub already had groups from another tab
  // or device before this tab's attempt.
  let legacyImport: Promise<void> | undefined;
  async function importLegacyGroups(force = false): Promise<void> {
    while (legacyImport) await legacyImport.catch(() => {});
    legacyImport = runLegacyImport(force);
    try {
      await legacyImport;
    } finally {
      legacyImport = undefined;
    }
  }

  async function runLegacyImport(force: boolean): Promise<void> {
    const legacy = readLegacyGroups(localStorage);
    if (legacy.length === 0) return;
    if (groupsRevision < 0) {
      if (!force) return;
      await loadGroups();
    }
    if (state.groups.length === 0) {
      const waitingHosts = new Set(
        force
          ? []
          : state.hosts
              .map((host) => host.hostId)
              .filter((hostId) => !listedHosts.has(hostId)),
      );
      const groups = legacyGroupsForImport(
        legacy,
        state.sessions,
        waitingHosts,
      );
      if (!groups) return;
      const epoch = groupsEpoch;
      const response = await fetch("/api/groups/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ groups }),
      });
      // 409: the hub got groups elsewhere first; this tab's own changes
      // only follow a settled import.
      if (!response.ok && response.status !== 409)
        throw new Error(
          `Could not import this browser's groups (${response.status})`,
        );
      if (response.ok) applyGroups((await response.json()) as GroupList, epoch);
    }
    dropLegacyGroups(localStorage);
  }

  async function openCollab(
    access: "view" | "control",
    request = ++collabRequest,
  ): Promise<void> {
    const session = state.selectedSession;
    const selectedKey = session && sessionKey(session);
    if (!session || !selectedKey || !canRequestAccess(session, access)) return;
    if (access === "control") {
      await ensureCollabName();
      if (request !== collabRequest) return;
    }
    showStatus(`Requesting ${access} access…`);
    try {
      const result = await json<{ access: string; url: string }>(
        `/api/hosts/${encodeURIComponent(session.host_id)}/collab/${encodeURIComponent(session.instanceId)}/link`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ generation: session.generation, access }),
        },
      );
      if (result.access !== access || typeof result.url !== "string")
        throw new Error("Broker returned an unexpected Collab capability");
      if (
        request !== collabRequest ||
        state.selectedSession === null ||
        sessionKey(state.selectedSession) !== selectedKey
      )
        return;

      // View mode: use the lightweight tail viewer (no full-history replay).
      // Control mode: use the full Collab iframe (needs the composer UI).
      disposePoolEntry(selectedKey);
      if (access === "view") {
        const viewerEl = document.createElement("div");
        poolEl.append(viewerEl);
        const viewer = new CollabTailViewer(viewerEl);
        const entry: PoolEntry = {
          key: selectedKey,
          access,
          session,
          el: viewerEl,
          viewer,
          frame: null,
          url: result.url,
          lastUsed: Date.now(),
        };
        pool.set(selectedKey, entry);
        void viewer.connect(result.url);
      } else {
        const url = collabFrameUrl(
          result.url,
          location.origin,
          session.ompcLabel,
        );
        const frame = document.createElement("iframe");
        frame.className = "collab-frame";
        frame.title = "OMP Collab session";
        frame.referrerPolicy = "no-referrer";
        const entry: PoolEntry = {
          key: selectedKey,
          access,
          session,
          el: frame,
          viewer: null,
          frame,
          url,
          lastUsed: Date.now(),
        };
        pool.set(selectedKey, entry);
        poolEl.append(frame);
        frame.src = url;
      }

      trimPool();
      state.selectedAccess = access;
      render();
      showStatus(
        `${access === "control" ? "Control" : "View"} room opened`,
        "ok",
      );
    } catch (error) {
      if (request !== collabRequest) return;
      const message = (error as Error).message;
      showStatus(
        /generation|stale|not found/i.test(message)
          ? "Session changed on its host. Refresh sessions and retry."
          : message,
        "warning",
      );
    }
  }

  async function exitSession(session: CollabSession): Promise<void> {
    if (
      !window.confirm(
        `Exit "${sessionLabel(session)}"? This closes OMP and its ompc tmux session, if present.`,
      )
    )
      return;
    try {
      await json(
        `${sessionApiBase(session.host_id, session.instanceId)}/exit`,
        { method: "POST" },
      );
      showStatus(`Exit requested for ${sessionLabel(session)}`, "ok");
      disposePoolEntry(sessionKey(session));
      if (state.selected === sessionKey(session)) {
        state.selectedAccess = null;
        render();
      }
      void pollSessions().catch((error: unknown) =>
        showStatus((error as Error).message, "warning"),
      );
    } catch (error) {
      showStatus((error as Error).message, "warning");
    }
  }

  async function forkSession(session: CollabSession): Promise<void> {
    if (
      session.access !== "control" ||
      !session.features?.includes(SESSION_FORK_FEATURE)
    )
      return;
    const requestedName = prompt("Name this forked session");
    if (requestedName === null || !requestedName.trim()) return;
    try {
      const result = await json<{ ok: true; label: string }>(
        `${sessionApiBase(session.host_id, session.instanceId)}/fork`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: requestedName.trim() }),
        },
      );
      showStatus(`Started ${result.label}; waiting for it to register…`, "ok");
      void pollSessions().catch((error: unknown) =>
        showStatus((error as Error).message, "warning"),
      );
    } catch (error) {
      showStatus((error as Error).message, "warning");
    }
  }

  function sessionMenuItems(session: CollabSession): ContextMenuItem[] {
    const items: ContextMenuItem[] = [
      {
        label: "Copy session name",
        onSelect: () => {
          void navigator.clipboard
            .writeText(`${sessionLabel(session)}:${session.host_id}`)
            .then(
              () => showStatus("Session name copied", "ok"),
              () =>
                showStatus("Copy failed — clipboard unavailable", "warning"),
            );
        },
      },
      {
        label: notifyOptIn.has(`${session.host_id}:${session.instanceId}`)
          ? "Disable Notification"
          : "Enable Notification",
        onSelect: () => toggleIdleNotify(session),
      },
      {
        label: "Copy share link",
        disabled: session.access !== "control",
        onSelect: () => {
          const link = buildShareUrl(location.origin, {
            host: session.host_id,
            instance: session.instanceId,
            sessionId: session.sessionId,
            cwd: session.cwd,
            label: session.label,
          });
          void copyText(link).then((ok) =>
            ok
              ? showStatus("Share link copied", "ok")
              : showStatus("Copy failed", "warning"),
          );
        },
      },
    ];
    const current = state.groups.find((group) =>
      group.sessions.includes(groupMemberKey(session)),
    );
    const agent = state.agents.find(
      (candidate) =>
        candidate.id === `${session.host_id}:${session.instanceId}`,
    );
    items.push({
      label: "Fork session",
      disabled:
        session.access !== "control" ||
        !session.features?.includes(SESSION_FORK_FEATURE) ||
        agent?.busy === true,
      onSelect: () => void forkSession(session),
    });
    const transferMenu = sendToHostMenuState(session, agent?.busy === true);
    items.push({
      label: MENU_LABEL,
      disabled: transferMenu.disabled,
      reason: transferMenu.reason,
      onSelect: () => void transferDialog.open(session),
    });
    if (current)
      items.push({
        label: `Remove from "${current.name}"`,
        onSelect: () => setGroup(session, null),
      });
    for (const group of state.groups) {
      if (group.id === current?.id) continue;
      items.push({
        label: `Move to "${group.name}"`,
        onSelect: () => setGroup(session, group.id),
      });
    }
    items.push({
      label: "New group…",
      onSelect: () => {
        const name = prompt("Group name?");
        if (!name?.trim()) return;
        void changeGroups("", { name, session: groupMemberKey(session) });
      },
    });
    items.push({
      label: "Exit session",
      danger: true,
      disabled:
        session.access !== "control" ||
        !session.features?.includes(EXIT_FEATURE),
      onSelect: () => void exitSession(session),
    });
    return items;
  }

  let keyboardMoves = Promise.resolve();

  function renderRail(container: Element): void {
    const rail = container as HTMLElement;
    if (railDragging) {
      railRenderPending = true;
      return;
    }
    railRenderPending = false;
    const focused = document.activeElement as HTMLElement | null;
    const focusKey = rail.contains(focused)
      ? focused?.dataset.orderKey
      : undefined;
    const oldScrollTop = rail.scrollTop;
    const railTop = rail.getBoundingClientRect().top;
    const oldAnchor = Array.from(
      rail.querySelectorAll<HTMLElement>(".session-card"),
    ).find((card) => card.getBoundingClientRect().bottom > railTop);
    const anchorKey = oldAnchor?.dataset.sessionKey;
    const anchorTop = oldAnchor?.getBoundingClientRect().top;
    rail.replaceChildren();
    const drawerHeader = el("div", { className: "drawer-header" });
    drawerHeader.append(el("strong", { text: "Sessions" }));
    const close = el("button", { type: "button", text: "Close" });
    close.dataset.sessionDrawerClose = "";
    drawerHeader.append(close);
    container.append(drawerHeader);
    const addGroup = el("button", {
      className: "quiet",
      text: "+ New project group",
      type: "button",
    });
    (addGroup as HTMLButtonElement).onclick = () => {
      const name = prompt("Group name?");
      if (!name?.trim()) return;
      void changeGroups("", { name });
    };
    container.append(addGroup);
    const groups = groupSessions(state.sessions, state.groups, state.order);
    for (const host of state.hosts) {
      if (!groups.some((group) => !group.custom && group.name === host.hostId))
        groups.push({
          id: `host:${host.hostId}`,
          name: host.hostId,
          custom: false,
          sessions: [],
        });
    }
    for (const group of groups) {
      const section = el("div", { className: "session-group" });
      const heading = el("div", { className: "session-group-heading" });
      heading.append(el("h2", { text: group.name }));
      if (!group.custom) {
        const start = el("button", {
          type: "button",
          text: "+",
          title: `Start session on ${group.name}`,
        }) as HTMLButtonElement;
        start.className = "host-start-session";
        start.setAttribute("aria-label", `Start session on ${group.name}`);
        start.onclick = () =>
          void launcher.open(
            group.name,
            state.sessions.find((session) => session.host_id === group.name)
              ?.cwd,
          );
        heading.append(start);
      } else {
        const remove = el("button", {
          type: "button",
          text: "×",
          title: `Delete group ${group.name}`,
        }) as HTMLButtonElement;
        remove.className = "host-start-session group-delete";
        remove.setAttribute("aria-label", `Delete group ${group.name}`);
        remove.onclick = () => {
          if (
            confirm(
              `Delete group "${group.name}"? Its sessions return to their hosts.`,
            )
          )
            void changeGroups(
              `/${encodeURIComponent(group.id)}`,
              undefined,
              "DELETE",
            );
        };
        heading.append(remove);
      }
      section.append(heading);
      if (group.sessions.length === 0)
        section.append(el("p", { className: "empty", text: "No sessions" }));
      for (const session of group.sessions) {
        const memberKey = groupMemberKey(session);
        const row = el("div", { className: "session-row" });
        row.dataset.memberKey = memberKey;
        const card = el("button", {
          className: `session-card${sessionKey(session) === state.selected ? " selected" : ""}`,
          type: "button",
          title: displayName(session),
        }) as HTMLButtonElement;
        card.dataset.sessionKey = sessionKey(session);
        const agent = state.agents.find(
          (a) => a.id === `${session.host_id}:${session.instanceId}`,
        );
        const busy = agent?.busy;
        if (busy !== undefined) {
          const [stateClass, label] =
            agent?.waiting === true
              ? ["waiting", "Waiting for your answer"]
              : agent?.compacting === true
                ? ["compacting", "Compacting context"]
                : busy
                  ? ["working", "Working"]
                  : ["idle", "Idle"];
          const dot = el("span", {
            className: `activity-dot ${stateClass}${stateClass === "idle" && agent !== undefined && unseenIdle.has(agent.id) ? " unseen" : ""}`,
            title: label,
          });
          // Described rather than named, so the card's accessible name stays
          // the session label.
          dot.setAttribute("aria-hidden", "true");
          card.setAttribute("aria-description", label);
          card.append(dot);
        }
        const notifyId = `${session.host_id}:${session.instanceId}`;
        card.append(
          el("span", {
            className: "session-label",
            text: sessionLabel(session),
          }),
        );
        if (notifyOptIn.has(notifyId))
          card.append(
            el("span", {
              className: "notify-bell",
              text: "🔔",
              title: "Notifies when this session stops",
            }),
          );
        // Control is the norm; only flag the exception.
        if (session.access !== "control")
          card.append(
            el("span", {
              className: `badge ${session.access}`,
              text: session.access,
            }),
          );
        card.onclick = () => {
          // Same rule as the refresh path: re-selecting the room that is
          // already open would blank the iframe and replay its whole history.
          // A selection that never opened (selectedAccess still null) retries.
          const open =
            state.selectedAccess !== null &&
            state.selectedSession !== null &&
            sessionKey(state.selectedSession) === sessionKey(session) &&
            roomUsable(pool.get(sessionKey(session)));
          if (!open) selectSession(session);
          if (isCompactLayout()) closeDrawers();
        };
        card.oncontextmenu = (event) => {
          event.preventDefault();
          openContextMenu(
            event.clientX,
            event.clientY,
            sessionMenuItems(session),
          );
        };
        attachLongPress(card, (x, y) =>
          openContextMenu(x, y, sessionMenuItems(session)),
        );
        row.append(card);
        const handle = el("button", {
          className: "session-drag-handle",
          type: "button",
          text: "⋮⋮",
          title: `Drag ${sessionLabel(session)} to reorder; arrow keys move it`,
        }) as HTMLButtonElement;
        handle.setAttribute(
          "aria-label",
          `Drag ${sessionLabel(session)} to reorder; arrow keys move it`,
        );
        handle.dataset.orderKey = memberKey;
        handle.onpointerdown = (event) => {
          if (event.button !== 0 || group.sessions.length < 2) return;
          event.preventDefault();
          event.stopPropagation();
          closeContextMenu();
          railDragging = true;
          row.classList.add("dragging");
          handle.setPointerCapture(event.pointerId);
          const startX = event.clientX;
          const startY = event.clientY;
          let target: HTMLElement | undefined;
          let position: "before" | "after" = "before";
          let pointerX = startX;
          let pointerY = startY;
          let scrollFrame: number | undefined;
          const clearTarget = () => {
            target?.classList.remove("drop-before", "drop-after");
            target = undefined;
          };
          const updateTarget = () => {
            clearTarget();
            if (Math.hypot(pointerX - startX, pointerY - startY) < 5) return;
            const bounds = section.getBoundingClientRect();
            if (
              pointerX < bounds.left ||
              pointerX > bounds.right ||
              pointerY < bounds.top ||
              pointerY > bounds.bottom
            )
              return;
            target = Array.from(
              section.querySelectorAll<HTMLElement>(".session-row"),
            ).find((candidate) => {
              const rect = candidate.getBoundingClientRect();
              return pointerY >= rect.top && pointerY <= rect.bottom;
            });
            if (!target || target === row) {
              target = undefined;
              return;
            }
            const rect = target.getBoundingClientRect();
            position =
              pointerY < rect.top + rect.height / 2 ? "before" : "after";
            target.classList.add(
              position === "before" ? "drop-before" : "drop-after",
            );
          };
          const scroll = () => {
            scrollFrame = undefined;
            const bounds = rail.getBoundingClientRect();
            const edge = 48;
            if (
              pointerX < bounds.left ||
              pointerX > bounds.right ||
              pointerY < bounds.top ||
              pointerY > bounds.bottom
            )
              return;
            const speed =
              pointerY < bounds.top + edge
                ? -Math.ceil((bounds.top + edge - pointerY) / 4)
                : pointerY > bounds.bottom - edge
                  ? Math.ceil((pointerY - bounds.bottom + edge) / 4)
                  : 0;
            if (!speed) return;
            const previous = rail.scrollTop;
            rail.scrollTop += speed;
            if (rail.scrollTop === previous) return;
            updateTarget();
            scrollFrame = requestAnimationFrame(scroll);
          };
          handle.onpointermove = (move) => {
            if (move.pointerId !== event.pointerId) return;
            pointerX = move.clientX;
            pointerY = move.clientY;
            updateTarget();
            if (
              scrollFrame === undefined &&
              Math.hypot(pointerX - startX, pointerY - startY) >= 5
            )
              scrollFrame = requestAnimationFrame(scroll);
          };
          const finish = (end: PointerEvent, cancelled: boolean) => {
            if (end.pointerId !== event.pointerId) return;
            if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
            const anchor = target?.dataset.memberKey;
            clearTarget();
            row.classList.remove("dragging");
            handle.onpointermove = null;
            handle.onpointerup = null;
            handle.onpointercancel = null;
            handle.onlostpointercapture = null;
            railDragging = false;
            if (railRenderPending) renderRail(rail);
            if (!cancelled && anchor) {
              const current = groupSessions(
                state.sessions,
                state.groups,
                state.order,
              ).find(
                (candidate) =>
                  candidate.id === group.id &&
                  candidate.custom === group.custom,
              );
              const keys = current?.sessions.map(groupMemberKey) ?? [];
              if (keys.includes(memberKey) && keys.includes(anchor))
                void changeGroups("/reorder", {
                  session: memberKey,
                  anchor,
                  position,
                });
            }
          };
          handle.onpointerup = (end) => finish(end, false);
          handle.onpointercancel = (end) => finish(end, true);
          handle.onlostpointercapture = (end) => finish(end, true);
        };
        row.append(handle);
        handle.onkeydown = (event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          const offset = event.key === "ArrowUp" ? -1 : 1;
          keyboardMoves = keyboardMoves
            .then(async () => {
              const current = groupSessions(
                state.sessions,
                state.groups,
                state.order,
              ).find(
                (candidate) =>
                  candidate.id === group.id &&
                  candidate.custom === group.custom,
              );
              const sessions = current?.sessions ?? [];
              const currentIndex = sessions.findIndex(
                (item) => groupMemberKey(item) === memberKey,
              );
              const anchor =
                currentIndex < 0 ? undefined : sessions[currentIndex + offset];
              if (anchor)
                await mutateGroups("/reorder", {
                  session: memberKey,
                  anchor: groupMemberKey(anchor),
                  position: offset < 0 ? "before" : "after",
                });
            })
            .catch((error: unknown) =>
              showStatus((error as Error).message, "warning"),
            );
        };
        section.append(row);
      }
      container.append(section);
    }
    const newAnchor = anchorKey
      ? Array.from(rail.querySelectorAll<HTMLElement>(".session-card")).find(
          (card) => card.dataset.sessionKey === anchorKey,
        )
      : undefined;
    if (newAnchor && anchorTop !== undefined)
      rail.scrollTop += newAnchor.getBoundingClientRect().top - anchorTop;
    else rail.scrollTop = oldScrollTop;
    if (focusKey) {
      const control = Array.from(
        rail.querySelectorAll<HTMLButtonElement>("[data-order-key]"),
      ).find((item) => item.dataset.orderKey === focusKey);
      control?.focus({ preventScroll: true });
      control?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function renderWorkspace(container: Element): void {
    const session = state.selectedSession;
    syncPoolVisibility();
    const signature = workspaceSignature(session, state.selectedAccess);
    if (signature === lastWorkspaceSignature) return;
    lastWorkspaceSignature = signature;
    // The pool element is never detached: removing an iframe from the
    // document unloads its Collab guest.
    if (poolEl.parentElement !== container) container.replaceChildren(poolEl);
    for (const child of Array.from(container.children))
      if (child !== poolEl) child.remove();
    poolEl.hidden = !session;
    if (!session) {
      container.append(
        el("div", {
          className: "empty workspace-empty",
          text: "No live OMP Collab rooms found. Start one on a registered host, then refresh.",
        }),
      );
      return;
    }
    // The Collab iframe (control mode) shows the session title in its own
    // header, so only label the workspace while connecting or for the
    // title-less tail viewer.
    if (state.selectedAccess !== "control") {
      const header = el("header", { className: "workspace-header" });
      const title = el("div", { className: "workspace-title" });
      title.append(
        el("span", {
          className: "workspace-title-text",
          text: `${displayName(session)} · ${session.host_id}`,
        }),
      );
      title.append(
        el("span", {
          className: `badge ${state.selectedAccess ?? "connecting"}`,
          text: state.selectedAccess === "view" ? "view" : "connecting…",
        }),
      );
      header.append(title);
      container.prepend(header);
    }
  }

  // Agents that went idle while the user was elsewhere pulse until opened.
  const unseenIdle = new Set<string>();
  const lastAgentState = new Map<string, string>();
  function agentStateOf(a: AgentSummary): string {
    return a.waiting === true
      ? "waiting"
      : a.compacting === true
        ? "compacting"
        : a.busy
          ? "working"
          : "idle";
  }
  function selectedAgentId(): string | null {
    const s = state.selectedSession;
    return s ? `${s.host_id}:${s.instanceId}` : null;
  }
  function toggleIdleNotify(session: CollabSession): void {
    const id = `${session.host_id}:${session.instanceId}`;
    if (notifyOptIn.delete(id)) {
      showStatus(`Notifications off for ${sessionLabel(session)}`, "ok");
    } else {
      notifyOptIn.add(id);
      if (
        typeof Notification !== "undefined" &&
        Notification.permission === "default"
      )
        void Notification.requestPermission();
      showStatus(`Will notify when ${sessionLabel(session)} stops`, "ok");
    }
    writeOptIns(localStorage, notifyOptIn);
    const rail = root.querySelector("[data-session-rail]");
    if (rail) renderRail(rail);
  }
  function noteAgentTransitions(agents: AgentSummary[]): void {
    const seen = selectedAgentId();
    for (const a of agents) {
      if (a.busy === undefined) continue;
      const now = agentStateOf(a);
      const before = lastAgentState.get(a.id);
      if (before !== undefined && before !== now) {
        if (now === "idle" && a.id !== seen) unseenIdle.add(a.id);
        else unseenIdle.delete(a.id);
        if (
          notifyOptIn.has(a.id) &&
          isNotifiable(before, now) &&
          !(a.id === seen && document.hasFocus())
        ) {
          const session = state.sessions.find(
            (s) => `${s.host_id}:${s.instanceId}` === a.id,
          );
          const name = session ? sessionLabel(session) : a.id;
          void showNotification(
            name,
            now === "waiting" ? "Waiting for your answer" : "Idle",
            a.id,
          );
        }
      }
      lastAgentState.set(a.id, now);
    }
  }
  async function loadAgents(): Promise<void> {
    try {
      const result = await json<{ agents: AgentSummary[] }>("/api/agents");
      noteAgentTransitions(result.agents);
      state.agents = result.agents;
    } catch {
      // Agent activity is auxiliary; preserve the last known rail indicators.
    }
  }
  const INSPECTOR_LABELS: Record<InspectorPane, string> = {
    session: "Session",
    files: "Files",
    agents: "Agents",
    todo: "Todo",
    models: "Roles",
    auth: "Login",
  };

  /** Persistent pane trees stay attached across renders to preserve focus and edit state. */
  function renderInspector(container: Element): void {
    if (!inspectorShell || !container.contains(inspectorShell.body)) {
      container.replaceChildren();
      const drawerHeader = el("div", { className: "drawer-header" });
      drawerHeader.append(el("strong", { text: "Inspector" }));
      const close = el("button", { type: "button", text: "Close" });
      close.dataset.inspectorDrawerClose = "";
      drawerHeader.append(close);
      const tabBar = el("div", { className: "tabs" });
      const tabs = new Map<InspectorPane, HTMLButtonElement>();
      for (const pane of INSPECTOR_PANES) {
        const tab = el("button", {
          text: INSPECTOR_LABELS[pane],
          type: "button",
        }) as HTMLButtonElement;
        tab.dataset.inspectorTab = pane;
        tab.onclick = () => {
          state.inspector = pane;
          persist();
          render();
        };
        tabs.set(pane, tab);
        tabBar.append(tab);
      }
      const body = el("div", { className: "inspector-body" });
      container.append(drawerHeader, tabBar, body);
      inspectorShell = { tabs, body };
    }
    const { tabs, body } = inspectorShell;
    const session = state.selectedSession;
    const authAvailable =
      !!session && supportsAuth(session) && session.access === "control";
    // A persisted Login selection falls back to Session when this session
    // cannot log in, without overwriting the stored choice.
    const inspector =
      state.inspector === "auth" && !authAvailable
        ? "session"
        : state.inspector;
    for (const [pane, tab] of tabs) {
      tab.hidden = pane === "auth" && !authAvailable;
      tab.classList.toggle("active", pane === inspector);
      tab.setAttribute("aria-pressed", String(pane === inspector));
    }
    sessionPane.setSession(state.selectedSession);
    filesPane.setSession(state.selectedSession);
    sessionPane.setActive(inspector === "session");
    modelRolesPane.setSession(state.selectedSession);
    modelRolesPane.setView(inspector === "agents" ? "agents" : "roles");
    modelRolesPane.setActive(inspector === "models" || inspector === "agents");
    filesPane.setActive(inspector === "files");
    authPane.setSession(state.selectedSession);
    authPane.setActive(inspector === "auth");
    todoPane.setSession(state.selectedSession);
    todoPane.setActive(inspector === "todo");
    const pane =
      inspector === "session"
        ? sessionPane.element
        : inspector === "files"
          ? filesPane.element
          : inspector === "todo"
            ? todoPane.element
            : inspector === "auth"
              ? authPane.element
              : modelRolesPane.element;
    if (body.firstElementChild !== pane || body.childElementCount !== 1)
      body.replaceChildren(pane);
  }

  function render(): void {
    const rail = root.querySelector("[data-session-rail]");
    const workspace = root.querySelector("[data-workspace]");
    const inspector = root.querySelector("[data-inspector]");
    if (rail) renderRail(rail);
    if (workspace) renderWorkspace(workspace);
    if (inspector) renderInspector(inspector);
    const selected = state.selectedSession;
    const label = root.querySelector("[data-topbar-session]");
    if (label)
      label.textContent = selected ? sessionLabel(selected) : "No session";
  }

  // Customize the same-origin Collab guest on every frame load (see
  // lib/collab-frame.ts), forward its edge swipes to the drawers, and add
  // the send options (scheduled send, side requests) to a control room.
  root.addEventListener(
    "load",
    (event) => {
      const frame = event.target;
      if (!(frame instanceof HTMLIFrameElement)) return;
      const doc = frame.contentDocument;
      if (!doc?.head) return;
      const entry = poolEntryForFrame(frame);
      const session = entry?.session ?? null;
      const frameIsCurrent = () =>
        entry !== null &&
        doc.location.href === entry.url &&
        pool.get(entry.key) === entry &&
        !!state.selectedSession &&
        sessionKey(state.selectedSession) === entry.key &&
        state.selectedSession.features?.includes("files.temp_upload.v1") ===
          true;
      if (
        entry &&
        session &&
        doc.location.href === entry.url &&
        session.features?.includes("files.temp_upload.v1")
      )
        attachUnsupportedFileDrop(doc, {
          apiBase: sessionApiBase(session.host_id, session.instanceId),
          canUpload: frameIsCurrent,
          onError: (message) => showStatus(message, "warning"),
        });
      customizeCollabFrame(doc, localStorage);
      attachCollabFileLinks(
        doc,
        (path) => filesPane.openFilePath(path),
        () => (session && sessionPane.cwdFor(session)) ?? session?.cwd,
      );
      attachEdgeSwipe(
        doc,
        edgeSwipeOptions(() => frame.getBoundingClientRect().left),
      );
      if (
        entry &&
        session &&
        entry.access === "control" &&
        doc.location.href !== "about:blank"
      )
        attachScheduledSend(
          doc,
          session.features?.includes(SCHEDULE_FEATURE)
            ? scheduleApi(sessionApiBase(session.host_id, session.instanceId))
            : null,
        );
    },
    true,
  );
  attachEdgeSwipe(
    document,
    edgeSwipeOptions(() => 0),
  );

  root.addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("button");
    if (!target) return;
    if (target.matches("[data-session-drawer-toggle]")) {
      setDrawer("left", !leftDrawerOpen, target);
      return;
    }
    if (target.matches("[data-inspector-drawer-toggle]")) {
      setDrawer("right", !rightDrawerOpen, target);
      return;
    }
    if (target.matches("[data-session-drawer-close]")) {
      setDrawer("left", false);
      return;
    }
    if (target.matches("[data-inspector-drawer-close]")) {
      setDrawer("right", false);
      return;
    }
    if (target.matches("[data-drawer-backdrop]")) closeDrawers();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isCompactLayout()) closeDrawers();
  });
  window
    .matchMedia("(min-width: 769px)")
    .addEventListener("change", (event) => {
      if (event.matches) closeDrawers();
    });
  let edgeSwipe:
    | { side: "left" | "right"; x: number; y: number; pointerId: number }
    | undefined;
  root.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || !isCompactLayout()) return;
    const edge = 24;
    if (event.clientX <= edge)
      edgeSwipe = {
        side: "left",
        x: event.clientX,
        y: event.clientY,
        pointerId: event.pointerId,
      };
    else if (event.clientX >= window.innerWidth - edge)
      edgeSwipe = {
        side: "right",
        x: event.clientX,
        y: event.clientY,
        pointerId: event.pointerId,
      };
  });
  root.addEventListener("pointerup", (event) => {
    if (!edgeSwipe || event.pointerId !== edgeSwipe.pointerId) return;
    const swipe = edgeSwipe;
    edgeSwipe = undefined;
    const horizontal = event.clientX - swipe.x;
    const vertical = Math.abs(event.clientY - swipe.y);
    if (vertical > 32 || Math.abs(horizontal) < 72) return;
    if (swipe.side === "left" && horizontal > 0) setDrawer("left", true);
    if (swipe.side === "left" && horizontal < 0) setDrawer("left", false);
    if (swipe.side === "right" && horizontal < 0) setDrawer("right", true);
    if (swipe.side === "right" && horizontal > 0) setDrawer("right", false);
  });
  root.addEventListener("pointercancel", () => {
    edgeSwipe = undefined;
  });
  setDrawer("left", false);

  // A reconnecting agent can emit hundreds of these per second. Run one
  // refresh at a time, then hold off for AGENT_EVENT_REFRESH_MS, folding
  // every event that arrives meanwhile into a single follow-up.
  let agentEventBusy = false;
  let agentEventQueued = false;
  function refreshForAgentEvent(): void {
    if (agentEventBusy) {
      agentEventQueued = true;
      return;
    }
    agentEventBusy = true;
    void Promise.all([refresh(), loadAgents()])
      .then(() => render())
      .catch(() => {})
      .finally(() =>
        setTimeout(() => {
          agentEventBusy = false;
          if (!agentEventQueued) return;
          agentEventQueued = false;
          refreshForAgentEvent();
        }, AGENT_EVENT_REFRESH_MS),
      );
  }

  // Reconnects after the hub restarts or the link drops. Events sent in the
  // gap are not replayed (activity dots in particular), so reconnects reload
  // host, session and agent activity data.
  let reconnectDelay = 1000;
  let hadSocket = false;
  function connectSocket(): void {
    const socket = new WebSocket(
      `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/dashboard`,
    );
    socket.onopen = () => {
      reconnectDelay = 1000;
      if (hadSocket) {
        // Group changes in the gap were missed too, and a restarted hub may
        // number its revisions from a lower value.
        groupsEpoch++;
        groupsRevision = -1;
        refreshForAgentEvent();
      }
      void loadGroups().catch(() => {});
      hadSocket = true;
    };
    socket.onmessage = handleSocketMessage;
    socket.onclose = () => {
      setTimeout(connectSocket, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    };
  }
  function handleSocketMessage(event: MessageEvent): void {
    try {
      const data = JSON.parse(String(event.data)) as {
        event?: string;
        agentId?: string;
        busy?: boolean;
        waiting?: boolean;
        compacting?: boolean;
        revision?: number;
        groups?: WorkspaceGroup[];
        order?: string[];
        transfer?: TransferView;
      };
      if (data.event === "groups.changed") {
        if (
          typeof data.revision === "number" &&
          Array.isArray(data.groups) &&
          Array.isArray(data.order)
        )
          applyGroups({
            revision: data.revision,
            groups: data.groups,
            order: data.order,
          });
        return;
      }
      if (data.event === "transfer.changed") {
        if (data.transfer) transferDialog.onTransferChanged(data.transfer);
        return;
      }
      if (data.event === "agent.activity") {
        // Only the dots change, so redraw the rail and leave the workspace
        // (and its live Collab iframe) alone.
        const agent = state.agents.find((a) => a.id === data.agentId);
        if (agent && typeof data.busy === "boolean") {
          agent.busy = data.busy;
          agent.waiting = data.waiting === true;
          agent.compacting = data.compacting === true;
          noteAgentTransitions([agent]);
          transferDialog.refresh();
          const rail = root.querySelector("[data-session-rail]");
          if (rail) renderRail(rail);
        }
        return;
      }
      if (
        data.event === "agent.registered" ||
        data.event === "agent.disconnected"
      ) {
        // An agent connecting or disconnecting can change host visibility.
        refreshForAgentEvent();
      }
    } catch {
      // ignore malformed frames
    }
  }
  connectSocket();

  setInterval(() => void pollSessions().catch(() => {}), SESSION_POLL_MS);
  void Promise.all([refresh(), loadGroups()])
    // A failed import keeps the legacy copy and is retried after a session load.
    .then(() => importLegacyGroups().catch(() => {}))
    .then(() => loadAgents())
    .then(() => transferDialog.resumeActive().catch(() => {}))
    .then(() => render())
    .catch((error) => showStatus(error.message, "warning"));
}

const params = new URLSearchParams(location.search);
const previewBase = params.get("filePreview");
const previewPath = params.get("path");
if (
  previewBase &&
  previewPath !== null &&
  /^\/api\/hosts\/[^/]+\/sessions\/[^/]+$/.test(previewBase)
) {
  document.querySelector("[data-omp-dashboard]")?.remove();
  const name = previewPath.split("/").pop() || previewPath;
  document.title = name;
  void new FileViewer(true).open({
    name,
    path: previewPath,
    apiBase: new URL(previewBase, location.origin).href,
    publicOrigin: Promise.resolve(null),
  });
} else {
  const root = document.querySelector<HTMLElement>("[data-omp-dashboard]");
  if (root) createDashboard(root);
}

// Offline fallback page for the installed app (see sw.js). Installability
// itself only needs the manifest, so a failed registration is harmless.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
