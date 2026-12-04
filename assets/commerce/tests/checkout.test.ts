import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
const temp = mkdtempSync(join(tmpdir(), "web-builder-checkout-"));
process.env.DATABASE_URL = "file:" + join(temp, "test.db").replaceAll("\\", "/");
process.env.TEST_PAYMENT_SECRET = "test-only-secret-".repeat(4);
delete process.env.DEMO_PAYMENT_MODE;
let db: typeof import("../lib/db").db;
let closeDb: typeof import("../lib/db").closeDb;
let schema: typeof import("../lib/schema");
let commerce: typeof import("../lib/commerce");
let checkout: typeof import("../lib/checkout");
let pricing: typeof import("../lib/pricing");
let sequence = 0;
async function variant(stock = 10, price = 10000) {
  await db.insert(schema.categories).values({ id: "test-category", name: "Test" }).onConflictDoNothing();
  const productId = `checkout-product-${sequence}`;
  const variantId = `checkout-variant-${sequence}`;
  await db.insert(schema.products).values({ id: productId, name: "Checkout shirt", categoryId: "test-category" });
  await db.insert(schema.variants).values({ id: variantId, productId, sku: `CHK-${sequence++}`, size: "M", color: "Black", stock, price });
  return variantId;
}
const input = (variantId: string, extra: Record<string, unknown> = {}) => ({
  customerName: "Test", email: "buyer@example.test", address: "1 Test St",
  items: [{ variantId, quantity: 1 }], ...extra,
});
function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
before(async () => {
  execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], { env: process.env, stdio: "pipe" });
  ({ db, closeDb } = await import("../lib/db"));
  schema = await import("../lib/schema");
  commerce = await import("../lib/commerce");
  checkout = await import("../lib/checkout");
  pricing = await import("../lib/pricing");
});
after(async () => { if (closeDb) closeDb(); rmSync(temp, { recursive: true, force: true }); });

test("unconfigured providers and simulated payment fail closed", async () => {
  const v = await variant();
  const receipt = await commerce.createOrder(input(v), "unconfigured-key-0001");
  await assert.rejects(() => checkout.createPaypalCheckout(receipt.order.id, receipt.accessToken), /not configured/);
  await assert.rejects(() => checkout.createStripeCheckout(receipt.order.id, receipt.accessToken, {}), /not configured/);
  await assert.rejects(() => commerce.testPayment(receipt.order.id, "demo-event-1", "success"), /Simulated payment is disabled/);
  assert.equal((await checkout.checkoutStatus()).demo, false);
  const order = await commerce.readOrder(receipt.order.id, receipt.accessToken);
  assert.equal(order.status, "PENDING");
});

test("tax-inclusive pricing backs tax out; exclusive adds it; DDP/DDU totals", async () => {
  await pricing.saveTaxRate({ country: "US", state: "CA", rateBps: 1000 });
  const v = await variant(10, 11000);
  const inclusive = await commerce.createOrder(input(v, { country: "US", state: "CA" }), "tax-inclusive-0001");
  assert.equal(inclusive.order.total, 11000);
  assert.equal(inclusive.order.taxMinor, 1000);
  assert.equal(inclusive.order.netSalesMinor, 10000);
  assert.equal(inclusive.order.taxInclusive, true);
  await pricing.saveTaxConfig({ pricesIncludeTax: false });
  try {
    const exclusive = await commerce.createOrder(input(v, { country: "US", state: "CA" }), "tax-exclusive-0001");
    assert.equal(exclusive.order.taxMinor, 1100);
    assert.equal(exclusive.order.netSalesMinor, 11000);
    assert.equal(exclusive.order.total, 12100);
  } finally {
    await pricing.saveTaxConfig({ pricesIncludeTax: true });
  }
  const ddp = await commerce.createOrder(input(v, { dutiesMinor: 500, dutiesMode: "DDP", shippingMinor: 300 }), "duties-ddp-key-0001");
  assert.equal(ddp.order.total, 11000 + 300 + 500);
  assert.equal(ddp.order.dutiesMode, "DDP");
  const ddu = await commerce.createOrder(input(v, { dutiesMinor: 500, dutiesMode: "DDU", shippingMinor: 300 }), "duties-ddu-key-0001");
  assert.equal(ddu.order.total, 11000 + 300);
  assert.equal(ddu.order.dutiesMinor, 500);
  assert.equal(ddu.order.dutiesMode, "DDU");
  // No configured rate for the destination means no tax is invented.
  const untaxed = await commerce.createOrder(input(v, { country: "FR" }), "tax-none-key-00001");
  assert.equal(untaxed.order.taxMinor, 0);
});

