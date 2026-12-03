import { products, saveProduct, changeOrder, listOrders, publicOrder } from "./commerce";
import { audit, authorize, type Actor } from "./governance";
import { body } from "./http";
import { BusinessError } from "./errors";
import { storeAnalytics } from "./analytics";
import {
  importProducts,
  importTemplateCsv,
  previewProductImport,
} from "./product-import";
import {
  deleteCoupon,
  deleteTaxRate,
  listCoupons,
  listTaxRates,
  saveCoupon,
  saveTaxConfig,
  saveTaxRate,
  taxConfig,
  taxSummary,
  taxSummaryCsv,
} from "./pricing";
import {
  buyShipmentLabel,
  createMarketingBroadcast,
  createMarketingSegment,
  createRefund,
  createReturnLabel,
  createShipmentForOrder,
  emailAbandonedCart,
  listMarketingContacts,
  listRefunds,
  listReturns,
  listShipments,
  quoteShipping,
  syncShipmentTracking,
  transitionReturn,
  updateShipmentManually,
} from "./ops";

export async function businessAdmin(
  request: Request,
  path: string[],
  actor: Actor,
): Promise<Response | null> {
  const route = path.join("/");
  const method = request.method;
  const reply = (value: unknown) =>
    Response.json(value, { headers: { "cache-control": "no-store" } });
  if (route === "admin/products" && method === "GET") {
    authorize(actor, "catalog.view");
    return reply({ products: await products(true) });
  }
  if (route === "admin/products" && method === "POST") {
    authorize(actor, "catalog.manage");
    const product = await saveProduct(await body(request));
    await audit(actor, "product.save", product.id);
    return reply({ product });
  }
  // Product CSV import (generic template / Shopify / WooCommerce exports).
  // Template and dry-run preview require the same catalog.manage permission
  // as applying the import; the CSV travels as JSON text (upload is read
  // client-side), capped just above the importer's own 1 MB limit.
  if (route === "admin/products/import/template" && method === "GET") {
    authorize(actor, "catalog.manage");
    return new Response(importTemplateCsv(), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="product-import-template.csv"',
        "cache-control": "no-store",
      },
    });
  }
  if (route === "admin/products/import" && method === "POST") {
    authorize(actor, "catalog.manage");
    const input = await body(request, 1_100_000);
    if (input.dryRun === true) {
      return reply({ import: await previewProductImport(input.csv) });
    }
    const result = await importProducts(input.csv);
    await audit(actor, "product.import", result.format, {
      created: result.summary.created,
      updated: result.summary.updated,
      skipped: result.summary.skipped,
      errors: result.summary.errorCount,
    });
    return reply({ import: result });
  }
  // Store analytics from local orders/refunds/inventory (no traffic data).
  if (route === "admin/analytics" && method === "GET") {
    authorize(actor, "orders.view");
    const params = new URL(request.url).searchParams;
    const days = params.get("days") ?? "30";
    if (days !== "7" && days !== "30") {
      throw new BusinessError("Analytics range must be 7 or 30 days");
    }
    return reply({
      analytics: await storeAnalytics({
        days: Number(days),
        lowStockThreshold: params.get("lowStockThreshold") ?? undefined,
      }),
    });
  }
  if (route === "admin/orders" && method === "GET") {
    authorize(actor, "orders.view");
    return reply({ orders: (await listOrders(200)).map(publicOrder) });
  }
  if (path.length === 3 && path[1] === "orders" && method === "PATCH") {
    authorize(actor, "orders.manage");
    const order = await changeOrder(path[2], (await body(request)).status);
    await audit(actor, "order.status", order.id, { status: order.status });
    return reply({ order });
  }
  // Easyship shipping: quote, create shipment/label, sync tracking, manual entry.
  if (path.length === 5 && path[1] === "orders" && path[3] === "shipping" && path[4] === "rates" && method === "POST") {
    authorize(actor, "shipping.manage");
    return reply(await quoteShipping(path[2], await body(request)));
  }
  if (path.length === 4 && path[1] === "orders" && path[3] === "shipments" && method === "POST") {
    authorize(actor, "shipping.manage");
    const shipment = await createShipmentForOrder(path[2], await body(request));
    await audit(actor, "shipment.create", shipment.id, { orderId: path[2] });
    return reply({ shipment });
  }
  if (path.length === 4 && path[1] === "orders" && path[3] === "shipments" && method === "GET") {
    authorize(actor, "shipping.view");
    return reply({ shipments: await listShipments(path[2]) });
  }
  if (route === "admin/shipments" && method === "GET") {
    authorize(actor, "shipping.view");
    return reply({ shipments: await listShipments() });
  }
  if (path.length === 4 && path[1] === "shipments" && path[3] === "label" && method === "POST") {
    authorize(actor, "shipping.manage");
    const shipment = await buyShipmentLabel(path[2], await body(request));
    await audit(actor, "shipment.label", shipment.id);
    return reply({ shipment });
  }
  if (path.length === 5 && path[1] === "shipments" && path[3] === "tracking" && path[4] === "sync" && method === "POST") {
    authorize(actor, "shipping.manage");
    return reply({ shipment: await syncShipmentTracking(path[2]) });
  }
  if (path.length === 3 && path[1] === "shipments" && method === "PATCH") {
    authorize(actor, "shipping.manage");
    const shipment = await updateShipmentManually(path[2], await body(request));
    await audit(actor, "shipment.manual", shipment.id);
    return reply({ shipment });
  }
  // Returns / RMA.
  if (route === "admin/returns" && method === "GET") {
    authorize(actor, "returns.view");
    return reply({ returns: await listReturns() });
  }
  if (path.length === 3 && path[1] === "returns" && method === "PATCH") {
    authorize(actor, "returns.manage");
    const ret = await transitionReturn(path[2], (await body(request)).status);
    await audit(actor, "return.status", ret.id, { status: ret.status });
    return reply({ return: ret });
  }
  if (path.length === 4 && path[1] === "returns" && path[3] === "label" && method === "POST") {
    authorize(actor, "returns.manage");
    const shipment = await createReturnLabel(path[2], await body(request));
    await audit(actor, "return.label", path[2], { shipmentId: shipment.id });
    return reply({ shipment });
  }
  // Product refunds via PayPal/Stripe (Easyship never refunds products).
  if (path.length === 4 && path[1] === "orders" && path[3] === "refunds" && method === "POST") {
    authorize(actor, "refunds.manage");
    const refund = await createRefund(path[2], await body(request));
    await audit(actor, "refund.create", refund.id, { orderId: path[2], provider: refund.provider });
    return reply({ refund });
  }
  if (route === "admin/refunds" && method === "GET") {
    authorize(actor, "refunds.manage");
    return reply({ refunds: await listRefunds() });
  }
  // Coupons.
  if (route === "admin/coupons" && method === "GET") {
    authorize(actor, "coupons.view");
    return reply({ coupons: await listCoupons() });
  }
  if (route === "admin/coupons" && method === "POST") {
    authorize(actor, "coupons.manage");
    const coupon = await saveCoupon(await body(request));
    await audit(actor, "coupon.save", coupon.id, { code: coupon.code });
    return reply({ coupon });
  }
  if (path.length === 3 && path[1] === "coupons" && method === "DELETE") {
    authorize(actor, "coupons.manage");
    const result = await deleteCoupon(path[2]);
    await audit(actor, "coupon.delete", path[2]);
    return reply(result);
  }
  // Manual tax rates, tax-inclusive toggle and jurisdiction reporting.
  // Thresholds use gross/net sales amounts; the platform does not file or
  // remit merchant taxes.
  if (route === "admin/tax-rates" && method === "GET") {
    authorize(actor, "taxes.view");
    return reply({ taxRates: await listTaxRates(), config: await taxConfig() });
  }
  if (route === "admin/tax-rates" && method === "POST") {
    authorize(actor, "taxes.manage");
    const taxRate = await saveTaxRate(await body(request));
    await audit(actor, "tax-rate.save", taxRate.id, {
      country: taxRate.country,
      state: taxRate.state,
      rateBps: taxRate.rateBps,
    });
    return reply({ taxRate });
  }
  if (path.length === 3 && path[1] === "tax-rates" && method === "DELETE") {
    authorize(actor, "taxes.manage");
    const result = await deleteTaxRate(path[2]);
    await audit(actor, "tax-rate.delete", path[2]);
    return reply(result);
  }
  if (route === "admin/tax-config" && method === "POST") {
    authorize(actor, "taxes.manage");
    const config = await saveTaxConfig(await body(request));
    await audit(actor, "tax-config.save", "commerce-tax", { ...config });
    return reply({ config });
  }
  if (route === "admin/tax-summary" && method === "GET") {
    authorize(actor, "taxes.view");
    const params = new URL(request.url).searchParams;
    const summary = await taxSummary({
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
    });
    if (params.get("format") === "csv") {
      return new Response(taxSummaryCsv(summary), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="tax-summary.csv"',
          "cache-control": "no-store",
        },
      });
    }
    return reply({ summary });
  }
  // Resend marketing with per-store consent.
  if (route === "admin/marketing/contacts" && method === "GET") {
    authorize(actor, "marketing.view");
    return reply({ contacts: await listMarketingContacts() });
  }
  if (route === "admin/marketing/segments" && method === "POST") {
    authorize(actor, "marketing.manage");
    return reply({ segment: await createMarketingSegment(await body(request)) });
  }
  if (route === "admin/marketing/broadcasts" && method === "POST") {
    authorize(actor, "marketing.manage");
    const broadcast = await createMarketingBroadcast(await body(request));
    await audit(actor, "marketing.broadcast", broadcast.id);
    return reply({ broadcast });
  }
  if (path.length === 5 && path[1] === "carts" && path[2] === "abandoned" && path[4] === "email" && method === "POST") {
    authorize(actor, "marketing.manage");
    return reply({ email: await emailAbandonedCart(path[3]) });
  }
  return null;
}
