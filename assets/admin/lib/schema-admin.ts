import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const roles = sqliteTable("Role", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  // JSON array stored as text for dialect portability.
  permissionsJson: text("permissionsJson").notNull(),
});

export const admins = sqliteTable("Admin", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("passwordHash").notNull(),
  name: text("name").notNull().default(""),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  roleId: text("roleId").references(() => roles.id),
  createdAt: integer("createdAt", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const adminSessions = sqliteTable("AdminSession", {
  tokenHash: text("tokenHash").primaryKey(),
  adminId: text("adminId")
    .notNull()
    .references(() => admins.id, { onDelete: "cascade" }),
  expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
});

export const loginThrottles = sqliteTable("LoginThrottle", {
  key: text("key").primaryKey(),
  attempts: integer("attempts").notNull(),
  resetAt: integer("resetAt", { mode: "timestamp_ms" }).notNull(),
});

export const auditLogs = sqliteTable(
  "AuditLog",
  {
    id: text("id").primaryKey(),
    actorId: text("actorId"),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull().default(""),
    details: text("details").notNull().default("{}"),
    success: integer("success", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("createdAt", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("AuditLog_createdAt_idx").on(table.createdAt)],
);

export type Role = typeof roles.$inferSelect;
export type Admin = typeof admins.$inferSelect;
export type AdminSession = typeof adminSessions.$inferSelect;
export type LoginThrottle = typeof loginThrottles.$inferSelect;
export type AuditLog = typeof auditLogs.$inferSelect;