test("coupons validate, snapshot, enforce limits and release on failure", async () => {
  await pricing.saveCoupon({ code: "save10", kind: "percentage", value: 1000, minSpendMinor: 5000, usageLimit: 1 });
  await pricing.saveCoupon({ code: "fixed5", kind: "fixed", value: 500 });
  await pricing.saveCoupon({ code: "expired", kind: "fixed", value: 500, endsAt: "2020-01-01" });
  const v = await variant(10, 10000);
  const quoted = await pricing.validateCouponForItems({ code: "SAVE10", items: [{ variantId: v, quantity: 1 }] });
  assert.equal(quoted.discountMinor, 1000);
  const first = await commerce.createOrder(input(v, { couponCode: "SAVE10" }), "coupon-first-0001");
  assert.equal(first.order.discountMinor, 1000);
  assert.equal(first.order.total, 9000);
  assert.equal(first.order.couponCode, "SAVE10");
  // Usage limit reached: second checkout is rejected, stock untouched.
  await assert.rejects(() => commerce.createOrder(input(v, { couponCode: "SAVE10" }), "coupon-second-0001"), /usage limit|not available/);
  await assert.rejects(() => commerce.createOrder(input(v, { couponCode: "EXPIRED" }), "coupon-expired-0001"), /expired/);
  await assert.rejects(() => commerce.createOrder(input(v, { couponCode: "NOPE" }), "coupon-missing-0001"), /not available/);
  // Payment failure releases the redemption for a later buyer.
  process.env.DEMO_PAYMENT_MODE = "true";
  try {
    await commerce.testPayment(first.order.id, "coupon-fail-event", "failure");
  } finally {
    delete process.env.DEMO_PAYMENT_MODE;
  }
  const coupon = (await pricing.listCoupons()).find((c) => c.code === "SAVE10")!;
  assert.equal(coupon.usageCount, 0);
  const retry = await commerce.createOrder(input(v, { couponCode: "SAVE10" }), "coupon-retry-0001");
  assert.equal(retry.order.total, 9000);
});

