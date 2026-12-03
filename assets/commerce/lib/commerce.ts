import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { batch, db } from "./db";
import { digest } from "./digest";
import { BusinessError, integer, text } from "./errors";
import { newId } from "./id";
import {
  categories,
  orderItems,
  orders,
  paymentEvents,
  products as productTable,
  variants,
  type Order,
  type OrderItem,
} from "./schema";
import { settings } from "./settings";
import { markCartsRecovered, orderConfirmationEmail } from "./ops";
import config from "../site.config.json";

export type FullOrder = Order & { items: OrderItem[] };

function isUniqueError(error: unknown): boolean {
  return /unique constraint|duplicate entry|already exists/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

export async function products(admin = false) {
  const productRows = await db
    .select({ product: productTable, category: categories })
    .from(productTable)
    .innerJoin(categories, eq(productTable.categoryId, categories.id))
    .where(admin ? undefined : eq(productTable.active, true))
    .orderBy(asc(productTable.name));
  if (!productRows.length) return [];
  const variantRows = await db
    .select()
    .from(variants)
    .where(
      admin
        ? inArray(variants.productId, productRows.map((row) => row.product.id))
        : and(
            inArray(variants.productId, productRows.map((row) => row.product.id)),
            eq(variants.active, true),
          ),
    )
    .orderBy(asc(variants.sku));
  return productRows.map(({ product, category }) => ({
    ...product,
    category,
    variants: variantRows.filter((variant) => variant.productId === product.id),
  }));
}

export async function saveProduct(input: Record<string, unknown>) {
  const name = text(input.name, "name");
  const description = typeof input.description === "string" ? input.description.slice(0, 5000) : "";
  const image = typeof input.image === "string" ? input.image.slice(0, 2000) : "";
  if (image && !/^\/(?!\/)|^https:\/\//.test(image)) {
    throw new BusinessError("Use a local image path or HTTPS image URL");
  }
  const categoryName = text(input.category, "category");
  const id = input.id === undefined ? undefined : text(input.id, "product id");
  if (input.active !== undefined && typeof input.active !== "boolean") {
    throw new BusinessError("Invalid active flag");
  }
  if (!Array.isArray(input.variants) || !input.variants.length || input.variants.length > 100) {
    throw new BusinessError("Product needs 1–100 variants");
  }
  if (input.variants.some((value) => !value || typeof value !== "object" || Array.isArray(value))) {
    throw new BusinessError("Invalid variant");
  }
  const variantInput = input.variants.map((value: Record<string, unknown>) => ({
    sku: text(value.sku, "SKU"),
    size: text(value.size, "size", 40),
    color: text(value.color, "color", 60),
    price: integer(value.price, "price"),
    stock: integer(value.stock, "stock", 1000000),
  }));
  if (
    new Set(variantInput.map((v) => v.sku)).size !== variantInput.length ||
    new Set(variantInput.map((v) => JSON.stringify([v.size, v.color]))).size !== variantInput.length
  ) {
    throw new BusinessError("Duplicate SKU or size/color combination");
  }

  const productId = id || newId();
  const categoryId = `category_${digest(categoryName).slice(0, 32)}`;
  const [existingProduct, skuRows] = await Promise.all([
    id
      ? db.select().from(productTable).where(eq(productTable.id, id)).limit(1)
      : Promise.resolve([]),
    db
      .select()
      .from(variants)
      .where(inArray(variants.sku, variantInput.map((v) => v.sku))),
  ]);
  if (id && !existingProduct.length) throw new BusinessError("Product not found", 404);
  if (skuRows.some((variant) => variant.productId !== productId)) {
    throw new BusinessError("SKU belongs to another product", 409);
  }
  const bySku = new Map(skuRows.map((variant) => [variant.sku, variant]));
  const data = {
    name,
    description,
    image,
    active: input.active !== false,
    categoryId,
  };

  const queries: unknown[] = [
    db
      .insert(categories)
      .values({ id: categoryId, name: categoryName })
      .onConflictDoNothing(),
    id
      ? db.update(productTable).set(data).where(eq(productTable.id, productId)).returning()
      : db.insert(productTable).values({ id: productId, ...data }).returning(),
    db
      .update(variants)
      .set({ active: false })
      .where(eq(variants.productId, productId)),
  ];
  for (const variant of variantInput) {
    const existing = bySku.get(variant.sku);
    if (existing) {
      queries.push(
        db
          .update(variants)
          .set({ ...variant, active: true })
          .where(eq(variants.id, existing.id)),
      );
    } else {
      queries.push(
        db
          .insert(variants)
          .values({ id: newId(), productId, ...variant, active: true })
          .onConflictDoUpdate({
            target: [variants.productId, variants.size, variants.color],
            set: { ...variant, active: true },
          }),
      );
    }
  }

  try {
    const results = await batch(queries);
    const saved = (results[1] as Array<typeof productTable.$inferSelect>)[0];
    if (!saved) throw new BusinessError("Product not found", 404);
    return saved;
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    if (isUniqueError(error)) throw new BusinessError("SKU or variant already exists", 409);
    throw error;
  }
}

function orderRequest(input: Record<string, unknown>) {
  const customerName = text(input.customerName, "customer name");
  const email = text(input.email, "email");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BusinessError("Invalid email");
  const address = text(input.address, "address", 1000);
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) {
    throw new BusinessError("Order needs 1–50 items");
  }
  if (input.items.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    throw new BusinessError("Invalid order item");
  }
  const items = input.items.map((item: Record<string, unknown>) => ({
    variantId: text(item.variantId, "variant"),
    quantity: integer(item.quantity, "quantity", 100),
  }));
  if (
    items.some((item) => item.quantity === 0) ||
    new Set(items.map((item) => item.variantId)).size !== items.length
  ) {
    throw new BusinessError("Invalid or duplicate order items");
  }
  items.sort((a, b) => a.variantId.localeCompare(b.variantId));
  return { customerName, email, address, items };
}

