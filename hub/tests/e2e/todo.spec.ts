import { expect, test } from "@playwright/test";

test("Todo tab shows phases with counts and a status marker and text per task", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Todo", exact: true }).click();
  const pane = page.locator("[data-todo-pane]");

  const build = pane.locator('[data-todo-phase="Build"]');
  await expect(build.getByRole("heading")).toContainText("Build");
  await expect(build.getByRole("heading")).toContainText("1/4 done");
  const tasks = build.getByRole("listitem");
  await expect(tasks).toHaveCount(4);
  const expected = [
    ["completed", "✓", "Completed: Add the RPC"],
    ["in_progress", "▶", "In progress: Add the pane"],
    ["pending", "○", "Pending: Write the tests"],
    ["abandoned", "✕", "Abandoned: Keep the old path"],
  ] as const;
  for (const [index, [status, marker, text]] of expected.entries()) {
    const task = tasks.nth(index);
    await expect(task).toHaveAttribute("data-todo-status", status);
    await expect(task.locator(".todo-marker")).toHaveText(marker);
    await expect(task).toHaveText(`${marker}${text}`);
  }

  const ship = pane.locator('[data-todo-phase="Ship"]');
  await expect(ship.getByRole("heading")).toContainText("0/1 done");
  await expect(ship.getByRole("listitem")).toHaveText(
    "○Pending: Cut the release",
  );
  await expect(pane.getByText("No todos.")).toBeHidden();
});

test("Todo tab says so when the session has no todos", async ({ page }) => {
  await page.route("**/api/hosts/*/sessions/*/todos", (route) =>
    route.fulfill({ json: { phases: [] } }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Todo", exact: true }).click();
  const pane = page.locator("[data-todo-pane]");
  await expect(pane.getByText("No todos.")).toBeVisible();
  await expect(pane.locator("[data-todo-phase]")).toHaveCount(0);
});

test("Todo tab explains when the session's extension does not report todos", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: /^viewer view$/i }).click();
  await page.getByRole("button", { name: "Todo", exact: true }).click();
  await expect(page.locator("[data-todo-pane] .pane-note")).toContainText(
    "does not report its todos",
  );
});

test("the selected Todo tab survives a reload", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Todo", exact: true }).click();
  await expect(page.locator("[data-todo-phase]")).toHaveCount(2);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Todo", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-todo-phase]")).toHaveCount(2);
});
