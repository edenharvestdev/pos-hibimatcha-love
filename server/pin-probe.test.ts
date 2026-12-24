import { afterAll, describe, expect, it } from "vitest";
import { and, eq, inArray, or } from "drizzle-orm";
import { appRouter } from "./routers";
import { getDb } from "./db";
import { auditLogs, branches, staff, staffBranches } from "../drizzle/schema";
import { hashPin } from "./lib/auth";
import type { TrpcContext } from "./_core/context";
import type { StaffTokenPayload } from "./lib/auth";

const ctxFor = (staffPayload: StaffTokenPayload | null): TrpcContext => ({
  user: null,
  staff: staffPayload,
  req: { protocol: "https", headers: {} } as TrpcContext["req"],
  res: { clearCookie: () => {}, cookie: () => {} } as unknown as TrpcContext["res"],
});
const callerAs = (staffId: number, role: StaffTokenPayload["role"], branchId: number) =>
  appRouter.createCaller(ctxFor({ staffId, role, primaryBranchId: branchId, currentBranchId: branchId, employeeCode: `PRB-${staffId}` }));
const publicCaller = () => appRouter.createCaller(ctxFor(null));

const STAFF_DAILY_PIN_CHECKS = 5;
const ADMIN_DAILY_PIN_CHECKS = 50;

