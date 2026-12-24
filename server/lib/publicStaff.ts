import type { staff } from "../../drizzle/schema";

type StaffRow = typeof staff.$inferSelect;

/** A staff row safe to return to clients or write to the audit log. */
export function publicStaff({ passwordHash, pinHash, totpSecret, ...rest }: StaffRow) {
  return { ...rest, hasPin: pinHash !== null };
}
