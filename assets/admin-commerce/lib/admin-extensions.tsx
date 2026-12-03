import type { AdminExtensionRegistration } from "@/components/AdminShell";
import { CommerceAdminPanel } from "@/components/CommerceAdminPanel";

/** Commerce pack registers menu/pages only; admin shell/auth/settings are fixed. */
export const adminExtensions: AdminExtensionRegistration[] = [
  {
    id: "commerce",
    permissions: ["catalog.view", "catalog.manage", "orders.view", "orders.manage"],
    menuItems: [
      { id: "products", label: "Products & inventory", permission: "catalog.view", order: 10 },
      { id: "orders", label: "Orders", permission: "orders.view", order: 20 },
    ],
    renderTab: (tab, permissions) => (
      <CommerceAdminPanel tab={tab} permissions={permissions} />
    ),
  },
];
