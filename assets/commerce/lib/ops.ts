import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "./db";
import { digest } from "./digest";
import { EasyshipClient, type ShipmentPayload } from "./easyship";
import { BusinessError, integer, text } from "./errors";
import { newId } from "./id";
import type { FetchFn } from "./providers";
import { executeProviderRefund } from "./refund-providers";
import { ResendClient, resendConfigured } from "./resend";
import {
  abandonedCarts,
  emailOutbox,
  marketingBroadcasts,
  marketingContacts,
  marketingSegments,
  orders,
  refunds,
  returnRequests,
  shipments,
  type Order,
} from "./schema";
import config from "../site.config.json";

/**
 * Commerce operations: Easyship shipping, returns/RMA, PayPal/Stripe product
 * refunds, Resend transactional + marketing email, abandoned carts.
 * Provider credentials come from env and fail closed when missing; nothing
 * here fakes a label, refund, or sent email.
 */
export interface OpsDeps {
  fetchFn?: FetchFn;
}

function easyship(deps: OpsDeps): EasyshipClient {
  return new EasyshipClient(deps.fetchFn);
}
function resend(deps: OpsDeps): ResendClient {
  return new ResendClient(deps.fetchFn);
}

async function requireOrder(orderId: string): Promise<Order> {
  const rows = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!rows.length) throw new BusinessError("Order not found", 404);
  return rows[0];
}

function shipmentPayload(input: Record<string, unknown>): ShipmentPayload {
  const payload = input.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new BusinessError("Missing shipment payload");
  }
  const p = payload as Record<string, unknown>;
  for (const key of ["origin_address", "destination_address", "parcels"]) {
    if (!p[key]) throw new BusinessError(`Shipment payload missing ${key}`);
  }
  if (!Array.isArray(p.parcels) || !p.parcels.length) {
    throw new BusinessError("Shipment payload needs at least one parcel");
  }
  return payload as ShipmentPayload;
}

function minor(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 100)
    : null;
}

function applyProviderShipment(
  row: typeof shipments.$inferInsert,
  provider: Record<string, unknown>,
): typeof shipments.$inferInsert {
  const courier = (provider.courier_service ?? {}) as Record<string, unknown>;
  const trackings = Array.isArray(provider.trackings) ? provider.trackings : [];
  const first = (trackings[0] ?? {}) as Record<string, unknown>;
  const rates = Array.isArray(provider.rates) ? provider.rates : [];
  const rate = (rates[0] ?? {}) as Record<string, unknown>;
  return {
    ...row,
    providerShipmentId:
      typeof provider.easyship_shipment_id === "string"
        ? provider.easyship_shipment_id
        : row.providerShipmentId,
    courierServiceId:
      typeof courier.id === "string" ? courier.id : row.courierServiceId,
    courierName: typeof courier.name === "string" ? courier.name : row.courierName,
    trackingNumber:
      typeof first.tracking_number === "string"
        ? first.tracking_number
        : row.trackingNumber,
    trackingUrl:
      typeof provider.tracking_page_url === "string"
        ? provider.tracking_page_url
        : row.trackingUrl,
    labelState:
      typeof provider.label_state === "string" ? provider.label_state : row.labelState,
    quotedTotalMinor: minor(rate.total_charge) ?? row.quotedTotalMinor,
    dutiesMinor: minor(rate.estimated_import_duty) ?? row.dutiesMinor,
    taxesMinor: minor(rate.estimated_import_tax) ?? row.taxesMinor,
    currency: typeof rate.currency === "string" ? rate.currency : row.currency,
    updatedAt: new Date(),
  };
}

export async function quoteShipping(
  orderId: string,
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  await requireOrder(orderId);
  return { rates: await easyship(deps).rates(shipmentPayload(input)) };
}