test("PayPal checkout captures and only matching amounts mark paid", async () => {
  process.env.PAYPAL_CLIENT_ID = "test-client";
  process.env.PAYPAL_CLIENT_SECRET = "test-secret";
  process.env.PAYPAL_MODE = "sandbox";
  const v = await variant(10, 10000);
  const receipt = await commerce.createOrder(input(v), "paypal-order-0001");
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(String(url));
    if (String(url).endsWith("/v1/oauth2/token")) return jsonResponse({ access_token: "tok" });
    if (String(url).endsWith("/v2/checkout/orders")) {
      return jsonResponse({ id: "PP-ORDER-1", links: [{ rel: "approve", href: "https://paypal.example/approve" }] });
    }
    if (String(url).includes("/capture")) {
      return jsonResponse({
        id: "PP-ORDER-1", status: "COMPLETED",
        purchase_units: [{ payments: { captures: [{ id: "PP-CAPTURE-1", status: "COMPLETED", amount: { value: "100.00", currency_code: receipt.order.currency } }] } }],
      });
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;
  const created = await checkout.createPaypalCheckout(receipt.order.id, receipt.accessToken, { fetchFn });
  assert.equal(created.paypalOrderId, "PP-ORDER-1");
  assert.equal(created.approveUrl, "https://paypal.example/approve");
  const paid = await checkout.capturePaypalCheckout(receipt.order.id, receipt.accessToken, "PP-ORDER-1", { fetchFn });
  assert.equal(paid.status, "PAID");
  assert.equal(paid.paymentProvider, "paypal");
  assert.equal(paid.paymentReference, "PP-CAPTURE-1");
  assert.ok(calls.some((url) => url.includes("api-m.sandbox.paypal.com")));

  // Amount mismatch: capture succeeds at PayPal but order must not go PAID.
  const receipt2 = await commerce.createOrder(input(v), "paypal-order-0002");
  const badFetch = (async (url: string) => {
    if (String(url).endsWith("/v1/oauth2/token")) return jsonResponse({ access_token: "tok" });
    if (String(url).endsWith("/v2/checkout/orders")) return jsonResponse({ id: "PP-ORDER-2", links: [] });
    return jsonResponse({
      id: "PP-ORDER-2", status: "COMPLETED",
      purchase_units: [{ payments: { captures: [{ id: "PP-CAPTURE-2", status: "COMPLETED", amount: { value: "1.00", currency_code: receipt2.order.currency } }] } }],
    });
  }) as typeof fetch;
  await checkout.createPaypalCheckout(receipt2.order.id, receipt2.accessToken, { fetchFn: badFetch });
  await assert.rejects(
    () => checkout.capturePaypalCheckout(receipt2.order.id, receipt2.accessToken, "PP-ORDER-2", { fetchFn: badFetch }),
    /does not match/,
  );
  assert.equal((await commerce.readOrder(receipt2.order.id, receipt2.accessToken)).status, "PENDING");
  delete process.env.PAYPAL_CLIENT_ID;
  delete process.env.PAYPAL_CLIENT_SECRET;
});

test("PayPal webhook verifies signature and duplicate events are idempotent", async () => {
  process.env.PAYPAL_CLIENT_ID = "test-client";
  process.env.PAYPAL_CLIENT_SECRET = "test-secret";
  process.env.PAYPAL_WEBHOOK_ID = "WH-1";
  const v = await variant(10, 10000);
  const receipt = await commerce.createOrder(input(v), "paypal-webhook-0001");
  const fetchFn = (async (url: string) => {
    if (String(url).endsWith("/v1/oauth2/token")) return jsonResponse({ access_token: "tok" });
    if (String(url).includes("verify-webhook-signature")) return jsonResponse({ verification_status: "SUCCESS" });
    return jsonResponse({}, 404);
  }) as typeof fetch;
  const event = {
    id: "WH-EVENT-1", event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource: { id: "PP-CAPTURE-9", custom_id: receipt.order.id, amount: { value: "100.00", currency_code: receipt.order.currency } },
  };
  const headers = {
    "paypal-auth-algo": "SHA256withRSA", "paypal-cert-url": "https://paypal.example/cert",
    "paypal-transmission-id": "t1", "paypal-transmission-sig": "sig", "paypal-transmission-time": "2026-12-04T00:00:00Z",
  };
  const first = await checkout.handlePaypalWebhook(headers, JSON.stringify(event), { fetchFn });
  assert.equal((first as { order: { status: string } }).order.status, "PAID");
  const duplicate = await checkout.handlePaypalWebhook(headers, JSON.stringify(event), { fetchFn });
  assert.equal((duplicate as { duplicate?: boolean }).duplicate, true);
  const events = await db.select().from(schema.paymentEvents).where(eq(schema.paymentEvents.orderId, receipt.order.id));
  assert.equal(events.length, 1);
  assert.equal(events[0].reference, "PP-CAPTURE-9");
  delete process.env.PAYPAL_CLIENT_ID;
  delete process.env.PAYPAL_CLIENT_SECRET;
  delete process.env.PAYPAL_WEBHOOK_ID;
});

test("Stripe checkout session and signed webhook mark paid once", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_dummy";
  process.env.STORE_PUBLIC_URL = "https://store.example";
  const v = await variant(10, 10000);
  const receipt = await commerce.createOrder(input(v), "stripe-order-0001");
  const fetchFn = (async (url: string, init?: RequestInit) => {
    assert.ok(String(url).includes("/v1/checkout/sessions"));
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("line_items[0][price_data][unit_amount]"), "10000");
    assert.equal(body.get("metadata[orderId]"), receipt.order.id);
    return jsonResponse({ id: "cs_test_1", url: "https://checkout.stripe.example/cs_test_1" });
  }) as typeof fetch;
  const created = await checkout.createStripeCheckout(receipt.order.id, receipt.accessToken, {}, { fetchFn });
  assert.equal(created.sessionId, "cs_test_1");
  assert.equal(created.checkoutUrl, "https://checkout.stripe.example/cs_test_1");

  const event = {
    id: "evt_1", type: "checkout.session.completed",
    data: { object: { id: "cs_test_1", payment_status: "paid", payment_intent: "pi_1", amount_total: 10000, currency: receipt.order.currency.toLowerCase(), metadata: { orderId: receipt.order.id } } },
  };
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", "whsec_dummy").update(`${timestamp}.${payload}`).digest("hex");
  await assert.rejects(() => checkout.handleStripeWebhook(payload, `t=${timestamp},v1=${"0".repeat(64)}`), /signature/);
  const first = await checkout.handleStripeWebhook(payload, `t=${timestamp},v1=${signature}`);
  assert.equal((first as { order: { status: string } }).order.status, "PAID");
  const duplicate = await checkout.handleStripeWebhook(payload, `t=${timestamp},v1=${signature}`);
  assert.equal((duplicate as { duplicate?: boolean }).duplicate, true);
  const order = await commerce.readOrder(receipt.order.id, receipt.accessToken);
  assert.equal(order.paymentProvider, "stripe");
  assert.equal(order.paymentReference, "pi_1");

  // Amount mismatch via webhook must not mark paid.
  const receipt2 = await commerce.createOrder(input(v), "stripe-order-0002");
  const badEvent = {
    id: "evt_2", type: "checkout.session.completed",
    data: { object: { id: "cs_test_2", payment_status: "paid", payment_intent: "pi_2", amount_total: 100, currency: receipt2.order.currency.toLowerCase(), metadata: { orderId: receipt2.order.id } } },
  };
  const badPayload = JSON.stringify(badEvent);
  const badSignature = createHmac("sha256", "whsec_dummy").update(`${timestamp}.${badPayload}`).digest("hex");
  await assert.rejects(() => checkout.handleStripeWebhook(badPayload, `t=${timestamp},v1=${badSignature}`), /does not match/);
  assert.equal((await commerce.readOrder(receipt2.order.id, receipt2.accessToken)).status, "PENDING");
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STORE_PUBLIC_URL;
});

