import { defineConfig, devices } from "playwright/test";
import { e2eDatabaseUrl } from "./e2e/support/local-db";

const port = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://127.0.0.1:${port}`;
const databaseUrl = e2eDatabaseUrl();

// Playwright merges process.env into the server env, and Vite reads VITE_* from
// .env files unless the variable is already set. Blank every integration so a
// developer's shell or .env cannot leak real credentials or outbound calls.
const blankedIntegrations = Object.fromEntries(
  [
    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_S3_BUCKET", "AWS_REGION",
    "PUSHER_APP_ID", "PUSHER_KEY", "PUSHER_SECRET", "PUSHER_CLUSTER", "VITE_PUSHER_KEY", "VITE_PUSHER_CLUSTER",
    "LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET",
    "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER",
    "OMISE_PUBLIC_KEY", "OMISE_SECRET_KEY", "PROMPTPAY_WEBHOOK_SECRET",
    "GOOGLE_SHEET_ID", "GOOGLE_SHEETS_SA_KEY_BASE64", "GOOGLE_APPLICATION_CREDENTIALS",
    "BUILT_IN_FORGE_API_URL", "BUILT_IN_FORGE_API_KEY", "OAUTH_SERVER_URL", "INSTANCE_CONNECTION_NAME",
    "GCLOUD_KEY", "GOOGLE_SHEET_WEBAPP_URL", "DELIVERY_WEBHOOK_SECRET", "OWNER_OPEN_ID",
    "VITE_APP_ID", "VITE_OAUTH_PORTAL_URL", "VITE_FRONTEND_FORGE_API_KEY", "VITE_FRONTEND_FORGE_API_URL",
  ].map((name) => [name, ""]),
);

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: process.env.CI ? 1 : 2,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    {
      name: "mobile",
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 390, height: 844 },
      },
    },
  ],
  webServer: {
    command: "pnpm dev",
    url: baseURL,
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      ...blankedIntegrations,
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      JWT_SECRET: "e2e-local-only-jwt-secret-not-for-production",
      MEMBER_JWT_SECRET: "e2e-local-only-member-secret-not-for-production",
      SESSION_SECRET: "e2e-local-only-session-secret-not-for-production",
      GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent",
      GCS_BUCKET: "e2e-no-bucket",
      DOTENV_CONFIG_PATH: "/nonexistent",
    },
  },
});
