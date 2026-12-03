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

export type Category = typeof categories.$inferSelect;
export type Product = typeof products.$inferSelect;
export type Variant = typeof variants.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type PaymentEvent = typeof paymentEvents.$inferSelect;
