// The inspector's Todo tab: the selected session's built-in omp todo list,
// read-only, grouped by phase with a status marker per task.
//
// One persistent element tree like the other panes. While the tab is showing
// it refreshes every SESSION_REFRESH_MS; the list is rebuilt only when its
// content changes, so scroll position survives the polling.

import { el } from "./dom";
import {
  ApiError,
  LatestResponseGate,
  type SessionTodos,
  type TodoPhase,
  requestJson,
  supportsTodos,
  todosApiUrl,
} from "./session-api";
import { SESSION_REFRESH_MS } from "./session-pane";
import {
  TODO_STATUS_LABELS,
  TODO_STATUS_MARKERS,
  summarisePhase,
} from "./todo-view";
import { type CollabSession, sessionKey } from "./workspace";

export const TODO_EMPTY_TEXT = "No todos.";
export const TODO_UNSUPPORTED_NOTE =
  "This session does not report its todos. Restart it on the current extension.";

export class TodoPane {
  readonly element: HTMLElement;
  readonly #gate = new LatestResponseGate();
  readonly #empty: HTMLElement;
  readonly #note: HTMLElement;
  readonly #list: HTMLElement;
  #session: CollabSession | null = null;
  #key: string | null = null;
  #phases: TodoPhase[] | null = null;
  #signature = "";
  #loadError: string | null = null;
  #unsupported = false;
  #active = false;
  #refreshing = 0;
  #timer: number | undefined;

  constructor() {
    this.element = el("section", { className: "todo-pane" });
    this.element.dataset.todoPane = "";
    this.#empty = el("p", { className: "empty" });
    this.#note = el("p", { className: "pane-note" });
    this.#note.setAttribute("role", "status");
    this.#list = el("div", { className: "todo-list" });
    this.element.append(
      el("h2", { text: "Todo" }),
      this.#empty,
      this.#note,
      this.#list,
    );
    this.#update();
  }

  setSession(session: CollabSession | null): void {
    const key = session ? sessionKey(session) : null;
    const wasSupported = this.#session ? supportsTodos(this.#session) : false;
    this.#session = session;
    if (key !== this.#key) {
      this.#key = key;
      this.#gate.invalidate();
      this.#phases = null;
      this.#signature = "";
      this.#loadError = null;
      this.#unsupported = false;
      this.#list.replaceChildren();
      this.#update();
      if (this.#active) void this.refresh();
      return;
    }
    this.#update();
    if (this.#active && !wasSupported && session && supportsTodos(session))
      void this.refresh();
  }

  /** Refreshes now and every SESSION_REFRESH_MS while the tab is showing. */
  setActive(active: boolean): void {
    if (active === this.#active) return;
    this.#active = active;
    window.clearInterval(this.#timer);
    this.#timer = undefined;
    if (!active) return;
    void this.refresh();
    this.#timer = window.setInterval(() => {
      if (this.#refreshing === 0 && document.visibilityState === "visible")
        void this.refresh();
    }, SESSION_REFRESH_MS);
  }

  async refresh(): Promise<void> {
    const session = this.#session;
    const key = this.#key;
    if (!session || !key || !supportsTodos(session)) return;
    const ticket = this.#gate.begin(key);
    this.#refreshing += 1;
    try {
      const result = await requestJson<SessionTodos>(
        todosApiUrl(session.host_id, session.instanceId),
      );
      if (!this.#gate.accept(ticket, this.#key)) return;
      this.#phases = result.phases;
      this.#loadError = null;
      this.#unsupported = false;
    } catch (error) {
      if (!this.#gate.accept(ticket, this.#key)) return;
      if (error instanceof ApiError && error.status === 501)
        this.#unsupported = true;
      else this.#loadError = (error as Error).message;
    } finally {
      this.#refreshing -= 1;
    }
    this.#update();
  }

  #update(): void {
    const session = this.#session;
    const supported = !!session && supportsTodos(session) && !this.#unsupported;
    const phases = supported ? this.#phases : null;
    const note = !session
      ? null
      : !supported
        ? TODO_UNSUPPORTED_NOTE
        : this.#loadError;
    this.#note.hidden = !note;
    this.#note.classList.toggle("error", supported && !!note);
    this.#note.textContent = note ?? "";
    const emptyText = !session
      ? "Select a session."
      : phases?.length === 0
        ? TODO_EMPTY_TEXT
        : null;
    this.#empty.hidden = emptyText === null;
    this.#empty.textContent = emptyText ?? "";
    this.#list.hidden = !phases?.length;
    const signature = JSON.stringify(phases ?? []);
    if (signature === this.#signature) return;
    this.#signature = signature;
    this.#list.replaceChildren(...(phases ?? []).map(renderPhase));
  }
}

/** One phase: a heading with its done/total count, then its tasks. */
export function renderPhase(phase: TodoPhase): HTMLElement {
  const summary = summarisePhase(phase);
  const section = el("section", { className: "todo-phase" });
  section.dataset.todoPhase = phase.name;
  const heading = el("h3");
  heading.append(
    el("span", { className: "todo-phase-name", text: phase.name }),
    el("span", { className: "todo-count", text: `${summary.count} done` }),
  );
  const tasks = el("ul", { className: "todo-tasks" });
  for (const task of phase.tasks) {
    const item = el("li", { className: "todo-task" });
    item.dataset.todoStatus = task.status;
    const marker = el("span", {
      className: "todo-marker",
      text: TODO_STATUS_MARKERS[task.status],
    });
    marker.setAttribute("aria-hidden", "true");
    item.append(
      marker,
      el("span", {
        className: "todo-status-text",
        text: `${TODO_STATUS_LABELS[task.status]}: `,
      }),
      el("span", { className: "todo-content", text: task.content }),
    );
    tasks.append(item);
  }
  section.append(heading, tasks);
  return section;
}
