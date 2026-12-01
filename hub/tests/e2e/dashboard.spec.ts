import { expect, test } from "@playwright/test";

test("opens writable sessions in Collab control by default", async ({
  page,
}) => {
  await page.goto("/");

  const frame = page.locator("[data-collab-frame]");
  await expect(frame).toHaveAttribute(
    "src",
    /\/collab\/\?label=writer#fixture-control$/,
  );
  await expect(
    page
      .frameLocator("[data-collab-frame]")
      .locator("[data-native-status-bar]"),
  ).toBeVisible();
  await expect(page.getByText("OMP Connected", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "View", exact: true }),
  ).toHaveCount(0);
});

test.describe("without a picked session", () => {
  test.use({
    storageState: {
      cookies: [],
      origins: [
        {
          origin: "http://127.0.0.1:4173",
          localStorage: [{ name: "omp.collab.name", value: "e2e" }],
        },
      ],
    },
  });

  test("opens no session until the user picks one", async ({ page }) => {
    await page.goto("/");
    const writer = page.getByRole("button", { name: "writer", exact: true });
    await expect(writer).toBeVisible();
    await expect(page.locator("[data-topbar-session]")).toHaveText(
      "No session",
    );
    await expect(page.locator('iframe[src*="/collab/"]')).toHaveCount(0);

    await writer.click();
    await expect(page.locator("[data-collab-frame]")).toHaveAttribute(
      "src",
      /\/collab\/\?label=writer#fixture-control$/,
    );
  });
});

test("copies the session name with its host from the session rail", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.getByRole("button", { name: "writer", exact: true }).click({
    button: "right",
  });
  await page
    .getByRole("button", { name: "Copy session name", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("writer:writer");
});

test("exit requires confirmation and removes the session only after acceptance", async ({
  page,
}) => {
  await page.goto("/");
  const writer = page.getByRole("button", { name: "writer", exact: true });
  await writer.click({ button: "right" });
  const exit = page.getByRole("button", { name: "Exit session" });
  await expect(exit).toBeEnabled();
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain('Exit "writer"?');
    void dialog.dismiss();
  });
  await exit.click();
  await expect(writer).toBeVisible();

  await writer.click({ button: "right" });
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Exit session" }).click();
  await expect(writer).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "viewer view", exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "viewer view", exact: true }).click({
    button: "right",
  });
  await expect(
    page.getByRole("button", { name: "Exit session" }),
  ).toBeDisabled();
});

test("old control-shared sessions cannot offer exit before their extension restarts", async ({
  page,
}) => {
  await page.route("**/api/hosts/writer/collab", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      sessions: { features: string[] }[];
    };
    const writer = body.sessions[0];
    if (!writer) throw new Error("Fixture writer session missing");
    writer.features = ["session.v1"];
    await route.fulfill({ response, json: body });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "writer", exact: true }).click({
    button: "right",
  });
  await expect(
    page.getByRole("button", { name: "Exit session" }),
  ).toBeDisabled();
});

test("does not install a stale control result after selecting a view-only room", async ({
  page,
}) => {
  const staleControlLink = page.waitForResponse(
    (response) =>
      response.url().includes("/api/hosts/writer/collab/writer-room/link") &&
      response.request().method() === "POST",
  );
  await page.goto("/");
  await page.getByRole("button", { name: "viewer view", exact: true }).click();

  await expect(page.locator(".tail-viewer")).toBeVisible();
  await staleControlLink;
  await expect(page.locator(".tail-viewer")).toBeVisible();
  await expect(page.locator("[data-collab-frame]")).toBeHidden();
});
test("mobile drawers return focus and do not replace the control iframe", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator(".topbar-brand")).toHaveText("ompc");
  await expect(page.locator("[data-topbar-session]")).not.toHaveText(
    "No session",
  );
  const bar = await page.locator(".topbar").boundingBox();
  const left = await page.locator("[data-session-drawer-toggle]").boundingBox();
  const right = await page
    .locator("[data-inspector-drawer-toggle]")
    .boundingBox();
  const title = await page.locator(".topbar-session").boundingBox();
  if (!bar || !left || !right || !title) throw new Error("topbar not laid out");
  expect(left.x).toBeLessThan(title.x);
  expect(right.x).toBeGreaterThan(title.x + title.width - 1);
  expect(right.x + right.width).toBeGreaterThan(bar.width - 20);
  await expect(
    page.getByRole("button", { name: "Refresh", exact: true }),
  ).toHaveCount(0);
  const frame = page.locator("[data-collab-frame]");
  await expect(frame).toHaveAttribute(
    "src",
    /\/collab\/\?label=writer#fixture-control$/,
  );
  const initialSource = await frame.getAttribute("src");
  if (!initialSource) throw new Error("Control iframe has no source");

  const sessions = page.getByRole("button", { name: "Sessions", exact: true });
  await sessions.click();
  await expect(sessions).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("button", { name: "Close", exact: true }).first(),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sessions).toHaveAttribute("aria-expanded", "false");
  await expect(sessions).toBeFocused();

  const inspector = page.getByRole("button", {
    name: "Inspector",
    exact: true,
  });
  await inspector.click();
  await page.locator("[data-inspector-drawer-close]").click();
  await expect(inspector).toHaveAttribute("aria-expanded", "false");
  await expect(frame).toHaveAttribute("src", initialSource);
  await expect(
    page
      .frameLocator("[data-collab-frame]")
      .locator("[data-native-status-bar]"),
  ).toBeVisible();
});

