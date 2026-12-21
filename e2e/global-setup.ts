import { execFileSync } from "node:child_process";

// Creates the disposable database before tests and removes it afterwards.
// Playwright starts the web server first; that is fine because the app opens
// its DB connection lazily on the first request.
// To test against an already prepared local database instead, set both
// E2E_DATABASE_URL and E2E_SKIP_DB_SETUP=1.
export default function globalSetup() {
  if (process.env.E2E_SKIP_DB_SETUP === "1") return;
  if (process.env.E2E_DATABASE_URL) {
    throw new Error("E2E_DATABASE_URL points the server at another database; set E2E_SKIP_DB_SETUP=1 with it");
  }
  execFileSync("bash", ["scripts/e2e-db.sh", "up"], { stdio: "inherit" });
  return () => {
    if (process.env.E2E_KEEP_DB !== "1") execFileSync("bash", ["scripts/e2e-db.sh", "down"], { stdio: "inherit" });
  };
}
