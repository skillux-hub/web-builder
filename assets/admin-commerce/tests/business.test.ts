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
let auth: typeof import("../lib/auth");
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
  ({ db, closeDb } = await import("../lib/db")); schema = await import("../lib/schema"); commerce = await import("../lib/commerce"); auth = await import("../lib/auth");
});
after(async () => { if (closeDb) closeDb(); rmSync(temp, { recursive: true, force: true }); });
test("admin login is required, session persists and logout revokes access", async () => {
  await assert.rejects(() => auth.requireAdmin(undefined), /login required/);
  await db.insert(schema.admins).values({ id: "admin-1", email: "admin@example.test", passwordHash: auth.hashPassword("example-password-123") });
  await assert.rejects(() => auth.login("admin@example.test", "wrong"), /Invalid/);
  const token = await auth.login("admin@example.test", "example-password-123");
  assert.ok(await auth.requireAdmin(token)); closeDb(); assert.ok(await auth.requireAdmin(token));
  await auth.logout(token); await assert.rejects(() => auth.requireAdmin(token), /expired/);
});
test("admin edits become public data and orders use server prices", async () => {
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

let foundationActor: Awaited<ReturnType<typeof auth.adminIdentity>>;
test("foundation roles enforce grants, revoke permissions immediately and protect the last owner",async()=>{
  const governance=await import("../lib/governance");
  const ownerRole={id:"role_owner",slug:"owner",name:"Owner",permissionsJson:'["*"]'}; await db.insert(schema.roles).values(ownerRole).onConflictDoNothing();
  await db.insert(schema.admins).values({id:"foundation-owner",email:"foundation-owner@example.test",name:"Owner",roleId:ownerRole.id,passwordHash:auth.hashPassword("foundation-owner-1234")});
  foundationActor=await auth.adminIdentity(await auth.login("foundation-owner@example.test","foundation-owner-1234"));
  const role=await governance.saveRole(foundationActor,{name:"Test operator",permissions:["logs.view"]});
  const operator=await governance.saveAdministrator(foundationActor,{name:"Operator",email:"foundation-operator@example.test",password:"foundation-operator-1234",roleId:role.id});
  const token=await auth.login(operator.email,"foundation-operator-1234");
  assert.equal(await auth.requireAdmin(token,"logs.view"),operator.id);
  await assert.rejects(()=>auth.requireAdmin(token,"roles.manage"),/permission/);
  await governance.saveRole(foundationActor,{id:role.id,name:"Restricted",permissions:[]});
  await assert.rejects(()=>auth.requireAdmin(token,"logs.view"),/permission/);
  await assert.rejects(()=>governance.saveRole({...foundationActor,permissions:["roles.manage"]},{name:"Escalation",permissions:["admins.manage"]}),/cannot grant/);
  await assert.rejects(()=>governance.saveAdministrator(foundationActor,{id:foundationActor.id,name:"Owner",email:foundationActor.email,roleId:ownerRole.id,active:false}),/at least one/);
});
test("foundation settings and SEO are persisted without exposing credentials",async()=>{
  const governance=await import("../lib/governance");
  await governance.saveSettings(foundationActor,{storeName:"Configured business",contactEmail:"",maintenance:true,lowStockThreshold:4});
  await governance.saveSettings(foundationActor,{seoTitle:"Configured SEO",seoDescription:"Configured description",siteUrl:"https://example.test",allowIndexing:false},true);
  const site=await governance.settings();assert.equal(site.storeName,"Configured business");assert.equal(site.seoTitle,"Configured SEO");assert.equal(site.maintenance,true);
  await governance.saveSettings(foundationActor,{...site,maintenance:false});
});
test("foundation password change requires the old password and revokes all sessions",async()=>{
  const governance=await import("../lib/governance");
  const token=await auth.login("foundation-owner@example.test","foundation-owner-1234");
  await assert.rejects(()=>governance.changePassword(foundationActor,{currentPassword:"wrong",newPassword:"foundation-new-1234"}),/incorrect/);
  await governance.changePassword(foundationActor,{currentPassword:"foundation-owner-1234",newPassword:"foundation-new-1234"});
  await assert.rejects(()=>auth.requireAdmin(token),/expired/);
  assert.ok(await auth.requireAdmin(await auth.login("foundation-owner@example.test","foundation-new-1234")));
  const logs=JSON.stringify(await db.select().from(schema.auditLogs));assert.ok(logs.includes("administrator.password"));assert.ok(!logs.includes("foundation-new-1234"));assert.ok(!logs.includes(token));
});

test("canonical admin shell menu includes fixed core and registered extensions", async () => {
  const { validateAdminExtensions, coreAdminMenuItems } = await import("../lib/admin-manifest");
  const { adminExtensions } = await import("../lib/admin-extensions");
  const menu = validateAdminExtensions(adminExtensions);
  assert.deepEqual(
    menu.filter((item) => !coreAdminMenuItems.some((core) => core.id === item.id)).map((item) => item.id),
    ['products', 'analytics', 'orders', 'shipping', 'marketing', 'coupons-tax'],
  );
  for (const id of ["overview", "roles", "administrators", "logs", "settings", "seo", "password"]) {
    assert.ok(menu.some((item) => item.id === id), id);
  }
  assert.throws(
    () => validateAdminExtensions([{ id: "bad", permissions: [], menuItems: [{ id: "settings", label: "Duplicate", order: 1 }] }]),
    /Duplicate or reserved/,
  );
});

test("product import and analytics routes enforce permissions and dry-run", async () => {
  const { businessAdmin } = await import("../lib/business-admin");
  const actor = (permissions: string[]) => ({
    id: "import-actor",
    email: "import-actor@example.test",
    name: "Importer",
    roleId: null,
    role: "Test",
    permissions,
  });
  const csv = [
    "handle,title,category,sku,size,color,price,stock",
    "api-import,API imported,Misc,API-IMP-1,M,Black,12.00,4",
  ].join("\n");
  const post = (bodyValue: unknown) =>
    new Request("http://localhost/api/admin/products/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bodyValue),
    });

  // Template, preview and apply all require catalog.manage.
  await assert.rejects(
    () => businessAdmin(new Request("http://localhost/api/admin/products/import/template"), ["admin", "products", "import", "template"], actor(["catalog.view"])),
    /permission/,
  );
  await assert.rejects(
    () => businessAdmin(post({ csv, dryRun: true }), ["admin", "products", "import"], actor(["catalog.view"])),
    /permission/,
  );
  const template = await businessAdmin(
    new Request("http://localhost/api/admin/products/import/template"),
    ["admin", "products", "import", "template"],
    actor(["catalog.manage"]),
  );
  assert.match(await template!.text(), /^handle,title,description,category,sku/);

  const preview = await businessAdmin(post({ csv, dryRun: true }), ["admin", "products", "import"], actor(["catalog.manage"]));
  const previewData = await preview!.json();
  assert.equal(previewData.import.summary.created, 1);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.sku, "API-IMP-1"))).length, 0);

  const applied = await businessAdmin(post({ csv }), ["admin", "products", "import"], actor(["catalog.manage"]));
  assert.equal((await applied!.json()).import.summary.created, 1);
  assert.equal((await db.select().from(schema.variants).where(eq(schema.variants.sku, "API-IMP-1"))).length, 1);

  // Analytics requires orders.view and only accepts 7/30 day ranges.
  await assert.rejects(
    () => businessAdmin(new Request("http://localhost/api/admin/analytics?days=7"), ["admin", "analytics"], actor(["catalog.view"])),
    /permission/,
  );
  await assert.rejects(
    () => businessAdmin(new Request("http://localhost/api/admin/analytics?days=14"), ["admin", "analytics"], actor(["orders.view"])),
    /7 or 30/,
  );
  const analytics = await businessAdmin(
    new Request("http://localhost/api/admin/analytics?days=7"),
    ["admin", "analytics"],
    actor(["orders.view"]),
  );
  const analyticsData = await analytics!.json();
  assert.equal(analyticsData.analytics.days, 7);
  assert.ok(analyticsData.analytics.ordersCount >= 1);
  assert.match(analyticsData.analytics.definitions.revenue, /PAID and SHIPPED/);
});
