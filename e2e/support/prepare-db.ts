import mysql from "mysql2/promise";
import { hashPassword, hashPin } from "../../server/lib/auth";
import { E2E_STAFF } from "./credentials";
import { assertLocalE2eDatabaseUrl } from "./local-db";

const url = assertLocalE2eDatabaseUrl(process.env.DATABASE_URL ?? "");
const conn = await mysql.createConnection(url);
try {
  const [staffRows] = await conn.query<mysql.RowDataPacket[]>(
    "SELECT id, primaryBranchId FROM staff WHERE employeeCode = ?",
    [E2E_STAFF.employeeCode],
  );
  const member = staffRows[0];
  if (!member) throw new Error(`Seed did not create ${E2E_STAFF.employeeCode}`);

  await conn.query("UPDATE staff SET passwordHash = ?, pinHash = ? WHERE id = ?", [
    hashPassword(E2E_STAFF.password),
    hashPin(E2E_STAFF.pin),
    member.id,
  ]);

  const [branchRows] = await conn.query<mysql.RowDataPacket[]>("SELECT id FROM branches WHERE name = ?", [E2E_STAFF.branchName]);
  const branch = branchRows[0];
  if (!branch) throw new Error(`Seed did not create branch ${E2E_STAFF.branchName}`);

  await conn.query("DELETE FROM staff_branches WHERE staffId = ? AND branchId = ?", [member.id, branch.id]);
  await conn.query("INSERT INTO staff_branches (staffId, branchId, isPrimary) VALUES (?, ?, true)", [member.id, branch.id]);
  console.log(`E2E staff ${E2E_STAFF.employeeCode} ready at ${E2E_STAFF.branchName}`);
} finally {
  await conn.end();
}
