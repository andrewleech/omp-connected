import { type Locator, type Page, expect, test } from "@playwright/test";

const PLAN_URL = "**/api/hosts/writer/sessions/writer-room/transfer/plan";

/** Opens the writer's context menu once the agent is idle; returns the Send to host item. */
async function openTransferMenu(page: Page) {
  await page.goto("/");
  const card = page.locator('.session-card[title="Writable room"]');
  // The fixture's agent starts busy, which disables the menu item.
  await expect(card).toHaveAttribute("aria-description", "Working");
  await page.request.post("/__activity?busy=0");
  await expect(card).toHaveAttribute("aria-description", "Idle");
  await card.click({ button: "right" });
  return page.getByRole("button", { name: "Send to host", exact: true });
}

/** Opens the dialog, picks the destination and waits for the conflict box. */
async function planToBuildbox(page: Page) {
  const item = await openTransferMenu(page);
  await expect(item).toBeVisible();
  await expect(item).toBeEnabled();
  await item.click();
  const dialog = page.locator("dialog[data-transfer-dialog]");
  await expect(dialog).toBeVisible();
  await dialog.locator("select.transfer-host").selectOption("buildbox-host");
  await expect(dialog.locator(".transfer-conflict-box")).toBeVisible();
  return dialog;
}

const choice = (dialog: Locator, value: string) =>
  dialog.locator(`input[name="transfer-project-choice"][value="${value}"]`);

test("the conflict box offers three choices and gates Update on its preview", async ({
  page,
}) => {
  const planRequests: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/transfer/plan"))
      planRequests.push(request.postDataJSON());
  });
  // Hold the Update plan so the loading state can be observed.
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  await page.route(PLAN_URL, async (route) => {
    const body = route.request().postDataJSON() as { projectMode?: string };
    if (body.projectMode === "update") await gate;
    await route.continue();
  });

  const dialog = await planToBuildbox(page);
  await expect(dialog.locator("h2")).toContainText("to another host");
  await expect(dialog.locator(".transfer-conflict-box legend")).toHaveText(
    "The project already exists at /home/dev/writer",
  );

  const labels = dialog.locator(".transfer-choice");
  await expect(labels).toHaveCount(3);
  await expect(labels.nth(0)).toContainText("Update project");
  await expect(labels.nth(1)).toContainText("Send the session only");
  await expect(labels.nth(2)).toContainText("Cancel");
  await expect(choice(dialog, "session-only")).toBeChecked();
  await expect(choice(dialog, "update")).not.toBeChecked();
  await expect(choice(dialog, "cancel")).not.toBeChecked();
  await expect(dialog.locator(".transfer-preview")).toHaveCount(0);
  const actions = dialog.locator(".transfer-actions");
  await expect(
    actions.getByRole("button", {
      name: "Send session only to buildbox",
      exact: true,
    }),
  ).toBeEnabled();

  await choice(dialog, "update").click();
  const update = actions.getByRole("button", {
    name: "Update project and send to buildbox",
    exact: true,
  });
  await expect(dialog.locator(".transfer-project .transfer-note")).toHaveText(
    "Loading the project preview…",
  );
  await expect(dialog.locator(".transfer-preview")).toHaveCount(0);
  await expect(update).toBeDisabled();

  release();
  const preview = dialog.locator(".transfer-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("Change preview");
  await expect(preview).toContainText(
    "2 additions, 1 replacement, 0 mode changes, 3 destination-only entries kept, 1.5 KiB to copy",
  );
  await expect(choice(dialog, "update")).toBeChecked();
  await expect(update).toBeEnabled();
  expect(planRequests).toEqual([
    { destination: "buildbox-host" },
    { destination: "buildbox-host", projectMode: "update" },
  ]);
});

