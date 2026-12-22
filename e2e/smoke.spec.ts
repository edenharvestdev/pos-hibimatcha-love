import type { Page } from "playwright/test";
import { expect, test } from "./fixtures";
import { E2E_STAFF } from "./support/credentials";

async function signInWithEmployeeCode(page: Page, password: string) {
  await page.goto("/#/backoffice/login");
  await page.getByPlaceholder("HMC-XXXX").fill(E2E_STAFF.employeeCode);
  await page.getByPlaceholder("Your password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function expectPosTerminal(page: Page) {
  await expect(page).toHaveURL(/#\/pos\/terminal/);
  await expect(page.getByText("Classic Clear Matcha Uji Kazen", { exact: true })).toBeVisible();
  await expect(page.getByText("Grand Total")).toBeVisible();
}

test("landing page offers POS and Backoffice entry points", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /Welcome to/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Open POS/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Backoffice/ })).toBeVisible();
});

test("Backoffice opens the employee login form", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Backoffice/ }).click();
  await expect(page).toHaveURL(/#\/backoffice\/login/);
  await expect(page.getByPlaceholder("HMC-XXXX")).toBeVisible();
  await expect(page.getByPlaceholder("Your password")).toBeVisible();
});

test("login rejects a wrong password and stays on the login page", async ({ page }) => {
  await signInWithEmployeeCode(page, "not-the-password");
  await expect(page.getByText("Invalid credentials")).toBeVisible();
  await expect(page).toHaveURL(/#\/backoffice\/login/);
});

test("staff signs in with employee code and lands on the POS terminal", async ({ page }) => {
  await signInWithEmployeeCode(page, E2E_STAFF.password);
  await expectPosTerminal(page);
});

test("staff opens the POS terminal with a quick-access PIN", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Open POS/ }).click();
  await page.getByRole("button", { name: /POS Quick Access/ }).click();
  for (const digit of E2E_STAFF.pin) await page.getByRole("button", { name: digit, exact: true }).click();
  await expectPosTerminal(page);
});

test("adding a drink to the cart updates the grand total", async ({ page }) => {
  await signInWithEmployeeCode(page, E2E_STAFF.password);
  await expectPosTerminal(page);
  await expect(page.getByText("Cart is empty")).toBeVisible();

  const drink = page.getByText("Classic Clear Matcha Uji Kazen", { exact: true });
  await expect(drink).toHaveCount(1);
  await drink.click();
  await page.getByRole("button", { name: /Add to Cart/ }).click();

  // The drink now appears twice: its menu card and its cart line.
  await expect(drink).toHaveCount(2);
  await expect(page.getByText("Cart is empty")).toBeHidden();
  await expect(page.getByText("Subtotal", { exact: true }).locator("..")).toContainText(/฿\s*[1-9]/);
});