test("clicking the open session's card keeps its Collab document", async ({
  page,
}) => {
  await page.goto("/");
  const frame = page.locator("[data-collab-frame]");
  await expect(frame).toHaveAttribute(
    "src",
    /\/collab\/\?label=writer#fixture-control$/,
  );
  const collab = page.frameLocator("[data-collab-frame]");
  await expect(collab.locator("[data-native-status-bar]")).toBeVisible();
  // A marker on the loaded document: any reload or blanking loses it.
  await collab.locator("body").evaluate((body) => {
    body.dataset.reselectMarker = "kept";
  });
  // Re-selecting blanks the frame and requests a new link synchronously in
  // the click handler, so both are observable as soon as click() resolves.
  let linkRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("/collab/writer-room/link")) linkRequests++;
  });
  const card = page.getByRole("button", { name: "writer", exact: true });

  await card.click();
  expect(await frame.getAttribute("src")).toMatch(
    /\/collab\/\?label=writer#fixture-control$/,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  const sessions = page.getByRole("button", { name: "Sessions", exact: true });
  await sessions.click();
  await expect(sessions).toHaveAttribute("aria-expanded", "true");
  await card.click();
  await expect(sessions).toHaveAttribute("aria-expanded", "false");
  expect(await frame.getAttribute("src")).toMatch(
    /\/collab\/\?label=writer#fixture-control$/,
  );
  expect(linkRequests).toBe(0);
  await expect(collab.locator("body")).toHaveAttribute(
    "data-reselect-marker",
    "kept",
  );
});

test("switching away and back keeps the previous room connected", async ({
  page,
}) => {
  await page.goto("/");
  const collab = page.frameLocator("[data-collab-frame]");
  await expect(collab.locator("[data-native-status-bar]")).toBeVisible();
  await collab.locator("body").evaluate((body) => {
    body.dataset.reselectMarker = "kept";
  });
  await page.getByRole("button", { name: "viewer view", exact: true }).click();
  await expect(page.locator(".tail-viewer")).toBeVisible();
  await expect(page.locator("[data-collab-frame]")).toHaveCount(0);

  let linkRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("/collab/writer-room/link")) linkRequests++;
  });
  await page.getByRole("button", { name: "writer", exact: true }).click();
  await expect(page.locator("[data-collab-frame]")).toBeVisible();
  expect(linkRequests).toBe(0);
  await expect(collab.locator("body")).toHaveAttribute(
    "data-reselect-marker",
    "kept",
  );
});

test("clicking a session whose room failed to open retries it", async ({
  page,
}) => {
  let failures = 1;
  await page.route("**/api/hosts/writer/collab/writer-room/link", (route) =>
    failures-- > 0
      ? route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "relay unavailable" }),
        })
      : route.fallback(),
  );
  await page.goto("/");
  const frame = page.locator("[data-collab-frame]");
  await expect(page.getByText("relay unavailable")).toBeVisible();
  await expect(frame).toHaveCount(0);

  await page.getByRole("button", { name: "writer", exact: true }).click();
  await expect(frame).toHaveAttribute(
    "src",
    /\/collab\/\?label=writer#fixture-control$/,
  );
});