test("choosing Cancel closes the dialog without committing", async ({
  page,
}) => {
  const commits: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/transfer/commit")) commits.push(request.url());
  });
  const dialog = await planToBuildbox(page);

  await choice(dialog, "cancel").click();
  await expect(choice(dialog, "cancel")).toBeChecked();
  await dialog
    .locator(".transfer-actions")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();

  await expect(dialog).toBeHidden();
  expect(commits).toEqual([]);
  expect(await (await page.request.get("/api/transfers")).json()).toEqual([]);
});

test("committing an update shows progress until the transfer completes", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const dialog = await planToBuildbox(page);

  await choice(dialog, "update").click();
  await expect(dialog.locator(".transfer-preview")).toBeVisible();
  const send = dialog.locator(".transfer-actions").getByRole("button", {
    name: "Update project and send to buildbox",
    exact: true,
  });
  await expect(send).toBeEnabled();

  const committed = page.waitForRequest((request) =>
    request.url().endsWith("/transfer/commit"),
  );
  await send.click();
  expect((await committed).postDataJSON()).toEqual({
    destination: "buildbox-host",
    planId: expect.stringMatching(/^plan-\d+$/),
    planDigest: expect.stringMatching(/^digest-\d+$/),
    projectMode: "update",
    acceptIncomplete: false,
  });

  await expect(dialog.locator("h2")).toHaveText("Sending to buildbox");
  const timeline = dialog.locator(".transfer-timeline");
  await expect(timeline).toBeVisible();
  await expect(timeline.locator('li[aria-current="step"]')).toContainText(
    "Stopping the source session",
  );
  await expect(dialog).toContainText("Copying project");

  const completed = timeline.locator("li", { hasText: "Completed" });
  await expect(completed).toHaveAttribute("data-status", "done", {
    timeout: 30_000,
  });
  await expect(timeline.locator('li[data-status="done"]')).toHaveCount(8);
  await expect(timeline.locator('li[aria-current="step"]')).toHaveCount(0);
  await expect(dialog).toContainText(
    "The session now runs on the destination.",
  );
  await expect(dialog).not.toContainText("Copying project");
});

test("handoff waits for observed order and retries a failed reorder before moving the group", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  let observeDestination = false;
  await page.route("**/api/hosts/viewer/collab", async (route) => {
    if (!observeDestination) {
      await route.fulfill({
        json: {
          sessions: [
            {
              instanceId: "viewer-room",
              generation: 1,
              access: "view",
              startedAt: 1,
              sessionName: "Read-only room",
              sessionId: "sess-fixture-1",
              cwd: "/work/viewer",
              participants: 1,
              features: ["session.model_roles.v1"],
            },
          ],
        },
      });
      return;
    }
    const response = await route.fetch();
    const body = (await response.json()) as {
      sessions: Record<string, unknown>[];
    };
    for (const session of body.sessions) session.sessionId = "sess-fixture-1";
    await route.fulfill({ response, json: body });
  });

  const failedReorder = Promise.withResolvers<void>();
  const releaseFailure = Promise.withResolvers<void>();
  const moves: unknown[] = [];
  await page.route("**/api/groups/reorder", async (route) => {
    moves.push(route.request().postDataJSON());
    if (moves.length === 1) {
      failedReorder.resolve();
      await releaseFailure.promise;
      await route.fulfill({ status: 503, json: { error: "write failed" } });
      return;
    }
    await route.continue();
  });

  await openTransferMenu(page);
  page.once("dialog", (dialog) => void dialog.accept("Project"));
  await page.getByRole("button", { name: "New group…", exact: true }).click();
  const project = page.locator(".session-group").filter({
    has: page.getByRole("heading", { name: "Project", exact: true }),
  });
  await expect(
    project.locator('.session-card[title="Writable room"]'),
  ).toBeVisible();
  await page
    .locator('.session-card[title="Writable room"]')
    .click({ button: "right" });
  await page.getByRole("button", { name: "Send to host", exact: true }).click();
  const dialog = page.locator("dialog[data-transfer-dialog]");
  await dialog.locator("select.transfer-host").selectOption("viewer");
  await expect(dialog.locator(".transfer-conflict-box")).toBeVisible();
  await dialog
    .locator(".transfer-actions")
    .getByRole("button", {
      name: "Send session only to viewer",
      exact: true,
    })
    .click();
  await expect(dialog.locator("li", { hasText: "Completed" })).toHaveAttribute(
    "data-status",
    "done",
    { timeout: 30_000 },
  );
  const handoffKey = "omp-hub-transfer-handoffs/v1";
  await expect
    .poll(() =>
      page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "[]").length,
        handoffKey,
      ),
    )
    .toBe(1);
  expect(moves).toEqual([]);

  observeDestination = true;
  await failedReorder.promise;
  expect(moves[0]).toEqual({
    session: "viewer:instance:viewer-room",
    anchor: "writer:label:writer",
    position: "before",
  });
  await expect(
    project.locator('.session-card[title="Writable room"]'),
  ).toBeVisible();
  await expect(
    project.locator('.session-card[title="Read-only room"]'),
  ).toHaveCount(0);
  releaseFailure.resolve();

  await expect
    .poll(() => moves.length, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2);
  await expect(
    project.locator('.session-card[title="Read-only room"]'),
  ).toBeVisible();
  await expect(
    project.locator('.session-card[title="Writable room"]'),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "[]").length,
        handoffKey,
      ),
    )
    .toBe(0);
  const state = (await (await request.get("/api/groups")).json()) as {
    order: string[];
    groups: { name: string; sessions: string[] }[];
  };
  expect(state.order).toEqual([
    "viewer:instance:viewer-room",
    "writer:label:writer",
  ]);
  expect(
    state.groups.find((group) => group.name === "Project")?.sessions,
  ).toEqual(["viewer:instance:viewer-room"]);
});

