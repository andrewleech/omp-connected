import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
test.use({ locale: "en-US" });

test("Session tab searches available models and switches its model", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Session", exact: true }).click();
  const pane = page.locator("[data-session-pane]");

  await expect(pane.locator('[data-info="guests"]')).toHaveText("2");
  await expect(
    pane.locator(
      '[data-info="pid"], [data-info="access"], [data-info="state"]',
    ),
  ).toHaveCount(0);
  await expect(pane.locator('[data-info="context"]')).toContainText(
    "42k / 200k tokens (21%)",
  );
  const cache = pane.locator('[data-info="cache"]');
  await expect(cache).toHaveText(
    "Latest response: 30,000 hit tokens, 10,000 miss tokens (75% hit rate)",
  );
  await expect(pane.locator('[data-info="context"] + dt')).toHaveText("Cache");
  await expect(pane.locator('[data-info="context"] + dt + dd')).toHaveAttribute(
    "data-info",
    "cache",
  );

  const modelSearch = pane.getByRole("combobox", { name: "Search models" });
  const refresh = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/refresh-models"),
  );
  await modelSearch.fill("OPENAI");
  await refresh;
  await expect(
    pane.getByRole("option", { name: "GPT B (openai)", exact: true }),
  ).toBeVisible();
  await expect(
    pane.getByRole("option", { name: "Claude A (anthropic)", exact: true }),
  ).not.toBeVisible();
  await modelSearch.press("Enter");
  await expect(pane.locator('[data-info="model"]')).toHaveText(
    "GPT B (openai)",
  );
  await expect(modelSearch).toBeEnabled();
  await expect(modelSearch).toHaveValue("GPT B");
});

for (const [name, cacheUsage] of [
  ["absent", undefined],
  ["null", null],
  ["zero", { hitTokens: 0, missTokens: 0 }],
] as const) {
  test(`Session tab handles ${name} cache usage`, async ({ page }) => {
    await page.route("**/sessions/*/info", async (route) => {
      const response = await route.fetch();
      const info = await response.json();
      if (cacheUsage === undefined) info.cacheUsage = undefined;
      else info.cacheUsage = cacheUsage;
      await route.fulfill({ response, json: info });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Session", exact: true }).click();
    const cache = page.locator('[data-session-pane] [data-info="cache"]');
    await expect(cache).toHaveText(
      name === "zero"
        ? "Latest response: 0 hit tokens, 0 miss tokens"
        : "Unavailable for the latest response",
    );
  });
}

test("Session tab shows provider quota windows in a usage popup", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Session", exact: true }).click();
  const pane = page.locator("[data-session-pane]");
  const usageButton = pane.getByRole("button", { name: "Usage" });
  await expect(usageButton).toBeEnabled();
  await usageButton.click();

  const dialog = page.getByRole("dialog", { name: /Provider usage/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("anthropic");
  await expect(dialog).toContainText("Account 1");
  await expect(dialog).toContainText("Weekly");
  await expect(dialog).toContainText("42% used");
  await expect(dialog).toContainText("Resets");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).not.toBeVisible();
});

test("Session tab keeps typed compact instructions across a fleet poll", async ({
  page,
}) => {
  test.setTimeout(40_000);
  await page.goto("/");
  await page.getByRole("button", { name: "Session", exact: true }).click();
  const input = page.getByLabel("Compact instructions");
  await input.fill("keep the api notes");
  await input.focus();
  // The 15 s session-list poll re-renders the whole dashboard shell.
  const poll = await page.waitForResponse(
    (response) => response.url().endsWith("/api/hosts/viewer/collab"),
    { timeout: 20_000 },
  );
  await poll.finished();
  await page.waitForTimeout(200);
  await expect(input).toHaveValue("keep the api notes");
  await expect(input).toBeFocused();
});

test("a session without session.v1 asks for a restart", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "viewer view", exact: true }).click();
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await expect(page.locator("[data-files-pane]")).toContainText(
    "restart this session to enable them",
  );
});

