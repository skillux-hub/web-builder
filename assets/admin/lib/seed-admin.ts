import { eq } from "drizzle-orm";
import { hashPassword } from "./auth";
import { batch, db } from "./db";
import { newId } from "./id";
import { defaultRoles } from "./permissions";
import { admins, roles } from "./schema";

/** Idempotent seed: existing admin passwords are never overwritten. */
export async function seedAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password || password.length < 12) {
    throw new Error("Configure ADMIN_EMAIL and ADMIN_PASSWORD in .env");
  }
  const roleRows = defaultRoles.map((role) => ({
    id: `role_${role.slug}`,
    slug: role.slug,
    name: role.name,
    permissionsJson: JSON.stringify(role.permissions),
  }));
  await batch([
    db.insert(roles).values(roleRows).onConflictDoNothing(),
  ]);
  const ownerRows = await db.select().from(roles).where(eq(roles.slug, "owner")).limit(1);
  const owner = ownerRows[0];
  if (!owner) throw new Error("Owner role seed failed");
  const existingRows = await db.select().from(admins).where(eq(admins.email, email)).limit(1);
  const existing = existingRows[0];
  if (!existing) {
    await batch([
      db
        .insert(admins)
        .values({
          id: newId(),
          email,
          name: "Owner",
          roleId: owner.id,
          passwordHash: hashPassword(password),
          active: true,
          createdAt: new Date(),
        })
        .onConflictDoNothing(),
    ]);
  } else if (!existing.roleId) {
    await batch([
      db.update(admins).set({ roleId: owner.id }).where(eq(admins.id, existing.id)),
    ]);
  }
}
