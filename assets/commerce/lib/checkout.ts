import { createHmac, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  applyPaymentEvent,
  publicOrder,
  readOrder,
  recordCheckoutReference,
} from "./commerce";
import { db } from "./db";
import { BusinessError, text } from "./errors";
import { envOr, providerJson, requireEnv, type FetchFn } from "./providers";
import { orders, type Order } from "./schema";
import { settings } from "./settings";

/**
 * Real store checkout with the seller's own PayPal / Stripe accounts.
 * Capability first, accounts later: every path fails closed with a clear
 * setup message until the seller configures env credentials. An order is
 * marked PAID only after a verified capture/session whose amount and
 * currency match the order total; webhooks are signature-verified and
 * idempotent through PaymentEvent ids. Simulated payment lives in
 * commerce.testPayment behind DEMO_PAYMENT_MODE and is never real money.
 */
export interface CheckoutDeps {
  fetchFn?: FetchFn;
}

function fetchOf(deps: CheckoutDeps): FetchFn {
  return deps.fetchFn ?? fetch;
}

export async function checkoutStatus() {
  const site = await settings();
  const paypalConfigured = Boolean(
    process.env.PAYPAL_CLIENT_ID?.trim() && process.env.PAYPAL_CLIENT_SECRET?.trim(),
  );
  const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY?.trim());
  const paypalEnabled = site.paypalEnabled !== false;
  const stripeEnabled = site.stripeEnabled !== false;
  return {
    paypal: {
      enabled: paypalEnabled,
      configured: paypalConfigured,
      available: paypalEnabled && paypalConfigured,
      mode: process.env.PAYPAL_MODE === "live" ? "live" : "sandbox",
      webhookConfigured: Boolean(process.env.PAYPAL_WEBHOOK_ID?.trim()),
    },
    stripe: {
      enabled: stripeEnabled,
      configured: stripeConfigured,
      available: stripeEnabled && stripeConfigured,
      webhookConfigured: Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim()),
    },
    demo: process.env.DEMO_PAYMENT_MODE === "true",
    pixels: pixelConfig(),
  };
}

async function assertChannelEnabled(provider: "paypal" | "stripe") {
  const site = await settings();
  const enabled = provider === "paypal" ? site.paypalEnabled !== false : site.stripeEnabled !== false;
  if (!enabled) {
    throw new BusinessError(
      `${provider === "paypal" ? "PayPal" : "Stripe"} checkout is disabled in store settings`,
      403,
    );
  }
}

const ZERO_DECIMAL = ["JPY", "KRW", "VND", "CLP"];

export function minorToMajor(amountMinor: number, currency: string): string {
  return ZERO_DECIMAL.includes(currency.toUpperCase())
    ? String(amountMinor)
    : (amountMinor / 100).toFixed(2);
}

export function majorToMinor(value: string, currency: string): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new BusinessError("Invalid payment amount", 502);
  }
  return ZERO_DECIMAL.includes(currency.toUpperCase())
    ? Math.round(amount)
    : Math.round(amount * 100);
}

async function pendingOrder(orderId: string, token: string) {
  const order = await readOrder(orderId, token);
  if (order.status !== "PENDING") {
    throw new BusinessError("Order cannot accept payment", 409);
  }
  return order;
}

async function orderByCheckoutReference(
  provider: string,
  reference: string,
): Promise<Order | null> {
  const rows = await db
    .select()
    .from(orders)
    .where(eq(orders.checkoutReference, reference))
    .limit(1);
  const order = rows[0];
  return order && order.checkoutProvider === provider ? order : null;
}

// ------------------------------------------------------------------ PayPal

function paypalBase(): string {
  return envOr(
    "PAYPAL_API_BASE_URL",
    process.env.PAYPAL_MODE === "live"
      ? "https://api-m.paypal.com"
      : "https://api-m.sandbox.paypal.com",
  ).replace(/\/$/, "");
}

