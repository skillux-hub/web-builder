import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db } from "./db";
import { BusinessError, integer, text } from "./errors";
import { newId } from "./id";
import {
  coupons,
  orders,
  products,
  systemSettings,
  taxRates,
  variants,
  type Coupon,
  type TaxRate,
} from "./schema";

/**
 * Coupons, manual tax rates and checkout amount composition.
 *
 * Tax model (merchant-owned; the platform never files or remits merchant
 * taxes):
 * - Product prices are tax-inclusive by default: the buyer pays the listed
 *   price and the tax portion is backed out for records/reporting.
 * - Tax-exclusive mode adds tax on top at checkout.
 * - Rates are manual per country/state (basis points). No rate configured
 *   for the destination means no tax is charged — never guess a rate.
 * - Registration thresholds and summaries use sales amounts (gross and
 *   net-of-tax), never the collected tax amount.
 * - Cross-border duties are separate: DDP = pre-collected in the payable
 *   total, DDU = buyer pays on delivery (recorded, not charged).
 * Stripe Tax is intentionally not wired yet; manual rates apply to both
 * PayPal and Stripe orders until it is.
 */

export interface TaxConfig {
  pricesIncludeTax: boolean;
}

const TAX_CONFIG_KEY = "commerce-tax";

export async function taxConfig(): Promise<TaxConfig> {
  const rows = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, TAX_CONFIG_KEY))
    .limit(1);
  try {
    const parsed = JSON.parse(rows[0]?.value || "{}") as Partial<TaxConfig>;
    if (typeof parsed.pricesIncludeTax === "boolean") {
      return { pricesIncludeTax: parsed.pricesIncludeTax };
    }
  } catch {
    /* fall through to env/default */
  }
  return {
    pricesIncludeTax: process.env.TAX_PRICES_INCLUDE_TAX !== "false",
  };
}

export async function saveTaxConfig(input: Record<string, unknown>) {
  if (typeof input.pricesIncludeTax !== "boolean") {
    throw new BusinessError("pricesIncludeTax must be a boolean");
  }
  const value = JSON.stringify({ pricesIncludeTax: input.pricesIncludeTax });
  await db
    .insert(systemSettings)
    .values({ key: TAX_CONFIG_KEY, value })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value } });
  return taxConfig();
}

// ---------------------------------------------------------------- coupons

function couponCode(value: unknown): string {
  return text(value, "coupon code", 64).toUpperCase();
}

function optionalDate(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(typeof value === "number" ? value : String(value));
  if (Number.isNaN(date.getTime())) throw new BusinessError(`Invalid ${field}`);
  return date;
}

export async function listCoupons(): Promise<Coupon[]> {
  return db.select().from(coupons).orderBy(desc(coupons.createdAt));
}

export async function saveCoupon(input: Record<string, unknown>) {
  const code = couponCode(input.code);
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(code)) {
    throw new BusinessError("Coupon code may use letters, digits, - and _");
  }
  const kind = text(input.kind, "coupon kind");
  if (kind !== "percentage" && kind !== "fixed") {
    throw new BusinessError("Coupon kind must be percentage or fixed");
  }
  // percentage value is basis points (1000 = 10%); fixed is minor units.
  const value = integer(input.value, "coupon value", 100_000_000);
  if (value <= 0) throw new BusinessError("Coupon value must be positive");
  if (kind === "percentage" && value > 10000) {
    throw new BusinessError("Percentage coupon cannot exceed 100%");
  }
  const minSpendMinor =
    input.minSpendMinor === undefined
      ? 0
      : integer(input.minSpendMinor, "minimum spend", 1_000_000_000);
  const startsAt = optionalDate(input.startsAt, "startsAt");
  const endsAt = optionalDate(input.endsAt, "endsAt");
  if (startsAt && endsAt && endsAt < startsAt) {
    throw new BusinessError("Coupon endsAt is before startsAt");
  }
  const usageLimit =
    input.usageLimit === undefined || input.usageLimit === null
      ? null
      : integer(input.usageLimit, "usage limit", 1_000_000);
  if (usageLimit !== null && usageLimit <= 0) {
    throw new BusinessError("Usage limit must be positive");
  }
  if (input.active !== undefined && typeof input.active !== "boolean") {
    throw new BusinessError("Invalid active flag");
  }
  const id =
    input.id === undefined ? undefined : text(input.id, "coupon id", 128);
  const now = new Date();
  const data = {
    code,
    kind,
    value,
    minSpendMinor,
    startsAt,
    endsAt,
    usageLimit,
    active: input.active !== false,
    updatedAt: now,
  };
  try {
    if (id) {
      const updated = await db
        .update(coupons)
        .set(data)
        .where(eq(coupons.id, id))
        .returning();
      if (!updated.length) throw new BusinessError("Coupon not found", 404);
      return updated[0];
    }
    const inserted = await db
      .insert(coupons)
      .values({ id: newId(), ...data, usageCount: 0, createdAt: now })
      .returning();
    return inserted[0];
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    if (/unique constraint/i.test(error instanceof Error ? error.message : "")) {
      throw new BusinessError("Coupon code already exists", 409);
    }
    throw error;
  }
}

