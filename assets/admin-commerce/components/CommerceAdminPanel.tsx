"use client";
import { useEffect, useState, type FormEvent } from "react";
import { api, money, tr, type Order, type Product } from "@/lib/ui";
import { allowed } from "@/lib/permissions";

type Draft = {
  id?: string;
  name: string;
  description: string;
  image: string;
  category: string;
  active: boolean;
  variants: { sku: string; size: string; color: string; price: number; stock: number }[];
};
const blank = (): Draft => ({
  name: "",
  description: "",
  image: "",
  category: "",
  active: true,
  variants: [{ sku: "", size: "", color: "", price: 0, stock: 0 }],
});

/** Commerce schema-pack extension panel; the admin shell itself is canonical. */
export function CommerceAdminPanel({
  tab,
  permissions,
}: {
  tab: string;
  permissions: string[];
}) {
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [shipments, setShipments] = useState<any[]>([]);
  const [returns, setReturns] = useState<any[]>([]);
  const [contacts, setContacts] = useState<any[]>([]);
  const [opsOrderId, setOpsOrderId] = useState("");
  const [opsPayload, setOpsPayload] = useState("");
  const [opsResult, setOpsResult] = useState("");
  const [draft, setDraft] = useState<Draft>(blank);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const [p, o, sh, rt, ct] = await Promise.all([
      allowed(permissions, "catalog.view") ? api("admin/products") : null,
      allowed(permissions, "orders.view") ? api("admin/orders") : null,
      allowed(permissions, "shipping.view") ? api("admin/shipments") : null,
      allowed(permissions, "returns.view") ? api("admin/returns") : null,
      allowed(permissions, "marketing.view") ? api("admin/marketing/contacts") : null,
    ]);
    setProducts(p?.products || []);
    setOrders(o?.orders || []);
    setShipments(sh?.shipments || []);
    setReturns(rt?.returns || []);
    setContacts(ct?.contacts || []);
  }
  useEffect(() => {
    if (permissions.length) refresh().catch((e) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permissions.join(","), tab]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api("admin/products", { method: "POST", body: JSON.stringify(draft) });
      setMessage(tr("已保存，前台已更新", "Saved; storefront data updated"));
      setDraft(blank());
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function ops(path: string, bodyValue: unknown, method = "POST") {
    setError(""); setBusy(true);
    try {
      const result = await api(path, { method, body: JSON.stringify(bodyValue) });
      setOpsResult(JSON.stringify(result, null, 2));
      await refresh();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  function parsedPayload() {
    try { return JSON.parse(opsPayload || "{}"); } catch { throw new Error("Payload must be JSON"); }
  }
  async function transition(id: string, status: string) {
    setError("");
    setBusy(true);
    try {
      await api(`admin/orders/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="success" role="status">{message}</p>}
      {tab === "products" && allowed(permissions, "catalog.view") && (
        <>
          <h1>{tr("商品与库存", "Products & inventory")}</h1>
          <div className="columns">
            <section className="panel">
              <button onClick={() => setDraft(blank())}>{tr("新增商品", "New product")}</button>
              {products.map((p) => (
                <button
                  className="list-button"
                  key={p.id}
                  onClick={() =>
                    setDraft({
                      id: p.id,
                      name: p.name,
                      description: p.description,
                      image: p.image,
                      category: p.category.name,
                      active: p.active,
                      variants: p.variants
                        .filter((v) => v.active)
                        .map(({ sku, size, color, price, stock }) => ({ sku, size, color, price, stock })),
                    })
                  }
                >
                  {p.name} · {p.active ? tr("上架", "Active") : tr("下架", "Hidden")}
                  <br />
                  <small>{p.variants.filter((v) => v.active).map((v) => `${v.size}/${v.color}: ${v.stock}`).join(" · ")}</small>
                </button>
              ))}
            </section>
            <form className="panel" onSubmit={save}>
              <h2>{draft.id ? tr("编辑商品", "Edit product") : tr("新增商品", "New product")}</h2>
              <label>{tr("商品名称", "Product name")}<input required value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
              <label>{tr("分类", "Category")}<input required value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} /></label>
              <label>{tr("商品描述", "Description")}<textarea value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></label>
              <label>{tr("图片地址", "Image URL")}<input value={draft.image} onChange={(e) => setDraft({ ...draft, image: e.target.value })} /></label>
              <label><input type="checkbox" style={{ display: "inline", width: "auto" }} checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} /> {tr("上架", "Active")}</label>
              <p className="muted">{tr("价格使用最小货币单位，例如人民币分。", "Prices use the smallest currency unit, e.g. cents.")}</p>
              {draft.variants.map((v, i) => (
                <div className="variant" key={i}>
                  <div className="variant-grid">
                    {([["sku", "SKU"], ["size", tr("尺码", "Size")], ["color", tr("颜色", "Color")], ["price", tr("价格", "Price")], ["stock", tr("库存", "Stock")]] as const).map(([key, label]) => (
                      <label key={key}>{label}<input required type={key === "price" || key === "stock" ? "number" : "text"} min="0" step="1" value={v[key]} onChange={(e) => { const variants = [...draft.variants]; variants[i] = { ...v, [key]: key === "price" || key === "stock" ? Number(e.target.value) : e.target.value }; setDraft({ ...draft, variants }); }} /></label>
                    ))}
                  </div>
                  {draft.variants.length > 1 && <button type="button" className="secondary" onClick={() => setDraft({ ...draft, variants: draft.variants.filter((_, n) => n !== i) })}>{tr("移除规格", "Remove variant")}</button>}
                </div>
              ))}
              <div className="row">
                <button type="button" className="secondary" onClick={() => setDraft({ ...draft, variants: [...draft.variants, { sku: "", size: "", color: "", price: 0, stock: 0 }] })}>{tr("添加规格", "Add variant")}</button>
                <button disabled={busy}>{tr("保存商品", "Save product")}</button>
              </div>
            </form>
          </div>
        </>
      )}
      {tab === "orders" && allowed(permissions, "orders.view") && (
        <>
          <h1>{tr("订单管理", "Orders")}</h1>
          <p className="notice">{tr("本地测试订单，不代表实际收款。", "Local test orders do not represent real payments.")}</p>
          <section className="orders">
            {orders.map((order) => (
              <article className="panel" key={order.id}>
                <h2>{order.id}</h2>
                <p>{order.customerName} · {order.email}</p>
                <p>{order.address}</p>
                <p><strong>{money(order.total)} · {order.status}</strong></p>
                {order.items.map((item, i) => <p key={i}>{item.name} · {item.size}/{item.color} × {item.quantity}</p>)}
                {order.status === "PENDING" && <button disabled={busy} onClick={() => transition(order.id, "CANCELLED")}>{tr("取消并返还库存", "Cancel & restore stock")}</button>}
                {order.status === "PAID" && <button disabled={busy} onClick={() => transition(order.id, "SHIPPED")}>{tr("标记已发货", "Mark shipped")}</button>}
              </article>
            ))}
            {!orders.length && <p>{tr("暂无订单", "No orders yet")}</p>}
          </section>
        </>
      )}
      {tab === "shipping" && allowed(permissions, "shipping.view") && (
        <>
          <h1>{tr("物流与退货", "Shipping & returns")}</h1>
          <p className="notice">{tr("Easyship 负责运费、面单、轨迹与退货面单；商品退款走 PayPal/Stripe。未配置密钥时接口会明确报错，不会假装成功。", "Easyship handles rates, labels, tracking and return labels; product refunds go through PayPal/Stripe. Unconfigured providers fail closed.")}</p>
          <section className="panel">
            <label>{tr("订单号", "Order ID")}<input value={opsOrderId} onChange={(e) => setOpsOrderId(e.target.value)} /></label>
            <label>{tr("Easyship payload JSON（origin_address / destination_address / parcels）", "Easyship payload JSON (origin_address / destination_address / parcels)")}<textarea rows={8} value={opsPayload} onChange={(e) => setOpsPayload(e.target.value)} /></label>
            <div className="row">
              <button disabled={busy} onClick={() => { try { ops(`admin/orders/${opsOrderId}/shipping/rates`, { payload: parsedPayload() }); } catch (e) { setError((e as Error).message); } }}>{tr("查运费", "Quote rates")}</button>
              <button disabled={busy} onClick={() => { try { ops(`admin/orders/${opsOrderId}/shipments`, { payload: parsedPayload(), buyLabel: true }); } catch (e) { setError((e as Error).message); } }}>{tr("创建运单并买面单", "Create shipment + label")}</button>
            </div>
            {opsResult && <pre>{opsResult}</pre>}
          </section>
          <section className="orders">
            {shipments.map((shipment) => (
              <article className="panel" key={shipment.id}>
                <p><strong>{shipment.direction} · {shipment.status}</strong> · {shipment.courierName || ""} {shipment.trackingNumber || ""}</p>
                <p>{tr("订单", "Order")} {shipment.orderId}</p>
                <div className="row">
                  <button disabled={busy} onClick={() => ops(`admin/shipments/${shipment.id}/label`, {})}>{tr("买面单", "Buy label")}</button>
                  <button disabled={busy} onClick={() => ops(`admin/shipments/${shipment.id}/tracking/sync`, {})}>{tr("同步轨迹", "Sync tracking")}</button>
                </div>
              </article>
            ))}
            {returns.map((ret) => (
              <article className="panel" key={ret.id}>
                <p><strong>{tr("退货", "Return")} · {ret.status}</strong> · {tr("订单", "Order")} {ret.orderId}</p>
                <p>{ret.reason}</p>
                <div className="row">
                  {["APPROVED", "REJECTED", "RECEIVED", "INSPECTED", "CLOSED"].map((status) => (
                    <button key={status} disabled={busy} onClick={() => ops(`admin/returns/${ret.id}`, { status }, "PATCH")}>{status}</button>
                  ))}
                  <button disabled={busy} onClick={() => { try { ops(`admin/returns/${ret.id}/label`, { payload: parsedPayload() }); } catch (e) { setError((e as Error).message); } }}>{tr("退货面单", "Return label")}</button>
                </div>
              </article>
            ))}
          </section>
        </>
      )}
      {tab === "marketing" && allowed(permissions, "marketing.view") && (
        <>
          <h1>{tr("邮件营销", "Email marketing")}</h1>
          <p className="notice">{tr("同意状态按本店保存；退订只影响本店，不影响共用同一 Resend 账号的其他店。", "Consent is stored per store; unsubscribing here never affects other stores sharing the Resend team.")}</p>
          <section className="panel">
            <p>{contacts.length} {tr("位联系人", "contacts")} · {contacts.filter((c) => c.consentStatus === "SUBSCRIBED").length} {tr("已订阅", "subscribed")}</p>
            {contacts.map((contact) => <p key={contact.id}>{contact.email} · {contact.consentStatus}</p>)}
          </section>
        </>
      )}
    </>
  );
}