test("Files tab browses, uploads and asks before overwriting", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const pane = page.locator("[data-files-pane]");
  const list = pane.getByRole("list", { name: "Files" });

  await expect(list.locator("[data-name]")).toHaveText([
    /docs/,
    /blob\.dat/,
    /preview\.pdf/,
    /README\.md/,
    /run\.sh/,
  ]);
  await expect(
    list.locator('[data-name="README.md"] a.file-name'),
  ).toHaveAttribute(
    "href",
    "/api/hosts/writer/sessions/writer-room/files/download?path=README.md",
  );

  await list.getByRole("button", { name: "docs/" }).click();
  await expect(list.locator("[data-name]")).toHaveText([/notes\.md/]);
  await expect(pane.locator("[aria-current=location]")).toHaveText("docs");

  await pane.locator("[data-files-upload-input]").setInputFiles({
    name: "report.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("first"),
  });
  await expect(
    pane.locator('[data-upload-name="report.txt"][data-state="done"]'),
  ).toBeVisible();
  await expect(list.locator('[data-name="report.txt"]')).toBeVisible();

  page.once("dialog", (dialog) => dialog.accept());
  const overwrite = page.waitForRequest((request) =>
    request.url().includes("path=docs%2Freport.txt&overwrite=1"),
  );
  await pane.locator("[data-files-upload-input]").setInputFiles({
    name: "report.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("second, longer"),
  });
  await overwrite;
  await expect(list.locator('[data-name="report.txt"]')).toContainText("14 B");
});
test("Files tab copies successful paths when a temp upload is cancelled", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const pane = page.locator("[data-files-pane]");
  let signalFirstUpload!: () => void;
  let releaseFirstUpload!: () => void;
  const firstUploadIntercepted = new Promise<void>((resolve) => {
    signalFirstUpload = resolve;
  });
  const firstUploadGate = new Promise<void>((resolve) => {
    releaseFirstUpload = resolve;
  });
  await page.route("**/files/upload*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path !== "scratch.txt") {
      await route.continue();
      return;
    }
    signalFirstUpload();
    await firstUploadGate;
    try {
      await route.continue();
    } catch {
      return;
    }
  });
  const uploads = [
    pane.locator('[data-upload-name="scratch.txt"]'),
    pane.locator('[data-upload-name="second.txt"]'),
    pane.locator('[data-upload-name="third.txt"]'),
  ];
  const request = page.waitForRequest((item) =>
    item.url().includes("destination=temp"),
  );
  const geometry = await pane.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["temporary data"], "scratch.txt", { type: "text/plain" }),
    );
    transfer.items.add(
      new File(["more temporary data"], "second.txt", { type: "text/plain" }),
    );
    transfer.items.add(
      new File(["last temporary data"], "third.txt", { type: "text/plain" }),
    );
    element.dispatchEvent(
      new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        clientY: 0,
        dataTransfer: transfer,
      }),
    );
    const hint = document.querySelector(".drop-hint");
    const sessionZone = document.querySelector(".drop-zone-session");
    const tempZone = document.querySelector(".drop-zone-temp");
    if (
      !(hint instanceof HTMLElement) ||
      !(sessionZone instanceof HTMLElement) ||
      !(tempZone instanceof HTMLElement)
    )
      throw new Error("Drop zones not found");
    const hintRect = hint.getBoundingClientRect();
    const sessionRect = sessionZone.getBoundingClientRect();
    const tempRect = tempZone.getBoundingClientRect();
    const x = hintRect.left + hintRect.width / 2;
    const y = tempRect.top + 1;
    const hit = document.elementFromPoint(x, y);
    if (!(hit instanceof Element)) throw new Error("No drop hit target");
    const hitTarget = hit.closest(".inspector-body");
    if (!(hitTarget instanceof HTMLElement))
      throw new Error("Overlay blocks the underlying drop target");
    for (const type of ["dragover", "drop"])
      hitTarget.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          dataTransfer: transfer,
        }),
      );
    const inspector = element.closest(".inspector");
    if (!(inspector instanceof HTMLElement))
      throw new Error("Inspector not found");
    const inspectorRect = inspector.getBoundingClientRect();
    return {
      height: hintRect.height,
      sessionHeight: sessionRect.height,
      tempHeight: tempRect.height,
      top: hintRect.top,
      bottom: hintRect.bottom,
      inspectorTop: inspectorRect.top,
      inspectorBottom: inspectorRect.bottom,
      viewportHeight: window.innerHeight,
    };
  });
  expect(geometry.height).toBeGreaterThan(0);
  expect(geometry.top).toBeGreaterThanOrEqual(geometry.inspectorTop);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.inspectorBottom);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight);
  expect(geometry.sessionHeight / geometry.tempHeight).toBeCloseTo(2, 0);
  await request;
  await firstUploadIntercepted;
  await expect(uploads[0]!).toHaveAttribute("data-state", "uploading");
  await uploads[0]!.getByRole("button", { name: "Cancel" }).click();
  releaseFirstUpload();
  await expect(uploads[0]!).toHaveAttribute("data-state", "cancelled");
  await expect(uploads[1]!).toHaveAttribute("data-state", "done");
  await expect(uploads[2]!).toHaveAttribute("data-state", "done");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("/tmp/second.txt\n/tmp/third.txt");
});

