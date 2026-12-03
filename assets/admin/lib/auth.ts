import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import { batch, db } from "./db";
import { digest } from "./digest";
import { BusinessError, text } from "./errors";
import { newId } from "./id";
import { allowed, permissionList, type Permission } from "./permissions";
import { admins, adminSessions, auditLogs, loginThrottles, roles } from "./schema";

export { digest } from "./digest";

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function verifyPassword(password: string, encoded: string) {
  const [salt, hash] = encoded.split(":");
  const expected = Buffer.from(hash || "", "hex");
  const actual = scryptSync(password, salt || "invalid", 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function auditInsert(actorId: string | null, actor: string, action: string, success = true) {
  return db.insert(auditLogs).values({
    id: newId(),
    actorId,
    actor,
    action,
    target: "",
    details: "{}",
    success,
    createdAt: new Date(),
  });
}

export async function login(emailInput: unknown, passwordInput: unknown) {
  const email = text(emailInput, "email").toLowerCase();
  const password = text(passwordInput, "password", 256);
  const key = digest(email);
  const now = new Date();
  const throttleRows = await db
    .select()
    .from(loginThrottles)
    .where(eq(loginThrottles.key, key))
    .limit(1);
  const throttle = throttleRows[0];
  if (throttle && throttle.resetAt > now && throttle.attempts >= 8) {
    throw new BusinessError("Too many attempts; retry after 15 minutes", 429);
  }
  if (throttle && throttle.resetAt <= now) {
    await db
      .delete(loginThrottles)
      .where(and(eq(loginThrottles.key, key), lte(loginThrottles.resetAt, now)));
  }
  const adminRows = await db.select().from(admins).where(eq(admins.email, email)).limit(1);
  const admin = adminRows[0];
  const valid = verifyPassword(password, admin?.passwordHash || "invalid:" + "0".repeat(128));
  if (!admin || !admin.active || !valid) {
    await batch([
      db
        .insert(loginThrottles)
        .values({ key, attempts: 1, resetAt: new Date(Date.now() + 900000) })
        .onConflictDoUpdate({
          target: loginThrottles.key,
          set: { attempts: sql`${loginThrottles.attempts} + 1` },
        }),
      auditInsert(null, email, "auth.login", false),
    ]);
    throw new BusinessError("Invalid email or password", 401);
  }
  const token = randomBytes(32).toString("hex");
  await batch([
    db.delete(loginThrottles).where(eq(loginThrottles.key, key)),
    db.insert(adminSessions).values({
      tokenHash: digest(token),
      adminId: admin.id,
      expiresAt: new Date(Date.now() + 8 * 3600000),
    }),
    auditInsert(admin.id, admin.email, "auth.login"),
  ]);
  return token;
}

export async function adminIdentity(token: string | undefined) {
  if (!token) throw new BusinessError("Admin login required", 401);
  const rows = await db
    .select({ session: adminSessions, admin: admins, role: roles })
    .from(adminSessions)
    .innerJoin(admins, eq(adminSessions.adminId, admins.id))
    .leftJoin(roles, eq(admins.roleId, roles.id))
    .where(eq(adminSessions.tokenHash, digest(token)))
    .limit(1);
  const row = rows[0];
  if (!row || row.session.expiresAt <= new Date() || !row.admin.active) {
    throw new BusinessError("Admin session expired", 401);
  }
  return {
    id: row.admin.id,
    email: row.admin.email,
    name: row.admin.name,
    roleId: row.admin.roleId,
    role: row.role?.name || "Unassigned",
    permissions: permissionList(row.role?.permissionsJson),
  };
}

export async function requireAdmin(token: string | undefined, permission?: Permission) {
  const admin = await adminIdentity(token);
  if (permission && !allowed(admin.permissions, permission)) {
    throw new BusinessError("You do not have permission for this action", 403);
  }
  return admin.id;
}

export async function logout(token: string | undefined) {
  if (!token) return;
  const tokenHash = digest(token);
  const rows = await db
    .select({ session: adminSessions, admin: admins })
    .from(adminSessions)
    .innerJoin(admins, eq(adminSessions.adminId, admins.id))
    .where(eq(adminSessions.tokenHash, tokenHash))
    .limit(1);
  const queries: unknown[] = [
    db.delete(adminSessions).where(eq(adminSessions.tokenHash, tokenHash)),
  ];
  if (rows.length) {
    queries.push(auditInsert(rows[0].session.adminId, rows[0].admin.email, "auth.logout"));
  }
  await batch(queries);
}
