import { BusinessError } from "./errors";
import { envOr, providerJson, requireEnv, type FetchFn } from "./providers";

/**
 * Product-refund execution. Refunds are executed by the payment provider
 * that took the money (PayPal capture refund / Stripe refund) — Easyship
 * only handles return shipping labels, never product refunds.
 * Both paths are idempotent via the provider idempotency key and fail
 * closed when the store's credentials are not configured.
 */
export interface RefundResult {
  providerRefundId: string;
  status: string;
}

function minorToMajor(amountMinor: number, currency: string): string {
  const zeroDecimal = ["JPY", "KRW", "VND", "CLP"].includes(currency.toUpperCase());
  return zeroDecimal
    ? String(amountMinor)
    : (amountMinor / 100).toFixed(2);
}

export async function paypalRefund(
  fetchFn: FetchFn,
  input: {
    captureId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  },
): Promise<RefundResult> {
  const clientId = requireEnv("PAYPAL_CLIENT_ID", "PayPal");
  const secret = requireEnv("PAYPAL_CLIENT_SECRET", "PayPal");
  const base = envOr(
    "PAYPAL_API_BASE_URL",
    process.env.PAYPAL_MODE === "live"
      ? "https://api-m.paypal.com"
      : "https://api-m.sandbox.paypal.com",
  ).replace(/\/$/, "");
  const tokenData = await providerJson(fetchFn, "PayPal", `${base}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const accessToken = String(tokenData.access_token ?? "");
  if (!accessToken) throw new BusinessError("PayPal request failed: no access token", 502);
  const data = await providerJson(
    fetchFn,
    "PayPal",
    `${base}/v2/payments/captures/${encodeURIComponent(input.captureId)}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": input.idempotencyKey,
      },
      body: JSON.stringify({
        amount: {
          value: minorToMajor(input.amountMinor, input.currency),
          currency_code: input.currency.toUpperCase(),
        },
      }),
    },
  );
  return {
    providerRefundId: String(data.id ?? ""),
    status: String(data.status ?? "PENDING"),
  };
}

export async function stripeRefund(
  fetchFn: FetchFn,
  input: {
    paymentIntentId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  },
): Promise<RefundResult> {
  const secretKey = requireEnv("STRIPE_SECRET_KEY", "Stripe");
  const base = envOr("STRIPE_API_BASE_URL", "https://api.stripe.com").replace(/\/$/, "");
  const body = new URLSearchParams({
    payment_intent: input.paymentIntentId,
    amount: String(input.amountMinor),
  });
  const data = await providerJson(fetchFn, "Stripe", `${base}/v1/refunds`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": input.idempotencyKey,
    },
    body: body.toString(),
  });
  return {
    providerRefundId: String(data.id ?? ""),
    status: String(data.status ?? "pending"),
  };
}

export async function executeProviderRefund(
  fetchFn: FetchFn,
  provider: string,
  input: {
    providerPaymentId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  },
): Promise<RefundResult> {
  if (provider === "paypal") {
    return paypalRefund(fetchFn, { captureId: input.providerPaymentId, ...input });
  }
  if (provider === "stripe") {
    return stripeRefund(fetchFn, {
      paymentIntentId: input.providerPaymentId,
      ...input,
    });
  }
  throw new BusinessError(`Unsupported refund provider: ${provider}`);
}
