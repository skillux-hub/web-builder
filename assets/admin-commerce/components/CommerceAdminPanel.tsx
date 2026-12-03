"use client";
import { useEffect, useState, type FormEvent } from "react";
import { api, basePath, money, tr, type Order, type Product } from "@/lib/ui";
import { allowed } from "@/lib/permissions";

type ImportRow = {
  row: number; sku: string; title: string; size: string; color: string;
  priceMinor: number | null; stock: number | null; category: string;
  action: "create" | "update" | "skip" | "error"; messages: string[];
};
type ImportResult = {
  format: string; dryRun: boolean; truncated: boolean;
  summary: {
    totalRows: number; productCount: number; variantCount: number;
    created: number; updated: number; skipped: number; errorCount: number;
    productsCreated: number; productsUpdated: number;
  };
  rows: ImportRow[]; errors: ImportRow[];
};
type Analytics = {
  days: number; ordersCount: number; revenueOrderCount: number;
  grossRevenueMinor: number; refundedMinor: number; netRevenueMinor: number;
  averageOrderValueMinor: number; refundCount: number;
  statusCounts: { pending: number; paid: number; shipped: number; cancelled: number; paymentFailed: number; refunded: number };
  topProducts: { sku: string; name: string; quantity: number; revenueMinor: number }[];
  topProductsByRevenue: { sku: string; name: string; quantity: number; revenueMinor: number }[];
  lowStockThreshold: number; lowStockCount: number;
  lowStock: { productName: string; sku: string; size: string; color: string; stock: number }[];
  recentOrders: { id: string; customerName: string; status: string; total: number; itemCount: number; createdAt: string }[];
};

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
  const [importCsv, setImportCsv] = useState("");
  const [importPreview, setImportPreview] = useState<ImportResult | null>(null);
  const [previewedCsv, setPreviewedCsv] = useState("");
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [analyticsDays, setAnalyticsDays] = useState<7 | 30>(30);
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [coupons, setCoupons] = useState<any[]>([]);
  const [taxRates, setTaxRates] = useState<any[]>([]);
  const [taxInclusive, setTaxInclusive] = useState(true);
  const [taxSummary, setTaxSummary] = useState<any>(null);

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
  useEffect(() => {
    if (tab === "coupons-tax") {
      Promise.all([
        allowed(permissions, "coupons.view") ? api("admin/coupons") : null,
        allowed(permissions, "taxes.view") ? api("admin/tax-rates") : null,
        allowed(permissions, "taxes.view") ? api("admin/tax-summary") : null,
      ]).then(([c, t, summary]) => {
        setCoupons(c?.coupons || []);
        setTaxRates(t?.taxRates || []);
        if (t?.config) setTaxInclusive(t.config.pricesIncludeTax);
        setTaxSummary(summary?.summary || null);
      }).catch((e) => setError(e.message));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, permissions.join(",")]);
  useEffect(() => {
    if (tab === "analytics" && allowed(permissions, "orders.view")) {
      api(`admin/analytics?days=${analyticsDays}`)
        .then((data) => setAnalytics(data.analytics))
        .catch((e) => setError(e.message));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, analyticsDays, permissions.join(",")]);

  async function downloadTemplate() {
    setError("");
    try {
      const response = await fetch(`${basePath}/api/admin/products/import/template`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "product-import-template.csv";
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function runImport(dryRun: boolean) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const data = await api("admin/products/import", {
        method: "POST",
        body: JSON.stringify({ csv: importCsv, dryRun }),
      });
      if (dryRun) {
        setImportPreview(data.import);
        setPreviewedCsv(importCsv);
        setImportResult(null);
      } else {
        setImportResult(data.import);
        setImportPreview(null);
        setMessage(tr("导入完成", "Import finished"));
        await refresh();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const importSummaryText = (result: ImportResult) =>
    tr(
      `格式 ${result.format} · 共 ${result.summary.totalRows} 行 · 新建规格 ${result.summary.created} · 更新规格 ${result.summary.updated} · 跳过 ${result.summary.skipped} · 错误 ${result.summary.errorCount} · 新建商品 ${result.summary.productsCreated} · 更新商品 ${result.summary.productsUpdated}`,
      `Format ${result.format} · ${result.summary.totalRows} rows · ${result.summary.created} variants created · ${result.summary.updated} updated · ${result.summary.skipped} skipped · ${result.summary.errorCount} errors · ${result.summary.productsCreated} products created · ${result.summary.productsUpdated} updated`,
    );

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
      {tab === "products" && allowed(permissions, "catalog.manage") && (
        <section className="panel">
          <h2>{tr("批量导入商品（CSV）", "Import products (CSV)")}</h2>
          <p className="muted">{tr("支持通用模板、Shopify 与 WooCommerce 导出的 CSV。价格填小数（如 19.90），按 SKU 幂等更新，重复导入不会重复建商品；图片只保存 HTTPS 或本地路径链接，不会抓取。先预览校验，确认无误再导入。", "Accepts the generic template plus Shopify and WooCommerce product exports. Prices are decimals (e.g. 19.90); variants upsert idempotently by SKU, so re-importing never duplicates products. Image URLs are stored as HTTPS/local references only and never fetched. Preview first, then confirm.")}</p>
          <div className="row">
            <button type="button" className="secondary" disabled={busy} onClick={downloadTemplate}>{tr("下载导入模板", "Download template")}</button>
            <label>{tr("选择 CSV 文件", "Choose CSV file")}<input type="file" accept=".csv,text/csv" onChange={async (e) => { const file = e.target.files?.[0]; if (file) setImportCsv(await file.text()); }} /></label>
          </div>
          <label>{tr("或粘贴 CSV 内容", "Or paste CSV content")}<textarea rows={8} value={importCsv} onChange={(e) => setImportCsv(e.target.value)} placeholder="handle,title,description,category,sku,size,color,price,stock,image,status" /></label>
          <div className="row">
            <button type="button" className="secondary" disabled={busy || !importCsv.trim()} onClick={() => runImport(true)}>{tr("预览校验（不写入）", "Preview (dry run)")}</button>
            <button type="button" disabled={busy || !importPreview || previewedCsv !== importCsv} onClick={() => runImport(false)}>{tr("确认导入", "Confirm import")}</button>
          </div>
          {(importPreview || importResult) && (
            <>
              <p className="notice">{importSummaryText((importResult || importPreview) as ImportResult)}</p>
              <div className="table-responsive">
                <table>
                  <thead><tr><th>{tr("行", "Row")}</th><th>SKU</th><th>{tr("商品", "Product")}</th><th>{tr("规格", "Variant")}</th><th>{tr("价格", "Price")}</th><th>{tr("库存", "Stock")}</th><th>{tr("结果", "Action")}</th><th>{tr("说明", "Notes")}</th></tr></thead>
                  <tbody>
                    {((importResult || importPreview) as ImportResult).rows.map((row) => (
                      <tr key={row.row}>
                        <td>{row.row}</td><td>{row.sku}</td><td>{row.title}</td>
                        <td>{row.size}/{row.color}</td>
                        <td>{row.priceMinor === null ? "—" : money(row.priceMinor)}</td>
                        <td>{row.stock ?? "—"}</td>
                        <td>{row.action}</td>
                        <td>{row.messages.join("; ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {((importResult || importPreview) as ImportResult).truncated && <p className="muted">{tr("仅显示前 200 行，汇总数字覆盖全部行。", "Showing the first 200 rows; summary counts cover the whole file.")}</p>}
            </>
          )}
        </section>
      )}
      {tab === "analytics" && allowed(permissions, "orders.view") && (
        <>
          <h1>{tr("店铺数据", "Store analytics")}</h1>
          <div className="row">
            {([7, 30] as const).map((days) => (
              <button key={days} type="button" className={analyticsDays === days ? "" : "secondary"} disabled={busy} onClick={() => setAnalyticsDays(days)}>{tr(`近 ${days} 天`, `Last ${days} days`)}</button>
            ))}
          </div>
          <p className="notice">{tr("收入只统计已付款/已发货订单；待付款、已取消、付款失败不计入。退款为该时段内完成的退款，净收入 = 收入 − 退款。数据来自本店订单与库存，不含访问流量。", "Revenue counts PAID/SHIPPED orders only; pending, cancelled and payment-failed orders are excluded. Refunds are completed refunds in range; net = gross − refunds. Figures come from this store's orders and inventory, with no traffic data.")}</p>
          {!analytics && <p>{tr("加载中…", "Loading…")}</p>}
          {analytics && (
            <>
              <div className="metric-grid">
                <div className="metric-card blue"><div>{tr("订单数", "Orders")}</div><strong>{analytics.ordersCount}</strong><p>{tr(`其中已付款/已发货 ${analytics.revenueOrderCount}`, `${analytics.revenueOrderCount} paid/shipped`)}</p></div>
                <div className="metric-card green"><div>{tr("收入", "Revenue")}</div><strong>{money(analytics.grossRevenueMinor)}</strong><p>{tr(`净收入 ${money(analytics.netRevenueMinor)}`, `Net ${money(analytics.netRevenueMinor)}`)}</p></div>
                <div className="metric-card orange"><div>{tr("客单价", "Avg. order value")}</div><strong>{money(analytics.averageOrderValueMinor)}</strong><p>{tr("按已付款/已发货订单", "Per paid/shipped order")}</p></div>
                <div className="metric-card red"><div>{tr("退款", "Refunds")}</div><strong>{money(analytics.refundedMinor)}</strong><p>{tr(`${analytics.refundCount} 笔已完成退款`, `${analytics.refundCount} completed`)}</p></div>
              </div>
              <section className="panel">
                <h2>{tr("订单状态", "Order status")}</h2>
                <p>{tr("待付款", "Pending")} {analytics.statusCounts.pending} · {tr("已付款", "Paid")} {analytics.statusCounts.paid} · {tr("已发货", "Shipped")} {analytics.statusCounts.shipped} · {tr("已取消", "Cancelled")} {analytics.statusCounts.cancelled} · {tr("付款失败", "Payment failed")} {analytics.statusCounts.paymentFailed} · {tr("已退款订单", "Refunded orders")} {analytics.statusCounts.refunded}</p>
              </section>
              <div className="columns">
                <section className="panel">
                  <h2>{tr("热销商品（按销量）", "Top products by quantity")}</h2>
                  {analytics.topProducts.length ? analytics.topProducts.map((item) => (
                    <p key={item.sku}>{item.name} · {item.sku} · ×{item.quantity} · {money(item.revenueMinor)}</p>
                  )) : <p className="muted">{tr("该时段暂无已付款订单", "No paid orders in this range")}</p>}
                  <h2>{tr("热销商品（按收入）", "Top products by revenue")}</h2>
                  {analytics.topProductsByRevenue.length ? analytics.topProductsByRevenue.map((item) => (
                    <p key={item.sku}>{item.name} · {item.sku} · {money(item.revenueMinor)} · ×{item.quantity}</p>
                  )) : <p className="muted">{tr("该时段暂无已付款订单", "No paid orders in this range")}</p>}
                </section>
                <section className="panel">
                  <h2>{tr(`低库存提醒（≤ ${analytics.lowStockThreshold}，共 ${analytics.lowStockCount} 个规格）`, `Low stock (≤ ${analytics.lowStockThreshold}, ${analytics.lowStockCount} variants)`)}</h2>
                  {analytics.lowStock.length ? analytics.lowStock.map((item) => (
                    <p key={item.sku}>{item.productName} · {item.sku} · {item.size}/{item.color} · {tr("库存", "stock")} {item.stock}</p>
                  )) : <p className="muted">{tr("暂无低库存规格", "No low-stock variants")}</p>}
                </section>
              </div>
              <section className="panel">
                <h2>{tr("最近订单", "Recent orders")}</h2>
                {analytics.recentOrders.length ? analytics.recentOrders.map((order) => (
                  <p key={order.id}>{new Date(order.createdAt).toLocaleString()} · {order.customerName} · {order.status} · {money(order.total)} · ×{order.itemCount}</p>
                )) : <p className="muted">{tr("暂无订单", "No orders yet")}</p>}
              </section>
            </>
          )}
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
      {tab === "coupons-tax" && (
        <>
          <h1>{tr("优惠券与税费", "Coupons & tax")}</h1>
          <p className="notice">{tr("税务由商家自己注册、申报与缴纳；平台只提供税率设置与按辖区汇总的销售额/税额报表。注册门槛按销售额（总额与净额）判断，不按税额。", "Merchants register, file and remit their own taxes; the platform provides rate settings and per-jurisdiction sales/tax reports. Thresholds use sales amounts (gross and net), not tax collected.")}</p>
          {allowed(permissions, "coupons.view") && <section className="panel">
            <h2>{tr("优惠券", "Coupons")}</h2>
            {coupons.map((coupon) => <p key={coupon.id}>{coupon.code} · {coupon.kind === "percentage" ? `${coupon.value / 100}%` : money(coupon.value)} · {tr("已用", "used")} {coupon.usageCount}{coupon.usageLimit ? `/${coupon.usageLimit}` : ""} · {coupon.active ? tr("启用", "active") : tr("停用", "inactive")}
              {allowed(permissions, "coupons.manage") && <button disabled={busy} className="secondary" onClick={() => ops(`admin/coupons/${coupon.id}`, {}, "DELETE")}>{tr("删除", "Delete")}</button>}</p>)}
            {allowed(permissions, "coupons.manage") && <form onSubmit={(event) => { event.preventDefault(); const v = new FormData(event.currentTarget); ops("admin/coupons", { code: v.get("code"), kind: v.get("kind"), value: Number(v.get("value")), minSpendMinor: Number(v.get("minSpendMinor") || 0), usageLimit: v.get("usageLimit") ? Number(v.get("usageLimit")) : null, endsAt: v.get("endsAt") || null }); }}>
              <label>{tr("代码", "Code")}<input name="code" required maxLength={64} /></label>
              <label>{tr("类型", "Kind")}<select name="kind"><option value="percentage">{tr("百分比（基点，1000=10%）", "Percentage (bps, 1000=10%)")}</option><option value="fixed">{tr("固定金额（分）", "Fixed amount (minor units)")}</option></select></label>
              <label>{tr("数值", "Value")}<input name="value" type="number" min="1" required /></label>
              <label>{tr("最低消费（分）", "Minimum spend (minor)")}<input name="minSpendMinor" type="number" min="0" defaultValue={0} /></label>
              <label>{tr("使用上限（空=不限）", "Usage limit (blank = unlimited)")}<input name="usageLimit" type="number" min="1" /></label>
              <label>{tr("截止日期", "Ends at")}<input name="endsAt" type="date" /></label>
              <button disabled={busy}>{tr("保存优惠券", "Save coupon")}</button>
            </form>}
          </section>}
          {allowed(permissions, "taxes.view") && <section className="panel">
            <h2>{tr("税率（按国家/州，基点）", "Tax rates (country/state, bps)")}</h2>
            <label><input type="checkbox" checked={taxInclusive} disabled={!allowed(permissions, "taxes.manage") || busy} onChange={(event) => { setTaxInclusive(event.target.checked); ops("admin/tax-config", { pricesIncludeTax: event.target.checked }); }} /> {tr("商品价含税（默认，买家看到多少付多少）", "Prices include tax (default)")}</label>
            {taxRates.map((rate) => <p key={rate.id}>{rate.country}{rate.state ? `/${rate.state}` : ""} · {rate.rateBps / 100}% · {rate.active ? tr("启用", "active") : tr("停用", "inactive")}
              {allowed(permissions, "taxes.manage") && <button disabled={busy} className="secondary" onClick={() => ops(`admin/tax-rates/${rate.id}`, {}, "DELETE")}>{tr("删除", "Delete")}</button>}</p>)}
            {allowed(permissions, "taxes.manage") && <form onSubmit={(event) => { event.preventDefault(); const v = new FormData(event.currentTarget); ops("admin/tax-rates", { country: v.get("country"), state: v.get("state") || "", rateBps: Number(v.get("rateBps")) }); }}>
              <label>{tr("国家代码", "Country")}<input name="country" required maxLength={2} /></label>
              <label>{tr("州/省代码（空=全国）", "State (blank = country-wide)")}<input name="state" maxLength={16} /></label>
              <label>{tr("税率基点（825=8.25%）", "Rate bps (825=8.25%)")}<input name="rateBps" type="number" min="0" max="10000" required /></label>
              <button disabled={busy}>{tr("保存税率", "Save tax rate")}</button>
            </form>}
            <h2>{tr("税务汇总（已付款订单）", "Tax summary (paid orders)")}</h2>
            {(taxSummary?.rows || []).map((row: any, index: number) => <p key={index}>{row.country || "—"}{row.state ? `/${row.state}` : ""} · {row.orders} {tr("单", "orders")} · {tr("销售总额", "gross")} {money(row.grossSalesMinor)} · {tr("净额", "net")} {money(row.netSalesMinor)} · {tr("税额", "tax")} {money(row.taxCollectedMinor)}</p>)}
            <p><a href={`${basePath}/api/admin/tax-summary?format=csv`}>{tr("导出 CSV", "Export CSV")}</a></p>
          </section>}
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
