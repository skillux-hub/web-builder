import type { AdminExtensionRegistration } from "@/components/AdminShell";
import { CommerceAdminPanel } from "@/components/CommerceAdminPanel";

/** Commerce pack registers menu/pages only; admin shell/auth/settings are fixed. */
export const adminExtensions: AdminExtensionRegistration[] = [
  {
    id: "commerce",
    permissions: ["catalog.view", "catalog.manage", "orders.view", "orders.manage", "shipping.view", "shipping.manage", "returns.view", "returns.manage", "refunds.manage", "marketing.view", "marketing.manage", "coupons.view", "coupons.manage", "taxes.view", "taxes.manage"],
    menuItems: [
      { id: "products", label: "Products & inventory", permission: "catalog.view", order: 10 },
      { id: "analytics", label: "Store analytics", permission: "orders.view", order: 15 },
      { id: "orders", label: "Orders", permission: "orders.view", order: 20 },
      { id: "shipping", label: "Shipping & returns", permission: "shipping.view", order: 30 },
      { id: "marketing", label: "Email marketing", permission: "marketing.view", order: 40 },
      { id: "coupons-tax", label: "Coupons & tax", permission: "coupons.view", order: 50 },
    ],
    renderTab: (tab, permissions) => (
      <CommerceAdminPanel tab={tab} permissions={permissions} />
    ),
  },
];