test("Files tab session-folder drops copy paths but picker uploads do not", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const pane = page.locator("[data-files-pane]");
  await page.evaluate(() =>
    navigator.clipboard.writeText("preserve clipboard"),
  );
  await pane.locator("[data-files-upload-input]").setInputFiles({
    name: "picker.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("picker"),
  });
  const pickerUpload = pane.locator(
    '[data-upload-name="picker.txt"][data-state="done"]',
  );
  await expect(pickerUpload).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("preserve clipboard");

  const sessionUpload = pane.locator(
    '[data-upload-name="session-drop.txt"][data-state="done"]',
  );
  const request = page.waitForRequest(
    (item) =>
      item.url().includes("path=session-drop.txt") &&
      !item.url().includes("destination=temp"),
  );
  await pane.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["session data"], "session-drop.txt", { type: "text/plain" }),
    );
    element.dispatchEvent(
      new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        clientY: 0,
        dataTransfer: transfer,
      }),
    );
    const hint = document.querySelector(".drop-hint");
    if (!(hint instanceof HTMLElement))
      throw new Error("Drop overlay not found");
    const rect = hint.getBoundingClientRect();
    for (const type of ["dragover", "drop"])
      element.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          clientY: rect.top + rect.height * 0.3,
          dataTransfer: transfer,
        }),
      );
  });
  await request;
  await expect(sessionUpload).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("/work/writer/session-drop.txt");
});

test("Markdown viewer renders Mermaid and SVG diagrams", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const list = page
    .locator("[data-files-pane]")
    .getByRole("list", { name: "Files" });
  const viewer = page.locator("[data-file-viewer]");
  await list.locator('[data-name="README.md"] a.file-name').click();

  const rendered = viewer.frameLocator("iframe");
  await expect(rendered.locator("svg")).toHaveCount(3);
  await expect(rendered.locator("svg").nth(0)).toContainText("Start");
  await expect(rendered.locator("svg").nth(0)).toContainText("Done");
  await expect(rendered.locator("svg").nth(1)).toContainText("Hello");
  await expect(rendered.locator("svg").nth(2).locator("rect")).toHaveCount(1);
  const referencedSvg = rendered.getByRole("img", { name: "referenced diagram" });
  await expect
    .poll(() =>
      referencedSvg.evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBeGreaterThan(0);
  await expect(viewer.locator("iframe")).toHaveAttribute("sandbox", "");
  await expect(page).not.toHaveTitle("pwned");
});