const OFFLINE = {
  hostId: "offline-host",
  label: "offline-host",
  available: false,
  reason: "omp-connected not installed",
};

async function openDialog(page: Page) {
  const item = await openTransferMenu(page);
  await item.click();
  const dialog = page.locator("dialog[data-transfer-dialog]");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("the destination is a dropdown of hub hosts with unavailable ones disabled", async ({
  page,
}) => {
  const dialog = await openDialog(page);
  const host = dialog.locator("select.transfer-host");
  await expect(host.locator("option")).toHaveText([
    "Choose a host…",
    "buildbox",
    "viewer",
    `offline-host (unavailable: ${OFFLINE.reason})`,
  ]);
  await expect(
    host.locator("option", { hasText: "offline-host" }),
  ).toHaveAttribute("disabled", "");
  await expect(host.locator("option", { hasText: "buildbox" })).toBeEnabled();
  await expect(host).toBeEnabled();
  await expect(dialog.locator(".transfer-path")).toBeHidden();
  await expect(dialog.getByText("No other host is available")).toHaveCount(0);
});

test("with no available host the dialog tells the user to update the destination", async ({
  page,
}) => {
  await page.route("**/transfer/destinations", (route) =>
    route.fulfill({ json: [OFFLINE] }),
  );
  const dialog = await openDialog(page);
  await expect(dialog).toContainText(
    "No other host is available to receive this session.",
  );
  await expect(dialog).toContainText(
    "Install or update omp-connected there and restart ompc.",
  );
  await expect(dialog.locator("select.transfer-host")).toBeDisabled();
});

test("the destination path is pre-filled, shows the home and re-plans when edited", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const planRequests: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/transfer/plan"))
      planRequests.push(request.postDataJSON());
  });
  const dialog = await planToBuildbox(page);
  const path = dialog.locator(".transfer-path");
  await expect(path).toHaveValue("/home/dev/writer");
  await expect(dialog.locator(".transfer-home")).toHaveText(
    "Home there: /home/dev",
  );
  expect(planRequests).toEqual([{ destination: "buildbox-host" }]);

  await path.fill("/home/dev/other");
  await expect(dialog.locator(".transfer-project")).toContainText(
    "The project will be created at /home/dev/other",
  );
  await expect(dialog.locator(".transfer-conflict-box")).toHaveCount(0);
  await expect(path).toHaveValue("/home/dev/other");
  expect(planRequests).toEqual([
    { destination: "buildbox-host" },
    { destination: "buildbox-host", destinationPath: "/home/dev/other" },
  ]);

  const committed = page.waitForRequest((request) =>
    request.url().endsWith("/transfer/commit"),
  );
  await dialog
    .locator(".transfer-actions")
    .getByRole("button", { name: "Send to buildbox", exact: true })
    .click();
  expect((await committed).postDataJSON()).toEqual({
    destination: "buildbox-host",
    destinationPath: "/home/dev/other",
    planId: expect.stringMatching(/^plan-\d+$/),
    planDigest: expect.stringMatching(/^digest-\d+$/),
    projectMode: "create",
    acceptIncomplete: false,
  });
  await expect(dialog.locator("h2")).toHaveText("Sending to buildbox");
});

