import { envOr, providerJson, requireEnv, type FetchFn } from "./providers";

/**
 * Resend REST client.
 * Multi-store isolation: Resend contacts are global per team and its
 * `unsubscribed` flag is global, so this client NEVER sets the global flag.
 * Each store keeps consent in its own database (MarketingContact) and uses
 * store-namespaced segments (`store:<STORE_ID>:<name>`); unsubscribing from
 * one store only removes the contact from that store's segment.
 */
export function storeNamespace(): string {
  return envOr("STORE_ID", "store");
}

export function namespacedSegmentName(name: string): string {
  return `store:${storeNamespace()}:${name}`;
}

export class ResendClient {
  constructor(private fetchFn: FetchFn = fetch) {}

  private base(): string {
    return envOr("RESEND_API_BASE_URL", "https://api.resend.com").replace(/\/$/, "");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${requireEnv("RESEND_API_KEY", "Resend")}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  fromAddress(): string {
    return requireEnv("RESEND_FROM_EMAIL", "Resend");
  }

  async sendEmail(input: {
    to: string;
    subject: string;
    html: string;
    idempotencyKey: string;
  }): Promise<{ id: string }> {
    const data = await providerJson(this.fetchFn, "Resend", `${this.base()}/emails`, {
      method: "POST",
      headers: this.headers({ "Idempotency-Key": input.idempotencyKey }),
      body: JSON.stringify({
        from: this.fromAddress(),
        to: [input.to],
        subject: input.subject,
        html: input.html,
      }),
    });
    return { id: String(data.id ?? "") };
  }

  async createContact(email: string, name: string): Promise<{ id: string }> {
    const data = await providerJson(this.fetchFn, "Resend", `${this.base()}/contacts`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        email,
        first_name: name || undefined,
        // Deliberately no global `unsubscribed` flag: consent is per store.
        unsubscribed: false,
      }),
    });
    return { id: String(data.id ?? "") };
  }

  async createSegment(name: string): Promise<{ id: string }> {
    const data = await providerJson(this.fetchFn, "Resend", `${this.base()}/segments`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ name: namespacedSegmentName(name) }),
    });
    return { id: String(data.id ?? "") };
  }

  async addContactToSegment(contactId: string, segmentId: string): Promise<void> {
    await providerJson(
      this.fetchFn,
      "Resend",
      `${this.base()}/contacts/${encodeURIComponent(contactId)}/segments/${encodeURIComponent(segmentId)}`,
      { method: "POST", headers: this.headers(), body: "{}" },
    );
  }

  async removeContactFromSegment(contactId: string, segmentId: string): Promise<void> {
    await providerJson(
      this.fetchFn,
      "Resend",
      `${this.base()}/contacts/${encodeURIComponent(contactId)}/segments/${encodeURIComponent(segmentId)}`,
      { method: "DELETE", headers: this.headers() },
    );
  }

  async createBroadcast(input: {
    segmentId: string;
    subject: string;
    html: string;
  }): Promise<{ id: string }> {
    const data = await providerJson(this.fetchFn, "Resend", `${this.base()}/broadcasts`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        segment_id: input.segmentId,
        from: this.fromAddress(),
        subject: input.subject,
        html: input.html,
      }),
    });
    return { id: String(data.id ?? "") };
  }

  async sendBroadcast(broadcastId: string): Promise<void> {
    await providerJson(
      this.fetchFn,
      "Resend",
      `${this.base()}/broadcasts/${encodeURIComponent(broadcastId)}/send`,
      { method: "POST", headers: this.headers(), body: "{}" },
    );
  }
}

export function resendConfigured(): boolean {
  return Boolean(
    process.env.RESEND_API_KEY?.trim() && process.env.RESEND_FROM_EMAIL?.trim(),
  );
}
