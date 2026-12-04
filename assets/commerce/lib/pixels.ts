"use client";

/**
 * 广告像素与统计：Meta Pixel + Google Ads 转化 + GA4。
 * 卖家在店铺环境变量填 META_PIXEL_ID / GOOGLE_ADS_CONVERSION_ID /
 * GOOGLE_ADS_PURCHASE_LABEL / GA4_MEASUREMENT_ID 后，由 checkout/status 下发；
 * 未填不加载、不报错。同一套电商事件三处共用，金额为主单位（如美元），
 * Purchase 按订单号去重（localStorage 记录已上报订单）。
 */
export interface PixelConfig {
  metaPixelId?: string | null;
  googleAdsId?: string | null;
  googleAdsPurchaseLabel?: string | null;
  ga4MeasurementId?: string | null;
}

export interface PixelItem {
  id: string;
  name?: string;
  priceMinor: number;
  quantity: number;
}

declare global {
  interface Window {
    fbq?: (...args: unknown[]) => void;
    gtag?: (...args: unknown[]) => void;
    dataLayer?: unknown[];
  }
}

let cfg: PixelConfig = {};
let initialized = false;
const queue: Array<() => void> = [];

function loadScript(src: string) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  const s = document.createElement("script");
  s.async = true;
  s.src = src;
  document.head.appendChild(s);
}

export function initPixels(config: PixelConfig | undefined | null) {
  if (initialized || !config) return;
  cfg = config;
  const { metaPixelId, googleAdsId, ga4MeasurementId } = cfg;
  if (!metaPixelId && !googleAdsId && !ga4MeasurementId) return;
  initialized = true;
  if (metaPixelId && !window.fbq) {
    const fbq = ((...args: unknown[]) => {
      (fbq as { queue?: unknown[] }).queue = (fbq as { queue?: unknown[] }).queue || [];
      (fbq as { queue: unknown[] }).queue.push(args);
    }) as Window["fbq"];
    window.fbq = fbq;
    loadScript("https://connect.facebook.net/en_US/fbevents.js");
    window.fbq("init", metaPixelId);
  }
  const gtagId = ga4MeasurementId || googleAdsId;
  if (gtagId && !window.gtag) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = (...args: unknown[]) => {
      window.dataLayer!.push(args);
    };
    loadScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gtagId)}`);
    window.gtag("js", new Date());
    if (ga4MeasurementId) window.gtag("config", ga4MeasurementId);
    if (googleAdsId) window.gtag("config", googleAdsId);
  }
  for (const fn of queue.splice(0)) fn();
}

function ready(fn: () => void) {
  if (initialized) fn();
  else queue.push(fn);
}

function minorToMajor(minor: number, currency: string): number {
  try {
    const fraction =
      new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
    return minor / 10 ** fraction;
  } catch {
    return minor / 100;
  }
}

function gaItems(items: PixelItem[], currency: string) {
  return items.map((i) => ({
    item_id: i.id,
    item_name: i.name,
    price: minorToMajor(i.priceMinor, currency),
    quantity: i.quantity,
  }));
}

export function trackPageView() {
  ready(() => {
    window.fbq?.("track", "PageView");
    if (cfg.ga4MeasurementId) window.gtag?.("event", "page_view");
  });
}

export function trackViewContent(item: PixelItem, currency: string) {
  ready(() => {
    const value = minorToMajor(item.priceMinor, currency);
    window.fbq?.("track", "ViewContent", {
      content_ids: [item.id],
      content_type: "product",
      value,
      currency,
    });
    if (cfg.ga4MeasurementId)
      window.gtag?.("event", "view_item", { currency, value, items: gaItems([item], currency) });
  });
}

export function trackAddToCart(item: PixelItem, currency: string) {
  ready(() => {
    const value = minorToMajor(item.priceMinor * item.quantity, currency);
    window.fbq?.("track", "AddToCart", {
      content_ids: [item.id],
      content_type: "product",
      value,
      currency,
    });
    if (cfg.ga4MeasurementId)
      window.gtag?.("event", "add_to_cart", { currency, value, items: gaItems([item], currency) });
  });
}

export function trackInitiateCheckout(items: PixelItem[], totalMinor: number, currency: string) {
  ready(() => {
    const value = minorToMajor(totalMinor, currency);
    window.fbq?.("track", "InitiateCheckout", {
      content_ids: items.map((i) => i.id),
      content_type: "product",
      num_items: items.reduce((a, i) => a + i.quantity, 0),
      value,
      currency,
    });
    if (cfg.ga4MeasurementId)
      window.gtag?.("event", "begin_checkout", { currency, value, items: gaItems(items, currency) });
  });
}

export function trackPurchase(input: {
  orderId: string;
  totalMinor: number;
  currency: string;
  items: PixelItem[];
}) {
  ready(() => {
    const key = "wb-pixel-purchase";
    try {
      const sent = JSON.parse(localStorage.getItem(key) || "[]") as string[];
      if (sent.includes(input.orderId)) return;
      localStorage.setItem(key, JSON.stringify([...sent.slice(-49), input.orderId]));
    } catch {
      /* localStorage 不可用时仍上报，靠 eventID/transaction_id 去重 */
    }
    const value = minorToMajor(input.totalMinor, input.currency);
    window.fbq?.(
      "track",
      "Purchase",
      {
        content_ids: input.items.map((i) => i.id),
        content_type: "product",
        num_items: input.items.reduce((a, i) => a + i.quantity, 0),
        value,
        currency: input.currency,
      },
      { eventID: input.orderId },
    );
    if (cfg.ga4MeasurementId)
      window.gtag?.("event", "purchase", {
        transaction_id: input.orderId,
        currency: input.currency,
        value,
        items: gaItems(input.items, input.currency),
      });
    if (cfg.googleAdsId && cfg.googleAdsPurchaseLabel)
      window.gtag?.("event", "conversion", {
        send_to: `${cfg.googleAdsId}/${cfg.googleAdsPurchaseLabel}`,
        value,
        currency: input.currency,
        transaction_id: input.orderId,
      });
  });
}
