import { AdminShell } from "@/components/AdminShell";
import { adminExtensions } from "@/lib/admin-extensions";

export default function Page() {
  return <AdminShell extensions={adminExtensions} />;
}