test("a text file opens in a viewer with rendered and raw views and a download link", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const list = page
    .locator("[data-files-pane]")
    .getByRole("list", { name: "Files" });
  const viewer = page.locator("[data-file-viewer]");

  await list.locator('[data-name="README.md"] a.file-name').click();
  await expect(viewer).toBeVisible();
  await expect(viewer.getByRole("group", { name: "PDF zoom" })).toBeHidden();
  await expect(
    viewer.getByRole("heading", { name: "README.md" }),
  ).toBeVisible();
  const rendered = viewer.frameLocator("iframe");
  await expect(rendered.getByRole("heading", { name: "Hello" })).toBeVisible();
  await expect(rendered.locator("strong")).toHaveText("bold");
  await expect(rendered.getByRole("link", { name: "site" })).toHaveAttribute(
    "target",
    "_blank",
  );
  // A relative link has nowhere to go, and embedded script never runs.
  await expect(rendered.locator('a[href="other.md"]')).toHaveCount(0);
  await expect(page).not.toHaveTitle("pwned");
  await expect(viewer.locator("iframe")).toHaveAttribute("sandbox", "");
  await expect(
    viewer.getByRole("link", { name: "Download", exact: true }),
  ).toHaveAttribute(
    "href",
    /\/api\/hosts\/writer\/sessions\/writer-room\/files\/download\?path=README\.md$/,
  );

  await viewer.getByRole("button", { name: "Raw" }).click();
  await expect(viewer.locator("pre")).toContainText("# Hello");
  await expect(viewer.locator("iframe")).toBeHidden();
  await viewer.getByRole("button", { name: "Rendered" }).click();
  await expect(rendered.getByRole("heading", { name: "Hello" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();

  // A shell script has no rendered form, only text.
  await list.locator('[data-name="run.sh"] a.file-name').click();
  await expect(viewer.locator("pre")).toContainText("echo hi");
  await expect(viewer.getByRole("button", { name: "Rendered" })).toBeHidden();
  await page.keyboard.press("Escape");

  // A file that is not text is downloaded and the viewer closes again.
  const download = page.waitForEvent("download");
  await list.locator('[data-name="blob.dat"] a.file-name').click();
  expect((await download).suggestedFilename()).toBe("blob.dat");
  await expect(viewer).toBeHidden();
});

test("PDF files render in the shared viewer and keep the original download", async ({
  page,
}) => {
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: { publicOrigin: new URL(route.request().url()).origin },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const list = page
    .locator("[data-files-pane]")
    .getByRole("list", { name: "Files" });
  const viewer = page.locator("[data-file-viewer]");
  await list.locator('[data-name="preview.pdf"] a.file-name').click();
  await expect(viewer).toBeVisible();
  await expect(viewer.getByRole("group", { name: "PDF zoom" })).toBeVisible();
  const pdf = viewer.locator(".file-viewer-pdf");
  const canvas = viewer.locator(".file-viewer-pdf-canvas");
  const initialSize = await canvas.evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    return {
      width: canvas.width,
      cssWidth: canvas.getBoundingClientRect().width,
      outputScale: Math.min(window.devicePixelRatio || 1, 2),
    };
  });
  expect(initialSize.width).toBeGreaterThanOrEqual(initialSize.cssWidth);
  expect(initialSize.width / initialSize.cssWidth).toBeCloseTo(
    initialSize.outputScale,
    1,
  );
  const fitWidth = await pdf.evaluate((node) => {
    const style = getComputedStyle(node);
    return (
      node.clientWidth -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight)
    );
  });
  expect(initialSize.cssWidth / fitWidth).toBeCloseTo(2 / 3, 1);
  await viewer.getByRole("button", { name: "Zoom in" }).click();
  await expect
    .poll(() => canvas.evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(initialSize.cssWidth);
  await expect
    .poll(() => canvas.evaluate((node) => (node as HTMLCanvasElement).width))
    .toBeGreaterThan(initialSize.width);
  await viewer.getByRole("button", { name: "Fit width" }).click();
  await expect
    .poll(() => canvas.evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(initialSize.cssWidth);
  const fitWidthCssWidth = await canvas.evaluate(
    (node) => node.getBoundingClientRect().width,
  );
  await viewer.getByRole("button", { name: "Zoom out" }).click();
  await expect
    .poll(() => canvas.evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(fitWidthCssWidth);
  const centeredOffset = await canvas.evaluate((node) => {
    const page = node.getBoundingClientRect();
    const viewer = node.closest(".file-viewer-pdf");
    if (!viewer) throw new Error("PDF viewer container not found");
    const viewerRect = viewer.getBoundingClientRect();
    return (
      page.left + page.width / 2 - (viewerRect.left + viewerRect.width / 2)
    );
  });
  expect(Math.abs(centeredOffset)).toBeLessThan(2);
  await viewer.getByRole("button", { name: "Fit width" }).click();
  await expect
    .poll(() => canvas.evaluate((node) => node.getBoundingClientRect().width))
    .toBeCloseTo(fitWidthCssWidth, 0);
  await pdf.dispatchEvent("pointerdown", {
    pointerType: "touch",
    pointerId: 1,
    clientX: 100,
    clientY: 100,
  });
  await pdf.dispatchEvent("pointerdown", {
    pointerType: "touch",
    pointerId: 2,
    clientX: 200,
    clientY: 100,
  });
  await pdf.dispatchEvent("pointermove", {
    pointerType: "touch",
    pointerId: 2,
    clientX: 250,
    clientY: 100,
  });
  await expect
    .poll(() => canvas.evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(initialSize.cssWidth);
  expect(await pdf.evaluate((node) => getComputedStyle(node).touchAction)).toBe(
    "pan-x pan-y",
  );
  await pdf.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 2 });
  await pdf.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 1 });
  await expect(viewer.locator(".textLayer")).toContainText("PDF preview works");
  const selection = await viewer.locator(".textLayer").evaluate((layer) => {
    const range = document.createRange();
    range.selectNodeContents(layer);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return selection?.toString() ?? "";
  });
  expect(selection).toContain("PDF preview works");
  await expect(
    viewer.getByRole("link", { name: "Download", exact: true }),
  ).toHaveAttribute(
    "href",
    /\/api\/hosts\/writer\/sessions\/writer-room\/files\/download\?path=preview\.pdf$/,
  );

  const popupPromise = page.waitForEvent("popup");
  await viewer
    .getByRole("link", { name: "Open file in a browser tab" })
    .click();
  const popup = await popupPromise;
  const standalone = popup.locator("[data-file-viewer]");
  await expect(
    standalone.getByRole("group", { name: "PDF zoom" }),
  ).toBeVisible();
  const standaloneCanvas = standalone.locator(".file-viewer-pdf-canvas");
  const standaloneWidth = await standaloneCanvas.evaluate(
    (node) => node.getBoundingClientRect().width,
  );
  await standalone.getByRole("button", { name: "Zoom in" }).click();
  await expect
    .poll(() =>
      standaloneCanvas.evaluate((node) => node.getBoundingClientRect().width),
    )
    .toBeGreaterThan(standaloneWidth);
  await expect(standalone.locator(".textLayer")).toContainText(
    "PDF preview works",
  );
  const standaloneSelection = await standalone
    .locator(".textLayer")
    .evaluate((layer) => {
      const range = document.createRange();
      range.selectNodeContents(layer);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return selection?.toString() ?? "";
    });
  expect(standaloneSelection).toContain("PDF preview works");
  await expect(
    standalone.getByRole("link", { name: "Download", exact: true }),
  ).toHaveAttribute(
    "href",
    /\/api\/hosts\/writer\/sessions\/writer-room\/files\/download\?path=preview\.pdf$/,
  );
});

