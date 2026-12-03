import { BusinessError } from "./errors";

/**
 * Shared provider plumbing for Easyship / Resend / PayPal / Stripe.
 * Credentials come only from server env vars; when a provider is not
 * configured every call fails closed with a clear 503 instead of faking
 * success. Tests inject a mock fetch; production uses global fetch.
 */
export type FetchFn = typeof fetch;

export function requireEnv(name: string, provider: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new BusinessError(
      `${provider} is not configured: set ${name} in the server environment`,
      503,
    );
  }
  return value;
}

export function envOr(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

export async function providerJson(
  fetchFn: FetchFn,
  provider: string,
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchFn(url, init);
  } catch {
    throw new BusinessError(`${provider} request failed: network error`, 502);
  }
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!response.ok) {
    const detail =
      typeof data.message === "string"
        ? data.message
        : typeof (data.error as { message?: unknown } | undefined)?.message ===
            "string"
          ? String((data.error as { message: string }).message)
          : `HTTP ${response.status}`;
    throw new BusinessError(`${provider} request failed: ${detail}`, 502);
  }
  return data;
}
