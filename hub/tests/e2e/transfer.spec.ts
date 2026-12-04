import { type Page, expect, test } from "@playwright/test";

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

/** Opens the dialog, picks the destination and waits for the plan. */
async function planToBuildbox(page: Page) {
  const item = await openTransferMenu(page);
  await expect(item).toBeVisible();
  await expect(item).toBeEnabled();
  await item.click();
  const dialog = page.locator("dialog[data-transfer-dialog]");
  await expect(dialog).toBeVisible();
  await dialog.locator("select.transfer-host").selectOption("buildbox-host");
  await expect(dialog.locator(".transfer-files")).toBeVisible();
  return dialog;
}

const FILE = "2026-01-01T00-00-00-000Z_sess-fixture-1";
const DIR = "/home/dev/.omp/agent/sessions/-home-dev-writer";

test("the plan lists the session files, where they go and the notes", async ({
  page,
}) => {
  const planRequests: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/transfer/plan"))
      planRequests.push(request.postDataJSON());
  });
  const dialog = await planToBuildbox(page);
  await expect(dialog.locator("h2")).toContainText("to another host");

  const files = dialog.locator(".transfer-files");
  await expect(files.locator("li")).toHaveText([
    `${FILE}.jsonl (1.0 MiB)`,
    `${FILE}/ (4 files, 512 KiB)`,
    "Images (2, 512 KiB)",
  ]);
  await expect(files.locator("p")).toHaveText([
    `Goes to: ${DIR}/${FILE}.jsonl`,
    `Goes to: ${DIR}/${FILE}`,
    "Goes to: /home/dev/.omp/agent/blobs",
  ]);
  await expect(dialog.locator(".transfer-project")).toContainText(
    "The project will be copied when you send. Its size and conflicts are not checked during planning.",
  );
  await expect(dialog.locator(".transfer-project")).toContainText(
    "Existing destination files are not overwritten. Conflicting files cause the transfer to fail; project files already copied remain after rollback.",
  );
  await expect(dialog.locator(".transfer-project")).toContainText(
    "The entire project is copied, including hidden files, untracked files, Git data and dependencies. It may be large or contain secrets.",
  );
  await expect(dialog.locator(".transfer-note.warning")).toHaveText([
    "The original stays where it is.",
  ]);
  await expect(dialog.locator(".transfer-note.error")).toHaveCount(0);
  await expect(
    dialog
      .locator(".transfer-actions")
      .getByRole("button", { name: "Send to buildbox", exact: true }),
  ).toBeEnabled();
  expect(planRequests).toEqual([{ destination: "buildbox-host" }]);
  await expect(dialog.locator(".transfer-note.info")).toHaveText([
    "The project folder already exists there.",
  ]);
});

test("committing shows progress until the transfer completes", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const dialog = await planToBuildbox(page);

  const send = dialog.locator(".transfer-actions").getByRole("button", {
    name: "Send to buildbox",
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
    acceptIncomplete: false,
  });

  await expect(dialog.locator("h2")).toHaveText("Sending to buildbox");
  const timeline = dialog.locator(".transfer-timeline");
  await expect(timeline).toBeVisible();
  await expect(timeline.locator('li[aria-current="step"]')).toContainText(
    "Stopping the source session",
  );
  await expect(dialog).toContainText("Copying session files");

  const completed = timeline.locator("li", { hasText: "Completed" });
  await expect(completed).toHaveAttribute("data-status", "done", {
    timeout: 30_000,
  });
  await expect(timeline.locator('li[data-status="done"]')).toHaveCount(8);
  await expect(timeline.locator('li[aria-current="step"]')).toHaveCount(0);
  await expect(dialog).toContainText(
    "The session now runs on the destination.",
  );
  await expect(dialog).not.toContainText("Copying session files");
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
  await expect(dialog.locator(".transfer-files")).toBeVisible();
  await dialog
    .locator(".transfer-actions")
    .getByRole("button", { name: "Send to viewer", exact: true })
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
  await expect(dialog.locator(".transfer-note.info")).toHaveCount(0);
  await expect(dialog.locator(".transfer-note.warning")).toHaveText([
    "The original stays where it is.",
  ]);
  await expect(dialog.locator(".transfer-files")).toContainText(
    "Goes to: /home/dev/.omp/agent/sessions/-home-dev-other/",
  );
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
    acceptIncomplete: false,
  });
  await expect(dialog.locator("h2")).toHaveText("Sending to buildbox");
});

test("files the session refers to are one collapsed warning that does not block Send", async ({
  page,
}) => {
  const dialog = await planToBuildbox(page);
  await dialog.locator(".transfer-path").fill("/home/dev/refs");
  const refs = dialog.locator("details.transfer-note.warning");
  await expect(refs.locator("summary")).toHaveText(
    "The session refers to 7 files outside its archive.",
  );
  await expect(refs).not.toHaveAttribute("open", "");
  await refs.locator("summary").click();
  await expect(refs.locator("p")).toHaveText(
    "These paths are not rewritten. Files inside the project may be copied, but the references may still point to their original locations.",
  );
  await expect(refs.locator("li")).toHaveCount(6);
  await expect(refs.locator("li").last()).toHaveText("and 2 more");
  await expect(dialog.locator(".transfer-incomplete")).toHaveCount(0);
  await expect(
    dialog
      .locator(".transfer-actions")
      .getByRole("button", { name: "Send to buildbox", exact: true }),
  ).toBeEnabled();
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

  await path.fill("/home/dev/writer");
  await expect(dialog.locator(".transfer-files")).toBeVisible();
});

test("an existing session on the destination blocks the send", async ({
  page,
}) => {
  const dialog = await planToBuildbox(page);
  await dialog.locator(".transfer-path").fill("/home/dev/taken");
  const files = dialog.locator(".transfer-files");
  await expect(files).toContainText(".jsonl already exists");
  await expect(dialog.locator(".transfer-note.error")).toHaveText(
    "This session already exists on the destination.",
  );
  await expect(
    dialog
      .locator(".transfer-actions")
      .getByRole("button", { name: "Send to buildbox", exact: true }),
  ).toBeDisabled();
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
  await expect(dialog.locator(".transfer-files")).toContainText(
    "-home-dev-second",
  );
  release();
  // The held answer for the first path arrives after the second one.
  await page.waitForTimeout(500);
  await expect(path).toHaveValue("/home/dev/second");
  await expect(dialog.locator(".transfer-files")).toContainText(
    "-home-dev-second",
  );
  await expect(dialog.locator(".transfer-files")).not.toContainText(
    "-home-dev-first",
  );
});
