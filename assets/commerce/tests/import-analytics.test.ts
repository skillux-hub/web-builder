import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { count, eq } from "drizzle-orm";
const temp = mkdtempSync(join(tmpdir(), "web-builder-import-"));
process.env.DATABASE_URL = "file:" + join(temp, "test.db").replaceAll("\\", "/");
process.env.TEST_PAYMENT_SECRET = "test-only-secret-".repeat(4);
process.env.DEMO_PAYMENT_MODE = "true";
let db: typeof import("../lib/db").db;
let closeDb: typeof import("../lib/db").closeDb;
let schema: typeof import("../lib/schema");
let commerce: typeof import("../lib/commerce");
let importer: typeof import("../lib/product-import");
let analytics: typeof import("../lib/analytics");

before(async () => {
  execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], { env: process.env, stdio: "pipe" });
  ({ db, closeDb } = await import("../lib/db"));
  schema = await import("../lib/schema");
  commerce = await import("../lib/commerce");
  importer = await import("../lib/product-import");
  analytics = await import("../lib/analytics");
});
after(async () => { if (closeDb) closeDb(); rmSync(temp, { recursive: true, force: true }); });

const GENERIC = [
  "handle,title,description,category,sku,size,color,price,stock,image,status",
  "linen-shirt,Linen shirt,Breathable,Shirts,LIN-S-WHITE,S,White,19.90,10,https://cdn.example.test/shirt.jpg,active",
  "linen-shirt,Linen shirt,,Shirts,LIN-M-WHITE,M,White,21.00,5,,active",
  "wool-hat,Wool hat,Warm,Hats,HAT-ONE,One size,Grey,9.5,0,,draft",
].join("\n");

test("dry-run preview validates and plans without writing", async () => {
  const preview = await importer.previewProductImport(GENERIC);
  assert.equal(preview.format, "generic");
  assert.equal(preview.dryRun, true);
  assert.equal(preview.summary.created, 3);
  assert.equal(preview.summary.productsCreated, 2);
  assert.equal(preview.summary.errorCount, 0);
  assert.equal(preview.rows[0].priceMinor, 1990);
  assert.equal((await db.select({ value: count() }).from(schema.products))[0].value, 0);
  assert.equal((await db.select({ value: count() }).from(schema.variants))[0].value, 0);
});

test("generic import is idempotent and re-import updates by SKU", async () => {
  const first = await importer.importProducts(GENERIC);
  assert.equal(first.summary.created, 3);
  const products = await commerce.products(true);
  const shirt = products.find((p) => p.name === "Linen shirt")!;
  assert.equal(shirt.variants.length, 2);
  assert.equal(shirt.image, "https://cdn.example.test/shirt.jpg");
  assert.equal(products.find((p) => p.name === "Wool hat")!.active, false);

  const again = await importer.importProducts(GENERIC);
  assert.equal(again.summary.created, 0);
  assert.equal(again.summary.updated, 3);
  assert.equal(again.summary.productsCreated, 0);
  assert.equal((await db.select({ value: count() }).from(schema.products))[0].value, 2);
  assert.equal((await db.select({ value: count() }).from(schema.variants))[0].value, 3);

  const changed = GENERIC.replace("19.90,10", "25.00,7");
  const updated = await importer.importProducts(changed);
  assert.equal(updated.summary.updated, 3);
  const variant = (await db.select().from(schema.variants).where(eq(schema.variants.sku, "LIN-S-WHITE")))[0];
  assert.equal(variant.price, 2500);
  assert.equal(variant.stock, 7);
  assert.equal(variant.productId, shirt.id);
});

const SHOPIFY = [
  "Handle,Title,Body (HTML),Vendor,Type,Tags,Published,Option1 Name,Option1 Value,Option2 Name,Option2 Value,Variant SKU,Variant Inventory Qty,Variant Price,Image Src,Status",
  'canvas-tote,Canvas tote,"<p>Sturdy <b>canvas</b></p>",Acme,Bags,eco,TRUE,Size,Small,Color,Natural,TOTE-S-NAT,12,14.00,https://cdn.example.test/tote.jpg,active',
  "canvas-tote,,,,,,,,Small,Color,Black,TOTE-S-BLK,3,14.00,,",
  "canvas-tote,,,,,,,,,,,,,,https://cdn.example.test/tote-2.jpg,",
  "old-cap,Old cap,,Acme,Hats,,FALSE,Title,Default Title,,,CAP-ONE,2,8.99,,draft",
].join("\n");

