import { TRPCError } from "@trpc/server";
import { and, eq, inArray, ne } from "drizzle-orm";
import { staff, staffBranches } from "../../drizzle/schema";
import type { getDb } from "../db";
import { verifyPin } from "./auth";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export function staffMatchingPin<T extends { pinHash: string | null }>(pin: string, candidates: T[]): T[] {
  return candidates.filter((s) => s.pinHash !== null && verifyPin(pin, s.pinHash));
}

// Each rejection tells the caller that a coworker uses that PIN, so cap how
// often one staff member can probe it on their own account.
const PROBE_MAX = 5;
const PROBE_WINDOW_MS = 15 * 60_000;
const probes = new Map<number, { count: number; firstAt: number }>();

function assertNotProbing(staffId: number): void {
  const record = probes.get(staffId);
  if (record && Date.now() - record.firstAt > PROBE_WINDOW_MS) probes.delete(staffId);
  if ((probes.get(staffId)?.count ?? 0) >= PROBE_MAX) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many PIN attempts. Please try again later." });
  }
}

function recordProbe(staffId: number): void {
  const record = probes.get(staffId);
  if (record) record.count++;
  else probes.set(staffId, { count: 1, firstAt: Date.now() });
}

/**
 * PIN login identifies staff by PIN within a branch, so a PIN must not verify
 * for any other active staff member who shares a branch with the target.
 * Pass staffId for an existing member (their branches are looked up), or
 * branchIds for a member who does not exist yet.
 */
export async function assertPinAvailable(
  db: Db,
  target: { pin: string; staffId?: number; branchIds?: number[]; selfService?: boolean },
): Promise<void> {
  const { pin, staffId, selfService } = target;
  if (selfService && staffId !== undefined) assertNotProbing(staffId);

  const branchIds = target.branchIds ?? (staffId === undefined ? [] :
    (await db.select({ branchId: staffBranches.branchId }).from(staffBranches)
      .where(eq(staffBranches.staffId, staffId))).map((b) => b.branchId));
  if (branchIds.length === 0) return;

  const coworkers = await db.selectDistinct({ id: staff.id, pinHash: staff.pinHash })
    .from(staffBranches)
    .innerJoin(staff, eq(staff.id, staffBranches.staffId))
    .where(and(
      inArray(staffBranches.branchId, branchIds),
      eq(staff.status, "active"),
      staffId === undefined ? undefined : ne(staff.id, staffId),
    ));

  if (staffMatchingPin(pin, coworkers).length > 0) {
    if (selfService && staffId !== undefined) recordProbe(staffId);
    throw new TRPCError({ code: "CONFLICT", message: "This PIN is not available. Please choose a different PIN." });
  }
}
