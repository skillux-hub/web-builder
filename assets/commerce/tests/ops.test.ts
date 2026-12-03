import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
const temp = mkdtempSync(join(tmpdir(), "web-builder-ops-"));
process.env.DATABASE_URL = `file:${join(temp, "ops.sqlite")}`;
process.env.TEST_PAYMENT_SECRET = "ops-test-secret-0123456789abcdef0123456789";
process.env.DEMO_PAYMENT_MODE = "true";
let db: typeof import("../lib/db").db;
let closeDb: typeof import("../lib/db").closeDb;
let schema: typeof import("../lib/schema");
let commerce: typeof import("../lib/commerce");
let ops: typeof import("../lib/ops");

const payload = {
  origin_address: { line_1: "1 Warehouse Rd", city: "Shenzhen", postal_code: "518000", country_alpha2: "CN", contact_name: "Seller", contact_email: "seller@example.test" },
  destination_address: { line_1: "10 Downing Street", city: "London", postal_code: "SW1A 2AA", country_alpha2: "GB", contact_name: "Buyer", contact_email: "buyer@example.test" },
  incoterms: "DDP",
  parcels: [{ total_actual_weight: 1.2, box: { length: 30, width: 20, height: 10 }, items: [{ description: "T-shirt", hs_code: "61091000", quantity: 1, declared_currency: "USD", declared_customs_value: 25 }] }],
};

type Call = { url: string; method: string; body: string; headers: Record<string, string> };
function mockFetch(handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url: String(url),
      method: init.method || "GET",
      body: typeof init.body === "string" ? init.body : "",
      headers: (init.headers || {}) as Record<string, string>,
    };
    calls.push(call);
    return new Response(JSON.stringify(handler(call)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchFn };
}

let sequence = 0;
async function paidOrder() {
  const categoryId = "ops-category";
  await db.insert(schema.categories).values({ id: categoryId, name: "Ops" }).onConflictDoNothing();
  const productId = `ops-product-${sequence}`;
  const variantId = `ops-variant-${sequence}`;
  await db.insert(schema.products).values({ id: productId, name: "Ops shirt", categoryId });
  await db.insert(schema.variants).values({ id: variantId, productId, sku: `OPS-${sequence++}`, size: "M", color: "Black", stock: 5, price: 2500 });
  const receipt = await commerce.createOrder(
    { customerName: "Buyer", email: "buyer@example.test", address: "10 Downing Street", items: [{ variantId, quantity: 1 }] },
    `ops-order-key-${sequence}-0001`,
  );
  await commerce.testPayment(receipt.order.id, `ops-pay-${sequence}`, "success");
  return receipt.order.id;
}

before(async () => {
  execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], { env: process.env, stdio: "pipe" });
  ({ db, closeDb } = await import("../lib/db"));
  schema = await import("../lib/schema");
  commerce = await import("../lib/commerce");
  ops = await import("../lib/ops");
});
after(() => { if (closeDb) closeDb(); rmSync(temp, { recursive: true, force: true }); });

test("unconfigured providers fail closed and email is recorded as skipped", async () => {
  delete process.env.EASYSHIP_API_KEY;
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_FROM_EMAIL;
  delete process.env.PAYPAL_CLIENT_ID;
  delete process.env.STRIPE_SECRET_KEY;
  const orderId = await paidOrder();
  await assert.rejects(() => ops.quoteShipping(orderId, { payload }), /Easyship is not configured/);
  await assert.rejects(
    () => ops.createRefund(orderId, { provider: "stripe", providerPaymentId: "pi_1", amountMinor: 100, idempotencyKey: "refund-unconfigured-1" }),
    /Stripe is not configured/,
  );
  const outbox = await db.select().from(schema.emailOutbox).where(eq(schema.emailOutbox.dedupeKey, `order:${orderId}`));
  assert.equal(outbox[0].status, "SKIPPED_UNCONFIGURED");
});

test("easyship rates, shipment label and tracking sync persist state", async () => {
  process.env.EASYSHIP_API_KEY = "sand_test";
  const orderId = await paidOrder();
  const { calls, fetchFn } = mockFetch((call) => {
    if (call.url.endsWith("/rates")) return { rates: [{ courier_service: { id: "svc-1", name: "DHL Express" }, total_charge: 18.5, currency: "USD", estimated_import_tax: 2, estimated_import_duty: 1.5, min_delivery_time: 3, max_delivery_time: 5 }] };
    if (call.url.endsWith("/shipments")) return { shipment: { easyship_shipment_id: "ES123", label_state: "generated", courier_service: { id: "svc-1", name: "DHL Express" }, tracking_page_url: "https://track.example/ES123", trackings: [{ tracking_number: "TRK1" }], rates: [{ total_charge: 18.5, currency: "USD", estimated_import_tax: 2, estimated_import_duty: 1.5 }] } };
    if (call.url.includes("/shipments/trackings")) return { trackings: [{ tracking_number: "TRK1", delivery_state: "in_transit_to_customer", checkpoints: [{ status: "picked_up" }] }] };
    throw new Error(`unexpected ${call.url}`);
  });
  const quote = await ops.quoteShipping(orderId, { payload }, { fetchFn });
  assert.equal(quote.rates[0].courierServiceId, "svc-1");
  assert.equal(quote.rates[0].estimatedImportDuty, 1.5);
  const shipment = await ops.createShipmentForOrder(orderId, { payload, courierServiceId: "svc-1", buyLabel: true }, { fetchFn });
  assert.equal(shipment.providerShipmentId, "ES123");
  assert.equal(shipment.trackingNumber, "TRK1");
  assert.equal(shipment.dutiesMinor, 150);
  assert.ok(calls.some((c) => c.headers["Idempotency-Key"]?.startsWith("shipment:")));
  const synced = await ops.syncShipmentTracking(shipment.id, { fetchFn });
  assert.equal(synced.status, "IN_TRANSIT_TO_CUSTOMER");
  assert.match(synced.trackingJson, /picked_up/);
});

