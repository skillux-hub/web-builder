import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const categories = sqliteTable("Category", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
});

export const products = sqliteTable("Product", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  image: text("image").notNull().default(""),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  categoryId: text("categoryId")
    .notNull()
    .references(() => categories.id),
});

export const variants = sqliteTable(
  "Variant",
  {
    id: text("id").primaryKey(),
    productId: text("productId")
      .notNull()
      .references(() => products.id),
    sku: text("sku").notNull().unique(),
    size: text("size").notNull(),
    color: text("color").notNull(),
    // Integer minor units (for example cents); never floating-point money.
    price: integer("price").notNull(),
    stock: integer("stock").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
  },
  (table) => [
    uniqueIndex("Variant_productId_size_color_key").on(
      table.productId,
      table.size,
      table.color,
    ),
    check("Variant_price_nonnegative", sql`${table.price} >= 0`),
    check("Variant_stock_nonnegative", sql`${table.stock} >= 0`),
  ],
);

export const orders = sqliteTable("Order", {
  id: text("id").primaryKey(),
  idempotencyKey: text("idempotencyKey").notNull().unique(),
  requestHash: text("requestHash").notNull(),
  accessHash: text("accessHash").notNull(),
  customerName: text("customerName").notNull(),
  email: text("email").notNull(),
  address: text("address").notNull(),
  currency: text("currency").notNull(),
  total: integer("total").notNull(),
  status: text("status").notNull().default("PENDING"),
  // Real payment reference (PayPal capture id / Stripe payment intent id),
  // recorded by the store's payment integration; null for simulated orders.
  paymentProvider: text("paymentProvider"),
  paymentReference: text("paymentReference"),
  createdAt: integer("createdAt", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const orderItems = sqliteTable(
  "OrderItem",
  {
    id: text("id").primaryKey(),
    orderId: text("orderId")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    variantId: text("variantId").notNull(),
    name: text("name").notNull(),
    sku: text("sku").notNull(),
    size: text("size").notNull(),
    color: text("color").notNull(),
    quantity: integer("quantity").notNull(),
    unitPrice: integer("unitPrice").notNull(),
  },
  (table) => [
    index("OrderItem_orderId_idx").on(table.orderId),
    check("OrderItem_quantity_positive", sql`${table.quantity} > 0`),
    check("OrderItem_unitPrice_nonnegative", sql`${table.unitPrice} >= 0`),
  ],
);

export const paymentEvents = sqliteTable("PaymentEvent", {
  id: text("id").primaryKey(),
  orderId: text("orderId")
    .notNull()
    .references(() => orders.id),
  outcome: text("outcome").notNull(),
});

/**
 * Commerce operations (schema pack commerce@2.0.0, migration 0001):
 * Easyship shipments/tracking, returns/RMA, product refunds executed via
 * PayPal/Stripe (never Easyship), Resend transactional/marketing email with
 * per-store consent state, and abandoned-cart hooks. Money stays integer
 * minor units; JSON payloads stay text for SQLite/D1 portability.
 */
const timestamps = {
  createdAt: integer("createdAt", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
};

export const shipments = sqliteTable(
  "Shipment",
  {
    id: text("id").primaryKey(),
    orderId: text("orderId")
      .notNull()
      .references(() => orders.id),
    direction: text("direction").notNull().default("outbound"),
    provider: text("provider").notNull().default("easyship"),
    providerShipmentId: text("providerShipmentId").unique(),
    courierServiceId: text("courierServiceId"),
    courierName: text("courierName"),
    trackingNumber: text("trackingNumber"),
    trackingUrl: text("trackingUrl"),
    labelState: text("labelState").notNull().default("not_created"),
    status: text("status").notNull().default("CREATED"),
    quotedTotalMinor: integer("quotedTotalMinor"),
    dutiesMinor: integer("dutiesMinor"),
    taxesMinor: integer("taxesMinor"),
    currency: text("currency"),
    returnRequestId: text("returnRequestId"),
    trackingJson: text("trackingJson").notNull().default("[]"),
    lastError: text("lastError"),
    ...timestamps,
  },
  (table) => [index("Shipment_orderId_idx").on(table.orderId)],
);

export const returnRequests = sqliteTable(
  "ReturnRequest",
  {
    id: text("id").primaryKey(),
    orderId: text("orderId")
      .notNull()
      .references(() => orders.id),
    // REQUESTED -> APPROVED/REJECTED -> LABEL_ISSUED -> RECEIVED ->
    // INSPECTED -> REFUNDED -> CLOSED
    status: text("status").notNull().default("REQUESTED"),
    reason: text("reason").notNull().default(""),
    itemsJson: text("itemsJson").notNull().default("[]"),
    refundAmountMinor: integer("refundAmountMinor"),
    ...timestamps,
  },
  (table) => [index("ReturnRequest_orderId_idx").on(table.orderId)],
);

export const refunds = sqliteTable(
  "Refund",
  {
    id: text("id").primaryKey(),
    orderId: text("orderId")
      .notNull()
      .references(() => orders.id),
    returnRequestId: text("returnRequestId"),
    provider: text("provider").notNull(),
    providerPaymentId: text("providerPaymentId").notNull(),
    providerRefundId: text("providerRefundId"),
    amountMinor: integer("amountMinor").notNull(),
    currency: text("currency").notNull(),
    status: text("status").notNull().default("PENDING"),
    idempotencyKey: text("idempotencyKey").notNull().unique(),
    error: text("error"),
    ...timestamps,
  },
  (table) => [
    index("Refund_orderId_idx").on(table.orderId),
    check("Refund_amountMinor_positive", sql`${table.amountMinor} > 0`),
  ],
);

export const emailOutbox = sqliteTable("EmailOutbox", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  recipient: text("recipient").notNull(),
  subject: text("subject").notNull(),
  status: text("status").notNull().default("QUEUED"),
  providerMessageId: text("providerMessageId"),
  dedupeKey: text("dedupeKey").notNull().unique(),
  error: text("error"),
  sentAt: integer("sentAt", { mode: "timestamp_ms" }),
  createdAt: timestamps.createdAt,
});

/**
 * Marketing consent is stored per store (this database). Resend contacts are
 * global per team, so this table — not Resend's global unsubscribe flag — is
 * the source of truth for whether THIS store may market to an address.
 */
export const marketingContacts = sqliteTable("MarketingContact", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull().default(""),
  consentStatus: text("consentStatus").notNull().default("SUBSCRIBED"),
  source: text("source").notNull().default("storefront"),
  resendContactId: text("resendContactId"),
  unsubscribeTokenHash: text("unsubscribeTokenHash").notNull(),
  ...timestamps,
});

export const marketingSegments = sqliteTable("MarketingSegment", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  resendSegmentId: text("resendSegmentId"),
  ...timestamps,
});

export const marketingBroadcasts = sqliteTable("MarketingBroadcast", {
  id: text("id").primaryKey(),
  segmentId: text("segmentId")
    .notNull()
    .references(() => marketingSegments.id),
  subject: text("subject").notNull(),
  status: text("status").notNull().default("DRAFT"),
  resendBroadcastId: text("resendBroadcastId"),
  recipientCount: integer("recipientCount").notNull().default(0),
  error: text("error"),
  ...timestamps,
});

export const abandonedCarts = sqliteTable("AbandonedCart", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  itemsJson: text("itemsJson").notNull().default("[]"),
  totalMinor: integer("totalMinor").notNull().default(0),
  currency: text("currency").notNull(),
  status: text("status").notNull().default("OPEN"),
  recoveryTokenHash: text("recoveryTokenHash").notNull(),
  ...timestamps,
});

export type Category = typeof categories.$inferSelect;
export type Product = typeof products.$inferSelect;
export type Variant = typeof variants.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type PaymentEvent = typeof paymentEvents.$inferSelect;
export type Shipment = typeof shipments.$inferSelect;
export type ReturnRequest = typeof returnRequests.$inferSelect;
export type Refund = typeof refunds.$inferSelect;
export type EmailOutbox = typeof emailOutbox.$inferSelect;
export type MarketingContact = typeof marketingContacts.$inferSelect;
export type MarketingSegment = typeof marketingSegments.$inferSelect;
export type MarketingBroadcast = typeof marketingBroadcasts.$inferSelect;
export type AbandonedCart = typeof abandonedCarts.$inferSelect;
