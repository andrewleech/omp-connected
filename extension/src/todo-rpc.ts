// The session's built-in omp todo list, replayed from the active branch of the
// session journal. omp keeps no separate store: the latest durable snapshot on
// the branch is the list, either a successful state-changing `todo` tool result
// or a `/todo` edit by the user (a `user_todo_edit` custom entry).

import { isRecord } from "./transfer/hub-client.js";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

/** The journal entry fields the replay reads. */
interface JournalEntry {
  type?: string;
  customType?: string;
  data?: unknown;
  message?: {
    role?: string;
    toolName?: string;
    isError?: boolean;
    details?: { op?: unknown; phases?: unknown };
  };
}

const USER_TODO_EDIT_CUSTOM_TYPE = "user_todo_edit";
const STATUSES: readonly string[] = [
  "pending",
  "in_progress",
  "completed",
  "abandoned",
];

/** Keeps content and status only; the retired `blocked` status and any unknown status read as `pending`. */
function cleanPhases(phases: unknown[]): TodoPhase[] {
  const result: TodoPhase[] = [];
  for (const phase of phases) {
    if (
      !isRecord(phase) ||
      typeof phase.name !== "string" ||
      !Array.isArray(phase.tasks)
    )
      continue;
    const tasks: TodoItem[] = [];
    for (const task of phase.tasks) {
      if (!isRecord(task) || typeof task.content !== "string") continue;
      const status =
        typeof task.status === "string" && STATUSES.includes(task.status)
          ? task.status
          : "pending";
      tasks.push({ content: task.content, status: status as TodoStatus });
    }
    result.push({ name: phase.name, tasks });
  }
  return result;
}

/** The snapshot an entry carries, or undefined when it is not a canonical todo entry. */
function snapshotOf(entry: JournalEntry): TodoPhase[] | undefined {
  if (
    entry.type === "custom" &&
    entry.customType === USER_TODO_EDIT_CUSTOM_TYPE
  ) {
    const phases = isRecord(entry.data) ? entry.data.phases : undefined;
    return Array.isArray(phases) ? cleanPhases(phases) : undefined;
  }
  if (entry.type !== "message") return undefined;
  const message = entry.message;
  if (
    message?.role !== "toolResult" ||
    message.toolName !== "todo" ||
    message.isError
  )
    return undefined;
  if (message.details?.op === "view") return undefined;
  const phases = message.details?.phases;
  return Array.isArray(phases) ? cleanPhases(phases) : undefined;
}

/** The latest canonical todo list on the branch (entries in journal order); empty when there is none. */
export function latestTodoPhases(branch: readonly unknown[]): TodoPhase[] {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!isRecord(entry)) continue;
    const phases = snapshotOf(entry as JournalEntry);
    if (phases) return phases;
  }
  return [];
}