async function paypalToken(deps: CheckoutDeps): Promise<string> {
  const clientId = requireEnv("PAYPAL_CLIENT_ID", "PayPal");
  const secret = requireEnv("PAYPAL_CLIENT_SECRET", "PayPal");
  const data = await providerJson(
    fetchOf(deps),
    "PayPal",
    `${paypalBase()}/v1/oauth2/token`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    },
  );
  const token = String(data.access_token ?? "");
  if (!token) throw new BusinessError("PayPal request failed: no access token", 502);
  return token;
}

export async function createPaypalCheckout(
  orderId: string,
  token: string,
  deps: CheckoutDeps = {},
) {
  await assertChannelEnabled("paypal");
  const order = await pendingOrder(orderId, token);
  const accessToken = await paypalToken(deps);
  const data = await providerJson(
    fetchOf(deps),
    "PayPal",
    `${paypalBase()}/v2/checkout/orders`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": `checkout:${order.id}`,
      },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: order.id,
            custom_id: order.id,
            amount: {
              currency_code: order.currency.toUpperCase(),
              value: minorToMajor(order.total, order.currency),
            },
          },
        ],
      }),
    },
  );
  const paypalOrderId = String(data.id ?? "");
  if (!paypalOrderId) throw new BusinessError("PayPal did not return an order id", 502);
  await recordCheckoutReference(order.id, "paypal", paypalOrderId);
  const links = Array.isArray(data.links) ? data.links : [];
  const approve = links.find(
    (link) =>
      link &&
      typeof link === "object" &&
      (link as Record<string, unknown>).rel === "approve",
  ) as Record<string, unknown> | undefined;
  return {
    provider: "paypal",
    paypalOrderId,
    approveUrl: typeof approve?.href === "string" ? approve.href : null,
    mode: process.env.PAYPAL_MODE === "live" ? "live" : "sandbox",
  };
}

interface PaypalCapture {
  captureId: string;
  amountMinor: number;
  currency: string;
  status: string;
}

function extractPaypalCapture(data: Record<string, unknown>): PaypalCapture | null {
  const units = Array.isArray(data.purchase_units) ? data.purchase_units : [];
  for (const unit of units) {
    const payments = (unit as Record<string, unknown>)?.payments as
      | Record<string, unknown>
      | undefined;
    const captures = Array.isArray(payments?.captures) ? payments.captures : [];
    for (const capture of captures) {
      const c = capture as Record<string, unknown>;
      const amount = (c.amount ?? {}) as Record<string, unknown>;
      if (typeof c.id === "string" && typeof amount.value === "string") {
        const currency = String(amount.currency_code ?? "");
        return {
          captureId: c.id,
          amountMinor: majorToMinor(amount.value, currency),
          currency,
          status: String(c.status ?? ""),
        };
      }
    }
  }
  return null;
}