test("shopify export: multi-row variants, image-only rows, draft status", async () => {
  const preview = await importer.previewProductImport(SHOPIFY);
  assert.equal(preview.format, "shopify");
  assert.equal(preview.summary.created, 3);
  assert.equal(preview.summary.skipped, 1); // image-only row
  assert.equal(preview.summary.errorCount, 0);

  await importer.importProducts(SHOPIFY);
  const products = await commerce.products(true);
  const tote = products.find((p) => p.name === "Canvas tote")!;
  assert.equal(tote.category.name, "Bags");
  assert.equal(tote.description, "Sturdy canvas");
  assert.equal(tote.image, "https://cdn.example.test/tote.jpg");
  assert.deepEqual(
    tote.variants.map((v) => [v.sku, v.size, v.color, v.price, v.stock]).sort(),
    [
      ["TOTE-S-BLK", "Small", "Black", 1400, 3],
      ["TOTE-S-NAT", "Small", "Natural", 1400, 12],
    ],
  );
  const cap = products.find((p) => p.name === "Old cap")!;
  assert.equal(cap.active, false);
  assert.equal(cap.variants[0].size, "Default");

  const again = await importer.importProducts(SHOPIFY);
  assert.equal(again.summary.created, 0);
  assert.equal(again.summary.updated, 3);
});

const WOOCOMMERCE = [
  'ID,Type,SKU,Name,Published,Visibility in catalog,Short description,Description,In stock?,Stock,Sale price,Regular price,Categories,Images,Parent,Attribute 1 name,Attribute 1 value(s),Attribute 2 name,Attribute 2 value(s)',
  '11,simple,MUG-ONE,Enamel mug,1,visible,,"<p>Enamel</p>",1,20,7.50,10.00,"Kitchen > Mugs, Sale","https://cdn.example.test/mug.jpg, https://cdn.example.test/mug-2.jpg",,,,',
  "12,variable,TEE,Tee,1,visible,,,1,,,,Clothing > T-Shirts,https://cdn.example.test/tee.jpg,,,,",
  '13,variation,TEE-M-RED,"Tee - M, Red",1,visible,,,1,6,,12.00,,,TEE,Size,M,Color,Red',
  '14,variation,TEE-L-RED,"Tee - L, Red",0,visible,,,1,4,,13.00,,,TEE,Size,L,Color,Red',
  "15,external,EXT-ONE,External thing,1,visible,,,1,1,,5.00,Kitchen,,,,,,",
].join("\n");

test("woocommerce export: simple, variable/variation, sale price, categories", async () => {
  const preview = await importer.previewProductImport(WOOCOMMERCE);
  assert.equal(preview.format, "woocommerce");
  assert.equal(preview.summary.created, 3);
  assert.equal(preview.summary.errorCount, 0);
  assert.equal(preview.summary.skipped, 2); // variable parent + external

  await importer.importProducts(WOOCOMMERCE);
  const products = await commerce.products(true);
  const mug = products.find((p) => p.name === "Enamel mug")!;
  assert.equal(mug.category.name, "Mugs");
  assert.equal(mug.image, "https://cdn.example.test/mug.jpg");
  assert.equal(mug.variants[0].price, 750); // sale price wins
  const tee = products.find((p) => p.variants.some((v) => v.sku === "TEE-M-RED"))!;
  assert.equal(tee.category.name, "T-Shirts");
  assert.equal(tee.variants.length, 2);
  const large = tee.variants.find((v) => v.sku === "TEE-L-RED")!;
  assert.equal(large.size, "L");
  assert.equal(large.color, "Red");
  assert.equal(large.active, false); // variation Published=0

  const again = await importer.importProducts(WOOCOMMERCE);
  assert.equal(again.summary.created, 0);
  assert.equal(again.summary.updated, 3);
});

