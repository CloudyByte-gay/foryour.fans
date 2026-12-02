import { expect, test, type Page } from "@playwright/test";

/*
 * Spaces step 05d. The e2e API stores every gated post in an in-memory
 * audience space (apps/api/test/e2e/fakeServer.ts) and decrypts it for
 * entitled viewers. Runs after subscribe.spec.ts (alphabetical), which
 * leaves the fixture subscribed to the seeded creator.
 */
const HANDLE = "e2e-tester.test";
const CREATOR_HANDLE = "e2e-creator.test";
const API = "http://127.0.0.1:4210";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Bluesky handle").fill(HANDLE);
  await page.getByRole("button", { name: /continue/i }).click();
  await page.waitForURL(/\/dashboard(\?|$)/, { timeout: 15_000 });
}

test.describe.configure({ mode: "serial" });

test("a space post is locked for visitors and readable by a subscriber", async ({ page, request, browser }) => {
  const text = `Space post for subscribers ${Date.now()}`;
  const seeded = await request.post(`${API}/__e2e__/spaces/seed-post`, { data: { text } });
  expect(seeded.ok()).toBe(true);
  const { id } = (await seeded.json()) as { id: string };

  // Anonymous: a locked card, never the body.
  const anon = await browser.newContext();
  const anonPage = await anon.newPage();
  await anonPage.goto(`/c/${CREATOR_HANDLE}/post/${id}`);
  await expect(anonPage.getByText(/subscribe to unlock|unlock with/i).first()).toBeVisible();
  await expect(anonPage.getByText(text)).toHaveCount(0);
  expect(await anonPage.content()).not.toContain(text);
  await anon.close();

  // Subscriber: the decrypted body, on the post page and in the creator's feed.
  await signIn(page);
  await page.goto(`/c/${CREATOR_HANDLE}/post/${id}`);
  await expect(page.getByText(text)).toBeVisible();
  await page.goto(`/c/${CREATOR_HANDLE}`);
  await expect(page.getByText(text)).toBeVisible();
});

test("a creator's own subscriber-only post round-trips through their space", async ({ page }) => {
  await signIn(page);
  const text = `My own space post ${Date.now()}`;
  await page.goto("/creator/posts/new");
  // The fixture became a creator in earlier specs (posts/creator).
  await page.getByLabel("Post", { exact: true }).fill(text);
  await page.getByRole("radio", { name: "Subscribers", exact: true }).check();
  await page.getByRole("button", { name: "Publish" }).click();
  await page.waitForURL(/\/creator\/posts$/, { timeout: 15_000 });
  await expect(page.getByText(text)).toBeVisible();
  await page.goto(`/c/${HANDLE}`);
  await expect(page.getByText(text)).toBeVisible();
});
