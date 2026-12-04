import { extensionRoute } from "@/lib/extension-routes";
import { timingSafeEqual } from "node:crypto";
import { products, createOrder, readOrder, testPayment } from "@/lib/commerce";
import { BusinessError } from "@/lib/errors";
import { createReturnRequest, listReturns, listShipments, recordAbandonedCart, subscribeMarketing, unsubscribeMarketing } from "@/lib/ops";
import { capturePaypalCheckout, checkoutStatus, createPaypalCheckout, createStripeCheckout, handlePaypalWebhook, handleStripeWebhook } from "@/lib/checkout";
import { validateCouponForItems } from "@/lib/pricing";
import { body, checkOrigin } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ path: string[] }> };
async function handle(request: Request, context: Context) {
  try {
    const { path } = await context.params;
    const route = path.join("/");
    const method = request.method;
    const isWebhook = route === "payments/paypal/webhook" || route === "payments/stripe/webhook";
    if (method !== "GET" && !isWebhook) checkOrigin(request);
    const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
    const extension = await extensionRoute(request, path);
    if (extension) return extension;
    if (route === "products" && method === "GET") return reply({ products: await products() });
    if (route === "checkout/status" && method === "GET") return reply(await checkoutStatus());
    if (route === "coupons/validate" && method === "POST") return reply(await validateCouponForItems(await body(request)));
    if (route === "payments/paypal/webhook" && method === "POST") {
      const headers = Object.fromEntries(["paypal-auth-algo","paypal-cert-url","paypal-transmission-id","paypal-transmission-sig","paypal-transmission-time"].map((name) => [name, request.headers.get(name)]));
      return reply(await handlePaypalWebhook(headers, await request.text()));
    }
    if (route === "payments/stripe/webhook" && method === "POST") {
      return reply(await handleStripeWebhook(await request.text(), request.headers.get("stripe-signature")));
    }
    if (route === "orders" && method === "POST") return reply(await createOrder(await body(request), request.headers.get("idempotency-key")), 201);
    if (path[0] === "orders" && path.length >= 2) {
      const token = request.headers.get("x-order-token") || "";
      const order = await readOrder(path[1], token);
      if (path.length === 2 && method === "GET") return reply({ order });
      if (path.length === 3 && path[2] === "tracking" && method === "GET") return reply({ order, shipments: await listShipments(order.id) });
      if (path.length === 3 && path[2] === "returns" && method === "GET") return reply({ returns: await listReturns(order.id) });
      if (path.length === 3 && path[2] === "returns" && method === "POST") return reply({ return: await createReturnRequest(order.id, await body(request)) }, 201);
      if (path.length === 4 && path[2] === "checkout" && path[3] === "paypal" && method === "POST") {
        return reply(await createPaypalCheckout(order.id, token));
      }
      if (path.length === 5 && path[2] === "checkout" && path[3] === "paypal" && path[4] === "capture" && method === "POST") {
        const input = await body(request);
        return reply({ order: await capturePaypalCheckout(order.id, token, input.paypalOrderId) });
      }
      if (path.length === 4 && path[2] === "checkout" && path[3] === "stripe" && method === "POST") {
        const input = await body(request);
        return reply(await createStripeCheckout(order.id, token, input));
      }
      if (path.length === 3 && path[2] === "test-payment" && method === "POST") {
        const input = await body(request);
        return reply({ order: await testPayment(order.id, input.eventId, input.outcome), mode: "test" });
      }
    }
    if (route === "marketing/subscribe" && method === "POST") return reply(await subscribeMarketing(await body(request)));
    if (route === "marketing/unsubscribe" && method === "POST") return reply(await unsubscribeMarketing(await body(request)));
    if (route === "carts/abandoned" && method === "POST") return reply(await recordAbandonedCart(await body(request)), 201);
    if (route === "test-payments" && method === "POST") {
      const expected = process.env.TEST_PAYMENT_SECRET || "";
      const supplied = request.headers.get("x-test-payment-secret") || "";
      if (expected.length < 32 || Buffer.byteLength(expected) !== Buffer.byteLength(supplied) || !timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))) throw new BusinessError("Invalid test payment secret", 401);
      const input = await body(request);
      if (typeof input.orderId !== "string") throw new BusinessError("Missing order id");
      return reply({ order: await testPayment(input.orderId, input.eventId, input.outcome), mode: "test" });
    }
    throw new BusinessError("Route not found", 404);
  } catch (error) {
    if (error instanceof BusinessError) return Response.json({ error: error.message }, { status: error.status });
    console.error("Business request failed", error instanceof Error ? error.name : "UnknownError");
    return Response.json({ error: "Request failed; retry or check server logs" }, { status: 500 });
  }
}
export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