test("session dots follow the agent's working/idle state live", async ({
  page,
  request,
}) => {
  await page.goto("/");
  const writer = page.getByRole("button", { name: "writer", exact: true });
  await expect(writer.locator(".activity-dot.working")).toBeVisible();
  // A session with no registered agent has no dot.
  await expect(
    page
      .getByRole("button", { name: "viewer view", exact: true })
      .locator(".activity-dot"),
  ).toHaveCount(0);

  await request.post("/__activity?busy=0");
  await expect(writer.locator(".activity-dot.idle")).toBeVisible();
  await expect(writer.locator(".activity-dot.working")).toHaveCount(0);
  // The workspace iframe is untouched by the dot update.
  await expect(page.locator("[data-collab-frame]")).toHaveAttribute(
    "src",
    /\/collab\/\?label=writer#fixture-control$/,
  );
});

test("the dashboard reconnects and resyncs dots after the event stream drops", async ({
  page,
  request,
}) => {
  await page.goto("/");
  const writer = page.getByRole("button", { name: "writer", exact: true });
  await expect(writer.locator(".activity-dot.working")).toBeVisible();
  await request.post("/__drop?busy=0");
  await expect(writer.locator(".activity-dot.idle")).toBeVisible({
    timeout: 10_000,
  });
});

test("sessions from responsive hosts show while another host's listing is still pending", async ({
  page,
}) => {
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/hosts/viewer/collab", async (route) => {
    await hold;
    await route.fallback();
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "writer", exact: true }),
  ).toBeVisible();
  release();
  await expect(
    page.getByRole("button", { name: "viewer view", exact: true }),
  ).toBeVisible();
});

test("a selected session stays selected while its room relaunches", async ({
  page,
}) => {
  await page.clock.install();
  let phase: "listed" | "relaunching" | "rehosted" = "listed";
  await page.route("**/api/hosts/viewer/collab", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      sessions: { generation: number }[];
    };
    if (phase === "relaunching") body.sessions = [];
    if (phase === "rehosted")
      body.sessions = body.sessions.map((session) => ({
        ...session,
        generation: session.generation + 1,
      }));
    await route.fulfill({ response, json: body });
  });
  const poll = async () => {
    const listed = page.waitForResponse(
      (response) =>
        response.url().includes("/api/hosts/viewer/collab") &&
        response.request().method() === "GET",
    );
    await page.clock.runFor(15_000);
    await listed;
  };
  const selected = () =>
    page.evaluate(() => {
      // The dashboard's own persisted workspace, written by writeWorkspace().
      const workspace = JSON.parse(
        localStorage.getItem("omp-hub-dashboard/v1") ?? "{}",
      ) as { selected?: string };
      return workspace.selected;
    });

  await page.goto("/");
  await page.getByRole("button", { name: "viewer view", exact: true }).click();
  await expect(page.locator(".tail-viewer")).toBeVisible();
  const before = await selected();
  const topbar = page.locator("[data-topbar-session]");
  const label = await topbar.textContent();

  phase = "relaunching";
  await poll();
  await expect(
    page.getByRole("button", { name: "viewer view", exact: true }),
  ).toHaveCount(0);
  expect(await selected()).toBe(before);
  await expect(topbar).toHaveText(label ?? "");

  phase = "rehosted";
  await poll();
  const [host, instance, generation] = (before ?? "").split(":");
  await expect
    .poll(selected)
    .toBe(`${host}:${instance}:${Number(generation) + 1}`);
  await expect(topbar).toHaveText(label ?? "");
});