test("choosing another host plans with that host and its default path", async ({
  page,
}) => {
  const planRequests: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/transfer/plan"))
      planRequests.push(request.postDataJSON());
  });
  const dialog = await planToBuildbox(page);
  const path = dialog.locator(".transfer-path");
  await expect(path).toHaveValue("/home/dev/writer");
  await dialog.locator("select.transfer-host").selectOption("viewer");
  await expect(path).toHaveValue("/home/viewer/writer");
  await expect(dialog.locator(".transfer-home")).toHaveText(
    "Home there: /home/viewer",
  );
  expect(planRequests).toEqual([
    { destination: "buildbox-host" },
    { destination: "viewer" },
  ]);
});

test("an invalid path shows the hub's error and can be corrected", async ({
  page,
}) => {
  const dialog = await planToBuildbox(page);
  const path = dialog.locator(".transfer-path");
  await path.fill("elsewhere");
  await expect(dialog.locator(".transfer-note.error")).toContainText(
    "elsewhere is not an absolute path",
  );
  await expect(path).toHaveValue("elsewhere");
  await expect(path).toBeEnabled();
  await expect(dialog.locator(".transfer-conflict-box")).toHaveCount(0);

  await path.fill("/home/dev/writer");
  await expect(dialog.locator(".transfer-conflict-box")).toBeVisible();
});

test("the path box is filled even when planning fails", async ({ page }) => {
  await page.route(PLAN_URL, (route) =>
    route.fulfill({ status: 502, json: { error: "The host did not answer." } }),
  );
  const item = await openTransferMenu(page);
  await item.click();
  const dialog = page.locator("dialog[data-transfer-dialog]");
  await expect(dialog).toBeVisible();
  await dialog.locator("select.transfer-host").selectOption("buildbox-host");
  await expect(dialog.locator(".transfer-note.error")).toContainText(
    "The host did not answer.",
  );
  const path = dialog.locator(".transfer-path");
  await expect(path).toHaveValue("/work/writer");
  await expect(path).toBeEnabled();
});

test("a late plan answer for an older path is dropped", async ({ page }) => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  await page.route(PLAN_URL, async (route) => {
    const body = route.request().postDataJSON() as {
      destinationPath?: string;
    };
    if (body.destinationPath === "/home/dev/first") await gate;
    await route.continue();
  });
  const dialog = await planToBuildbox(page);
  const path = dialog.locator(".transfer-path");
  await path.fill("/home/dev/first");
  await page.waitForRequest(
    (request) =>
      request.url().endsWith("/transfer/plan") &&
      request.postDataJSON()?.destinationPath === "/home/dev/first",
  );
  await path.fill("/home/dev/second");
  await expect(dialog.locator(".transfer-project")).toContainText(
    "/home/dev/second",
  );
  release();
  // The held answer for the first path arrives after the second one.
  await page.waitForTimeout(500);
  await expect(path).toHaveValue("/home/dev/second");
  await expect(dialog.locator(".transfer-project")).toContainText(
    "/home/dev/second",
  );
  await expect(dialog.locator(".transfer-project")).not.toContainText(
    "/home/dev/first",
  );
});
