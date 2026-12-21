const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

// E2E runs only against a throwaway MySQL on this machine. Refuse anything that
// could be production, Cloud SQL, or a shared database.
export function assertLocalE2eDatabaseUrl(value: string): string {
  const url = new URL(value);
  const database = url.pathname.replace(/^\//, "");
  if (url.protocol !== "mysql:") throw new Error(`E2E database must be mysql://, got ${url.protocol}`);
  if (!LOCAL_HOSTS.has(url.hostname)) throw new Error(`E2E database host must be local, got ${url.hostname}`);
  if (!database.includes("e2e")) throw new Error(`E2E database name must contain "e2e", got ${database}`);
  if (process.env.INSTANCE_CONNECTION_NAME) throw new Error("Unset INSTANCE_CONNECTION_NAME: E2E must never use Cloud SQL");
  return value;
}

export function e2eDatabaseUrl(): string {
  const port = process.env.E2E_DB_PORT ?? "3307";
  return assertLocalE2eDatabaseUrl(
    process.env.E2E_DATABASE_URL ?? `mysql://root:e2e-local-only@127.0.0.1:${port}/pos_e2e`,
  );
}