export async function deleteCoupon(id: string) {
  const deleted = await db
    .delete(coupons)
    .where(eq(coupons.id, id))
    .returning();
  if (!deleted.length) throw new BusinessError("Coupon not found", 404);
  return { deleted: true };
}

/** Validate a coupon for a subtotal; returns the discount in minor units. */
export async function couponDiscount(
  codeInput: unknown,
  subtotalMinor: number,
  now = new Date(),
): Promise<{ coupon: Coupon; discountMinor: number }> {
  const code = couponCode(codeInput);
  const rows = await db
    .select()
    .from(coupons)
    .where(eq(coupons.code, code))
    .limit(1);
  const coupon = rows[0];
  if (!coupon || !coupon.active) {
    throw new BusinessError("Coupon is not available", 409);
  }
  if (coupon.startsAt && coupon.startsAt > now) {
    throw new BusinessError("Coupon is not active yet", 409);
  }
  if (coupon.endsAt && coupon.endsAt < now) {
    throw new BusinessError("Coupon has expired", 409);
  }
  if (coupon.usageLimit !== null && coupon.usageCount >= coupon.usageLimit) {
    throw new BusinessError("Coupon usage limit reached", 409);
  }
  if (subtotalMinor < coupon.minSpendMinor) {
    throw new BusinessError("Order total is below the coupon minimum spend", 409);
  }
  const discountMinor =
    coupon.kind === "percentage"
      ? Math.floor((subtotalMinor * coupon.value) / 10000)
      : Math.min(coupon.value, subtotalMinor);
  return { coupon, discountMinor };
}

// -------------------------------------------------------------- tax rates

function jurisdiction(countryInput: unknown, stateInput: unknown) {
  const country = text(countryInput, "country", 2).toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new BusinessError("Country must be a 2-letter code");
  }
  const state =
    stateInput === undefined || stateInput === null || stateInput === ""
      ? ""
      : text(stateInput, "state", 16).toUpperCase();
  return { country, state };
}

export async function listTaxRates(): Promise<TaxRate[]> {
  return db
    .select()
    .from(taxRates)
    .orderBy(asc(taxRates.country), asc(taxRates.state));
}

export async function saveTaxRate(input: Record<string, unknown>) {
  const { country, state } = jurisdiction(input.country, input.state);
  const rateBps = integer(input.rateBps, "tax rate", 10000);
  if (input.active !== undefined && typeof input.active !== "boolean") {
    throw new BusinessError("Invalid active flag");
  }
  const now = new Date();
  const data = { country, state, rateBps, active: input.active !== false, updatedAt: now };
  const id =
    input.id === undefined ? undefined : text(input.id, "tax rate id", 128);
  try {
    if (id) {
      const updated = await db
        .update(taxRates)
        .set(data)
        .where(eq(taxRates.id, id))
        .returning();
      if (!updated.length) throw new BusinessError("Tax rate not found", 404);
      return updated[0];
    }
    const inserted = await db
      .insert(taxRates)
      .values({ id: newId(), ...data, createdAt: now })
      .returning();
    return inserted[0];
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    if (/unique constraint/i.test(error instanceof Error ? error.message : "")) {
      throw new BusinessError("Tax rate already exists for this jurisdiction", 409);
    }
    throw error;
  }
}

