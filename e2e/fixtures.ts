import { test as base, expect } from "playwright/test";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export const test = base.extend<{ pageErrors: Error[] }>({
  // Smoke tests must not reach the internet: anything off this machine is aborted.
  context: async ({ context }, use) => {
    await context.route("**/*", (route) =>
      LOCAL_HOSTS.has(new URL(route.request().url()).hostname) ? route.continue() : route.abort("blockedbyclient"),
    );
    await use(context);
  },
  pageErrors: [
    async ({ page }, use) => {
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await use(errors);
      expect(errors, "uncaught errors in the page").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