test("duplicates and invalid rows: exact dup skipped, conflicts and bad data are row errors", async () => {
  const csv = [
    "handle,title,category,sku,size,color,price,stock,image,status",
    "dup,Dup product,Misc,DUP-1,M,Black,10.00,5,,active",
    "dup,Dup product,Misc,DUP-1,M,Black,10.00,5,,active",
    "dup,Dup product,Misc,DUP-1,M,Black,11.00,5,,active",
    "bad,Bad price,Misc,BAD-1,M,Black,not-a-price,5,,active",
    "bad2,Bad stock,Misc,BAD-2,M,Black,10.00,-3,,active",
    "bad3,Missing sku,Misc,,M,Black,10.00,5,,active",
    "img,Http image,Misc,IMG-1,M,Black,10.00,5,http://insecure.example.test/x.jpg,active",
  ].join("\n");
  const result = await importer.importProducts(csv);
  assert.equal(result.summary.created, 2); // DUP-1 and IMG-1
  assert.equal(result.summary.skipped, 1); // exact duplicate
  assert.equal(result.summary.errorCount, 4); // conflict + price + stock + sku
  const messages = result.errors.flatMap((row) => row.messages).join(" | ");
  assert.match(messages, /duplicate SKU/);
  assert.match(messages, /invalid price/);
  assert.match(messages, /invalid stock/);
  assert.match(messages, /missing SKU/);
  const img = (await commerce.products(true)).find((p) => p.name === "Http image")!;
  assert.equal(img.image, ""); // non-HTTPS reference dropped, never fetched
});

test("existing manually-created SKU updates its product without duplicating", async () => {
  const saved = await commerce.saveProduct({
    name: "Manual scarf",
    category: "Scarves",
    variants: [{ sku: "SCARF-1", size: "One size", color: "Blue", price: 3000, stock: 2 }],
  });
  const csv = [
    "handle,title,category,sku,size,color,price,stock",
    "manual-scarf,Manual scarf,Scarves,SCARF-1,One size,Blue,32.50,9",
  ].join("\n");
  const result = await importer.importProducts(csv);
  assert.equal(result.summary.created, 0);
  assert.equal(result.summary.updated, 1);
  assert.equal(result.summary.productsCreated, 0);
  const variant = (await db.select().from(schema.variants).where(eq(schema.variants.sku, "SCARF-1")))[0];
  assert.equal(variant.productId, saved.id);
  assert.equal(variant.price, 3250);
  assert.equal(variant.stock, 9);
});

test("import limits and unrecognized headers fail closed", async () => {
  await assert.rejects(() => importer.previewProductImport("foo,bar\n1,2"), /Unrecognized CSV headers/);
  await assert.rejects(() => importer.previewProductImport(""), /CSV content is required/);
  const manyRows = ["sku,title,price,stock", ...Array.from({ length: 2001 }, (_, i) => `SKU-${i},Item ${i},1.00,1`)].join("\n");
  await assert.rejects(() => importer.previewProductImport(manyRows), /2000 data rows/);
  const huge = "sku,title,price\n" + "A".repeat(1_000_001);
  await assert.rejects(() => importer.previewProductImport(huge), /bytes/);
  assert.match(importer.importTemplateCsv(), /^handle,title,description,category,sku/);
});

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

let orderSequence = 0;
async function seedOrder(
  status: string,
  total: number,
  daysAgo: number,
  items: Array<{ variantId: string; sku: string; name: string; quantity: number; unitPrice: number }>,
) {
  const id = `analytics-order-${orderSequence++}`;
  await db.insert(schema.orders).values({
    id,
    idempotencyKey: `analytics-key-${id}`,
    requestHash: "hash",
    accessHash: "hash",
    customerName: "Buyer",
    email: "buyer@example.test",
    address: "Address",
    currency: "CNY",
    total,
    status,
    createdAt: new Date(Date.now() - daysAgo * 86_400_000),
  });
  for (const item of items) {
    await db.insert(schema.orderItems).values({
      id: `${id}-${item.sku}`,
      orderId: id,
      variantId: item.variantId,
      name: item.name,
      sku: item.sku,
      size: "M",
      color: "Black",
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    });
  }
  return id;
}

