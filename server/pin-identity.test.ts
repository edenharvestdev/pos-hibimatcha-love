import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { appRouter } from "./routers";
import { getDb } from "./db";
import { auditLogs, branches, staff, staffBranches } from "../drizzle/schema";
import { hashPin, verifyPin } from "./lib/auth";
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
const callerAs = (staffId: number, role: StaffTokenPayload["role"], branchId: number) =>
  appRouter.createCaller(ctxFor({ staffId, role, primaryBranchId: branchId, currentBranchId: branchId, employeeCode: `PIN-${staffId}` }));

describe("PIN identity: login and PIN uniqueness per branch", () => {
  const tag = Date.now().toString(36);
  const branchIds: number[] = [];
  const staffIds: number[] = [];
  let shared: number;
  let unrelated: number;
  let alice: number;
  let bob: number;
  let carol: number;

  async function db() {
    return (await getDb())!;
  }

  async function addBranch(name: string) {
    const [res] = await (await db()).insert(branches).values({ name, branchCode: `P${tag}${branchIds.length}`.slice(0, 20) });
    const id = (res as any).insertId as number;
    branchIds.push(id);
    return id;
  }

  async function addStaff(name: string, pin: string | null, branchList: number[], status: "active" | "inactive" = "active") {
    const [res] = await (await db()).insert(staff).values({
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
      await (await db()).insert(staffBranches).values({ staffId: id, branchId, isPrimary: branchId === branchList[0] });
    }
    return id;
  }

  // Each test acts as its own admin so the per-caller probe throttle does not leak between tests.
  async function superAdmin(branchId: number) {
    return callerAs(await addStaff("Super", null, []), "super_admin", branchId);
  }

  async function row(id: number) {
    const [r] = await (await db()).select().from(staff).where(eq(staff.id, id));
    return r;
  }

  async function branchesOf(id: number) {
    const rows = await (await db()).select({ branchId: staffBranches.branchId }).from(staffBranches).where(eq(staffBranches.staffId, id));
    return rows.map((r) => r.branchId).sort((a, b) => a - b);
  }

  beforeAll(async () => {
    shared = await addBranch(`PIN shared ${tag}`);
    unrelated = await addBranch(`PIN unrelated ${tag}`);
    alice = await addStaff("Alice", "4821", [shared]);
    bob = await addStaff("Bob", "5932", [shared]);
    carol = await addStaff("Carol", "7043", [unrelated]);
  });

  afterAll(async () => {
    const d = await db();
    await d.delete(auditLogs).where(inArray(auditLogs.actorId, staffIds));
    await d.delete(auditLogs).where(and(eq(auditLogs.entity, "staff"), inArray(auditLogs.entityId, staffIds)));
    await d.delete(staffBranches).where(inArray(staffBranches.staffId, staffIds));
    await d.delete(staff).where(inArray(staff.id, staffIds));
    await d.delete(branches).where(inArray(branches.id, branchIds));
  });

  describe("loginWithPin", () => {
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
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/ask an admin to reset your PIN/i) });
      expect((await row(first)).lastLoginAt).toBeNull();
      expect((await row(second)).lastLoginAt).toBeNull();
    });

    it("does not reset the branch rate limit on a refused shared PIN", async () => {
      const branchId = await addBranch(`PIN ratelimit ${tag}`);
      await addStaff("Dup A", "6265", [branchId]);
      await addStaff("Dup B", "6265", [branchId]);
      await addStaff("Unique", "6376", [branchId]);

      for (let i = 0; i < 5; i++) {
        await expect(publicCaller().posAuth.loginWithPin({ branchId, pin: "6265" })).rejects.toMatchObject({ code: "CONFLICT" });
      }
      await expect(publicCaller().posAuth.loginWithPin({ branchId, pin: "6376" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("ignores inactive staff", async () => {
      const branchId = await addBranch(`PIN inactive ${tag}`);
      const active = await addStaff("Active", "8265", [branchId]);
      await addStaff("Gone", "8265", [branchId], "inactive");

      const result = await publicCaller().posAuth.loginWithPin({ branchId, pin: "8265" });
      expect(result.staff.id).toBe(active);
    });
  });

  describe("setting a PIN", () => {
    it("rejects a PIN another active staff in a shared branch already uses, on every PIN-setting path", async () => {
      const admin = await superAdmin(shared);
      const pinTaken = { code: "CONFLICT" };
      await expect(admin.staff.resetPin({ id: bob, newPin: "4821" })).rejects.toMatchObject(pinTaken);
      await expect(admin.staff.update({ id: bob, pin: "4821" })).rejects.toMatchObject(pinTaken);
      await expect(admin.staff.create({ firstName: `New ${tag}`, primaryBranchId: shared, pin: "4821" })).rejects.toMatchObject(pinTaken);
      await expect(callerAs(bob, "staff", shared).posAuth.changePin({ currentPin: "5932", newPin: "4821" })).rejects.toMatchObject(pinTaken);

      const result = await publicCaller().posAuth.loginWithPin({ branchId: shared, pin: "5932" });
      expect(result.staff.id).toBe(bob);
    });

    it("rejects it on setMyPin too", async () => {
      const noPin = await addStaff("No PIN", null, [shared]);
      await expect(callerAs(noPin, "staff", shared).staff.setMyPin({ newPin: "4821" })).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("refuses setMyPin when the caller already has a PIN", async () => {
      await expect(callerAs(bob, "staff", shared).staff.setMyPin({ newPin: "3999" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(verifyPin("5932", (await row(bob)).pinHash!)).toBe(true);
    });

    it("does not say which staff member holds the PIN", async () => {
      const err = await (await superAdmin(shared)).staff.resetPin({ id: bob, newPin: "4821" }).catch((e) => e);
      expect(err.message).not.toMatch(/alice/i);
      expect(err.message).not.toContain(String(alice));
    });

    it("allows the same PIN for staff who share no branch", async () => {
      await (await superAdmin(unrelated)).staff.resetPin({ id: carol, newPin: "4821" });

      expect((await publicCaller().posAuth.loginWithPin({ branchId: unrelated, pin: "4821" })).staff.id).toBe(carol);
      expect((await publicCaller().posAuth.loginWithPin({ branchId: shared, pin: "4821" })).staff.id).toBe(alice);
    });

    it("lets staff re-set their own current PIN", async () => {
      await expect(callerAs(bob, "staff", shared).posAuth.changePin({ currentPin: "5932", newPin: "5932" }))
        .resolves.toEqual({ success: true });
    });

    it("rejects the default PIN on self-service PIN changes", async () => {
      await expect(callerAs(bob, "staff", shared).posAuth.changePin({ currentPin: "5932", newPin: "1234" }))
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
      const noPin = await addStaff("No PIN default", null, [shared]);
      await expect(callerAs(noPin, "staff", shared).staff.setMyPin({ newPin: "1234" }))
        .rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/default/i) });
    });
  });

  describe("staff.create with branchIds", () => {
    it("checks the PIN against every requested branch when super_admin gives no primaryBranchId", async () => {
      await expect((await superAdmin(unrelated)).staff.create({ firstName: `Taken ${tag}`, branchIds: [unrelated, shared], pin: "5932" }))
        .rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("assigns all requested branches and the PIN logs in at each", async () => {
      const created = await (await superAdmin(shared)).staff.create({ firstName: `Multi ${tag}`, branchIds: [shared, unrelated], pin: "3610" });
      staffIds.push(created.id);

      expect(await branchesOf(created.id)).toEqual([shared, unrelated].sort((a, b) => a - b));
      expect(created.primaryBranchId).toBe(shared);
      expect((await publicCaller().posAuth.loginWithPin({ branchId: unrelated, pin: "3610" })).staff.id).toBe(created.id);
    });

    it("forbids a staff_admin from creating staff in another branch", async () => {
      const actor = await addStaff("Branch admin", null, [shared]);
      await expect(callerAs(actor, "staff_admin", shared).staff.create({ firstName: `Elsewhere ${tag}`, branchIds: [unrelated] }))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("joining branches with an existing PIN", () => {
    it("clears the PIN when assigned to a new branch where a coworker has a PIN", async () => {
      const home = await addBranch(`PIN home ${tag}`);
      const dave = await addStaff("Dave", "2509", [home]);
      const admin = await superAdmin(home);

      expect(await admin.staff.assignToBranches({ staffId: dave, branchIds: [home] })).toEqual({ success: true, pinCleared: false });
      expect((await row(dave)).pinHash).not.toBeNull();

      expect(await admin.staff.assignToBranches({ staffId: dave, branchIds: [home, shared] })).toEqual({ success: true, pinCleared: true });
      expect((await row(dave)).pinHash).toBeNull();
      const [audit] = await (await db()).select().from(auditLogs)
        .where(and(eq(auditLogs.action, "pin_cleared"), eq(auditLogs.entityId, dave)));
      expect(audit).toBeDefined();
    });

    it("keeps the PIN when the new branch has no coworker with a PIN", async () => {
      const home = await addBranch(`PIN home2 ${tag}`);
      const empty = await addBranch(`PIN empty ${tag}`);
      const ed = await addStaff("Ed", "2510", [home]);

      expect(await (await superAdmin(home)).staff.assignToBranches({ staffId: ed, branchIds: [home, empty] }))
        .toEqual({ success: true, pinCleared: false });
      expect(verifyPin("2510", (await row(ed)).pinHash!)).toBe(true);
    });

    it("clears the PIN when an inactive member is reactivated without a new PIN", async () => {
      const erin = await addStaff("Erin", "2611", [shared], "inactive");
      const res = await (await superAdmin(shared)).staff.update({ id: erin, status: "active" });
      expect(res.pinCleared).toBe(true);
      const r = await row(erin);
      expect(r.status).toBe("active");
      expect(r.pinHash).toBeNull();
    });

    it("keeps a unique new PIN given in the same reactivation call", async () => {
      const fay = await addStaff("Fay", "2712", [shared], "inactive");
      await (await superAdmin(shared)).staff.update({ id: fay, status: "active", pin: "2813" });
      expect((await publicCaller().posAuth.loginWithPin({ branchId: shared, pin: "2813" })).staff.id).toBe(fay);
    });
  });

  describe("responses never carry secrets", () => {
    const secretKeys = ["pinHash", "passwordHash", "totpSecret"];

    it("create, update and changeRole return no hashes or TOTP secret, and an unrelated update keeps the PIN", async () => {
      const home = await addBranch(`PIN secrets ${tag}`);
      const admin = await superAdmin(home);
      const created = await admin.staff.create({ firstName: `Secret ${tag}`, branchIds: [home], pin: "3721", password: "longpass1" });
      staffIds.push(created.id);
      await (await db()).update(staff).set({ totpSecret: "JBSWY3DPEHPK3PXP" }).where(eq(staff.id, created.id));

      const updated = await admin.staff.update({ id: created.id, phone: "0800000000" });
      const promoted = await callerAs((await addStaff("Root", null, [])), "super_admin", home).staff.changeRole({ id: created.id, role: "staff" });
      const [audit] = await (await db()).select().from(auditLogs)
        .where(and(eq(auditLogs.action, "create"), eq(auditLogs.entityId, created.id)));

      for (const payload of [created, updated, promoted, audit.afterData as object]) {
        for (const key of secretKeys) expect(payload).not.toHaveProperty(key);
      }
      expect(JSON.stringify([created, updated, promoted, audit])).not.toContain("JBSWY3DPEHPK3PXP");
      expect(updated).toMatchObject({ phone: "0800000000", hasPin: true, pinCleared: false });
      expect(verifyPin("3721", (await row(created.id)).pinHash!)).toBe(true);
    });

    it("updateMyProfile returns no hashes or TOTP secret", async () => {
      const me = await addStaff("Self", "3832", [shared]);
      const updated = await callerAs(me, "staff", shared).posAuth.updateMyProfile({ phone: "0811111111" });
      for (const key of secretKeys) expect(updated).not.toHaveProperty(key);
    });
  });

  describe("probe throttle", () => {
    it("throttles self-service attempts to pick a taken PIN", async () => {
      const branchId = await addBranch(`PIN probe ${tag}`);
      await addStaff("Holder", "9376", [branchId]);
      const prober = await addStaff("Prober", null, [branchId]);

      for (let i = 0; i < 5; i++) {
        await expect(callerAs(prober, "staff", branchId).staff.setMyPin({ newPin: "9376" })).rejects.toMatchObject({ code: "CONFLICT" });
      }
      await expect(callerAs(prober, "staff", branchId).staff.setMyPin({ newPin: "9376" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("throttles a staff_admin across admin paths and audits each conflict without the PIN", async () => {
      const branchId = await addBranch(`PIN admin probe ${tag}`);
      await addStaff("Holder", "9598", [branchId]);
      const actor = await addStaff("Admin prober", "9609", [branchId]);
      const admin = callerAs(actor, "staff_admin", branchId);

      for (let i = 0; i < 3; i++) {
        await expect(admin.staff.update({ id: actor, pin: "9598" })).rejects.toMatchObject({ code: "CONFLICT" });
      }
      await expect(admin.staff.resetPin({ id: actor, newPin: "9598" })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(admin.staff.create({ firstName: `Probe ${tag}`, pin: "9598" })).rejects.toMatchObject({ code: "CONFLICT" });
      for (let i = 5; i < 50; i++) await admin.staff.resetPin({ id: actor, newPin: String(9000 + i) });
      await expect(admin.staff.resetPin({ id: actor, newPin: "9710" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

      const audits = await (await db()).select().from(auditLogs)
        .where(and(eq(auditLogs.actorId, actor), eq(auditLogs.action, "pin_conflict")));
      expect(audits).toHaveLength(5);
      expect(JSON.stringify(audits)).not.toContain("9598");
    });
  });
});
