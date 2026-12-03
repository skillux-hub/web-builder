"use client";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { api, appPath, config } from "@/lib/ui";
import {
  coreAdminTabs,
  validateAdminExtensions,
  type AdminExtensionManifest,
} from "@/lib/admin-manifest";
import { allowed } from "@/lib/permissions";
import { AdminSystem } from "./AdminSystem";

export interface AdminExtensionRegistration extends AdminExtensionManifest {
  renderTab: (tab: string, permissions: string[]) => ReactNode;
}

/** One canonical admin shell shared by every website type/schema pack. */
export function AdminShell({
  extensions = [],
}: {
  extensions?: AdminExtensionRegistration[];
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [tab, setTab] = useState("overview");
  const [permissions, setPermissions] = useState<string[]>([]);
  const menuItems = useMemo(() => validateAdminExtensions(extensions), [extensions]);

  useEffect(() => {
    api("admin/session")
      .then((session) => setPermissions(session.admin.permissions))
      .catch(() => router.replace("/admin/login"));
  }, [router]);

  async function signOut() {
    try {
      await api("admin/session", { method: "DELETE" });
      setPermissions([]);
      router.replace("/admin/login");
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const extension = extensions.find((item) =>
    item.menuItems.some((menu) => menu.id === tab),
  );

  return (
    <div className="admin-shell">
      <header>
        <strong>{config.brand} · Admin</strong>
        <nav>
          {menuItems
            .filter((item) => !item.permission || allowed(permissions, item.permission))
            .map((item) => (
              <button key={item.id} onClick={() => setTab(item.id)}>
                {item.label}
              </button>
            ))}
          <a href={appPath("/")} target="_blank" rel="noreferrer">
            View website
          </a>
          <button onClick={signOut}>Sign out</button>
        </nav>
      </header>
      <main>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {tab === "overview" ? (
          <section className="admin-card">
            <h1>Dashboard</h1>
            <p>Choose a management area above.</p>
          </section>
        ) : coreAdminTabs.has(tab) ? (
          <AdminSystem key={tab} tab={tab} />
        ) : (
          extension?.renderTab(tab, permissions)
        )}
      </main>
    </div>
  );
}