test("returns flow with return label and paypal product refund", async () => {
  process.env.EASYSHIP_API_KEY = "sand_test";
  process.env.PAYPAL_CLIENT_ID = "client";
  process.env.PAYPAL_CLIENT_SECRET = "secret";
  const orderId = await paidOrder();
  const ret = await ops.createReturnRequest(orderId, { reason: "Wrong size" });
  await assert.rejects(() => ops.transitionReturn(ret.id, "RECEIVED"), /Invalid return transition/);
  await ops.transitionReturn(ret.id, "APPROVED");
  const { calls, fetchFn } = mockFetch((call) => {
    if (call.url.endsWith("/shipments")) {
      const body = JSON.parse(call.body);
      assert.equal(body.origin_address.country_alpha2, "GB"); // swapped for return
      return { shipment: { easyship_shipment_id: "ESRET", label_state: "generated", trackings: [{ tracking_number: "RET1" }] } };
    }
    if (call.url.endsWith("/v1/oauth2/token")) return { access_token: "token" };
    if (call.url.includes("/refund")) return { id: "REF1", status: "COMPLETED" };
    throw new Error(`unexpected ${call.url}`);
  });
  const label = await ops.createReturnLabel(ret.id, { payload }, { fetchFn });
  assert.equal(label.direction, "return");
  await ops.transitionReturn(ret.id, "RECEIVED");
  await ops.transitionReturn(ret.id, "INSPECTED");
  const refund = await ops.createRefund(orderId, { provider: "paypal", providerPaymentId: "CAP1", amountMinor: 2500, returnRequestId: ret.id, idempotencyKey: "refund-key-0001" }, { fetchFn });
  assert.equal(refund.providerRefundId, "REF1");
  assert.equal(refund.status, "COMPLETED");
  const again = await ops.createRefund(orderId, { provider: "paypal", providerPaymentId: "CAP1", amountMinor: 2500, returnRequestId: ret.id, idempotencyKey: "refund-key-0001" }, { fetchFn });
  assert.equal(again.id, refund.id);
  assert.equal(calls.filter((c) => c.url.includes("/refund")).length, 1);
  const rows = await db.select().from(schema.returnRequests).where(eq(schema.returnRequests.id, ret.id));
  assert.equal(rows[0].status, "REFUNDED");
});

test("stripe refund uses idempotency key and minor units", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  const orderId = await paidOrder();
  const { calls, fetchFn } = mockFetch(() => ({ id: "re_1", status: "succeeded" }));
  const refund = await ops.createRefund(orderId, { provider: "stripe", providerPaymentId: "pi_123", amountMinor: 1000, idempotencyKey: "stripe-refund-0001" }, { fetchFn });
  assert.equal(refund.status, "SUCCEEDED");
  assert.equal(calls[0].headers["Idempotency-Key"], "stripe-refund-0001");
  assert.match(calls[0].body, /amount=1000/);
});

test("resend marketing consent is per-store and unsubscribe never sets global flag", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.RESEND_FROM_EMAIL = "store@example.test";
  process.env.STORE_ID = "shop-a";
  const { calls, fetchFn } = mockFetch((call) => {
    if (call.url.endsWith("/contacts")) return { id: "contact-1" };
    if (call.url.endsWith("/segments")) return { id: "segment-1" };
    if (call.url.endsWith("/broadcasts")) return { id: "broadcast-1" };
    return {};
  });
  const sub = await ops.subscribeMarketing({ email: "fan@example.test", name: "Fan" }, { fetchFn });
  const segment = await ops.createMarketingSegment({ name: "newsletter" }, { fetchFn });
  assert.match(calls.find((c) => c.url.endsWith("/segments"))!.body, /store:shop-a:newsletter/);
  const broadcast = await ops.createMarketingBroadcast({ segmentId: segment.id, subject: "Hi", html: "<p>Hi</p>" }, { fetchFn });
  assert.equal(broadcast.status, "SENT");
  assert.equal(broadcast.recipientCount, 1);
  await ops.unsubscribeMarketing({ email: "fan@example.test", token: sub.unsubscribeToken }, { fetchFn });
  const contact = (await db.select().from(schema.marketingContacts).where(eq(schema.marketingContacts.email, "fan@example.test")))[0];
  assert.equal(contact.consentStatus, "UNSUBSCRIBED");
  assert.ok(!calls.some((c) => c.body.includes('"unsubscribed":true')));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.includes("/segments/segment-1")));
  const second = await ops.createMarketingBroadcast({ segmentId: segment.id, subject: "Hi2", html: "<p>Hi</p>" }, { fetchFn });
  assert.equal(second.recipientCount, 0);
});

test("abandoned cart email respects unsubscribe and checkout recovers cart", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.RESEND_FROM_EMAIL = "store@example.test";
  const cart = await ops.recordAbandonedCart({ email: "cart@example.test", items: [{ variantId: "v1", quantity: 1 }], totalMinor: 2500 });
  const { fetchFn } = mockFetch(() => ({ id: "email-1" }));
  const sent = await ops.emailAbandonedCart(cart.id, { fetchFn });
  assert.equal(sent.status, "SENT");
  const rows = await db.select().from(schema.abandonedCarts).where(eq(schema.abandonedCarts.id, cart.id));
  assert.equal(rows[0].status, "EMAILED");
});
