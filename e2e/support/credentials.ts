// Test-only credentials, written into the disposable local E2E database by
// prepare-db.ts. They are not the seed defaults, so login skips the forced
// credential-change redirect.
export const E2E_STAFF = {
  employeeCode: "HMC-STAFF",
  password: "e2e-Staff-Passw0rd",
  pin: "2468",
  branchName: "Hibi House",
} as const;