export async function deleteTaxRate(id: string) {
  const deleted = await db
    .delete(taxRates)
    .where(eq(taxRates.id, id))
    .returning();
  if (!deleted.length) throw new BusinessError("Tax rate not found", 404);
  return { deleted: true };
}

/** State rate wins over the country-wide rate; no rate means no tax. */
export async function findTaxRateBps(
  country: string,
  state: string,
): Promise<number> {
  if (!country) return 0;
  const rows = await db
    .select()
    .from(taxRates)
    .where(
      and(
        eq(taxRates.country, country),
        inArray(taxRates.state, state ? [state, ""] : [""]),
        eq(taxRates.active, true),
      ),
    );
  const exact = rows.find((row) => row.state === state && state !== "");
  return (exact ?? rows.find((row) => row.state === ""))?.rateBps ?? 0;
}

// ------------------------------------------------------------ composition

export interface OrderAmounts {
  subtotalMinor: number;
  discountMinor: number;
  shippingMinor: number;
  taxMinor: number;
  netSalesMinor: number;
  dutiesMinor: number;
  dutiesMode: "DDP" | "DDU" | null;
  taxRateBps: number;
  taxInclusive: boolean;
  total: number;
}

/**
 * Compose the payable total. Tax applies to discounted merchandise
 * (shipping/duties are not taxed by these manual rules). Inclusive prices
 * back the tax out of the merchandise amount; exclusive prices add it.
 * DDP duties are pre-collected in the total; DDU duties are recorded only.
 */
export function composeAmounts(input: {
  subtotalMinor: number;
  discountMinor?: number;
  shippingMinor?: number;
  dutiesMinor?: number;
  dutiesMode?: "DDP" | "DDU" | null;
  taxRateBps?: number;
  taxInclusive?: boolean;
}): OrderAmounts {
  const subtotalMinor = input.subtotalMinor;
  const discountMinor = Math.min(input.discountMinor ?? 0, subtotalMinor);
  const shippingMinor = input.shippingMinor ?? 0;
  const dutiesMinor = input.dutiesMinor ?? 0;
  const dutiesMode = dutiesMinor > 0 ? (input.dutiesMode ?? "DDU") : null;
  const taxRateBps = input.taxRateBps ?? 0;
  const taxInclusive = input.taxInclusive !== false;
  const merchandise = subtotalMinor - discountMinor;
  let taxMinor = 0;
  let netSalesMinor = merchandise;
  if (taxRateBps > 0 && merchandise > 0) {
    if (taxInclusive) {
      netSalesMinor = Math.round((merchandise * 10000) / (10000 + taxRateBps));
      taxMinor = merchandise - netSalesMinor;
    } else {
      taxMinor = Math.round((merchandise * taxRateBps) / 10000);
      netSalesMinor = merchandise;
    }
  }
  const total =
    merchandise +
    shippingMinor +
    (taxInclusive ? 0 : taxMinor) +
    (dutiesMode === "DDP" ? dutiesMinor : 0);
  return {
    subtotalMinor,
    discountMinor,
    shippingMinor,
    taxMinor,
    netSalesMinor,
    dutiesMinor,
    dutiesMode,
    taxRateBps,
    taxInclusive,
    total,
  };
}

// --------------------------------------------------------- tax reporting

export interface TaxSummaryRow {
  country: string;
  state: string;
  currency: string;
  orders: number;
  /** Sales amounts drive registration thresholds — gross and net, not tax. */
  grossSalesMinor: number;
  netSalesMinor: number;
  taxCollectedMinor: number;
  dutiesPreCollectedMinor: number;
  dutiesBuyerPaysMinor: number;
}

/**
 * Paid/shipped orders grouped by tax jurisdiction for a period. Merchants
 * use gross/net sales to watch registration thresholds and file their own
 * returns; the platform does not file or remit merchant taxes.
 */
