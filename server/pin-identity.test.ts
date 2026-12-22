import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { appRouter } from "./routers";
import { getDb } from "./db";
import { branches, staff, staffBranches } from "../drizzle/schema";
import { hashPin } from "./lib/auth";
import type { TrpcContext } from "./_core/context";
import type { StaffTokenPayload } from "./lib/auth";

function ctxFor(staffPayload: StaffTokenPayload | null): TrpcContext {
  return {
    user: null,
    staff: staffPayload,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {}, cookie: () => {} } as unknown as TrpcContext["res"],
  };
}

const publicCaller = () => appRouter.createCaller(ctxFor(null));
const superAdminCaller = (branchId: number) =>
  appRouter.createCaller(ctxFor({ staffId: 1, role: "super_admin", primaryBranchId: branchId, currentBranchId: branchId, employeeCode: "HMC-0001" }));
const selfCaller = (staffId: number, branchId: number) =>
  appRouter.createCaller(ctxFor({ staffId, role: "staff", primaryBranchId: branchId, currentBranchId: branchId, employeeCode: `PIN-${staffId}` }));

describe("PIN identity: login and PIN uniqueness per branch", () => {
  const tag = Date.now().toString(36);
  const branchIds: number[] = [];
  const staffIds: number[] = [];
  let shared: number;
  let unrelated: number;
  let alice: number;
  let bob: number;
  let carol: number;

  async function addBranch(name: string) {
    const db = (await getDb())!;
    const [res] = await db.insert(branches).values({ name, branchCode: `P${tag}${branchIds.length}`.slice(0, 20) });
    const id = (res as any).insertId as number;
    branchIds.push(id);
    return id;
  }

  async function addStaff(name: string, pin: string | null, branchList: number[], status: "active" | "inactive" = "active") {
    const db = (await getDb())!;
    const [res] = await db.insert(staff).values({
      firstName: name,
      employeeCode: `P${tag}${staffIds.length}`.slice(0, 20),
      role: "staff",
      status,
      pinHash: pin ? hashPin(pin) : null,
      primaryBranchId: branchList[0] ?? null,
    });
    const id = (res as any).insertId as number;
    staffIds.push(id);
    for (const branchId of branchList) {
      await db.insert(staffBranches).values({ staffId: id, branchId, isPrimary: branchId === branchList[0] });
    }
    return id;
  }

  async function lastLoginAt(id: number) {
    const db = (await getDb())!;
    const [row] = await db.select({ lastLoginAt: staff.lastLoginAt }).from(staff).where(eq(staff.id, id));
    return row.lastLoginAt;
  }

  beforeAll(async () => {
    shared = await addBranch(`PIN shared ${tag}`);
    unrelated = await addBranch(`PIN unrelated ${tag}`);
    alice = await addStaff("Alice", "4821", [shared]);
    bob = await addStaff("Bob", "5932", [shared]);
    carol = await addStaff("Carol", "7043", [unrelated]);
  });

  afterAll(async () => {
    const db = (await getDb())!;
    await db.delete(staffBranches).where(inArray(staffBranches.staffId, staffIds));
    await db.delete(staff).where(inArray(staff.id, staffIds));
    await db.delete(branches).where(inArray(branches.id, branchIds));
  });

  it("logs in the staff member whose PIN is unique at the branch", async () => {
    const result = await publicCaller().posAuth.loginWithPin({ branchId: shared, pin: "5932" });
    expect(result.staff.id).toBe(bob);
    expect(result.token).toEqual(expect.any(String));
  });

  it("refuses a PIN shared by two active staff at the branch and issues no token", async () => {
    const branchId = await addBranch(`PIN collide ${tag}`);
    const first = await addStaff("Dup One", "6154", [branchId]);
    const second = await addStaff("Dup Two", "6154", [branchId]);

    await expect(publicCaller().posAuth.loginWithPin({ branchId, pin: "6154" }))
      .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/employee code/i) });
    expect(await lastLoginAt(first)).toBeNull();
    expect(await lastLoginAt(second)).toBeNull();
  });

  it("ignores inactive staff when logging in by PIN", async () => {
    const branchId = await addBranch(`PIN inactive ${tag}`);
    const active = await addStaff("Active", "8265", [branchId]);
    await addStaff("Gone", "8265", [branchId], "inactive");

    const result = await publicCaller().posAuth.loginWithPin({ branchId, pin: "8265" });
    expect(result.staff.id).toBe(active);
  });

  it("rejects setting a PIN another active staff in a shared branch already uses, on every PIN-setting path", async () => {
    const pinTaken = { code: "CONFLICT" };
    await expect(superAdminCaller(shared).staff.resetPin({ id: bob, newPin: "4821" })).rejects.toMatchObject(pinTaken);
    await expect(superAdminCaller(shared).staff.update({ id: bob, pin: "4821" })).rejects.toMatchObject(pinTaken);
    await expect(superAdminCaller(shared).staff.create({ firstName: `New ${tag}`, primaryBranchId: shared, pin: "4821" }))
      .rejects.toMatchObject(pinTaken);
    await expect(selfCaller(bob, shared).posAuth.changePin({ currentPin: "5932", newPin: "4821" })).rejects.toMatchObject(pinTaken);
    await expect(selfCaller(bob, shared).staff.setMyPin({ newPin: "4821" })).rejects.toMatchObject(pinTaken);

    const result = await publicCaller().posAuth.loginWithPin({ branchId: shared, pin: "5932" });
    expect(result.staff.id).toBe(bob);
  });

  it("does not say which staff member holds the PIN", async () => {
    const err = await superAdminCaller(shared).staff.resetPin({ id: bob, newPin: "4821" }).catch((e) => e);
    expect(err.message).not.toMatch(/alice/i);
    expect(err.message).not.toContain(String(alice));
  });

  it("allows the same PIN for staff who share no branch", async () => {
    await superAdminCaller(unrelated).staff.resetPin({ id: carol, newPin: "4821" });

    const atUnrelated = await publicCaller().posAuth.loginWithPin({ branchId: unrelated, pin: "4821" });
    expect(atUnrelated.staff.id).toBe(carol);
    const atShared = await publicCaller().posAuth.loginWithPin({ branchId: shared, pin: "4821" });
    expect(atShared.staff.id).toBe(alice);
  });

  it("lets staff re-set their own current PIN", async () => {
    await expect(selfCaller(bob, shared).posAuth.changePin({ currentPin: "5932", newPin: "5932" }))
      .resolves.toEqual({ success: true });
  });

  it("rejects the default PIN on self-service PIN changes", async () => {
    await expect(selfCaller(bob, shared).posAuth.changePin({ currentPin: "5932", newPin: "1234" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(selfCaller(bob, shared).staff.setMyPin({ newPin: "1234" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("throttles repeated self-service attempts to pick a PIN that is taken", async () => {
    const branchId = await addBranch(`PIN probe ${tag}`);
    await addStaff("Holder", "9376", [branchId]);
    const prober = await addStaff("Prober", "9487", [branchId]);

    for (let i = 0; i < 5; i++) {
      await expect(selfCaller(prober, branchId).staff.setMyPin({ newPin: "9376" })).rejects.toMatchObject({ code: "CONFLICT" });
    }
    await expect(selfCaller(prober, branchId).staff.setMyPin({ newPin: "9376" }))
      .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });
});