test("opening a preview in a browser tab keeps the viewer controls", async ({
  page,
}) => {
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: { publicOrigin: new URL(route.request().url()).origin },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await page.locator('[data-name="README.md"] a.file-name').click();
  const viewer = page.locator("[data-file-viewer]");
  const popupPromise = page.waitForEvent("popup");
  await viewer
    .getByRole("link", { name: "Open file in a browser tab" })
    .click();
  const popup = await popupPromise;
  const browserViewer = popup.locator("[data-file-viewer]");
  await expect(
    browserViewer.getByRole("button", { name: "Close" }),
  ).toBeHidden();
  const box = await browserViewer.boundingBox();
  const size = popup.viewportSize();
  expect(box?.width).toBe(size?.width);
  expect(box?.height).toBe(size?.height);
  await expect(
    browserViewer
      .frameLocator("iframe")
      .getByRole("heading", { name: "Hello" }),
  ).toBeVisible();
  const renderedDownload = popup.waitForEvent("download");
  await browserViewer
    .getByRole("link", { name: "Download rendered HTML" })
    .click();
  const renderedFile = await renderedDownload;
  expect(renderedFile.suggestedFilename()).toBe("README.md.html");
  const renderedPath = await renderedFile.path();
  if (!renderedPath) throw new Error("Rendered HTML download has no path");
  const renderedHtml = await readFile(renderedPath, "utf8");
  expect(renderedHtml).toContain("Hello");
  expect(renderedHtml).not.toContain("data-omp-dashboard");
  await expect(
    browserViewer.getByRole("link", { name: "Download", exact: true }),
  ).toHaveAttribute("href", /\/files\/download\?path=README\.md$/);
  await browserViewer.getByRole("button", { name: "Raw" }).click();
  await expect(browserViewer.locator("pre")).toContainText("# Hello");
  await popup.reload();
  await expect(
    browserViewer
      .frameLocator("iframe")
      .getByRole("heading", { name: "Hello" }),
  ).toBeVisible();
});

