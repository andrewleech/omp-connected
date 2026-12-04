import { expect, test } from "@playwright/test";

test.describe("collab display name", () => {
  test.use({
    storageState: {
      cookies: [],
      origins: [
        {
          origin: "http://127.0.0.1:4173",
          localStorage: [
            {
              name: "omp-hub-dashboard/v1",
              value: JSON.stringify({
                version: 1,
                selected: "writer:writer-room:1",
              }),
            },
          ],
        },
      ],
    },
  });

  test("asks once for a name, stores it for the guest, then connects", async ({
    page,
  }) => {
    const links: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/collab/") && request.method() === "POST")
        links.push(request.url());
    });
    await page.goto("/");
    const dialog = page.getByRole("dialog", { name: "Your name" });
    await expect(dialog).toBeVisible();
    expect(links).toHaveLength(0);

    await dialog.getByLabel("Your name").fill("  Ada  ");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    expect(
      await page.evaluate(() => localStorage.getItem("omp.collab.name")),
    ).toBe("Ada");
    await expect.poll(() => links.length).toBe(1);

    await page.reload();
    await expect.poll(() => links.length).toBe(2);
    await expect(page.getByRole("dialog", { name: "Your name" })).toHaveCount(
      0,
    );
  });

  test("the prompt cannot be dismissed or answered with guest", async ({
    page,
  }) => {
    await page.goto("/");
    const dialog = page.getByRole("dialog", { name: "Your name" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Use guest" })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Your name").fill("Guest");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeVisible();
    expect(
      await page.evaluate(() => localStorage.getItem("omp.collab.name")),
    ).toBeNull();
  });
});
