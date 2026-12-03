import { envOr, providerJson, requireEnv, type FetchFn } from "./providers";

/**
 * Easyship REST client (API version 2024-09).
 * Docs: https://developers.easyship.com/docs/overview-flow-guide
 * Easyship handles shipping rates, labels, tracking, duties/taxes estimates
 * and return labels. It does NOT refund products; product refunds go through
 * PayPal/Stripe (see refund-providers.ts).
 */
export interface EasyshipAddress {
  line_1: string;
  line_2?: string;
  city: string;
  state?: string;
  postal_code: string;
  country_alpha2: string;
  contact_name?: string;
  contact_phone?: string;
  contact_email?: string;
}

export interface EasyshipParcel {
  total_actual_weight: number;
  box?: { length: number; width: number; height: number };
  items: Array<{
    description: string;
    category?: string;
    hs_code?: string;
    quantity: number;
    declared_currency: string;
    declared_customs_value: number;
    origin_country_alpha2?: string;
  }>;
}

export interface ShipmentPayload {
  origin_address: EasyshipAddress;
  destination_address: EasyshipAddress;
  parcels: EasyshipParcel[];
  incoterms?: "DDU" | "DDP";
  calculate_tax_and_duties?: boolean;
}

export interface EasyshipRate {
  courierServiceId: string;
  courierName: string;
  totalCharge: number | null;
  currency: string | null;
  estimatedImportTax: number | null;
  estimatedImportDuty: number | null;
  minDeliveryDays: number | null;
  maxDeliveryDays: number | null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeRates(data: Record<string, unknown>): EasyshipRate[] {
  const rates = Array.isArray(data.rates) ? data.rates : [];
  return rates.map((raw) => {
    const rate = (raw ?? {}) as Record<string, unknown>;
    const courier = (rate.courier_service ?? {}) as Record<string, unknown>;
    return {
      courierServiceId: String(courier.id ?? ""),
      courierName: String(courier.name ?? ""),
      totalCharge: num(rate.total_charge),
      currency: typeof rate.currency === "string" ? rate.currency : null,
      estimatedImportTax: num(rate.estimated_import_tax),
      estimatedImportDuty: num(rate.estimated_import_duty),
      minDeliveryDays: num(rate.min_delivery_time),
      maxDeliveryDays: num(rate.max_delivery_time),
    };
  });
}

export class EasyshipClient {
  constructor(private fetchFn: FetchFn = fetch) {}

  private base(): string {
    return envOr(
      "EASYSHIP_API_BASE_URL",
      "https://public-api.easyship.com/2024-09",
    ).replace(/\/$/, "");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${requireEnv("EASYSHIP_API_KEY", "Easyship")}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  async rates(payload: ShipmentPayload): Promise<EasyshipRate[]> {
    const data = await providerJson(this.fetchFn, "Easyship", `${this.base()}/rates`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        ...payload,
        calculate_tax_and_duties: payload.calculate_tax_and_duties ?? true,
      }),
    });
    return normalizeRates(data);
  }

  async createShipment(
    payload: ShipmentPayload,
    options: {
      courierServiceId?: string;
      buyLabel?: boolean;
      idempotencyKey: string;
    },
  ): Promise<Record<string, unknown>> {
    const data = await providerJson(
      this.fetchFn,
      "Easyship",
      `${this.base()}/shipments`,
      {
        method: "POST",
        headers: this.headers({ "Idempotency-Key": options.idempotencyKey }),
        body: JSON.stringify({
          ...payload,
          calculate_tax_and_duties: payload.calculate_tax_and_duties ?? true,
          courier_settings: options.courierServiceId
            ? { courier_service_id: options.courierServiceId, allow_fallback: false }
            : undefined,
          shipping_settings: {
            buy_label: options.buyLabel === true,
            buy_label_synchronous: options.buyLabel === true,
          },
        }),
      },
    );
    return (data.shipment ?? data) as Record<string, unknown>;
  }

  /** Return label = a new shipment with origin/destination swapped. */
  async createReturnShipment(
    payload: ShipmentPayload,
    options: { courierServiceId?: string; idempotencyKey: string },
  ): Promise<Record<string, unknown>> {
    return this.createShipment(
      {
        ...payload,
        origin_address: payload.destination_address,
        destination_address: payload.origin_address,
      },
      { ...options, buyLabel: true },
    );
  }

  async buyLabel(
    easyshipShipmentId: string,
    courierServiceId?: string,
  ): Promise<Record<string, unknown>> {
    const data = await providerJson(
      this.fetchFn,
      "Easyship",
      `${this.base()}/shipments/${encodeURIComponent(easyshipShipmentId)}/label`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(
          courierServiceId ? { courier_service_id: courierServiceId } : {},
        ),
      },
    );
    return (data.shipment ?? data) as Record<string, unknown>;
  }

  async trackings(easyshipShipmentId: string): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({
      easyship_shipment_id: easyshipShipmentId,
      include_checkpoints: "true",
    });
    return providerJson(
      this.fetchFn,
      "Easyship",
      `${this.base()}/shipments/trackings?${query}`,
      { method: "GET", headers: this.headers() },
    );
  }
}

export function easyshipConfigured(): boolean {
  return Boolean(process.env.EASYSHIP_API_KEY?.trim());
}