export async function capturePaypalCheckout(
  orderId: string,
  token: string,
  paypalOrderIdInput: unknown,
  deps: CheckoutDeps = {},
) {
  const order = await pendingOrder(orderId, token);
  const paypalOrderId = text(paypalOrderIdInput, "PayPal order id", 128);
  if (order.checkoutReference && order.checkoutReference !== paypalOrderId) {
    throw new BusinessError("PayPal order does not belong to this order", 409);
  }
  const accessToken = await paypalToken(deps);
  const data = await providerJson(
    fetchOf(deps),
    "PayPal",
    `${paypalBase()}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": `capture:${order.id}`,
      },
      body: "{}",
    },
  );
  const capture = extractPaypalCapture(data);
  if (!capture || capture.status !== "COMPLETED") {
    throw new BusinessError("PayPal capture was not completed", 409);
  }
  // applyPaymentEvent rejects amount/currency mismatches before marking PAID.
  return applyPaymentEvent(order.id, `paypal-capture:${capture.captureId}`, "success", {
    provider: "paypal",
    reference: capture.captureId,
    amountMinor: capture.amountMinor,
    currency: capture.currency,
  });
}

export async function handlePaypalWebhook(
  headers: Record<string, string | null>,
  rawBody: string,
  deps: CheckoutDeps = {},
) {
  const webhookId = requireEnv("PAYPAL_WEBHOOK_ID", "PayPal webhook");
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    throw new BusinessError("Invalid webhook payload");
  }
  const accessToken = await paypalToken(deps);
  const verification = await providerJson(
    fetchOf(deps),
    "PayPal",
    `${paypalBase()}/v1/notifications/verify-webhook-signature`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        auth_algo: headers["paypal-auth-algo"] ?? "",
        cert_url: headers["paypal-cert-url"] ?? "",
        transmission_id: headers["paypal-transmission-id"] ?? "",
        transmission_sig: headers["paypal-transmission-sig"] ?? "",
        transmission_time: headers["paypal-transmission-time"] ?? "",
        webhook_id: webhookId,
        webhook_event: event,
      }),
    },
  );
  if (verification.verification_status !== "SUCCESS") {
    throw new BusinessError("PayPal webhook signature verification failed", 401);
  }
  const eventType = String(event.event_type ?? "");
  const resource = (event.resource ?? {}) as Record<string, unknown>;
  const eventId = `paypal-webhook:${String(event.id ?? "")}`;
  if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
    const amount = (resource.amount ?? {}) as Record<string, unknown>;
    const currency = String(amount.currency_code ?? "");
    const orderId =
      typeof resource.custom_id === "string" ? resource.custom_id : "";
    const order = orderId
      ? (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0]
      : undefined;
    if (!order) return { ignored: true, reason: "unknown order" };
    if (order.status === "PAID" || order.status === "SHIPPED") {
      return { order: publicOrder({ ...order, items: [] }), duplicate: true };
    }
    const updated = await applyPaymentEvent(order.id, eventId, "success", {
      provider: "paypal",
      reference: String(resource.id ?? ""),
      amountMinor: majorToMinor(String(amount.value ?? ""), currency),
      currency,
    });
    return { order: updated };
  }
  if (
    eventType === "PAYMENT.CAPTURE.DENIED" ||
    eventType === "PAYMENT.CAPTURE.DECLINED"
  ) {
    const orderId =
      typeof resource.custom_id === "string" ? resource.custom_id : "";
    const order = orderId
      ? (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0]
      : undefined;
    if (!order || order.status !== "PENDING") return { ignored: true };
    const updated = await applyPaymentEvent(order.id, eventId, "failure", {
      provider: "paypal",
      reference: String(resource.id ?? ""),
    });
    return { order: updated };
  }
  return { ignored: true, reason: `unhandled event ${eventType}` };
}

// ------------------------------------------------------------------ Stripe

function stripeBase(): string {
  return envOr("STRIPE_API_BASE_URL", "https://api.stripe.com").replace(/\/$/, "");
}

export async function createStripeCheckout(
  orderId: string,
  token: string,
  input: { successUrl?: unknown; cancelUrl?: unknown },
  deps: CheckoutDeps = {},
) {
  await assertChannelEnabled("stripe");
  const order = await pendingOrder(orderId, token);
  const secretKey = requireEnv("STRIPE_SECRET_KEY", "Stripe");
  const siteUrl = envOr("STORE_PUBLIC_URL", "").replace(/\/$/, "");
  const successUrl =
    typeof input.successUrl === "string" && input.successUrl
      ? input.successUrl
      : siteUrl
        ? `${siteUrl}/orders?paid=1`
        : "";
  const cancelUrl =
    typeof input.cancelUrl === "string" && input.cancelUrl
      ? input.cancelUrl
      : siteUrl
        ? `${siteUrl}/cart?cancelled=1`
        : "";
  if (!/^https?:\/\//.test(successUrl) || !/^https?:\/\//.test(cancelUrl)) {
    throw new BusinessError(
      "Stripe checkout needs STORE_PUBLIC_URL or explicit success/cancel URLs",
      503,
    );
  }
  const body = new URLSearchParams({
    mode: "payment",
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: order.id,
    "metadata[orderId]": order.id,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": order.currency.toLowerCase(),
    "line_items[0][price_data][unit_amount]": String(order.total),
    "line_items[0][price_data][product_data][name]": `Order ${order.id}`,
  });
  const data = await providerJson(
    fetchOf(deps),
    "Stripe",
    `${stripeBase()}/v1/checkout/sessions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `checkout:${order.id}`,
      },
      body: body.toString(),
    },
  );
  const sessionId = String(data.id ?? "");
  if (!sessionId) throw new BusinessError("Stripe did not return a session id", 502);
  await recordCheckoutReference(order.id, "stripe", sessionId);
  return {
    provider: "stripe",
    sessionId,
    checkoutUrl: typeof data.url === "string" ? data.url : null,
  };
}

