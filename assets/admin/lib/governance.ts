import { and, count, eq } from "drizzle-orm";
import { adminIdentity, hashPassword, verifyPassword } from "./auth";
import { batch, db } from "./db";
import { BusinessError, text } from "./errors";
import { newId } from "./id";
import { allowed, permissionLabels, permissionList, type Permission } from "./permissions";
import { admins, adminSessions, auditLogs, roles, systemSettings } from "./schema";
import { defaultSettings, settings } from "./settings";

export { defaultSettings, settings } from "./settings";
export type Actor = Awaited<ReturnType<typeof adminIdentity>>;

export function authorize(actor: Actor, permission: Permission) {
  if (!allowed(actor.permissions, permission)) {
    throw new BusinessError("You do not have permission for this action", 403);
  }
}

function auditQuery(
  actor: Actor,
  action: string,
  target = "",
  details: Record<string, unknown> = {},
) {
  return db.insert(auditLogs).values({
    id: newId(),
    actorId: actor.id,
    actor: actor.email,
    action,
    target,
    details: JSON.stringify(details),
    success: true,
    createdAt: new Date(),
  });
}

export async function audit(
  actor: Actor,
  action: string,
  target = "",
  details: Record<string, unknown> = {},
) {
  await batch([auditQuery(actor, action, target, details)]);
}

function grantable(actor: Actor, raw: unknown) {
  if (
    !Array.isArray(raw) ||
    raw.some(
      (p) => typeof p !== "string" || !(p === "*" || Object.hasOwn(permissionLabels, p)),
    )
  ) {
    throw new BusinessError("Invalid permission list");
  }
  const list = [...new Set(raw)] as string[];
  if (list.some((p) => !allowed(actor.permissions, p))) {
    throw new BusinessError("You cannot grant a permission you do not hold", 403);
  }
  return list;
}

function isUniqueError(error: unknown): boolean {
  return /unique constraint|duplicate entry|already exists/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

export async function saveRole(actor: Actor, input: Record<string, unknown>) {
  authorize(actor, "roles.manage");
  const name = text(input.name, "role name", 80);
  const permissions = grantable(actor, input.permissions);
  const id = typeof input.id === "string" ? input.id : undefined;
  if (id) {
    const rows = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
    if (!rows.length) throw new BusinessError("Role not found", 404);
    if (rows[0].slug === "owner") throw new BusinessError("The Owner role is protected", 409);
  }
  const roleId = id || newId();
  const role = {
    id: roleId,
    slug: id ? undefined : `custom-${newId()}`,
    name,
    permissionsJson: JSON.stringify(permissions),
  };
  const [saved] = await batch([
    id
      ? db
          .update(roles)
          .set({ name, permissionsJson: role.permissionsJson })
          .where(eq(roles.id, roleId))
          .returning()
      : db
          .insert(roles)
          .values({ id: roleId, slug: role.slug!, name, permissionsJson: role.permissionsJson })
          .returning(),
    auditQuery(actor, "role.save", roleId, { name, permissions }),
  ]);
  const row = (saved as Array<typeof roles.$inferSelect>)[0];
  if (!row) throw new BusinessError("Role not found", 404);
  return row;
}

export async function removeRole(actor: Actor, id: string) {
  authorize(actor, "roles.manage");
  const rows = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
  if (!rows.length) throw new BusinessError("Role not found", 404);
  const assigned = await db
    .select({ value: count() })
    .from(admins)
    .where(eq(admins.roleId, id));
  if (rows[0].slug === "owner" || (assigned[0]?.value ?? 0) > 0) {
    throw new BusinessError("Protected or assigned roles cannot be deleted", 409);
  }
  try {
    await batch([
      db.delete(roles).where(eq(roles.id, id)),
      auditQuery(actor, "role.delete", id),
    ]);
  } catch (error) {
    if (/foreign key/i.test(error instanceof Error ? error.message : String(error))) {
      throw new BusinessError("Protected or assigned roles cannot be deleted", 409);
    }
    throw error;
  }
}

export async function saveAdministrator(actor: Actor, input: Record<string, unknown>) {
  if (input.active !== undefined && typeof input.active !== "boolean") {
    throw new BusinessError("Invalid account status");
  }
  authorize(actor, "admins.manage");
  const id = typeof input.id === "string" ? input.id : undefined;
  const email = text(input.email, "email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BusinessError("Invalid email");
  const name = text(input.name, "name", 100);
  const roleId = text(input.roleId, "role");
  const roleRows = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1);
  if (!roleRows.length) throw new BusinessError("Role not found", 404);
  const role = roleRows[0];
  grantable(actor, permissionList(role.permissionsJson));
  const active = input.active !== false;
  const password = typeof input.password === "string" ? input.password : "";
  if ((!id || password) && (password.length < 12 || password.length > 256)) {
    throw new BusinessError("Password must be 12–256 characters");
  }

  const adminId = id || newId();
  if (id) {
    const previousRows = await db
      .select({ admin: admins, role: roles })
      .from(admins)
      .leftJoin(roles, eq(admins.roleId, roles.id))
      .where(eq(admins.id, id))
      .limit(1);
    if (!previousRows.length) throw new BusinessError("Administrator not found", 404);
    const previous = previousRows[0];
    if (
      previous.role?.slug === "owner" &&
      previous.admin.active &&
      (!active || role.slug !== "owner")
    ) {
      const ownerRows = await db
        .select({ value: count() })
        .from(admins)
        .innerJoin(roles, eq(admins.roleId, roles.id))
        .where(and(eq(admins.active, true), eq(roles.slug, "owner")));
      if ((ownerRows[0]?.value ?? 0) <= 1) {
        throw new BusinessError("Keep at least one active Owner", 409);
      }
    }
  }

  const data = {
    email,
    name,
    roleId,
    active,
    ...(password ? { passwordHash: hashPassword(password) } : {}),
  };
  const queries: unknown[] = [
    id
      ? db.update(admins).set(data).where(eq(admins.id, adminId)).returning()
      : db
          .insert(admins)
          .values({
            id: adminId,
            ...data,
            passwordHash: hashPassword(password),
            createdAt: new Date(),
          })
          .returning(),
  ];
  if (id && (!active || password)) {
    queries.push(db.delete(adminSessions).where(eq(adminSessions.adminId, id)));
  }
  queries.push(
    auditQuery(actor, "administrator.save", adminId, {
      email,
      name,
      roleId,
      active,
      passwordChanged: Boolean(password),
    }),
  );
  try {
    const [saved] = await batch(queries);
    const row = (saved as Array<typeof admins.$inferSelect>)[0];
    if (!row) throw new BusinessError("Administrator not found", 404);
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      active: row.active,
      roleId: row.roleId,
    };
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/at least one active owner/i.test(message)) {
      throw new BusinessError("Keep at least one active Owner", 409);
    }
    if (isUniqueError(error)) {
      throw new BusinessError("This administrator email is already in use", 409);
    }
    throw error;
  }
}

