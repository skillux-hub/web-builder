import { eq } from "drizzle-orm";
import { db } from "./db";
import { systemSettings } from "./schema";
import config from "../site.config.json";

export const defaultSettings = {
  storeName: config.brand,
  contactEmail: "",
  maintenance: false,
  lowStockThreshold: 5,
  seoTitle: config.brand,
  seoDescription: "Discover our collection and find your next favorite.",
  siteUrl: "",
  allowIndexing: false,
  paypalEnabled: true,
  stripeEnabled: true,
};

export async function settings() {
  const rows = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, "site"))
    .limit(1);
  try {
    return { ...defaultSettings, ...JSON.parse(rows[0]?.value || "{}") };
  } catch {
    return defaultSettings;
  }
}