test("session rail refresh preserves its visible position", async ({
  page,
}) => {
  await page.clock.install();
  let changed = false;
  let releaseWriterRefresh = () => {};
  const writerRefreshHold = new Promise<void>((resolve) => {
    releaseWriterRefresh = resolve;
  });
  await page.route("**/api/hosts/writer/collab", async (route) => {
    if (changed) await writerRefreshHold;
    const response = await route.fetch();
    const body = (await response.json()) as {
      sessions: Record<string, unknown>[];
    };
    body.sessions = [
      ...body.sessions.slice(0, 1),
      ...Array.from({ length: 30 }, (_, index) => ({
        ...body.sessions[0],
        instanceId: `room-${index}`,
        label: changed ? `Room ${index} `.repeat(15) : `Room ${index}`,
        startedAt: index,
      })),
    ];
    await route.fulfill({ response, json: body });
  });
  await page.goto("/");
  const rail = page.locator("[data-session-rail]");
  await expect(rail.locator(".session-card")).toHaveCount(32);
  await rail.evaluate((element) => {
    element.scrollTop = 500;
  });
  const anchor = await rail.evaluate((element) => {
    const railTop = element.getBoundingClientRect().top;
    const card = Array.from(
      element.querySelectorAll<HTMLElement>(".session-card"),
    ).find((candidate) => candidate.getBoundingClientRect().bottom > railTop);
    if (!card?.dataset.sessionKey) throw new Error("No visible session card");
    return {
      key: card.dataset.sessionKey,
      top: card.getBoundingClientRect().top,
    };
  });

  changed = true;
  const writerRefreshed = page.waitForResponse(
    (response) =>
      response.url().includes("/api/hosts/writer/collab") &&
      response.request().method() === "GET",
  );
  const viewerRefreshed = page.waitForResponse(
    (response) =>
      response.url().includes("/api/hosts/viewer/collab") &&
      response.request().method() === "GET",
  );
  await page.clock.runFor(15_000);
  await viewerRefreshed;
  const anchorCard = rail.locator(
    `.session-card[data-session-key="${anchor.key}"]`,
  );
  await expect
    .poll(() => anchorCard.evaluate((card) => card.getBoundingClientRect().top))
    .toBeCloseTo(anchor.top);

  releaseWriterRefresh();
  await writerRefreshed;
  await expect
    .poll(() => anchorCard.evaluate((card) => card.getBoundingClientRect().top))
    .toBeCloseTo(anchor.top);
});

test("the guest composer keeps vertical swipes for prompt history", async ({
  page,
}) => {
  await page.goto("/");
  const input = page
    .frameLocator("[data-collab-frame]")
    .locator(".sh-composer-input");
  await expect(input).toBeVisible();
  await expect(input).toHaveCSS("touch-action", "pan-x");
  await expect(input).toHaveCSS("overscroll-behavior-y", "contain");
  await input.evaluate((el) => {
    el.style.overflowY = "auto";
  });
  await expect(input).toHaveCSS("touch-action", "pan-y");
});

test("unsupported composer drops upload to host temp and insert the returned path", async ({
  page,
}) => {
  await page.goto("/");
  const frame = page.frameLocator("[data-collab-frame]");
  const input = frame.locator(".sh-composer-input");
  await expect(input).toBeVisible();
  const uploaded = page.waitForResponse(
    (response) =>
      response.url().includes("/files/upload?") &&
      response.url().includes("destination=temp") &&
      response.request().method() === "PUT",
  );
  await input.evaluate((element) => {
    const composer = element.closest(".sh-composer");
    if (!(composer instanceof HTMLElement))
      throw new Error("Composer not found");
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["document contents"], "notes.pdf", {
        type: "application/pdf",
      }),
    );
    for (const type of ["dragover", "drop"])
      composer.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
  });
  const response = await uploaded;
  const body = (await response.json()) as { ok: boolean; path: string };
  expect(body.ok).toBe(true);
  expect(body.path).toMatch(/^\/tmp\/[0-9a-f-]+\.pdf$/);
  await expect(input).toHaveValue(body.path);
  await frame.getByRole("button", { name: "Send" }).click();
  await expect(frame.locator("[data-sent]")).toHaveText(body.path);
  await expect(frame.locator(".sh-composer-drop-error")).toHaveCount(0);
});

test("image-only composer drops remain handled by the guest", async ({
  page,
}) => {
  await page.goto("/");
  const frame = page.frameLocator("[data-collab-frame]");
  const input = frame.locator(".sh-composer-input");
  const uploadRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/files/upload?"))
      uploadRequests.push(request.url());
  });
  await input.evaluate((element) => {
    const composer = element.closest(".sh-composer");
    if (!(composer instanceof HTMLElement))
      throw new Error("Composer not found");
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["image"], "photo.png", {
        type: "image/png",
      }),
    );
    composer.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
  });
  await expect(frame.locator("output[data-drop-count]")).toHaveAttribute(
    "data-drop-count",
    "1",
  );
  await expect(frame.locator("output[data-image-attachments]")).toHaveAttribute(
    "data-image-attachments",
    "1",
  );
  expect(uploadRequests).toEqual([]);
});
