import type { Permission } from "./permissions";

/**
 * Canonical admin foundation manifest. Every website type shares the same
 * admin shell, auth/session/password behavior, roles/permissions,
 * administrator management, audit logs and system settings. Business schema
 * packs only register menu items/pages/permissions/widgets through an
 * extension; they do not fork the admin implementation.
 */
export interface AdminMenuItem {
  id: string;
  label: string;
  permission?: Permission;
  order: number;
}

export interface AdminExtensionManifest {
  id: string;
  menuItems: AdminMenuItem[];
  permissions: Permission[];
}

export const coreAdminMenuItems: AdminMenuItem[] = [
  { id: "overview", label: "Dashboard", order: 0 },
  { id: "roles", label: "Roles & permissions", permission: "roles.manage", order: 100 },
  { id: "administrators", label: "Administrators", permission: "admins.manage", order: 110 },
  { id: "logs", label: "Audit logs", permission: "logs.view", order: 120 },
  { id: "settings", label: "System settings", permission: "settings.manage", order: 130 },
  { id: "seo", label: "SEO", permission: "seo.manage", order: 140 },
  { id: "password", label: "Profile & security", order: 150 },
];

export const coreAdminTabs = new Set(coreAdminMenuItems.map((item) => item.id));

export function validateAdminExtensions(
  extensions: AdminExtensionManifest[],
): AdminMenuItem[] {
  const extensionIds = new Set<string>();
  const menuIds = new Set(coreAdminTabs);
  const items: AdminMenuItem[] = [];
  for (const extension of extensions) {
    if (!extension.id || extensionIds.has(extension.id)) {
      throw new Error(`Duplicate or empty admin extension id: ${extension.id}`);
    }
    extensionIds.add(extension.id);
    for (const item of extension.menuItems) {
      if (!item.id || menuIds.has(item.id)) {
        throw new Error(`Duplicate or reserved admin menu id: ${item.id}`);
      }
      if (item.permission && !extension.permissions.includes(item.permission)) {
        throw new Error(
          `Admin extension ${extension.id} menu ${item.id} uses undeclared permission ${item.permission}`,
        );
      }
      menuIds.add(item.id);
      items.push(item);
    }
  }
  return [...coreAdminMenuItems, ...items].sort((a, b) => a.order - b.order);
}
