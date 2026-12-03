import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { count, eq } from "drizzle-orm";
const temp = mkdtempSync(join(tmpdir(), "web-builder-commerce-"));
process.env.DATABASE_URL = "file:" + join(temp, "test.db").replaceAll("\\", "/");
process.env.TEST_PAYMENT_SECRET = "test-only-secret-".repeat(4);
process.env.DEMO_PAYMENT_MODE = "true";
let db: typeof import("../lib/db").db;
let closeDb: typeof import("../lib/db").closeDb;
let schema: typeof import("../lib/schema");
let commerce: typeof import("../lib/commerce");
const input = (variantId: string, quantity = 1) => ({ customerName: "Test", email: "test@example.test", address: "Test address", items: [{ variantId, quantity }] });
let sequence = 0;
async function variant(stock = 5, price = 2500) {
  const categoryId = "test-category";
  await db.insert(schema.categories).values({ id: categoryId, name: "Test" }).onConflictDoNothing();
  const productId = `test-product-${sequence}`;
  const variantId = `test-variant-${sequence}`;
  const sku = `TEST-${sequence++}`;
  await db.insert(schema.products).values({ id: productId, name: "Test shirt", categoryId });
  await db.insert(schema.variants).values({ id: variantId, productId, sku, size: "M", color: "Black", stock, price });
  return (await db.select().from(schema.variants).where(eq(schema.variants.id, variantId)))[0];
}
before(async () => {
  execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], { env: process.env, stdio: "pipe" });
  ({ db, closeDb } = await import("../lib/db")); schema = await import("../lib/schema"); commerce = await import("../lib/commerce");
});
after(async () => { if (closeDb) closeDb(); rmSync(temp, { recursive: true, force: true }); });
test("catalog edits become public data and orders use server prices", async () => {
  const product = await commerce.saveProduct({ name: "New shirt", category: "Shirts", variants: [{ sku: "NEW-M", size: "M", color: "White", price: 1990, stock: 2 }] });
  const publicProduct = (await commerce.products()).find((p) => p.id === product.id)!;
  assert.equal(publicProduct.variants[0].stock, 2);
  const receipt = await commerce.createOrder({ ...input(publicProduct.variants[0].id), total: 1, price: 1 }, "server-price-key-0001");
  assert.equal(receipt.order.total, 1990);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, publicProduct.variants[0].id)))[0].stock, 1);
  assert.equal((await db.select().from(schema.orders).where(eq(schema.orders.id, receipt.order.id)))[0].status, "PENDING");
  await assert.rejects(() => commerce.readOrder(receipt.order.id, "bad-token"), /not found/);
  assert.equal((await commerce.readOrder(receipt.order.id, receipt.accessToken)).id, receipt.order.id);
  assert.ok(!("accessHash" in receipt.order));
});
test("idempotent checkout preserves stock and rejects changed requests", async () => {
  const v = await variant(); const key = "idempotency-key-0001";
  const first = await commerce.createOrder(input(v.id), key);
  const second = await commerce.createOrder(input(v.id), key);
  assert.equal(first.order.id, second.order.id); assert.equal(first.accessToken, second.accessToken);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, v.id)))[0].stock, 4);
  await assert.rejects(() => commerce.createOrder(input(v.id, 2), key), /different request/);
});
test("invalid quantities and duplicate lines cannot bypass validation", async () => {
  const v = await variant();
  for (const quantity of [0, -1, 1.5, 101]) await assert.rejects(() => commerce.createOrder(input(v.id, quantity), "invalid-quantity-0001"));
  const order = input(v.id); order.items.push({ variantId: v.id, quantity: 1 });
  await assert.rejects(() => commerce.createOrder(order, "duplicate-items-0001"), /duplicate/);
  await assert.rejects(() => commerce.createOrder({ ...input(v.id), items: [null] }, "null-order-item-0001"), /Invalid order item/);
});
test("oversold and multi-line failed orders roll back every stock reservation", async () => {
  const a = await variant(3); const b = await variant(0);
  await assert.rejects(() => commerce.createOrder({ ...input(a.id), items: [{ variantId: a.id, quantity: 2 }, { variantId: b.id, quantity: 1 }] }, "rollback-stock-0001"), /stock/);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, a.id)))[0].stock, 3);
});
test("parallel buyers cannot both reserve the last unit", async () => {
  const v = await variant(1);
  const results = await Promise.allSettled([commerce.createOrder(input(v.id), "parallel-buyer-0001"), commerce.createOrder(input(v.id), "parallel-buyer-0002")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, v.id)))[0].stock, 0);
  assert.equal((await db.select({ value: count() }).from(schema.orderItems).where(eq(schema.orderItems.variantId, v.id)))[0].value, 1);
});
test("payment events and cancellation are idempotent; failure restores stock", async () => {
  const a = await variant(3); const success = await commerce.createOrder(input(a.id), "payment-success-0001");
  assert.equal((await commerce.testPayment(success.order.id, "event-success-1", "success")).status, "PAID");
  assert.equal((await commerce.testPayment(success.order.id, "event-success-1", "success")).status, "PAID");
  await assert.rejects(() => commerce.testPayment(success.order.id, "event-success-1", "failure"), /conflict/);
  await assert.rejects(() => commerce.changeOrder(success.order.id, "CANCELLED"), /transition/);
  assert.equal((await commerce.changeOrder(success.order.id, "SHIPPED")).status, "SHIPPED");
  const failure = await commerce.createOrder(input(a.id), "payment-failure-0001");
  await commerce.testPayment(failure.order.id, "event-failure-1", "failure");
  await commerce.testPayment(failure.order.id, "event-failure-1", "failure");
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, a.id)))[0].stock, 2);
  const cancelled = await commerce.createOrder(input(a.id), "cancelled-order-0001");
  await commerce.changeOrder(cancelled.order.id, "CANCELLED"); await commerce.changeOrder(cancelled.order.id, "CANCELLED");
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, a.id)))[0].stock, 2);
  await assert.rejects(() => commerce.testPayment(cancelled.order.id, "late-payment-1", "success"), /cannot accept/);
});
test("products and orders persist after database reconnect", async () => {
  const v = await variant(); const receipt = await commerce.createOrder(input(v.id), "persistent-order-0001");
  closeDb();
  assert.equal((await commerce.readOrder(receipt.order.id, receipt.accessToken)).total, v.price);
});
test("concurrent retries create one order and one payment event", async () => {
  const v = await variant(3); const key = "concurrent-retry-0001";
  const receipts = await Promise.all([commerce.createOrder(input(v.id), key), commerce.createOrder(input(v.id), key)]);
  assert.equal(receipts[0].order.id, receipts[1].order.id);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.id, v.id)))[0].stock, 2);
  const id = receipts[0].order.id;
  const payments = await Promise.all([commerce.testPayment(id, "parallel-payment-event", "success"), commerce.testPayment(id, "parallel-payment-event", "success")]);
  assert.ok(payments.every((p) => p.status === "PAID"));
  assert.equal((await db.select({ value: count() }).from(schema.paymentEvents).where(eq(schema.paymentEvents.orderId, id)))[0].value, 1);
});
