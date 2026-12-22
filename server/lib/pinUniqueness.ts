import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { staff, staffBranches } from "../../drizzle/schema";
import type { getDb } from "../db";
import { logAudit } from "./audit";
import { verifyPinAsync, type StaffTokenPayload } from "./auth";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export async function staffMatchingPin<T extends { pinHash: string | null }>(pin: string, candidates: T[]): Promise<T[]> {
  const verified = await Promise.all(candidates.map((s) => s.pinHash !== null && verifyPinAsync(pin, s.pinHash)));
  return candidates.filter((_, i) => verified[i]);
}

// Each rejection tells the caller that a coworker uses that PIN, so cap how
// often one caller can probe, whichever PIN-setting path they use.
const PROBE_MAX = 5;
const PROBE_WINDOW_MS = 15 * 60_000;
const probes = new Map<number, { count: number; firstAt: number }>();

function assertNotProbing(callerId: number): void {
  const record = probes.get(callerId);
  if (record && Date.now() - record.firstAt > PROBE_WINDOW_MS) probes.delete(callerId);
  if ((probes.get(callerId)?.count ?? 0) >= PROBE_MAX) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many PIN attempts. Please try again later." });
  }
}

function recordProbe(callerId: number): void {
  const record = probes.get(callerId);
  if (record) record.count++;
  else probes.set(callerId, { count: 1, firstAt: Date.now() });
}

async function branchIdsOf(db: Db, staffId: number): Promise<number[]> {
  const rows = await db.select({ branchId: staffBranches.branchId }).from(staffBranches)
    .where(eq(staffBranches.staffId, staffId));
  return rows.map((b) => b.branchId);
}

async function coworkersWithPin(db: Db, branchIds: number[], excludeStaffId?: number) {
  if (branchIds.length === 0) return [];
  return db.selectDistinct({ id: staff.id, pinHash: staff.pinHash })
    .from(staffBranches)
    .innerJoin(staff, eq(staff.id, staffBranches.staffId))
    .where(and(
      inArray(staffBranches.branchId, branchIds),
      eq(staff.status, "active"),
      isNotNull(staff.pinHash),
      excludeStaffId === undefined ? undefined : ne(staff.id, excludeStaffId),
    ));
}

/**
 * PIN login identifies staff by PIN within a branch, so a PIN must not verify
 * for any other active staff member who shares a branch with the target.
 * Pass staffId for an existing member (their branches are looked up), or
 * branchIds for a member who does not exist yet.
 */
export async function assertPinAvailable(
  db: Db,
  caller: StaffTokenPayload,
  target: { pin: string; staffId?: number; branchIds?: number[] },
): Promise<void> {
  assertNotProbing(caller.staffId);
  const { pin, staffId } = target;
  const branchIds = target.branchIds ?? (staffId === undefined ? [] : await branchIdsOf(db, staffId));
  const coworkers = await coworkersWithPin(db, branchIds, staffId);
  if ((await staffMatchingPin(pin, coworkers)).length > 0) {
    recordProbe(caller.staffId);
    await logAudit({ staff: caller, action: "pin_conflict", entity: "staff", entityId: staffId });
    throw new TRPCError({ code: "CONFLICT", message: "This PIN is not available. Please choose a different PIN." });
  }
}

/**
 * Hashes cannot be compared with each other, so when a member with a PIN joins
 * branches (new assignment or reactivation) where an active coworker also has
 * a PIN, a collision cannot be ruled out. Clear the member's PIN instead; they
 * sign in with employee code and password and set a new one.
 */
export async function clearPinIfItMayCollide(
  db: Db,
  caller: StaffTokenPayload,
  member: { id: number; pinHash: string | null },
  joinedBranchIds?: number[],
): Promise<boolean> {
  if (!member.pinHash) return false;
  const branchIds = joinedBranchIds ?? await branchIdsOf(db, member.id);
  if ((await coworkersWithPin(db, branchIds, member.id)).length === 0) return false;
  await db.update(staff).set({ pinHash: null }).where(eq(staff.id, member.id));
  await logAudit({ staff: caller, action: "pin_cleared", entity: "staff", entityId: member.id });
  return true;
}