export async function createShipmentForOrder(
  orderId: string,
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const order = await requireOrder(orderId);
  if (order.status !== "PAID" && order.status !== "SHIPPED") {
    throw new BusinessError("Only paid orders can be shipped", 409);
  }
  const payload = shipmentPayload(input);
  const id = newId();
  const provider = await easyship(deps).createShipment(payload, {
    courierServiceId:
      typeof input.courierServiceId === "string" ? input.courierServiceId : undefined,
    buyLabel: input.buyLabel === true,
    idempotencyKey: `shipment:${orderId}:${id}`,
  });
  const row = applyProviderShipment(
    {
      id,
      orderId,
      direction: "outbound",
      provider: "easyship",
      status: input.buyLabel === true ? "LABEL_CREATED" : "CREATED",
      currency: order.currency,
    },
    provider,
  );
  await db.insert(shipments).values(row);
  if (row.labelState === "generated" || input.buyLabel === true) {
    await queueTransactionalEmail(
      {
        kind: "shipping",
        to: order.email,
        subject: `Your order ${order.id} has shipped`,
        html: `<p>Tracking: ${row.trackingNumber ?? "pending"} ${row.trackingUrl ?? ""}</p>`,
        dedupeKey: `shipping:${id}`,
      },
      deps,
    );
  }
  return row;
}

export async function buyShipmentLabel(
  shipmentId: string,
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const rows = await db.select().from(shipments).where(eq(shipments.id, shipmentId)).limit(1);
  if (!rows.length) throw new BusinessError("Shipment not found", 404);
  const current = rows[0];
  if (!current.providerShipmentId) {
    throw new BusinessError("Shipment has no Easyship shipment id", 409);
  }
  const provider = await easyship(deps).buyLabel(
    current.providerShipmentId,
    typeof input.courierServiceId === "string" ? input.courierServiceId : undefined,
  );
  const row = applyProviderShipment(
    { ...current, status: "LABEL_CREATED", lastError: null },
    provider,
  );
  await db.update(shipments).set(row).where(eq(shipments.id, shipmentId));
  const order = await requireOrder(current.orderId);
  await queueTransactionalEmail(
    {
      kind: "shipping",
      to: order.email,
      subject: `Your order ${order.id} has shipped`,
      html: `<p>Tracking: ${row.trackingNumber ?? "pending"} ${row.trackingUrl ?? ""}</p>`,
      dedupeKey: `shipping:${shipmentId}`,
    },
    deps,
  );
  return row;
}

export async function syncShipmentTracking(shipmentId: string, deps: OpsDeps = {}) {
  const rows = await db.select().from(shipments).where(eq(shipments.id, shipmentId)).limit(1);
  if (!rows.length) throw new BusinessError("Shipment not found", 404);
  const current = rows[0];
  if (!current.providerShipmentId) {
    throw new BusinessError("Shipment has no Easyship shipment id", 409);
  }
  const data = await easyship(deps).trackings(current.providerShipmentId);
  const list = Array.isArray(data.trackings) ? data.trackings : [data];
  const first = (list[0] ?? {}) as Record<string, unknown>;
  const checkpoints = Array.isArray(first.checkpoints) ? first.checkpoints : [];
  const status =
    typeof first.delivery_state === "string"
      ? first.delivery_state.toUpperCase()
      : typeof first.status === "string"
        ? first.status.toUpperCase()
        : current.status;
  const row = {
    ...current,
    status,
    trackingNumber:
      typeof first.tracking_number === "string"
        ? first.tracking_number
        : current.trackingNumber,
    trackingJson: JSON.stringify(checkpoints).slice(0, 20000),
    updatedAt: new Date(),
  };
  await db.update(shipments).set(row).where(eq(shipments.id, shipmentId));
  return row;
}

/** Manual carrier/tracking entry for shipments not booked via Easyship. */
export async function updateShipmentManually(
  shipmentId: string,
  input: Record<string, unknown>,
) {
  const rows = await db.select().from(shipments).where(eq(shipments.id, shipmentId)).limit(1);
  if (!rows.length) throw new BusinessError("Shipment not found", 404);
  const row = {
    ...rows[0],
    courierName:
      input.courierName === undefined ? rows[0].courierName : text(input.courierName, "courier"),
    trackingNumber:
      input.trackingNumber === undefined
        ? rows[0].trackingNumber
        : text(input.trackingNumber, "tracking number", 100),
    trackingUrl:
      input.trackingUrl === undefined
        ? rows[0].trackingUrl
        : text(input.trackingUrl, "tracking url", 500),
    status: input.status === undefined ? rows[0].status : text(input.status, "status", 40),
    updatedAt: new Date(),
  };
  await db.update(shipments).set(row).where(eq(shipments.id, shipmentId));
  return row;
}