test("HTML preview runs clipboard buttons in an isolated frame", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let ticks = 0;
  await page.route("**/preview-tick", (route) => {
    ticks++;
    return route.fulfill({ status: 204 });
  });
  await page.route(
    "**/files/download?path=assets%2Fpreview-test.js&inline=1",
    (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: "document.body.dataset.loaded = 'yes'; setInterval(() => fetch('/preview-tick', {mode: 'no-cors'}), 100)",
      }),
  );
  await page.route("**/files/download?path=assets%2Fdashboard.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="dashboard.html#details">Details</a><button onclick="navigator.clipboard.writeText('copied')">Copy</button><section id="details"><h1>Dashboard details</h1></section><script src="preview-test.js"></script><script>try { parent.document.title = 'escaped'; } catch (e) {}</script>`,
    }),
  );
  await page.goto(
    "/?filePreview=%2Fapi%2Fhosts%2Fwriter%2Fsessions%2Fwriter-room&path=assets%2Fdashboard.html",
  );
  const viewer = page.locator("[data-file-viewer]");
  await expect(viewer.locator("iframe")).toHaveAttribute(
    "sandbox",
    "allow-scripts",
  );
  const frame = viewer.frameLocator("iframe");
  await expect(frame.locator("body")).toHaveAttribute("data-loaded", "yes");
  await frame.getByRole("button", { name: "Copy" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("copied");
  await frame.getByRole("link", { name: "Details" }).click();
  await expect(
    frame.getByRole("heading", { name: "Dashboard details" }),
  ).toBeVisible();
  await expect(page).toHaveTitle("dashboard.html");
  await viewer.getByRole("button", { name: "Source" }).click();
  await expect(viewer.locator("pre")).toContainText(
    "navigator.clipboard.writeText",
  );
  await expect.poll(() => ticks).toBeGreaterThan(0);
  await viewer.evaluate((dialog: HTMLDialogElement) => dialog.close());
  await expect(viewer.locator("iframe")).not.toHaveAttribute("srcdoc");
  const stoppedAt = ticks;
  await page.waitForTimeout(500);
  expect(ticks).toBe(stoppedAt);
});
