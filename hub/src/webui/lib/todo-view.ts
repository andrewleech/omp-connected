// Pure display helpers for the inspector's Todo tab.

import type { TodoPhase, TodoStatus } from "./session-api";

/** Status text shown to assistive technology and as the marker's tooltip. */
export const TODO_STATUS_LABELS: Record<TodoStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  completed: "Completed",
  abandoned: "Abandoned",
};

/** One glyph per status, distinct in shape so colour is not the only cue. */
export const TODO_STATUS_MARKERS: Record<TodoStatus, string> = {
  pending: "○",
  in_progress: "▶",
  completed: "✓",
  abandoned: "✕",
};

export interface TodoPhaseSummary {
  name: string;
  done: number;
  total: number;
  /** "done/total", as shown in the phase heading. */
  count: string;
}

/** A task counts as done once completed; an abandoned task is closed but not done. */
export function summarisePhase(phase: TodoPhase): TodoPhaseSummary {
  const total = phase.tasks.length;
  const done = phase.tasks.filter((task) => task.status === "completed").length;
  return { name: phase.name, done, total, count: `${done}/${total}` };
}