export async function listShipments(orderId?: string) {
  return db
    .select()
    .from(shipments)
    .where(orderId ? eq(shipments.orderId, orderId) : undefined)
    .orderBy(desc(shipments.createdAt))
    .limit(200);
}

// ---- Returns / RMA ----

const RETURN_TRANSITIONS: Record<string, string[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["LABEL_ISSUED", "RECEIVED", "CLOSED"],
  LABEL_ISSUED: ["RECEIVED"],
  RECEIVED: ["INSPECTED"],
  INSPECTED: ["REFUNDED", "CLOSED"],
  REFUNDED: ["CLOSED"],
  REJECTED: ["CLOSED"],
  CLOSED: [],
};

export async function createReturnRequest(
  orderId: string,
  input: Record<string, unknown>,
) {
  const order = await requireOrder(orderId);
  if (!["PAID", "SHIPPED"].includes(order.status)) {
    throw new BusinessError("Only paid/shipped orders can be returned", 409);
  }
  const row = {
    id: newId(),
    orderId,
    status: "REQUESTED",
    reason: typeof input.reason === "string" ? input.reason.slice(0, 1000) : "",
    itemsJson: JSON.stringify(Array.isArray(input.items) ? input.items : []).slice(0, 5000),
    refundAmountMinor:
      input.refundAmountMinor === undefined
        ? null
        : integer(input.refundAmountMinor, "refund amount"),
  };
  await db.insert(returnRequests).values(row);
  return row;
}

export async function listReturns(orderId?: string) {
  return db
    .select()
    .from(returnRequests)
    .where(orderId ? eq(returnRequests.orderId, orderId) : undefined)
    .orderBy(desc(returnRequests.createdAt))
    .limit(200);
}

export async function transitionReturn(returnId: string, status: unknown) {
  const next = text(status, "status", 40);
  const rows = await db
    .select()
    .from(returnRequests)
    .where(eq(returnRequests.id, returnId))
    .limit(1);
  if (!rows.length) throw new BusinessError("Return request not found", 404);
  const current = rows[0];
  if (current.status === next) return current;
  if (!RETURN_TRANSITIONS[current.status]?.includes(next)) {
    throw new BusinessError(
      `Invalid return transition ${current.status} -> ${next}`,
      409,
    );
  }
  const row = { ...current, status: next, updatedAt: new Date() };
  await db.update(returnRequests).set(row).where(eq(returnRequests.id, returnId));
  return row;
}

export async function createReturnLabel(
  returnId: string,
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const rows = await db
    .select()
    .from(returnRequests)
    .where(eq(returnRequests.id, returnId))
    .limit(1);
  if (!rows.length) throw new BusinessError("Return request not found", 404);
  const current = rows[0];
  if (current.status !== "APPROVED") {
    throw new BusinessError("Return must be approved before issuing a label", 409);
  }
  const payload = shipmentPayload(input);
  const id = newId();
  const provider = await easyship(deps).createReturnShipment(payload, {
    courierServiceId:
      typeof input.courierServiceId === "string" ? input.courierServiceId : undefined,
    idempotencyKey: `return-label:${returnId}:${id}`,
  });
  const row = applyProviderShipment(
    {
      id,
      orderId: current.orderId,
      direction: "return",
      provider: "easyship",
      status: "LABEL_CREATED",
      returnRequestId: returnId,
    },
    provider,
  );
  await db.insert(shipments).values(row);
  await transitionReturn(returnId, "LABEL_ISSUED");
  return row;
}

// ---- Product refunds (PayPal/Stripe; never Easyship) ----

