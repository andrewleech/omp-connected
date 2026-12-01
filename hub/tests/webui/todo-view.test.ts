import { describe, expect, test } from "bun:test";
import type { TodoPhase, TodoStatus } from "@/webui/lib/session-api";
import {
  TODO_STATUS_LABELS,
  TODO_STATUS_MARKERS,
  summarisePhase,
} from "@/webui/lib/todo-view";

const STATUSES: TodoStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "abandoned",
];

describe("todo view", () => {
  test("every status has its own marker and label", () => {
    expect(new Set(STATUSES.map((s) => TODO_STATUS_MARKERS[s])).size).toBe(4);
    expect(new Set(STATUSES.map((s) => TODO_STATUS_LABELS[s])).size).toBe(4);
    for (const status of STATUSES) {
      expect(TODO_STATUS_MARKERS[status]).not.toBe("");
      expect(TODO_STATUS_LABELS[status]).not.toBe("");
    }
  });

  test("a phase counts only completed tasks as done", () => {
    const phase: TodoPhase = {
      name: "Build",
      tasks: [
        { content: "a", status: "completed" },
        { content: "b", status: "in_progress" },
        { content: "c", status: "abandoned" },
        { content: "d", status: "pending" },
        { content: "e", status: "completed" },
      ],
    };
    expect(summarisePhase(phase)).toEqual({
      name: "Build",
      done: 2,
      total: 5,
      count: "2/5",
    });
  });

  test("a phase without tasks counts 0/0", () => {
    expect(summarisePhase({ name: "Empty", tasks: [] }).count).toBe("0/0");
  });
});
