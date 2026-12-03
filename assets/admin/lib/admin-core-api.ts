import { cookies } from "next/headers";
import { count, desc, eq, like, or } from "drizzle-orm";
import { db } from "./db";
import { body } from "./http";
import { sessionCookie } from "./admin-http";
import {
  authorize,
  saveRole,
  removeRole,
  saveAdministrator,
  changePassword,
  settings,
  saveSettings,
  type Actor,
} from "./governance";
import { permissionLabels, permissionList, allowed } from "./permissions";
import { BusinessError } from "./errors";
import { admins, auditLogs, roles } from "./schema";

export async function adminCore(
  request: Request,
  path: string[],
  actor: Actor,
): Promise<Response | null> {
  const route = path.join("/");
  const method = request.method;
  const reply = (value: unknown) =>
    Response.json(value, { headers: { "cache-control": "no-store" } });

  if (route === "admin/roles" && method === "GET") {
    if (!allowed(actor.permissions, "roles.manage") && !allowed(actor.permissions, "admins.manage")) {
      throw new BusinessError("Permission denied", 403);
    }
    const roleRows = await db.select().from(roles);
    const counts = await db
      .select({ roleId: admins.roleId, value: count() })
      .from(admins)
      .groupBy(admins.roleId);
    const byRole = new Map(counts.map((row) => [row.roleId, row.value]));
    return reply({
      roles: roleRows.map((role) => ({
        ...role,
        _count: { admins: byRole.get(role.id) ?? 0 },
        permissions: permissionList(role.permissionsJson),
      })),
      permissions: permissionLabels,
    });
  }
  if (route === "admin/roles" && method === "POST") {
    return reply({ role: await saveRole(actor, await body(request)) });
  }
  if (path.length === 3 && path[1] === "roles" && method === "DELETE") {
    await removeRole(actor, path[2]);
    return reply({ ok: true });
  }
  if (route === "admin/administrators" && method === "GET") {
    authorize(actor, "admins.manage");
    const rows = await db
      .select({ admin: admins, role: roles })
      .from(admins)
      .leftJoin(roles, eq(admins.roleId, roles.id));
    return reply({
      administrators: rows.map(({ admin, role }) => ({
        id: admin.id,
        name: admin.name,
        email: admin.email,
        active: admin.active,
        roleId: admin.roleId,
        role: role ? { name: role.name } : null,
        createdAt: admin.createdAt,
      })),
    });
  }
  if (route === "admin/administrators" && method === "POST") {
    return reply({ administrator: await saveAdministrator(actor, await body(request)) });
  }
  if (route === "admin/password" && method === "POST") {
    await changePassword(actor, await body(request));
    (await cookies()).delete(sessionCookie);
    return reply({ ok: true, signInRequired: true });
  }
  if (route === "admin/logs" && method === "GET") {
    authorize(actor, "logs.view");
    const q = (new URL(request.url).searchParams.get("q") || "").slice(0, 100);
    const pattern = `%${q}%`;
    const logs = await db
      .select()
      .from(auditLogs)
      .where(
        q
          ? or(
              like(auditLogs.action, pattern),
              like(auditLogs.actor, pattern),
              like(auditLogs.target, pattern),
            )
          : undefined,
      )
      .orderBy(desc(auditLogs.createdAt))
      .limit(100);
    return reply({ logs });
  }
  if (route === "admin/settings" && method === "GET") {
    if (!allowed(actor.permissions, "settings.manage") && !allowed(actor.permissions, "seo.manage")) {
      throw new BusinessError("Permission denied", 403);
    }
    return reply({ settings: await settings() });
  }
  if (route === "admin/settings" && method === "PATCH") {
    return reply({ settings: await saveSettings(actor, await body(request)) });
  }
  if (route === "admin/seo" && method === "PATCH") {
    return reply({ settings: await saveSettings(actor, await body(request), true) });
  }
  return null;
}