export async function createRefund(
  orderId: string,
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const order = await requireOrder(orderId);
  const provider = text(input.provider, "provider", 20).toLowerCase();
  const providerPaymentId = text(input.providerPaymentId, "provider payment id", 200);
  const amountMinor = integer(input.amountMinor, "refund amount");
  if (amountMinor === 0 || amountMinor > order.total) {
    throw new BusinessError("Refund amount must be within the order total");
  }
  const idempotencyKey = text(input.idempotencyKey, "Idempotency-Key", 128);
  const existing = await db
    .select()
    .from(refunds)
    .where(eq(refunds.idempotencyKey, idempotencyKey))
    .limit(1);
  if (existing.length) {
    const prior = existing[0];
    if (
      prior.orderId !== orderId ||
      prior.provider !== provider ||
      prior.amountMinor !== amountMinor
    ) {
      throw new BusinessError("Idempotency key reused for a different refund", 409);
    }
    return prior;
  }
  const row = {
    id: newId(),
    orderId,
    returnRequestId:
      typeof input.returnRequestId === "string" ? input.returnRequestId : null,
    provider,
    providerPaymentId,
    providerRefundId: null as string | null,
    amountMinor,
    currency: order.currency,
    status: "PENDING",
    idempotencyKey,
    error: null as string | null,
  };
  await db.insert(refunds).values(row);
  try {
    const result = await executeProviderRefund(deps.fetchFn ?? fetch, provider, {
      providerPaymentId,
      amountMinor,
      currency: order.currency,
      idempotencyKey,
    });
    const done = {
      ...row,
      providerRefundId: result.providerRefundId,
      status: result.status.toUpperCase(),
      updatedAt: new Date(),
    };
    await db.update(refunds).set(done).where(eq(refunds.id, row.id));
    if (row.returnRequestId) {
      const ret = await db
        .select()
        .from(returnRequests)
        .where(eq(returnRequests.id, row.returnRequestId))
        .limit(1);
      if (ret.length && ret[0].status === "INSPECTED") {
        await transitionReturn(row.returnRequestId, "REFUNDED");
      }
    }
    await queueTransactionalEmail(
      {
        kind: "refund",
        to: order.email,
        subject: `Refund issued for order ${order.id}`,
        html: `<p>Refund ${result.providerRefundId} (${result.status}) for ${amountMinor} ${order.currency} minor units.</p>`,
        dedupeKey: `refund:${row.id}`,
      },
      deps,
    );
    return done;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Refund failed";
    await db
      .update(refunds)
      .set({ status: "FAILED", error: message, updatedAt: new Date() })
      .where(eq(refunds.id, row.id));
    throw error;
  }
}

export async function listRefunds(orderId?: string) {
  return db
    .select()
    .from(refunds)
    .where(orderId ? eq(refunds.orderId, orderId) : undefined)
    .orderBy(desc(refunds.createdAt))
    .limit(200);
}

// ---- Transactional email (Resend) ----

export async function queueTransactionalEmail(
  input: { kind: string; to: string; subject: string; html: string; dedupeKey: string },
  deps: OpsDeps = {},
) {
  const existing = await db
    .select()
    .from(emailOutbox)
    .where(eq(emailOutbox.dedupeKey, input.dedupeKey))
    .limit(1);
  if (existing.length) return existing[0];
  const row = {
    id: newId(),
    kind: input.kind,
    recipient: input.to,
    subject: input.subject,
    status: "QUEUED",
    providerMessageId: null as string | null,
    dedupeKey: input.dedupeKey,
    error: null as string | null,
    sentAt: null as Date | null,
  };
  await db.insert(emailOutbox).values(row);
  if (!resendConfigured()) {
    const skipped = { ...row, status: "SKIPPED_UNCONFIGURED" };
    await db.update(emailOutbox).set(skipped).where(eq(emailOutbox.id, row.id));
    return skipped;
  }
  try {
    const sent = await resend(deps).sendEmail({
      to: input.to,
      subject: input.subject,
      html: input.html,
      idempotencyKey: input.dedupeKey,
    });
    const done = {
      ...row,
      status: "SENT",
      providerMessageId: sent.id,
      sentAt: new Date(),
    };
    await db.update(emailOutbox).set(done).where(eq(emailOutbox.id, row.id));
    return done;
  } catch (error) {
    const failed = {
      ...row,
      status: "FAILED",
      error: error instanceof Error ? error.message : "Email failed",
    };
    await db.update(emailOutbox).set(failed).where(eq(emailOutbox.id, row.id));
    return failed;
  }
}

export async function orderConfirmationEmail(order: Order, deps: OpsDeps = {}) {
  return queueTransactionalEmail(
    {
      kind: "order",
      to: order.email,
      subject: `Order ${order.id} confirmed`,
      html: `<p>Thanks for your order. Total: ${order.total} ${order.currency} minor units.</p>`,
      dedupeKey: `order:${order.id}`,
    },
    deps,
  );
}

