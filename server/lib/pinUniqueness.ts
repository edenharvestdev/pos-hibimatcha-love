import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { branches, staff, staffBranches } from "../../drizzle/schema";
import { appError } from "../_core/trpc";
import type { getDb } from "../db";
import { logAudit } from "./audit";
import { verifyPinAsync, type StaffTokenPayload } from "./auth";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbConn = Db | Tx;

export async function staffMatchingPin<T extends { pinHash: string | null }>(pin: string, candidates: T[]): Promise<T[]> {
  const verified = await Promise.all(candidates.map((s) => s.pinHash !== null && verifyPinAsync(pin, s.pinHash)));
  return candidates.filter((_, i) => verified[i]);
}

// Every availability check tells the caller whether a coworker uses that PIN:
// a rejection says yes, a success says no. So each check spends from a daily
// budget per caller, whatever the outcome and whichever PIN-setting path.
const DAILY_PIN_CHECKS: Record<StaffTokenPayload["role"], number> = { staff: 5, staff_admin: 50, super_admin: 50 };
const PIN_CHECK_WINDOW_MS = 24 * 60 * 60_000;
const pinChecks = new Map<number, { count: number; firstAt: number }>();

function spendPinCheck(caller: StaffTokenPayload): void {
  const now = Date.now();
  let record = pinChecks.get(caller.staffId);
  if (!record || now - record.firstAt > PIN_CHECK_WINDOW_MS) {
    record = { count: 0, firstAt: now };
    pinChecks.set(caller.staffId, record);
  }
  if (record.count >= DAILY_PIN_CHECKS[caller.role]) {
    throw appError("TOO_MANY_REQUESTS", "PIN_CHECK_LIMIT", "Too many PIN changes. Please try again tomorrow.");
  }
  record.count++;
}

async function branchIdsOf(db: DbConn, staffId: number): Promise<number[]> {
  const rows = await db.select({ branchId: staffBranches.branchId }).from(staffBranches)
    .where(eq(staffBranches.staffId, staffId));
  return rows.map((b) => b.branchId);
}

async function coworkersWithPin(db: DbConn, branchIds: number[], excludeStaffId?: number) {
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
 *
 * The check and `write` run in one transaction holding row locks on the
 * target's branches, so concurrent PIN sets in a branch run one at a time.
 * Read committed lets a waiter see the PIN the previous holder committed.
 */
export async function setPinIfAvailable<T>(
  db: Db,
  caller: StaffTokenPayload,
  target: { pin: string; staffId?: number; branchIds?: number[] },
  write: (tx: Tx) => Promise<T>,
): Promise<T> {
  spendPinCheck(caller);
  const { pin, staffId } = target;
  const result = await db.transaction(async (tx) => {
    const branchIds = target.branchIds ?? (staffId === undefined ? [] : await branchIdsOf(tx, staffId));
    if (branchIds.length > 0) {
      await tx.select({ id: branches.id }).from(branches)
        .where(inArray(branches.id, branchIds)).orderBy(branches.id).for("update");
    }
    const coworkers = await coworkersWithPin(tx, branchIds, staffId);
    if ((await staffMatchingPin(pin, coworkers)).length > 0) return { taken: true as const };
    return { taken: false as const, value: await write(tx) };
  }, { isolationLevel: "read committed" });

  if (result.taken) {
    await logAudit({ staff: caller, action: "pin_conflict", entity: "staff", entityId: staffId });
    throw appError("CONFLICT", "PIN_UNAVAILABLE", "This PIN is not available. Please choose a different PIN.");
  }
  return result.value;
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