function accessToken(key: string) {
  const secret = process.env.TEST_PAYMENT_SECRET;
  if (!secret || secret.length < 32) {
    throw new BusinessError("Configure TEST_PAYMENT_SECRET before accepting orders", 503);
  }
  return createHmac("sha256", secret).update("order-access:" + key).digest("hex");
}

async function orderWithItems(where: ReturnType<typeof eq>): Promise<FullOrder | null> {
  const rows = await db.select().from(orders).where(where).limit(1);
  if (!rows.length) return null;
  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, rows[0].id))
    .orderBy(asc(orderItems.sku));
  return { ...rows[0], items };
}

export async function listOrders(limit = 200): Promise<FullOrder[]> {
  const rows = await db
    .select()
    .from(orders)
    .orderBy(desc(orders.createdAt))
    .limit(limit);
  if (!rows.length) return [];
  const items = await db
    .select()
    .from(orderItems)
    .where(inArray(orderItems.orderId, rows.map((row) => row.id)))
    .orderBy(asc(orderItems.sku));
  return rows.map((order) => ({
    ...order,
    items: items.filter((item) => item.orderId === order.id),
  }));
}

export async function createOrder(input: Record<string, unknown>, keyInput: unknown) {
  const key = text(keyInput, "Idempotency-Key", 128);
  if (key.length < 16) throw new BusinessError("Idempotency-Key must be at least 16 characters");
  const request = orderRequest(input);
  const requestHash = digest(JSON.stringify(request));
  const token = accessToken(key);
  const existing = async () => {
    const order = await orderWithItems(eq(orders.idempotencyKey, key));
    if (order && order.requestHash !== requestHash) {
      throw new BusinessError("Idempotency key reused for a different request", 409);
    }
    return order;
  };
  const previous = await existing();
  if (previous) return { order: publicOrder(previous), accessToken: token };
  if ((await settings()).maintenance) {
    throw new BusinessError("Checkout is temporarily paused", 503);
  }

  const variantRows = await db
    .select({ variant: variants, product: productTable })
    .from(variants)
    .innerJoin(productTable, eq(variants.productId, productTable.id))
    .where(inArray(variants.id, request.items.map((item) => item.variantId)));
  const byId = new Map(variantRows.map((row) => [row.variant.id, row]));
  let total = 0;
  const orderId = newId();
  const items: OrderItem[] = [];
  for (const item of request.items) {
    const row = byId.get(item.variantId);
    if (!row?.variant.active || !row.product.active) {
      throw new BusinessError("Product unavailable", 409);
    }
    if (row.variant.stock < item.quantity) throw new BusinessError("Insufficient stock", 409);
    total += row.variant.price * item.quantity;
    if (!Number.isSafeInteger(total) || total > 1000000000) {
      throw new BusinessError("Order total exceeds supported limit");
    }
    items.push({
      id: newId(),
      orderId,
      variantId: row.variant.id,
      name: row.product.name,
      sku: row.variant.sku,
      size: row.variant.size,
      color: row.variant.color,
      quantity: item.quantity,
      unitPrice: row.variant.price,
    });
  }
  const order: Order = {
    id: orderId,
    idempotencyKey: key,
    requestHash,
    accessHash: digest(token),
    customerName: request.customerName,
    email: request.email,
    address: request.address,
    currency: config.currency,
    total,
    status: "PENDING",
    paymentProvider: null,
    paymentReference: null,
    createdAt: new Date(),
  };

  try {
    // One atomic batch locally (transaction) and on D1 (batch()). The
    // OrderItem insert trigger revalidates availability/stock and reserves
    // stock; any failure aborts the whole batch, including the order row.
    await batch([
      db.insert(orders).values(order),
      db.insert(orderItems).values(items),
    ]);
    // Best-effort hooks: email outbox records SKIPPED_UNCONFIGURED when
    // Resend is not configured; neither hook can fail checkout.
    await orderConfirmationEmail(order).catch(() => undefined);
    await markCartsRecovered(order.email).catch(() => undefined);
    return { order: publicOrder({ ...order, items }), accessToken: token };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/insufficient stock/i.test(message)) throw new BusinessError("Insufficient stock", 409);
    if (/product unavailable/i.test(message)) throw new BusinessError("Product unavailable", 409);
    if (isUniqueError(error)) {
      const raced = await existing();
      if (raced) return { order: publicOrder(raced), accessToken: token };
    }
    throw error;
  }
}

