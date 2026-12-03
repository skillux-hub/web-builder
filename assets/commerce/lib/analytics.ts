import { and, asc, count, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { BusinessError } from "./errors";
import {
  orderItems,
  orders,
  products as productTable,
  refunds,
  variants,
} from "./schema";
import { settings } from "./settings";
import config from "../site.config.json";

/**
 * Store analytics from the local Drizzle database only (SQLite/D1): real
 * orders, refunds and inventory. No traffic/visitor numbers are fabricated.
 *
 * Definitions (also returned to the admin UI):
 * - Range: orders created in [now - days, now].
 * - Gross revenue: sum of order totals for PAID or SHIPPED orders in range.
 *   PENDING, CANCELLED and PAYMENT_FAILED orders never count as revenue.
 * - Refunds: completed refunds (provider status COMPLETED/SUCCEEDED/SUCCESS)
 *   recorded in range, regardless of the original order date.
 * - Net revenue: gross revenue minus completed refunds in range.
 * - AOV: gross revenue / PAID+SHIPPED order count (integer minor units).
 * - Top products: order items of PAID/SHIPPED orders in range.
 * Money is always integer minor units of the store currency.
 */

const REVENUE_STATUSES = ["PAID", "SHIPPED"];
const COMPLETED_REFUND_STATUSES = ["COMPLETED", "SUCCEEDED", "SUCCESS"];

export interface StoreAnalytics {
  days: number;
  rangeStart: string;
  rangeEnd: string;
  currency: string;
  ordersCount: number;
  revenueOrderCount: number;
  grossRevenueMinor: number;
  refundedMinor: number;
  netRevenueMinor: number;
  averageOrderValueMinor: number;
  statusCounts: {
    pending: number;
    paid: number;
    shipped: number;
    cancelled: number;
    paymentFailed: number;
    /** Distinct orders with a completed refund recorded in range. */
    refunded: number;
  };
  refundCount: number;
  topProducts: Array<{
    sku: string;
    name: string;
    quantity: number;
    revenueMinor: number;
  }>;
  topProductsByRevenue: Array<{
    sku: string;
    name: string;
    quantity: number;
    revenueMinor: number;
  }>;
  lowStockThreshold: number;
  lowStockCount: number;
  lowStock: Array<{
    productId: string;
    productName: string;
    sku: string;
    size: string;
    color: string;
    stock: number;
  }>;
  recentOrders: Array<{
    id: string;
    customerName: string;
    email: string;
    status: string;
    total: number;
    currency: string;
    itemCount: number;
    createdAt: string;
  }>;
  definitions: {
    revenue: string;
    refunds: string;
    averageOrderValue: string;
  };
}

export async function storeAnalytics(
  input: { days?: unknown; lowStockThreshold?: unknown; now?: Date } = {},
): Promise<StoreAnalytics> {
  const days = input.days === undefined ? 30 : Number(input.days);
  if (!Number.isSafeInteger(days) || days < 1 || days > 366) {
    throw new BusinessError("Invalid analytics range");
  }
  let threshold: number;
  if (input.lowStockThreshold === undefined || input.lowStockThreshold === null || input.lowStockThreshold === "") {
    threshold = (await settings()).lowStockThreshold;
  } else {
    threshold = Number(input.lowStockThreshold);
    if (!Number.isSafeInteger(threshold) || threshold < 0 || threshold > 100_000) {
      throw new BusinessError("Invalid low-stock threshold");
    }
  }
  const end = input.now ?? new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  const inRange = and(gte(orders.createdAt, start), lte(orders.createdAt, end));

  const [statusRows, refundRows, itemRows, lowStockRows, lowStockCountRows, recentRows] =
    await Promise.all([
      db
        .select({
          status: orders.status,
          orders: count(),
          total: sql<number>`coalesce(sum(${orders.total}), 0)`,
        })
        .from(orders)
        .where(inRange)
        .groupBy(orders.status),
      db
        .select({
          orderId: refunds.orderId,
          amountMinor: refunds.amountMinor,
          status: refunds.status,
        })
        .from(refunds)
        .where(and(gte(refunds.createdAt, start), lte(refunds.createdAt, end))),
      db
        .select({
          sku: orderItems.sku,
          name: orderItems.name,
          quantity: sql<number>`coalesce(sum(${orderItems.quantity}), 0)`,
          revenue: sql<number>`coalesce(sum(${orderItems.quantity} * ${orderItems.unitPrice}), 0)`,
        })
        .from(orderItems)
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .where(and(inRange, inArray(orders.status, REVENUE_STATUSES)))
        .groupBy(orderItems.sku, orderItems.name),
      db
        .select({
          productId: productTable.id,
          productName: productTable.name,
          sku: variants.sku,
          size: variants.size,
          color: variants.color,
          stock: variants.stock,
        })
        .from(variants)
        .innerJoin(productTable, eq(variants.productId, productTable.id))
        .where(
          and(
            eq(variants.active, true),
            eq(productTable.active, true),
            lte(variants.stock, threshold),
          ),
        )
        .orderBy(asc(variants.stock), asc(variants.sku))
        .limit(50),
      db
        .select({ value: count() })
        .from(variants)
        .innerJoin(productTable, eq(variants.productId, productTable.id))
        .where(
          and(
            eq(variants.active, true),
            eq(productTable.active, true),
            lte(variants.stock, threshold),
          ),
        ),
      db
        .select()
        .from(orders)
        .orderBy(desc(orders.createdAt))
        .limit(10),
    ]);

  const byStatus = new Map(statusRows.map((row) => [row.status, row]));
  const ordersCount = statusRows.reduce((sum, row) => sum + row.orders, 0);
  const revenueOrderCount = REVENUE_STATUSES.reduce(
    (sum, status) => sum + (byStatus.get(status)?.orders ?? 0),
    0,
  );
  const grossRevenueMinor = REVENUE_STATUSES.reduce(
    (sum, status) => sum + Number(byStatus.get(status)?.total ?? 0),
    0,
  );

  const completedRefunds = refundRows.filter((row) =>
    COMPLETED_REFUND_STATUSES.includes(row.status.toUpperCase()),
  );
  const refundedMinor = completedRefunds.reduce(
    (sum, row) => sum + row.amountMinor,
    0,
  );

  const top = itemRows.map((row) => ({
    sku: row.sku,
    name: row.name,
    quantity: Number(row.quantity),
    revenueMinor: Number(row.revenue),
  }));

  const recentItemCounts = new Map<string, number>();
  if (recentRows.length) {
    const counts = await db
      .select({
        orderId: orderItems.orderId,
        quantity: sql<number>`coalesce(sum(${orderItems.quantity}), 0)`,
      })
      .from(orderItems)
      .where(inArray(orderItems.orderId, recentRows.map((row) => row.id)))
      .groupBy(orderItems.orderId);
    for (const row of counts) recentItemCounts.set(row.orderId, Number(row.quantity));
  }

  return {
    days,
    rangeStart: start.toISOString(),
    rangeEnd: end.toISOString(),
    currency: config.currency || "USD",
    ordersCount,
    revenueOrderCount,
    grossRevenueMinor,
    refundedMinor,
    netRevenueMinor: grossRevenueMinor - refundedMinor,
    averageOrderValueMinor: revenueOrderCount
      ? Math.round(grossRevenueMinor / revenueOrderCount)
      : 0,
    statusCounts: {
      pending: byStatus.get("PENDING")?.orders ?? 0,
      paid: byStatus.get("PAID")?.orders ?? 0,
      shipped: byStatus.get("SHIPPED")?.orders ?? 0,
      cancelled: byStatus.get("CANCELLED")?.orders ?? 0,
      paymentFailed: byStatus.get("PAYMENT_FAILED")?.orders ?? 0,
      refunded: new Set(completedRefunds.map((row) => row.orderId)).size,
    },
    refundCount: completedRefunds.length,
    topProducts: [...top]
      .sort((a, b) => b.quantity - a.quantity || b.revenueMinor - a.revenueMinor)
      .slice(0, 10),
    topProductsByRevenue: [...top]
      .sort((a, b) => b.revenueMinor - a.revenueMinor || b.quantity - a.quantity)
      .slice(0, 10),
    lowStockThreshold: threshold,
    lowStockCount: lowStockCountRows[0]?.value ?? 0,
    lowStock: lowStockRows,
    recentOrders: recentRows.map((order) => ({
      id: order.id,
      customerName: order.customerName,
      email: order.email,
      status: order.status,
      total: order.total,
      currency: order.currency,
      itemCount: recentItemCounts.get(order.id) ?? 0,
      createdAt: order.createdAt.toISOString(),
    })),
    definitions: {
      revenue:
        "Gross revenue sums PAID and SHIPPED order totals created in range; pending, cancelled and payment-failed orders are excluded.",
      refunds:
        "Completed refunds recorded in range (provider status COMPLETED/SUCCEEDED); net revenue is gross minus refunds.",
      averageOrderValue:
        "Gross revenue divided by the number of PAID/SHIPPED orders, in integer minor units.",
    },
  };
}
