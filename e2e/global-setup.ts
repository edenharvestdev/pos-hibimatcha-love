import { execFileSync } from "node:child_process";

const db = (command: "up" | "prepare" | "down") =>
  execFileSync("bash", ["scripts/e2e-db.sh", command], { stdio: "inherit" });

// Database modes:
// - default: create a disposable container, prepare it, remove it afterwards.
// - E2E_DATABASE_URL set (CI service container, or a local DB you started):
//   prepare that database in place; nothing is created or removed.
// - E2E_SKIP_DB_SETUP=1: use the database as it is.
// Playwright starts the web server before this runs; that is fine because the
// app opens its DB connection lazily on the first request.
export default function globalSetup() {
  if (process.env.E2E_SKIP_DB_SETUP === "1") return;
  if (process.env.E2E_DATABASE_URL) {
    db("prepare");
    return;
  }
  db("up");
  return () => {
    if (process.env.E2E_KEEP_DB !== "1") db("down");
  };
}