export function publicOrder(order: FullOrder) {
  const { idempotencyKey: _key, requestHash: _request, accessHash: _access, ...result } = order;
  return result;
}

export async function readOrder(id: string, token: string) {
  const order = await orderWithItems(eq(orders.id, id));
  if (
    !order ||
    !token ||
    !timingSafeEqual(Buffer.from(order.accessHash, "hex"), Buffer.from(digest(token), "hex"))
  ) {
    throw new BusinessError("Order not found", 404);
  }
  return publicOrder(order);
}

export async function testPayment(id: string, eventIdInput: unknown, outcomeInput: unknown) {
  const eventId = text(eventIdInput, "event id", 128);
  const outcome = text(outcomeInput, "outcome");
  if (outcome !== "success" && outcome !== "failure") {
    throw new BusinessError("Invalid payment outcome");
  }
  const duplicateRows = await db
    .select()
    .from(paymentEvents)
    .where(eq(paymentEvents.id, eventId))
    .limit(1);
  if (duplicateRows.length) {
    const duplicate = duplicateRows[0];
    if (duplicate.orderId !== id || duplicate.outcome !== outcome) {
      throw new BusinessError("Payment event conflict", 409);
    }
    const current = await orderWithItems(eq(orders.id, id));
    if (!current) throw new BusinessError("Order not found", 404);
    return publicOrder(current);
  }
  const order = await orderWithItems(eq(orders.id, id));
  if (!order) throw new BusinessError("Order not found", 404);
  if (order.status !== "PENDING") throw new BusinessError("Order cannot accept payment", 409);
  try {
    // The PaymentEvent insert trigger atomically transitions the order and
    // returns stock on failure; duplicate event IDs abort the batch.
    await batch([
      db.insert(paymentEvents).values({ id: eventId, orderId: id, outcome }),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isUniqueError(error)) {
      const raced = await db
        .select()
        .from(paymentEvents)
        .where(eq(paymentEvents.id, eventId))
        .limit(1);
      if (raced.length && raced[0].orderId === id && raced[0].outcome === outcome) {
        const current = await orderWithItems(eq(orders.id, id));
        if (current) return publicOrder(current);
      }
      throw new BusinessError("Payment event conflict", 409);
    }
    if (/cannot accept payment/i.test(message)) {
      // A concurrent identical event may have won the race and transitioned
      // the order before this insert reached the unique-key check.
      const raced = await db
        .select()
        .from(paymentEvents)
        .where(eq(paymentEvents.id, eventId))
        .limit(1);
      if (raced.length && raced[0].orderId === id && raced[0].outcome === outcome) {
        const current = await orderWithItems(eq(orders.id, id));
        if (current) return publicOrder(current);
      }
      throw new BusinessError("Order cannot accept payment", 409);
    }
    if (/order not found/i.test(message)) throw new BusinessError("Order not found", 404);
    throw error;
  }
  const current = await orderWithItems(eq(orders.id, id));
  if (!current) throw new BusinessError("Order not found", 404);
  return publicOrder(current);
}

export async function changeOrder(id: string, status: unknown) {
  if (status !== "CANCELLED" && status !== "SHIPPED") {
    throw new BusinessError("Unsupported order transition");
  }
  const order = await orderWithItems(eq(orders.id, id));
  if (!order) throw new BusinessError("Order not found", 404);
  if (order.status === status) return publicOrder(order);
  const from = status === "CANCELLED" ? "PENDING" : "PAID";
  if (order.status !== from) throw new BusinessError("Invalid order state transition", 409);
  // Conditional update in one batch; the cancellation trigger returns stock
  // only when this update actually transitions PENDING -> CANCELLED.
  const [updated] = await batch([
    db
      .update(orders)
      .set({ status })
      .where(and(eq(orders.id, id), eq(orders.status, from)))
      .returning(),
  ]);
  if (!(updated as Order[]).length) {
    const current = await orderWithItems(eq(orders.id, id));
    if (current?.status === status) return publicOrder(current);
    throw new BusinessError("Order state changed", 409);
  }
  const current = await orderWithItems(eq(orders.id, id));
  if (!current) throw new BusinessError("Order not found", 404);
  return publicOrder(current);
}