export async function taxSummary(input: {
  from?: unknown;
  to?: unknown;
}): Promise<{ from: string | null; to: string | null; rows: TaxSummaryRow[] }> {
  const from = optionalDate(input.from, "from");
  const to = optionalDate(input.to, "to");
  const conditions = [inArray(orders.status, ["PAID", "SHIPPED"])];
  if (from) conditions.push(gte(orders.createdAt, from));
  if (to) conditions.push(lte(orders.createdAt, to));
  const rows = await db
    .select()
    .from(orders)
    .where(and(...conditions))
    .orderBy(asc(orders.createdAt));
  const grouped = new Map<string, TaxSummaryRow>();
  for (const order of rows) {
    const country = order.taxCountry ?? "";
    const state = order.taxState ?? "";
    const key = `${country}|${state}|${order.currency}`;
    const row =
      grouped.get(key) ??
      {
        country,
        state,
        currency: order.currency,
        orders: 0,
        grossSalesMinor: 0,
        netSalesMinor: 0,
        taxCollectedMinor: 0,
        dutiesPreCollectedMinor: 0,
        dutiesBuyerPaysMinor: 0,
      };
    row.orders += 1;
    // Pre-0002 orders have no breakdown; fall back to the payable total as
    // gross sales so historical revenue is not silently dropped.
    row.grossSalesMinor +=
      order.subtotalMinor > 0
        ? order.subtotalMinor - order.discountMinor
        : order.total;
    row.netSalesMinor +=
      order.netSalesMinor > 0 ? order.netSalesMinor : order.total;
    row.taxCollectedMinor += order.taxMinor;
    if (order.dutiesMode === "DDP") row.dutiesPreCollectedMinor += order.dutiesMinor;
    if (order.dutiesMode === "DDU") row.dutiesBuyerPaysMinor += order.dutiesMinor;
    grouped.set(key, row);
  }
  return {
    from: from?.toISOString() ?? null,
    to: to?.toISOString() ?? null,
    rows: [...grouped.values()].sort(
      (a, b) =>
        a.country.localeCompare(b.country) || a.state.localeCompare(b.state),
    ),
  };
}

export function taxSummaryCsv(summary: Awaited<ReturnType<typeof taxSummary>>): string {
  const header =
    "country,state,currency,orders,grossSalesMinor,netSalesMinor,taxCollectedMinor,dutiesPreCollectedMinor,dutiesBuyerPaysMinor";
  const lines = summary.rows.map((row) =>
    [
      row.country,
      row.state,
      row.currency,
      row.orders,
      row.grossSalesMinor,
      row.netSalesMinor,
      row.taxCollectedMinor,
      row.dutiesPreCollectedMinor,
      row.dutiesBuyerPaysMinor,
    ].join(","),
  );
  return [header, ...lines].join("\n") + "\n";
}

/** Public coupon check: subtotal is recomputed from server variant prices. */
export async function validateCouponForItems(input: Record<string, unknown>) {
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) {
    throw new BusinessError("Cart needs 1–50 items");
  }
  const items = input.items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new BusinessError("Invalid cart item");
    }
    const row = item as Record<string, unknown>;
    return {
      variantId: text(row.variantId, "variant"),
      quantity: integer(row.quantity, "quantity", 100),
    };
  });
  if (items.some((item) => item.quantity === 0)) {
    throw new BusinessError("Invalid quantity");
  }
  const rows = await db
    .select({ variant: variants, product: products })
    .from(variants)
    .innerJoin(products, eq(variants.productId, products.id))
    .where(inArray(variants.id, items.map((item) => item.variantId)));
  const byId = new Map(rows.map((row) => [row.variant.id, row]));
  let subtotalMinor = 0;
  for (const item of items) {
    const row = byId.get(item.variantId);
    if (!row?.variant.active || !row.product.active) {
      throw new BusinessError("Product unavailable", 409);
    }
    subtotalMinor += row.variant.price * item.quantity;
  }
  const { coupon, discountMinor } = await couponDiscount(input.code, subtotalMinor);
  return { code: coupon.code, subtotalMinor, discountMinor };
}