/** Stripe webhook signature: t=...,v1=HMAC_SHA256(secret, "t.payload"). */
export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((part) => {
      const [key, ...rest] = part.split("=");
      return [key.trim(), rest.join("=")];
    }),
  );
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || !parts.v1) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret)
    .update(`${parts.t}.${rawBody}`)
    .digest("hex");
  const supplied = Buffer.from(parts.v1, "hex");
  const wanted = Buffer.from(expected, "hex");
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

export async function handleStripeWebhook(
  rawBody: string,
  signatureHeader: string | null,
  deps: CheckoutDeps = {},
) {
  void deps;
  const secret = requireEnv("STRIPE_WEBHOOK_SECRET", "Stripe webhook");
  if (!signatureHeader || !verifyStripeSignature(rawBody, signatureHeader, secret)) {
    throw new BusinessError("Stripe webhook signature verification failed", 401);
  }
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    throw new BusinessError("Invalid webhook payload");
  }
  const type = String(event.type ?? "");
  const object = ((event.data as Record<string, unknown>)?.object ?? {}) as Record<
    string,
    unknown
  >;
  const eventId = `stripe-webhook:${String(event.id ?? "")}`;
  if (type === "checkout.session.completed") {
    if (object.payment_status !== "paid") return { ignored: true, reason: "unpaid session" };
    const metadata = (object.metadata ?? {}) as Record<string, unknown>;
    const orderId =
      typeof metadata.orderId === "string"
        ? metadata.orderId
        : typeof object.client_reference_id === "string"
          ? object.client_reference_id
          : "";
    const order =
      (orderId
        ? (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0]
        : undefined) ??
      (typeof object.id === "string"
        ? await orderByCheckoutReference("stripe", object.id)
        : null);
    if (!order) return { ignored: true, reason: "unknown order" };
    if (order.status === "PAID" || order.status === "SHIPPED") {
      return { order: publicOrder({ ...order, items: [] }), duplicate: true };
    }
    const updated = await applyPaymentEvent(order.id, eventId, "success", {
      provider: "stripe",
      reference:
        typeof object.payment_intent === "string" ? object.payment_intent : String(object.id ?? ""),
      amountMinor:
        typeof object.amount_total === "number" ? object.amount_total : null,
      currency: String(object.currency ?? "").toUpperCase(),
    });
    return { order: updated };
  }
  if (type === "checkout.session.expired" || type === "payment_intent.payment_failed") {
    const metadata = (object.metadata ?? {}) as Record<string, unknown>;
    const orderId =
      typeof metadata.orderId === "string" ? metadata.orderId : "";
    const order = orderId
      ? (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0]
      : undefined;
    if (!order || order.status !== "PENDING") return { ignored: true };
    // Expiry/failure of one attempt does not kill the order: the buyer may
    // retry checkout while stock stays reserved until cancel/timeout ops.
    return { ignored: true, reason: "retryable payment failure" };
  }
  return { ignored: true, reason: `unhandled event ${type}` };
}

/** 广告像素/统计公开配置：卖家填了才下发，未填为 null，前端不加载。 */
export function pixelConfig() {
  const meta = process.env.META_PIXEL_ID?.trim() || "";
  const ads = process.env.GOOGLE_ADS_CONVERSION_ID?.trim() || "";
  const label = process.env.GOOGLE_ADS_PURCHASE_LABEL?.trim() || "";
  const ga4 = process.env.GA4_MEASUREMENT_ID?.trim() || "";
  return {
    metaPixelId: /^\d{5,20}$/.test(meta) ? meta : null,
    googleAdsId: /^AW-\d+$/.test(ads) ? ads : null,
    googleAdsPurchaseLabel: /^[A-Za-z0-9_-]+$/.test(label) ? label : null,
    ga4MeasurementId: /^G-[A-Za-z0-9]+$/.test(ga4) ? ga4 : null,
  };
}