test("tax summary reports gross/net sales by jurisdiction", async () => {
  const v = await variant(10, 11000);
  const receipt = await commerce.createOrder(input(v, { country: "US", state: "CA" }), "tax-summary-order-1");
  process.env.DEMO_PAYMENT_MODE = "true";
  try {
    await commerce.testPayment(receipt.order.id, "tax-summary-event", "success");
  } finally {
    delete process.env.DEMO_PAYMENT_MODE;
  }
  const summary = await pricing.taxSummary({});
  const ca = summary.rows.find((row) => row.country === "US" && row.state === "CA");
  assert.ok(ca);
  assert.ok(ca.grossSalesMinor >= ca.netSalesMinor);
  assert.ok(ca.taxCollectedMinor >= 0);
  const csv = pricing.taxSummaryCsv(summary);
  assert.ok(csv.startsWith("country,state,currency,orders,grossSalesMinor,netSalesMinor,taxCollectedMinor"));
});

test("PayPal and Stripe can both be enabled; disabled channels are rejected", async () => {
  process.env.PAYPAL_CLIENT_ID = "test-client";
  process.env.PAYPAL_CLIENT_SECRET = "test-secret";
  process.env.STRIPE_SECRET_KEY = "sk_test_channel";
  const { systemSettings } = schema as any;
  const setChannels = async (paypalEnabled: boolean, stripeEnabled: boolean) => {
    const value = JSON.stringify({ paypalEnabled, stripeEnabled });
    await db.insert(systemSettings).values({ key: "site", value })
      .onConflictDoUpdate({ target: systemSettings.key, set: { value } });
  };
  try {
    await setChannels(true, true);
    let status = await checkout.checkoutStatus();
    assert.equal(status.paypal.available, true);
    assert.equal(status.stripe.available, true);
    await setChannels(false, true);
    status = await checkout.checkoutStatus();
    assert.equal(status.paypal.available, false);
    assert.equal(status.stripe.available, true);
    const v = await variant();
    const receipt = await commerce.createOrder(input(v), "disabled-paypal-0001");
    await assert.rejects(
      () => checkout.createPaypalCheckout(receipt.order.id, receipt.accessToken),
      /disabled in store settings/,
    );
    await setChannels(true, false);
    await assert.rejects(
      () => checkout.createStripeCheckout(receipt.order.id, receipt.accessToken, {}),
      /disabled in store settings/,
    );
  } finally {
    await setChannels(true, true);
  }
});
