import { expect, test } from "bun:test";
import { latestTodoPhases } from "../../src/todo-rpc.js";

function toolResult(phases: unknown, extra: { op?: string; isError?: boolean; toolName?: string } = {}) {
	return {
		type: "message",
		message: {
			role: "toolResult",
			toolName: extra.toolName ?? "todo",
			isError: extra.isError ?? false,
			details: { op: extra.op ?? "init", phases },
		},
	};
}

function userEdit(phases: unknown) {
	return { type: "custom", customType: "user_todo_edit", data: { phases } };
}

const first = [{ name: "Plan", tasks: [{ content: "Write spec", status: "in_progress" }] }];
const second = [
	{
		name: "Build",
		tasks: [
			{ content: "Add RPC", status: "completed" },
			{ content: "Add pane", status: "in_progress" },
			{ content: "Drop old path", status: "abandoned" },
		],
	},
	{ name: "Ship", tasks: [{ content: "Release", status: "pending" }] },
];

test("an empty branch has no todos", () => {
	expect(latestTodoPhases([])).toEqual([]);
});

test("a branch without todo entries has no todos", () => {
	expect(
		latestTodoPhases([
			{ type: "message", message: { role: "user", content: "hi" } },
			{ type: "message", message: { role: "assistant", content: [] } },
			{ type: "custom", customType: "other", data: { phases: first } },
		]),
	).toEqual([]);
});

test("the latest canonical snapshot wins", () => {
	expect(latestTodoPhases([toolResult(first), toolResult(second, { op: "done" })])).toEqual(second);
});

test("an empty snapshot clears the list", () => {
	expect(latestTodoPhases([toolResult(first), toolResult([], { op: "rm" })])).toEqual([]);
});

test("view results do not replace the list", () => {
	expect(latestTodoPhases([toolResult(first), toolResult(second, { op: "view" })])).toEqual(first);
});

test("errored results do not replace the list", () => {
	expect(latestTodoPhases([toolResult(first), toolResult(second, { op: "done", isError: true })])).toEqual(first);
});

test("results of other tools do not replace the list", () => {
	expect(latestTodoPhases([toolResult(first), toolResult(second, { toolName: "bash" })])).toEqual(first);
});

test("results without a phases array do not replace the list", () => {
	expect(latestTodoPhases([toolResult(first), toolResult(undefined), toolResult("nope")])).toEqual(first);
});

test("a user edit after a tool result wins, and a later tool result wins over the edit", () => {
	expect(latestTodoPhases([toolResult(first), userEdit(second)])).toEqual(second);
	expect(latestTodoPhases([userEdit(second), toolResult(first, { op: "start" })])).toEqual(first);
});

test("a user edit without a phases array is ignored", () => {
	expect(latestTodoPhases([toolResult(first), { type: "custom", customType: "user_todo_edit", data: {} }])).toEqual(
		first,
	);
});

test("the retired blocked status reads as pending and extra fields are dropped", () => {
	const phases = [{ name: "Old", tasks: [{ content: "Stuck", status: "blocked", note: "x" }], extra: 1 }];
	expect(latestTodoPhases([toolResult(phases)])).toEqual([
		{ name: "Old", tasks: [{ content: "Stuck", status: "pending" }] },
	]);
});

test("malformed phases and tasks are dropped and unknown statuses read as pending", () => {
	const phases = [
		null,
		{ name: 3, tasks: [] },
		{ name: "No tasks array" },
		{ name: "Ok", tasks: [null, { content: 1, status: "pending" }, { content: "Keep", status: "weird" }] },
	];
	expect(latestTodoPhases([toolResult(phases)])).toEqual([
		{ name: "Ok", tasks: [{ content: "Keep", status: "pending" }] },
	]);
});

test("the result does not alias the journal entry", () => {
	const entry = toolResult(first);
	const phases = latestTodoPhases([entry]);
	phases[0]?.tasks.push({ content: "Added", status: "pending" });
	expect(first[0]?.tasks).toHaveLength(1);
});
