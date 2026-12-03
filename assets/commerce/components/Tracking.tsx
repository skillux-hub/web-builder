"use client";
import { useState, type FormEvent } from "react";
import { api, tr } from "@/lib/ui";

type Shipment = {
  id: string;
  direction: string;
  courierName: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  status: string;
  trackingJson: string;
};
type ReturnRow = { id: string; status: string; reason: string };

/** Buyer tracking lookup + return request, gated by the order access token. */
export function Tracking() {
  const [shipments, setShipments] = useState<Shipment[]>([]);
  const [returns, setReturns] = useState<ReturnRow[]>([]);
  const [orderId, setOrderId] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const headers = { "x-order-token": token };
      const [tracking, ret] = await Promise.all([
        api(`orders/${encodeURIComponent(orderId)}/tracking`, { headers }),
        api(`orders/${encodeURIComponent(orderId)}/returns`, { headers }),
      ]);
      setShipments(tracking.shipments || []);
      setReturns(ret.returns || []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function requestReturn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const reason = String(new FormData(event.currentTarget).get("reason") || "");
    try {
      const result = await api(`orders/${encodeURIComponent(orderId)}/returns`, {
        method: "POST",
        headers: { "x-order-token": token },
        body: JSON.stringify({ reason }),
      });
      setReturns([result.return, ...returns]);
      setMessage(tr("退货申请已提交", "Return request submitted"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="storefront">
      <main>
        <h1>{tr("物流查询与退货", "Tracking & returns")}</h1>
        {error && <p role="alert" className="error">{error}</p>}
        {message && <p role="status" className="success">{message}</p>}
        <form className="panel checkout" onSubmit={lookup}>
          <label>{tr("订单号", "Order ID")}<input required value={orderId} onChange={(e) => setOrderId(e.target.value)} /></label>
          <label>{tr("订单访问令牌", "Order access token")}<input required value={token} onChange={(e) => setToken(e.target.value)} /></label>
          <button disabled={busy}>{tr("查询", "Look up")}</button>
        </form>
        {shipments.map((shipment) => (
          <article className="panel" key={shipment.id}>
            <h2>{shipment.direction === "return" ? tr("退货包裹", "Return parcel") : tr("包裹", "Parcel")} · {shipment.status}</h2>
            <p>{shipment.courierName || ""} {shipment.trackingNumber || tr("运单号待生成", "Tracking number pending")}</p>
            {shipment.trackingUrl && <p><a href={shipment.trackingUrl} target="_blank" rel="noreferrer">{tr("承运商轨迹", "Carrier tracking")}</a></p>}
            <pre>{shipment.trackingJson}</pre>
          </article>
        ))}
        {returns.map((ret) => (
          <article className="panel" key={ret.id}>
            <p>{tr("退货", "Return")} {ret.id} · {ret.status}</p>
            <p>{ret.reason}</p>
          </article>
        ))}
        <form className="panel checkout" onSubmit={requestReturn}>
          <h2>{tr("申请退货", "Request a return")}</h2>
          <label>{tr("原因", "Reason")}<textarea name="reason" /></label>
          <button disabled={busy || !orderId || !token}>{tr("提交退货申请", "Submit return request")}</button>
        </form>
      </main>
    </div>
  );
}