test("analytics: revenue definition, status counts, AOV, top products, refunds, ranges", async () => {
  const products = await commerce.products(true);
  const shirt = products.find((p) => p.name === "Linen shirt")!;
  const shirtVariant = shirt.variants.find((v) => v.sku === "LIN-S-WHITE")!;
  const tote = products.find((p) => p.name === "Canvas tote")!;
  const toteVariant = tote.variants.find((v) => v.sku === "TOTE-S-NAT")!;
  // Give the trigger enough stock, then set exact stock afterwards.
  await db.update(schema.variants).set({ stock: 1000 }).where(eq(schema.variants.id, shirtVariant.id));
  await db.update(schema.variants).set({ stock: 1000 }).where(eq(schema.variants.id, toteVariant.id));

  const paid = await seedOrder("PAID", 3980, 1, [
    { variantId: shirtVariant.id, sku: "LIN-S-WHITE", name: "Linen shirt", quantity: 2, unitPrice: 1990 },
  ]);
  await seedOrder("SHIPPED", 1400, 3, [
    { variantId: toteVariant.id, sku: "TOTE-S-NAT", name: "Canvas tote", quantity: 1, unitPrice: 1400 },
  ]);
  await seedOrder("PENDING", 1990, 1, [
    { variantId: shirtVariant.id, sku: "LIN-S-WHITE", name: "Linen shirt", quantity: 1, unitPrice: 1990 },
  ]);
  await seedOrder("CANCELLED", 1990, 2, [
    { variantId: shirtVariant.id, sku: "LIN-S-WHITE", name: "Linen shirt", quantity: 1, unitPrice: 1990 },
  ]);
  await seedOrder("PAYMENT_FAILED", 1400, 2, [
    { variantId: toteVariant.id, sku: "TOTE-S-NAT", name: "Canvas tote", quantity: 1, unitPrice: 1400 },
  ]);
  await seedOrder("PAID", 19900, 20, [
    { variantId: shirtVariant.id, sku: "LIN-S-WHITE", name: "Linen shirt", quantity: 10, unitPrice: 1990 },
  ]);
  await seedOrder("PAID", 50000, 60, [
    { variantId: shirtVariant.id, sku: "LIN-S-WHITE", name: "Linen shirt", quantity: 1, unitPrice: 50000 },
  ]);
  await db.insert(schema.refunds).values([
    {
      id: "analytics-refund-1", orderId: paid, provider: "paypal",
      providerPaymentId: "pay-1", providerRefundId: "ref-1", amountMinor: 980,
      currency: "CNY", status: "COMPLETED", idempotencyKey: "analytics-refund-key-1",
    },
    {
      id: "analytics-refund-2", orderId: paid, provider: "paypal",
      providerPaymentId: "pay-1", amountMinor: 500,
      currency: "CNY", status: "FAILED", idempotencyKey: "analytics-refund-key-2",
    },
  ]);

  const week = await analytics.storeAnalytics({ days: 7 });
  assert.equal(week.ordersCount, 5);
  assert.equal(week.revenueOrderCount, 2);
  assert.equal(week.grossRevenueMinor, 5380);
  assert.equal(week.refundedMinor, 980);
  assert.equal(week.netRevenueMinor, 4400);
  assert.equal(week.averageOrderValueMinor, 2690);
  assert.deepEqual(week.statusCounts, {
    pending: 1, paid: 1, shipped: 1, cancelled: 1, paymentFailed: 1, refunded: 1,
  });
  assert.equal(week.topProducts[0].sku, "LIN-S-WHITE");
  assert.equal(week.topProducts[0].quantity, 2);
  assert.equal(week.topProductsByRevenue[0].revenueMinor, 3980);
  assert.ok(week.recentOrders.length >= 5);
  assert.match(week.definitions.revenue, /PAID and SHIPPED/);

  const month = await analytics.storeAnalytics({ days: 30 });
  assert.equal(month.ordersCount, 6);
  assert.equal(month.grossRevenueMinor, 5380 + 19900);
  assert.equal(month.topProducts[0].quantity, 12);

  const empty = await analytics.storeAnalytics({
    days: 7,
    now: new Date(Date.now() + 365 * 86_400_000),
  });
  assert.equal(empty.ordersCount, 0);
  assert.equal(empty.grossRevenueMinor, 0);
  assert.equal(empty.averageOrderValueMinor, 0);
  assert.deepEqual(empty.topProducts, []);
});

test("analytics: low-stock threshold from settings default and explicit param", async () => {
  await db.update(schema.variants).set({ stock: 2 }).where(eq(schema.variants.sku, "LIN-S-WHITE"));
  await db.update(schema.variants).set({ stock: 50 }).where(eq(schema.variants.sku, "TOTE-S-NAT"));
  const defaults = await analytics.storeAnalytics({ days: 7 });
  assert.equal(defaults.lowStockThreshold, 5);
  assert.ok(defaults.lowStock.some((row) => row.sku === "LIN-S-WHITE" && row.stock === 2));
  assert.ok(!defaults.lowStock.some((row) => row.sku === "TOTE-S-NAT"));
  const strict = await analytics.storeAnalytics({ days: 7, lowStockThreshold: 1 });
  assert.ok(!strict.lowStock.some((row) => row.sku === "LIN-S-WHITE"));
  await assert.rejects(() => analytics.storeAnalytics({ days: 0 }), /Invalid analytics range/);
});
