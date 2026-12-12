import { expect, test } from "@playwright/test";
import { contractFixture } from "./api-fixture";

test("removed preview URLs show 404 and return to live auctions", async ({
  context,
  page,
}) => {
  const api = contractFixture();
  await api.install(context);
  for (const route of [
    "/preview",
    "/preview/auctions",
    "/preview/login",
    "/preview/auctions/new",
    "/preview/dashboard",
  ]) {
    await page.goto(route);
    await expect(
      page.getByRole("heading", { name: "This page is not on BIDHUB" }),
    ).toBeVisible();
    await expect(page.locator('a[href^="/preview"]')).toHaveCount(0);
  }
  await page.getByRole("link", { name: "Back to discover" }).click();
  await expect(page).toHaveURL(/\/auctions$/);
  await expect(page.locator(".auction-card")).toHaveCount(20);
});

test("guests browse live data and sign in before accessing private features", async ({
  context,
  page,
}) => {
  const api = contractFixture();
  await api.install(context);
  await page.goto("/auctions");
  await expect(page.locator(".auction-card")).toHaveCount(20);
  await expect(page.getByRole("link", { name: /View preview/i })).toHaveCount(
    0,
  );
  for (const route of [
    "/auctions/new",
    "/dashboard",
    "/dashboard/bids",
    "/admin",
  ]) {
    await page.goto(route);
    await expect(page).toHaveURL(
      new RegExp(`/login\\?returnTo=${encodeURIComponent(route)}$`),
    );
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
  }
});

test("API errors offer retry without a sample-data escape", async ({
  context,
  page,
}) => {
  const api = contractFixture();
  api.listError = 503;
  await api.install(context);
  await page.goto("/auctions");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator('a[href^="/preview"]')).toHaveCount(0);
  await expect(page.locator(".auction-card")).toHaveCount(0);
  api.listError = 0;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(".auction-card")).toHaveCount(20);
});