describe("PIN probing and concurrent PIN sets", () => {
  const tag = Date.now().toString(36);
  const branchIds: number[] = [];
  let n = 0;

  const db = async () => (await getDb())!;

  async function addBranch() {
    const [res] = await (await db()).insert(branches).values({ name: `PIN probe ${tag} ${n}`, branchCode: `PB${tag}${n++}`.slice(0, 20) });
    const id = (res as any).insertId as number;
    branchIds.push(id);
    return id;
  }

  async function addStaff(pin: string | null, branchId: number) {
    const [res] = await (await db()).insert(staff).values({
      firstName: `Probe ${tag}`, employeeCode: `PB${tag}${n++}`.slice(0, 20), role: "staff", status: "active",
      pinHash: pin ? hashPin(pin) : null, primaryBranchId: branchId,
    });
    const id = (res as any).insertId as number;
    await (await db()).insert(staffBranches).values({ staffId: id, branchId, isPrimary: true });
    return id;
  }

  const pin = (i: number) => String(i).padStart(4, "0");

  afterAll(async () => {
    const d = await db();
    const rows = await d.select({ id: staff.id }).from(staff)
      .where(or(inArray(staff.primaryBranchId, branchIds), eq(staff.firstName, `Probe ${tag}`)));
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      await d.delete(auditLogs).where(inArray(auditLogs.actorId, ids));
      await d.delete(auditLogs).where(and(eq(auditLogs.entity, "staff"), inArray(auditLogs.entityId, ids)));
      await d.delete(staffBranches).where(inArray(staffBranches.staffId, ids));
      await d.delete(staff).where(inArray(staff.id, ids));
    }
    await d.delete(branches).where(inArray(branches.id, branchIds));
  });

  describe("A1: every PIN availability check is counted", () => {
    it("stops a staff member from walking PINs through changePin to find a coworker's PIN", async () => {
      const branchId = await addBranch();
      const attacker = await addStaff("9000", branchId);
      await addStaff("0025", branchId);
      const me = callerAs(attacker, "staff", branchId);

      let current = "9000";
      let checks = 0;
      let found: string | null = null;
      let blocked = false;
      for (let i = 0; i < 100 && !found && !blocked; i++) {
        try {
          checks++;
          await me.posAuth.changePin({ currentPin: current, newPin: pin(i) });
          current = pin(i);
        } catch (e: any) {
          if (e.code === "CONFLICT") found = pin(i);
          if (e.code === "TOO_MANY_REQUESTS") blocked = true;
        }
      }

      expect(found).toBeNull();
      expect(blocked).toBe(true);
      expect(checks).toBe(STAFF_DAILY_PIN_CHECKS + 1);
      await expect(publicCaller().posAuth.loginWithPin({ branchId, pin: current })).resolves.toMatchObject({ staff: { id: attacker } });
    });

    it("counts successful self-service changes, not only conflicts", async () => {
      const branchId = await addBranch();
      const member = await addStaff("8000", branchId);
      const me = callerAs(member, "staff", branchId);
      let current = "8000";
      for (let i = 1; i <= STAFF_DAILY_PIN_CHECKS; i++) {
        await me.posAuth.changePin({ currentPin: current, newPin: pin(8000 + i) });
        current = pin(8000 + i);
      }
      await expect(me.posAuth.changePin({ currentPin: current, newPin: "8100" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("counts admin checks across create, update and resetPin", async () => {
      const branchId = await addBranch();
      const actor = await addStaff(null, branchId);
      const target = await addStaff(null, branchId);
      const admin = callerAs(actor, "staff_admin", branchId);

      const paths = [
        (p: string) => admin.staff.resetPin({ id: target, newPin: p }),
        (p: string) => admin.staff.update({ id: target, pin: p }),
        (p: string) => admin.staff.create({ firstName: `Probe ${tag}`, pin: p }),
      ];
      for (let i = 0; i < ADMIN_DAILY_PIN_CHECKS; i++) {
        await paths[i % paths.length](pin(7000 + i));
      }
      await expect(admin.staff.resetPin({ id: target, newPin: "7999" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("keeps each caller's budget separate", async () => {
      const branchId = await addBranch();
      const first = await addStaff("6000", branchId);
      const second = await addStaff("6500", branchId);
      let current = "6000";
      for (let i = 1; i <= STAFF_DAILY_PIN_CHECKS; i++) {
        await callerAs(first, "staff", branchId).posAuth.changePin({ currentPin: current, newPin: pin(6000 + i) });
        current = pin(6000 + i);
      }
      await expect(callerAs(first, "staff", branchId).posAuth.changePin({ currentPin: current, newPin: "6100" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
      await expect(callerAs(second, "staff", branchId).posAuth.changePin({ currentPin: "6500", newPin: "6501" }))
        .resolves.toEqual({ success: true });
    });
  });

  describe("A2: concurrent PIN sets cannot create duplicates in a branch", () => {
    const outcome = (results: PromiseSettledResult<unknown>[]) =>
      results.map((r) => (r.status === "fulfilled" ? "ok" : (r.reason as any).code)).sort().join(",");

    it("lets exactly one of four concurrent setMyPin calls take the same PIN", async () => {
      const outcomes: string[] = [];
      for (let trial = 0; trial < 5; trial++) {
        const branchId = await addBranch();
        const ids = await Promise.all([0, 1, 2, 3].map(() => addStaff(null, branchId)));
        outcomes.push(outcome(await Promise.allSettled(ids.map((id) => callerAs(id, "staff", branchId).staff.setMyPin({ newPin: "5555" })))));
      }
      expect(outcomes).toEqual(Array(5).fill("CONFLICT,CONFLICT,CONFLICT,ok"));
    });

    it("lets exactly one of four concurrent staff.create calls take the same PIN", async () => {
      const branchId = await addBranch();
      const admins = await Promise.all([0, 1, 2, 3].map(() => addStaff(null, branchId)));
      const results = await Promise.allSettled(admins.map((id) =>
        callerAs(id, "staff_admin", branchId).staff.create({ firstName: `Probe ${tag}`, pin: "4444" })));
      expect(outcome(results)).toBe("CONFLICT,CONFLICT,CONFLICT,ok");
      await expect(publicCaller().posAuth.loginWithPin({ branchId, pin: "4444" })).resolves.toBeTruthy();
    });

    it("still lets staff in different branches set the same PIN at the same time", async () => {
      const members = await Promise.all([0, 1, 2, 3].map(async () => {
        const branchId = await addBranch();
        return { branchId, id: await addStaff(null, branchId) };
      }));
      const results = await Promise.allSettled(members.map((m) => callerAs(m.id, "staff", m.branchId).staff.setMyPin({ newPin: "3333" })));
      expect(outcome(results)).toBe("ok,ok,ok,ok");
    });
  });

  describe("A3: shared-PIN login guidance", () => {
    it("tells staff to ask an admin for a PIN reset, not to sign in with a password", async () => {
      const branchId = await addBranch();
      await addStaff("2468", branchId);
      await addStaff("2468", branchId);
      const err = await publicCaller().posAuth.loginWithPin({ branchId, pin: "2468" }).catch((e) => e);
      expect(err.code).toBe("CONFLICT");
      expect(err.message).toMatch(/ask an admin to reset your PIN/i);
      expect(err.message).not.toMatch(/password/i);
    });
  });
});