export async function changePassword(actor: Actor, input: Record<string, unknown>) {
  const old = text(input.currentPassword, "current password", 256);
  const next = text(input.newPassword, "new password", 256);
  if (next.length < 12) throw new BusinessError("Use at least 12 characters");
  if (old === next) throw new BusinessError("Choose a different password");
  const rows = await db.select().from(admins).where(eq(admins.id, actor.id)).limit(1);
  if (!rows.length) throw new BusinessError("Administrator not found", 404);
  if (!verifyPassword(old, rows[0].passwordHash)) {
    throw new BusinessError("Current password is incorrect", 400);
  }
  await batch([
    db
      .update(admins)
      .set({ passwordHash: hashPassword(next) })
      .where(eq(admins.id, actor.id)),
    db.delete(adminSessions).where(eq(adminSessions.adminId, actor.id)),
    auditQuery(actor, "administrator.password", actor.id, { sessionsRevoked: true }),
  ]);
}

export async function saveSettings(
  actor: Actor,
  input: Record<string, unknown>,
  seo = false,
) {
  authorize(actor, seo ? "seo.manage" : "settings.manage");
  const current = await settings();
  const next = { ...current };
  if (seo) {
    next.seoTitle = text(input.seoTitle, "SEO title", 120);
    next.seoDescription = text(input.seoDescription, "SEO description", 320);
    next.siteUrl = typeof input.siteUrl === "string" ? input.siteUrl.trim() : "";
    if (next.siteUrl) {
      try {
        if (new URL(next.siteUrl).protocol !== "https:") throw new Error();
      } catch {
        throw new BusinessError("Site URL must use HTTPS");
      }
    }
    next.allowIndexing = input.allowIndexing === true;
  } else {
    next.storeName = text(input.storeName, "store name", 100);
    next.contactEmail =
      typeof input.contactEmail === "string" ? input.contactEmail.trim() : "";
    if (next.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.contactEmail)) {
      throw new BusinessError("Invalid contact email");
    }
    next.maintenance = input.maintenance === true;
    const n = Number(input.lowStockThreshold);
    if (!Number.isInteger(n) || n < 0 || n > 1000) {
      throw new BusinessError("Invalid low-stock threshold");
    }
    next.lowStockThreshold = n;
    next.paypalEnabled = input.paypalEnabled !== false;
    next.stripeEnabled = input.stripeEnabled !== false;
  }
  const value = JSON.stringify(next);
  await batch([
    db
      .insert(systemSettings)
      .values({ key: "site", value })
      .onConflictDoUpdate({ target: systemSettings.key, set: { value } }),
    auditQuery(actor, seo ? "seo.save" : "settings.save", "site", {
      fields: seo
        ? ["seoTitle", "seoDescription", "siteUrl", "allowIndexing"]
        : ["storeName", "contactEmail", "maintenance", "lowStockThreshold", "paypalEnabled", "stripeEnabled"],
    }),
  ]);
  return next;
}