export async function paymentConfirmationEmail(order: Order, deps: OpsDeps = {}) {
  return queueTransactionalEmail(
    {
      kind: "payment",
      to: order.email,
      subject: `Payment received for order ${order.id}`,
      html: `<p>Your payment was received. Total: ${order.total} ${order.currency} minor units.</p>`,
      dedupeKey: `payment:${order.id}`,
    },
    deps,
  );
}

// ---- Marketing (per-store consent; Resend segments namespaced per store) ----

function validEmail(value: unknown): string {
  const email = text(value, "email", 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new BusinessError("Invalid email");
  }
  return email;
}

export async function subscribeMarketing(
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const email = validEmail(input.email);
  const name = typeof input.name === "string" ? input.name.slice(0, 100) : "";
  const token = randomBytes(24).toString("hex");
  const existing = await db
    .select()
    .from(marketingContacts)
    .where(eq(marketingContacts.email, email))
    .limit(1);
  let row = existing[0];
  if (row) {
    row = {
      ...row,
      name: name || row.name,
      consentStatus: "SUBSCRIBED",
      unsubscribeTokenHash: digest(token),
      updatedAt: new Date(),
    };
    await db.update(marketingContacts).set(row).where(eq(marketingContacts.id, row.id));
  } else {
    row = {
      id: newId(),
      email,
      name,
      consentStatus: "SUBSCRIBED",
      source: typeof input.source === "string" ? input.source.slice(0, 60) : "storefront",
      resendContactId: null,
      unsubscribeTokenHash: digest(token),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.insert(marketingContacts).values(row);
  }
  if (resendConfigured() && !row.resendContactId) {
    try {
      const contact = await resend(deps).createContact(email, name);
      row = { ...row, resendContactId: contact.id, updatedAt: new Date() };
      await db.update(marketingContacts).set(row).where(eq(marketingContacts.id, row.id));
    } catch {
      // Local consent is recorded; Resend sync can be retried by admin.
    }
  }
  return { email, consentStatus: row.consentStatus, unsubscribeToken: token };
}

export async function unsubscribeMarketing(
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const email = validEmail(input.email);
  const token = text(input.token, "unsubscribe token", 200);
  const rows = await db
    .select()
    .from(marketingContacts)
    .where(eq(marketingContacts.email, email))
    .limit(1);
  const row = rows[0];
  if (
    !row ||
    !timingSafeEqual(
      Buffer.from(row.unsubscribeTokenHash, "hex"),
      Buffer.from(digest(token), "hex"),
    )
  ) {
    throw new BusinessError("Invalid unsubscribe token", 404);
  }
  // Per-store unsubscribe: local consent off + remove from this store's
  // Resend segments only. Never touches Resend's global unsubscribe flag,
  // so other stores sharing the Resend team are unaffected.
  const updated = { ...row, consentStatus: "UNSUBSCRIBED", updatedAt: new Date() };
  await db.update(marketingContacts).set(updated).where(eq(marketingContacts.id, row.id));
  if (resendConfigured() && row.resendContactId) {
    const segments = await db.select().from(marketingSegments);
    for (const segment of segments) {
      if (segment.resendSegmentId) {
        try {
          await resend(deps).removeContactFromSegment(
            row.resendContactId,
            segment.resendSegmentId,
          );
        } catch {
          // Local consent already blocks this store's sends.
        }
      }
    }
  }
  return { email, consentStatus: updated.consentStatus };
}

export async function listMarketingContacts() {
  return db
    .select()
    .from(marketingContacts)
    .orderBy(asc(marketingContacts.email))
    .limit(500);
}

export async function createMarketingSegment(
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const name = text(input.name, "segment name", 80);
  const existing = await db
    .select()
    .from(marketingSegments)
    .where(eq(marketingSegments.name, name))
    .limit(1);
  if (existing.length) return existing[0];
  let resendSegmentId: string | null = null;
  if (resendConfigured()) {
    resendSegmentId = (await resend(deps).createSegment(name)).id;
  }
  const row = { id: newId(), name, resendSegmentId };
  await db.insert(marketingSegments).values(row);
  return row;
}

export async function createMarketingBroadcast(
  input: Record<string, unknown>,
  deps: OpsDeps = {},
) {
  const segmentId = text(input.segmentId, "segment id", 100);
  const subject = text(input.subject, "subject", 200);
  const html = text(input.html, "html", 50000);
  const segments = await db
    .select()
    .from(marketingSegments)
    .where(eq(marketingSegments.id, segmentId))
    .limit(1);
  if (!segments.length) throw new BusinessError("Segment not found", 404);
  const segment = segments[0];
  // Only contacts subscribed to THIS store count; local consent gates sends.
  const contacts = await db
    .select()
    .from(marketingContacts)
    .where(eq(marketingContacts.consentStatus, "SUBSCRIBED"));
  const row = {
    id: newId(),
    segmentId,
    subject,
    status: "DRAFT",
    resendBroadcastId: null as string | null,
    recipientCount: contacts.length,
    error: null as string | null,
  };
  await db.insert(marketingBroadcasts).values(row);
  if (!resendConfigured() || !segment.resendSegmentId) {
    const failed = {
      ...row,
      status: "FAILED",
      error: "Resend is not configured for this store",
      updatedAt: new Date(),
    };
    await db.update(marketingBroadcasts).set(failed).where(eq(marketingBroadcasts.id, row.id));
    throw new BusinessError("Resend is not configured for this store", 503);
  }
  // Sync subscribed contacts into the store-namespaced segment, then create
  // and send the broadcast. Unsubscribed contacts are never added.
  for (const contact of contacts) {
    if (contact.resendContactId) {
      await resend(deps).addContactToSegment(
        contact.resendContactId,
        segment.resendSegmentId,
      );
    }
  }
  const broadcast = await resend(deps).createBroadcast({
    segmentId: segment.resendSegmentId,
    subject,
    html,
  });
  await resend(deps).sendBroadcast(broadcast.id);
  const done = {
    ...row,
    status: "SENT",
    resendBroadcastId: broadcast.id,
    updatedAt: new Date(),
  };
  await db.update(marketingBroadcasts).set(done).where(eq(marketingBroadcasts.id, row.id));
  return done;
}

// ---- Abandoned carts ----

export async function recordAbandonedCart(input: Record<string, unknown>) {
  const email = validEmail(input.email);
  const token = randomBytes(24).toString("hex");
  const row = {
    id: newId(),
    email,
    itemsJson: JSON.stringify(Array.isArray(input.items) ? input.items : []).slice(0, 5000),
    totalMinor:
      input.totalMinor === undefined ? 0 : integer(input.totalMinor, "cart total"),
    currency: config.currency,
    status: "OPEN",
    recoveryTokenHash: digest(token),
  };
  await db.insert(abandonedCarts).values(row);
  return { id: row.id, recoveryToken: token };
}

export async function emailAbandonedCart(cartId: string, deps: OpsDeps = {}) {
  const rows = await db
    .select()
    .from(abandonedCarts)
    .where(eq(abandonedCarts.id, cartId))
    .limit(1);
  if (!rows.length) throw new BusinessError("Abandoned cart not found", 404);
  const cart = rows[0];
  if (cart.status !== "OPEN") throw new BusinessError("Cart is not open", 409);
  const consent = await db
    .select()
    .from(marketingContacts)
    .where(
      and(
        eq(marketingContacts.email, cart.email),
        eq(marketingContacts.consentStatus, "UNSUBSCRIBED"),
      ),
    )
    .limit(1);
  if (consent.length) {
    throw new BusinessError("Recipient unsubscribed from this store", 409);
  }
  const result = await queueTransactionalEmail(
    {
      kind: "abandoned-cart",
      to: cart.email,
      subject: "You left something in your cart",
      html: `<p>Your cart total was ${cart.totalMinor} ${cart.currency} minor units.</p>`,
      dedupeKey: `abandoned-cart:${cart.id}`,
    },
    deps,
  );
  if (result.status === "SENT") {
    await db
      .update(abandonedCarts)
      .set({ status: "EMAILED", updatedAt: new Date() })
      .where(eq(abandonedCarts.id, cart.id));
  }
  return result;
}

export async function markCartsRecovered(email: string) {
  await db
    .update(abandonedCarts)
    .set({ status: "RECOVERED", updatedAt: new Date() })
    .where(
      and(
        eq(abandonedCarts.email, email.toLowerCase()),
        eq(abandonedCarts.status, "OPEN"),
      ),
    );
}
