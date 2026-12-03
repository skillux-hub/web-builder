import { eq, inArray } from "drizzle-orm";
import { batch, db } from "./db";
import { digest } from "./digest";
import { BusinessError } from "./errors";
import { newId } from "./id";
import { categories, products as productTable, variants } from "./schema";
import config from "../site.config.json";

/**
 * Product CSV import for generated commerce stores.
 *
 * Accepts three column layouts, detected from the header row:
 * - generic (the downloadable template): handle,title,description,category,
 *   sku,size,color,price,stock,image,status — rows sharing a handle (or,
 *   without a handle column, a title) are variants of one product;
 * - Shopify product export: Handle/Title/Body (HTML)/Variant SKU/… with
 *   blank-title continuation rows for extra variants and image-only rows;
 * - WooCommerce product export: Type simple|variable|variation with Parent
 *   references, Categories, Images, Regular/Sale price, Stock, Published.
 *
 * Prices in the file are decimal major units (19.90) and are stored as
 * integer minor units using the store currency exponent; a price_minor
 * column may supply minor units directly. Image URLs are stored as
 * references only (HTTPS or local path) and are never fetched.
 *
 * Import is an idempotent upsert: variants match by SKU, products match by
 * deterministic handle id first and otherwise by their variants' SKUs.
 * Variants/products absent from the file are left untouched (this is not a
 * destructive sync). Exact duplicate rows are skipped; a duplicate SKU with
 * conflicting data is a row error. Valid rows import even when other rows
 * fail; previewProductImport performs the same planning with no writes.
 */

export const IMPORT_LIMITS = {
  /** CSV text size cap (bytes, UTF-8). */
  maxBytes: 1_000_000,
  /** Data rows per file (header excluded). */
  maxRows: 2000,
  maxColumns: 64,
  maxCellChars: 10_000,
} as const;

export type ImportFormat = "generic" | "shopify" | "woocommerce";
export type ImportRowAction = "create" | "update" | "skip" | "error";

export interface ImportRowPreview {
  /** 1-based CSV row number; the header is row 1. */
  row: number;
  sku: string;
  title: string;
  handle: string;
  size: string;
  color: string;
  priceMinor: number | null;
  stock: number | null;
  category: string;
  action: ImportRowAction;
  messages: string[];
}

export interface ImportSummary {
  totalRows: number;
  productCount: number;
  variantCount: number;
  /** Variant-level counts. */
  created: number;
  updated: number;
  skipped: number;
  errorCount: number;
  productsCreated: number;
  productsUpdated: number;
}

export interface ImportResult {
  format: ImportFormat;
  dryRun: boolean;
  summary: ImportSummary;
  /** First 200 row previews; summary counts always cover the whole file. */
  rows: ImportRowPreview[];
  errors: ImportRowPreview[];
  truncated: boolean;
}

export function importTemplateCsv(): string {
  return [
    "handle,title,description,category,sku,size,color,price,stock,image,status",
    "example-shirt,Example cotton shirt,Soft cotton tee,Shirts,EXAMPLE-S-WHITE,S,White,19.90,25,https://example.com/images/shirt.jpg,active",
    "example-shirt,Example cotton shirt,,Shirts,EXAMPLE-M-WHITE,M,White,19.90,40,,active",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// CSV parsing (RFC 4180 style: quotes, escaped quotes, CRLF, BOM; delimiter
// auto-detected between comma, semicolon and tab from the header line).
// ---------------------------------------------------------------------------

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r\n|\n|\r/, 1)[0] ?? "";
  let best = ",";
  let bestCount = -1;
  for (const candidate of [",", ";", "\t"]) {
    let count = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function parseCsv(text: string): string[][] {
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const pushCell = () => {
    if (cell.length > IMPORT_LIMITS.maxCellChars) {
      throw new BusinessError(
        `CSV cell exceeds ${IMPORT_LIMITS.maxCellChars} characters`,
        413,
      );
    }
    row.push(cell);
    cell = "";
  };
  const pushRow = () => {
    pushCell();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === "") {
      quoted = true;
    } else if (ch === delimiter) {
      pushCell();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      pushRow();
    } else {
      cell += ch;
    }
  }
  if (quoted) throw new BusinessError("CSV has an unterminated quoted cell");
  if (cell !== "" || row.length) pushRow();
  return rows;
}

// ---------------------------------------------------------------------------
// Header mapping
// ---------------------------------------------------------------------------

const normalizeHeader = (value: string) =>
  value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Field -> accepted normalized headers, in priority order. */
const FIELD_HEADERS: Record<string, string[]> = {
  handle: ["handle", "slug", "producthandle"],
  title: ["title", "name", "productname", "producttitle", "商品名称", "名称"],
  description: ["bodyhtml", "description", "shortdescription", "body", "商品描述", "描述"],
  category: ["category", "categories", "productcategory", "分类"],
  sku: ["sku", "variantsku"],
  price: ["price", "variantprice", "regularprice", "价格"],
  salePrice: ["saleprice", "variantsaleprice"],
  priceMinor: ["priceminor", "priceminorunits", "pricecents"],
  stock: ["stock", "variantinventoryqty", "inventoryqty", "inventory", "quantity", "stockquantity", "库存"],
  inStock: ["instock"],
  image: ["imagesrc", "image", "imageurl", "images", "图片"],
  size: ["size", "尺码"],
  color: ["color", "colour", "颜色"],
  status: ["status", "状态"],
  published: ["published", "active", "上架"],
  visibility: ["visibilityincatalog", "visibility"],
  parent: ["parent"],
  wooId: ["id"],
};

interface RawRow {
  row: number;
  get: (field: string) => string;
  optionPairs: Array<{ name: string; value: string }>;
  attributePairs: Array<{ name: string; value: string }>;
  typeRaw: string;
}

function mapHeaders(headers: string[]): {
  format: ImportFormat;
  fieldIndex: Map<string, number>;
  optionNameIndex: number[];
  optionValueIndex: number[];
  attributeNameIndex: number[];
  attributeValueIndex: number[];
} {
  const normalized = headers.map(normalizeHeader);
  const has = (name: string) => normalized.includes(name);
  const format: ImportFormat =
    has("handle") && (has("variantsku") || has("option1name") || has("imagesrc") || has("bodyhtml"))
      ? "shopify"
      : has("regularprice") ||
          (has("type") && has("published") && (has("instock") || has("visibilityincatalog")))
        ? "woocommerce"
        : "generic";

  const fieldIndex = new Map<string, number>();
  for (const [field, aliases] of Object.entries(FIELD_HEADERS)) {
    for (const alias of aliases) {
      const index = normalized.indexOf(alias);
      if (index >= 0) {
        fieldIndex.set(field, index);
        break;
      }
    }
  }
  // Shopify "Type" is the product type (category-like); WooCommerce "Type"
  // is simple/variable/variation and must never become a category.
  if (format === "shopify" && !fieldIndex.has("category") && has("type")) {
    fieldIndex.set("category", normalized.indexOf("type"));
  }
  if (!fieldIndex.has("sku") && !fieldIndex.has("title")) {
    throw new BusinessError(
      "Unrecognized CSV headers: expected a sku and/or title column " +
        "(generic template, Shopify or WooCommerce product export)",
    );
  }
  const indexes = (names: string[]) =>
    names.map((name) => normalized.indexOf(name));
  return {
    format,
    fieldIndex,
    optionNameIndex: indexes(["option1name", "option2name", "option3name"]),
    optionValueIndex: indexes(["option1value", "option2value", "option3value"]),
    attributeNameIndex: indexes(["attribute1name", "attribute2name", "attribute3name"]),
    attributeValueIndex: indexes(["attribute1values", "attribute2values", "attribute3values"]),
  };
}

// ---------------------------------------------------------------------------
// Value parsing / validation helpers
// ---------------------------------------------------------------------------

const currencyExponent = () =>
  new Intl.NumberFormat(config.locale || "en", {
    style: "currency",
    currency: config.currency || "USD",
  }).resolvedOptions().maximumFractionDigits ?? 2;

/** Decimal major units ("19.90", "$1,299.00") -> integer minor units. */
function parsePriceMinor(raw: string): number | null {
  const cleaned = raw.trim().replace(/[$€£¥\s]/g, "").replace(/,(?=\d{3}(\D|$))/g, "");
  const match = /^(\d+)(?:\.(\d{1,4}))?$/.exec(cleaned);
  if (!match) return null;
  const exponent = currencyExponent();
  const whole = Number(match[1]) * 10 ** exponent;
  const fractionRaw = match[2] ?? "";
  let fraction = 0;
  if (fractionRaw) {
    const scaled = Number(fractionRaw) * 10 ** exponent;
    const divisor = 10 ** fractionRaw.length;
    fraction = Math.floor((scaled + divisor / 2) / divisor); // round half up
  }
  const minor = whole + fraction;
  return Number.isSafeInteger(minor) && minor <= 100_000_000 ? minor : null;
}

function parseStock(raw: string): number | null {
  const cleaned = raw.trim();
  if (!/^\d+(\.0+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isSafeInteger(value) && value <= 1_000_000 ? value : null;
}

function stripHtml(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** First usable image reference; images are stored, never fetched. */
function parseImage(raw: string): { image: string; invalid: boolean } {
  const candidates = raw
    .split(/[|,]/)
    .map((value) => value.trim())
    .filter(Boolean);
  for (const candidate of candidates) {
    if (
      candidate.length <= 2000 &&
      !/[\s\x00-\x1f]/.test(candidate) &&
      (/^https:\/\/[^\s/]+/.test(candidate) || /^\/(?!\/)/.test(candidate))
    ) {
      return { image: candidate, invalid: false };
    }
  }
  return { image: "", invalid: candidates.length > 0 };
}

function slugifyHandle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200);
}

/** First category of a WooCommerce "Clothing > T-Shirts, Sale" cell (leaf). */
function parseCategory(raw: string): string {
  const first = raw.split(",")[0]?.trim() ?? "";
  const leaf = first.split(">").map((part) => part.trim()).filter(Boolean).pop() ?? "";
  return leaf.slice(0, 100);
}

function parseActive(row: RawRow): boolean | null {
  const status = row.get("status").trim().toLowerCase();
  if (status) {
    if (["active", "published", "publish", "上架"].includes(status)) return true;
    if (["draft", "archived", "hidden", "private", "下架"].includes(status)) return false;
  }
  const published = row.get("published").trim().toLowerCase();
  if (published) {
    if (["1", "true", "yes", "y", "published", "active", "上架"].includes(published)) return true;
    if (["0", "-1", "false", "no", "n", "draft", "hidden", "下架"].includes(published)) return false;
  }
  const visibility = row.get("visibility").trim().toLowerCase();
  if (visibility === "hidden") return false;
  return null;
}

const SIZE_NAMES = ["size", "尺码", "尺寸"];
const COLOR_NAMES = ["color", "colour", "颜色", "色彩"];

function variantDimensions(
  row: RawRow,
  pairs: Array<{ name: string; value: string }>,
): { size: string; color: string } {
  let size = row.get("size").trim();
  let color = row.get("color").trim();
  const extras: string[] = [];
  for (const pair of pairs) {
    const value = pair.value.trim();
    if (!value || value.toLowerCase() === "default title") continue;
    const name = pair.name.trim().toLowerCase();
    if (!size && SIZE_NAMES.includes(name)) size = value;
    else if (!color && COLOR_NAMES.includes(name)) color = value;
    else extras.push(value);
  }
  if (extras.length) size = size ? `${size} / ${extras.join(" / ")}` : extras.join(" / ");
  return {
    size: (size || "Default").slice(0, 40),
    color: (color || "Default").slice(0, 60),
  };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

interface VariantPlan {
  preview: ImportRowPreview;
  sku: string;
  size: string;
  color: string;
  priceMinor: number;
  stock: number;
  active: boolean;
  existingId: string | null;
}

interface ProductPlan {
  key: string;
  handle: string;
  title: string;
  description: string;
  image: string;
  categoryName: string;
  active: boolean | null;
  firstRow: number;
  variants: VariantPlan[];
  existingId: string | null;
  existingCategoryId: string | null;
  existingActive: boolean;
  existingTitle: string;
  existingDescription: string;
  existingImage: string;
}

interface Plan {
  format: ImportFormat;
  groups: ProductPlan[];
  previews: ImportRowPreview[];
  totalRows: number;
}

function newPreview(row: number): ImportRowPreview {
  return {
    row,
    sku: "",
    title: "",
    handle: "",
    size: "",
    color: "",
    priceMinor: null,
    stock: null,
    category: "",
    action: "skip",
    messages: [],
  };
}

async function planImport(csv: unknown): Promise<Plan> {
  if (typeof csv !== "string" || !csv.trim()) {
    throw new BusinessError("CSV content is required");
  }
  if (Buffer.byteLength(csv, "utf8") > IMPORT_LIMITS.maxBytes) {
    throw new BusinessError(
      `CSV exceeds ${IMPORT_LIMITS.maxBytes} bytes; split the file and import in parts`,
      413,
    );
  }
  const table = parseCsv(csv.replace(/^\uFEFF/, ""));
  const [headers, ...dataRows] = table;
  if (!headers?.length) throw new BusinessError("CSV header row is required");
  if (headers.length > IMPORT_LIMITS.maxColumns) {
    throw new BusinessError(`CSV has more than ${IMPORT_LIMITS.maxColumns} columns`, 413);
  }
  const nonEmpty = dataRows
    .map((cells, index) => ({ cells, row: index + 2 }))
    .filter(({ cells }) => cells.some((cell) => cell.trim() !== ""));
  if (!nonEmpty.length) throw new BusinessError("CSV has no data rows");
  if (nonEmpty.length > IMPORT_LIMITS.maxRows) {
    throw new BusinessError(
      `CSV has more than ${IMPORT_LIMITS.maxRows} data rows; split the file and import in parts`,
      413,
    );
  }

  const mapping = mapHeaders(headers);
  const rawRows: RawRow[] = nonEmpty.map(({ cells, row }) => {
    const cell = (index: number) => (index >= 0 ? (cells[index] ?? "") : "");
    const pairs = (nameIndex: number[], valueIndex: number[]) =>
      nameIndex.map((index, i) => ({
        name: cell(index),
        value: cell(valueIndex[i]),
      }));
    return {
      row,
      get: (field) => cell(mapping.fieldIndex.get(field) ?? -1),
      optionPairs: pairs(mapping.optionNameIndex, mapping.optionValueIndex),
      attributePairs: pairs(mapping.attributeNameIndex, mapping.attributeValueIndex),
      typeRaw:
        mapping.format === "woocommerce"
          ? (cells[headers.findIndex((h) => normalizeHeader(h) === "type")] ?? "")
              .trim()
              .toLowerCase()
          : "",
    };
  });

  const previews: ImportRowPreview[] = [];
  const groups = new Map<string, ProductPlan>();
  const groupFor = (key: string, handle: string, firstRow: number): ProductPlan => {
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        handle,
        title: "",
        description: "",
        image: "",
        categoryName: "",
        active: null,
        firstRow,
        variants: [],
        existingId: null,
        existingCategoryId: null,
        existingActive: true,
        existingTitle: "",
        existingDescription: "",
        existingImage: "",
      };
      groups.set(key, group);
    }
    return group;
  };

  /** Merge product-level fields; first non-empty value wins. */
  const mergeProductFields = (group: ProductPlan, row: RawRow, preview: ImportRowPreview) => {
    const title = row.get("title").trim().slice(0, 200);
    if (title && !group.title) group.title = title;
    else if (title && title !== group.title) {
      preview.messages.push("conflicting product title ignored (first title wins)");
    }
    const description = stripHtml(row.get("description")).slice(0, 5000);
    if (description && !group.description) group.description = description;
    const category = parseCategory(row.get("category"));
    if (category && !group.categoryName) group.categoryName = category;
    const { image, invalid } = parseImage(row.get("image"));
    if (image && !group.image) group.image = image;
    if (invalid && !image) {
      preview.messages.push("image URL ignored: only HTTPS or local /path references are stored");
    }
    const active = parseActive(row);
    if (active !== null && group.active === null) group.active = active;
  };

  const seenSku = new Map<string, string>(); // sku -> fingerprint
  const addVariant = (
    group: ProductPlan,
    row: RawRow,
    preview: ImportRowPreview,
    pairs: Array<{ name: string; value: string }>,
    variantActive: boolean,
  ) => {
    const sku = row.get("sku").trim();
    preview.sku = sku;
    preview.title = group.title;
    preview.handle = group.handle;
    preview.category = group.categoryName;
    const errors: string[] = [];
    if (!sku) errors.push("missing SKU");
    else if (sku.length > 100 || /[\x00-\x1f]/.test(sku)) errors.push("invalid SKU");

    let priceMinor: number | null = null;
    const minorRaw = row.get("priceMinor").trim();
    const saleRaw = row.get("salePrice").trim();
    const priceRaw = saleRaw || row.get("price").trim();
    if (minorRaw) {
      priceMinor = /^\d+$/.test(minorRaw) && Number(minorRaw) <= 100_000_000
        ? Number(minorRaw)
        : null;
      if (priceMinor === null) errors.push("invalid price_minor");
    } else if (priceRaw) {
      priceMinor = parsePriceMinor(priceRaw);
      if (priceMinor === null) errors.push(`invalid price "${priceRaw.slice(0, 40)}"`);
    } else {
      errors.push("missing price");
    }

    let stock: number | null = null;
    const stockRaw = row.get("stock").trim();
    if (stockRaw) {
      stock = parseStock(stockRaw);
      if (stock === null) errors.push(`invalid stock "${stockRaw.slice(0, 40)}"`);
    } else {
      stock = 0;
      preview.messages.push("stock not provided; imported as 0");
    }

    const { size, color } = variantDimensions(row, pairs);
    preview.size = size;
    preview.color = color;
    preview.priceMinor = priceMinor;
    preview.stock = stock;

    if (errors.length) {
      preview.action = "error";
      preview.messages.push(...errors);
      return;
    }
    const fingerprint = JSON.stringify([
      group.key, size, color, priceMinor, stock, variantActive,
    ]);
    const prior = seenSku.get(sku);
    if (prior !== undefined) {
      if (prior === fingerprint) {
        preview.action = "skip";
        preview.messages.push("exact duplicate row skipped");
      } else {
        preview.action = "error";
        preview.messages.push(`duplicate SKU "${sku}" with conflicting data`);
      }
      return;
    }
    if (
      group.variants.some((v) => v.size === size && v.color === color)
    ) {
      preview.action = "error";
      preview.messages.push(`duplicate size/color "${size}/${color}" for this product`);
      return;
    }
    seenSku.set(sku, fingerprint);
    preview.action = "create"; // refined after DB lookup
    group.variants.push({
      preview,
      sku,
      size,
      color,
      priceMinor: priceMinor as number,
      stock: stock as number,
      active: variantActive,
      existingId: null,
    });
  };

  if (mapping.format === "shopify") {
    // Option names appear on the first row of each handle; remember them so
    // blank-name continuation rows still map values to size/color.
    const optionNames = new Map<string, string[]>();
    for (const row of rawRows) {
      const preview = newPreview(row.row);
      previews.push(preview);
      const handle = slugifyHandle(row.get("handle"));
      preview.handle = handle;
      if (!handle) {
        preview.action = "error";
        preview.messages.push("missing Handle");
        continue;
      }
      const group = groupFor(`handle:${handle}`, handle, row.row);
      const names = row.optionPairs.map((pair) => pair.name.trim());
      if (names.some(Boolean)) optionNames.set(handle, names);
      const knownNames = optionNames.get(handle) ?? names;
      const pairs = row.optionPairs.map((pair, i) => ({
        name: pair.name.trim() || knownNames[i] || "",
        value: pair.value,
      }));
      mergeProductFields(group, row, preview);
      preview.title = group.title;
      preview.category = group.categoryName;
      const hasVariantData =
        row.get("sku").trim() !== "" ||
        row.get("price").trim() !== "" ||
        pairs.some((pair) => pair.value.trim() !== "" && pair.value.trim().toLowerCase() !== "default title");
      if (!hasVariantData) {
        preview.action = "skip";
        preview.messages.push(
          row.get("image").trim()
            ? "image-only row (first image is used as the product image)"
            : "product row without variant data",
        );
        continue;
      }
      addVariant(group, row, preview, pairs, true);
    }
  } else if (mapping.format === "woocommerce") {
    const parents = new Map<string, ProductPlan>(); // sku or id:NN -> group
    for (const row of rawRows) {
      const preview = newPreview(row.row);
      previews.push(preview);
      const type = row.typeRaw || "simple";
      if (type === "grouped" || type === "external") {
        preview.action = "skip";
        preview.sku = row.get("sku").trim();
        preview.title = row.get("title").trim();
        preview.messages.push(`WooCommerce "${type}" products are not imported`);
        continue;
      }
      if (type === "variable") {
        const handle = slugifyHandle(row.get("handle"));
        const group = groupFor(`woo-parent:${row.row}`, handle, row.row);
        mergeProductFields(group, row, preview);
        preview.title = group.title;
        preview.category = group.categoryName;
        preview.sku = row.get("sku").trim();
        preview.action = "skip";
        preview.messages.push("variable product parent; variants come from variation rows");
        if (preview.sku) parents.set(preview.sku, group);
        const wooId = row.get("wooId").trim();
        if (wooId) parents.set(`id:${wooId}`, group);
        continue;
      }
      if (type === "variation") {
        const parentRef = row.get("parent").trim();
        const group = parents.get(parentRef);
        if (!group) {
          preview.action = "error";
          preview.sku = row.get("sku").trim();
          preview.messages.push(
            `parent product "${parentRef.slice(0, 60)}" not found in file; include the variable parent row`,
          );
          continue;
        }
        // Variation rows may carry their own image; product fields stay the parent's.
        const { image, invalid } = parseImage(row.get("image"));
        if (image && !group.image) group.image = image;
        if (invalid && !image) {
          preview.messages.push("image URL ignored: only HTTPS or local /path references are stored");
        }
        const published = parseActive(row);
        addVariant(group, row, preview, row.attributePairs, published !== false);
        continue;
      }
      // simple (and unknown types treated as simple)
      const handle = slugifyHandle(row.get("handle"));
      const group = groupFor(`woo-row:${row.row}`, handle, row.row);
      mergeProductFields(group, row, preview);
      addVariant(group, row, preview, row.attributePairs, true);
    }
  } else {
    for (const row of rawRows) {
      const preview = newPreview(row.row);
      previews.push(preview);
      const handle = slugifyHandle(row.get("handle"));
      const title = row.get("title").trim();
      const key = handle
        ? `handle:${handle}`
        : `title:${title.toLowerCase()}`;
      const group = groupFor(key, handle, row.row);
      mergeProductFields(group, row, preview);
      addVariant(group, row, preview, [], true);
    }
  }

  // Groups with no importable variant: surface an error on the first row
  // unless that row already explains itself (e.g. unsupported type).
  const liveGroups: ProductPlan[] = [];
  for (const group of groups.values()) {
    if (group.variants.length) {
      liveGroups.push(group);
      continue;
    }
    const first = previews.find((p) => p.row === group.firstRow);
    if (
      first &&
      first.action === "skip" &&
      !first.messages.some((m) => m.includes("not imported"))
    ) {
      first.action = "error";
      first.messages.push("product has no importable variant rows");
    }
  }

  await resolveAgainstDatabase(liveGroups);
  return { format: mapping.format, groups: liveGroups, previews, totalRows: nonEmpty.length };
}

async function selectChunked<T>(
  values: string[],
  query: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const results: T[] = [];
  // Stay well under D1/SQLite bound-parameter limits.
  for (let i = 0; i < values.length; i += 90) {
    results.push(...(await query(values.slice(i, i + 90))));
  }
  return results;
}

async function resolveAgainstDatabase(groups: ProductPlan[]): Promise<void> {
  if (!groups.length) return;
  const skus = groups.flatMap((g) => g.variants.map((v) => v.sku));
  const existingVariants = await selectChunked(skus, (chunk) =>
    db.select().from(variants).where(inArray(variants.sku, chunk)),
  );
  const variantBySku = new Map(existingVariants.map((v) => [v.sku, v]));

  const handleProductId = (handle: string) =>
    `product_import_${digest(handle).slice(0, 32)}`;
  const candidateProductIds = new Set<string>();
  for (const group of groups) {
    if (group.handle) candidateProductIds.add(handleProductId(group.handle));
    for (const variant of group.variants) {
      const existing = variantBySku.get(variant.sku);
      if (existing) candidateProductIds.add(existing.productId);
    }
  }
  const existingProducts = await selectChunked([...candidateProductIds], (chunk) =>
    db.select().from(productTable).where(inArray(productTable.id, chunk)),
  );
  const productById = new Map(existingProducts.map((p) => [p.id, p]));

  const categoryNames = [
    ...new Set(groups.map((g) => g.categoryName).filter(Boolean)),
  ];
  const existingCategories = await selectChunked(categoryNames, (chunk) =>
    db.select().from(categories).where(inArray(categories.name, chunk)),
  );
  const categoryByName = new Map(existingCategories.map((c) => [c.name, c]));

  // Variants already on resolved products, for size/color collision checks.
  const resolvedProductIds = new Set<string>();
  for (const group of groups) {
    const byHandle = group.handle ? productById.get(handleProductId(group.handle)) : undefined;
    const bySku = group.variants
      .map((v) => variantBySku.get(v.sku)?.productId)
      .find(Boolean);
    const resolved = byHandle?.id ?? bySku ?? null;
    if (resolved) resolvedProductIds.add(resolved);
  }
  const productVariants = await selectChunked([...resolvedProductIds], (chunk) =>
    db.select().from(variants).where(inArray(variants.productId, chunk)),
  );
  const variantsByProduct = new Map<string, typeof productVariants>();
  for (const variant of productVariants) {
    const list = variantsByProduct.get(variant.productId) ?? [];
    list.push(variant);
    variantsByProduct.set(variant.productId, list);
  }

  for (const group of groups) {
    const byHandle = group.handle ? productById.get(handleProductId(group.handle)) : undefined;
    const skuProductIds = [
      ...new Set(
        group.variants
          .map((v) => variantBySku.get(v.sku)?.productId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const existing = byHandle ?? (skuProductIds.length ? productById.get(skuProductIds[0]) : undefined);
    if (existing) {
      group.existingId = existing.id;
      group.existingCategoryId = existing.categoryId;
      group.existingActive = existing.active;
      group.existingTitle = existing.name;
      group.existingDescription = existing.description;
      group.existingImage = existing.image;
      if (!group.title) group.title = existing.name;
    }
    if (group.categoryName) {
      group.existingCategoryId =
        categoryByName.get(group.categoryName)?.id ?? group.existingCategoryId;
    }

    const kept: VariantPlan[] = [];
    for (const variant of group.variants) {
      const existingVariant = variantBySku.get(variant.sku);
      if (existingVariant && existing && existingVariant.productId !== existing.id) {
        variant.preview.action = "error";
        variant.preview.messages.push(
          `SKU "${variant.sku}" already belongs to a different product`,
        );
        continue;
      }
      if (existing) {
        const collision = (variantsByProduct.get(existing.id) ?? []).find(
          (v) =>
            v.sku !== variant.sku &&
            v.size === variant.size &&
            v.color === variant.color,
        );
        if (collision) {
          variant.preview.action = "error";
          variant.preview.messages.push(
            `size/color "${variant.size}/${variant.color}" already exists on this product as SKU "${collision.sku}"`,
          );
          continue;
        }
      }
      variant.existingId = existingVariant?.id ?? null;
      variant.preview.action = existingVariant ? "update" : "create";
      variant.preview.title = group.title;
      variant.preview.category = group.categoryName || variant.preview.category;
      kept.push(variant);
    }
    group.variants = kept;
    if (!group.title && group.variants.length) {
      for (const variant of group.variants) {
        variant.preview.action = "error";
        variant.preview.messages.push("missing product title");
      }
      group.variants = [];
    }
  }
}

function summarize(plan: Plan): ImportSummary {
  const previews = plan.previews;
  const count = (action: ImportRowAction) =>
    previews.filter((p) => p.action === action).length;
  const liveGroups = plan.groups.filter((g) => g.variants.length);
  return {
    totalRows: plan.totalRows,
    productCount: liveGroups.length,
    variantCount: liveGroups.reduce((sum, g) => sum + g.variants.length, 0),
    created: count("create"),
    updated: count("update"),
    skipped: count("skip"),
    errorCount: count("error"),
    productsCreated: liveGroups.filter((g) => !g.existingId).length,
    productsUpdated: liveGroups.filter((g) => g.existingId).length,
  };
}

function toResult(plan: Plan, dryRun: boolean): ImportResult {
  const errors = plan.previews.filter((p) => p.action === "error");
  return {
    format: plan.format,
    dryRun,
    summary: summarize(plan),
    rows: plan.previews.slice(0, 200),
    errors: errors.slice(0, 200),
    truncated: plan.previews.length > 200 || errors.length > 200,
  };
}

/** Dry-run: full validation and create/update planning, zero writes. */
export async function previewProductImport(csv: unknown): Promise<ImportResult> {
  return toResult(await planImport(csv), true);
}

/**
 * Apply the import. Each product group is written in one atomic batch;
 * a group that fails at the database layer is reported as row errors and
 * does not block other products.
 */
export async function importProducts(csv: unknown): Promise<ImportResult> {
  const plan = await planImport(csv);
  for (const group of plan.groups) {
    if (!group.variants.length) continue;
    const categoryName = group.categoryName || "Uncategorized";
    const categoryId =
      group.existingCategoryId ??
      `category_${digest(categoryName).slice(0, 32)}`;
    const productId =
      group.existingId ??
      (group.handle
        ? `product_import_${digest(group.handle).slice(0, 32)}`
        : newId());
    const productData = {
      name: group.title || group.existingTitle,
      description: group.description || group.existingDescription,
      image: group.image || group.existingImage,
      active: group.active ?? (group.existingId ? group.existingActive : true),
      categoryId: group.categoryName ? categoryId : (group.existingCategoryId ?? categoryId),
    };
    const queries: unknown[] = [
      db
        .insert(categories)
        .values({ id: categoryId, name: categoryName })
        .onConflictDoNothing(),
      group.existingId
        ? db.update(productTable).set(productData).where(eq(productTable.id, productId))
        : db.insert(productTable).values({ id: productId, ...productData }),
    ];
    for (const variant of group.variants) {
      const data = {
        sku: variant.sku,
        size: variant.size,
        color: variant.color,
        price: variant.priceMinor,
        stock: variant.stock,
        active: variant.active,
      };
      queries.push(
        variant.existingId
          ? db.update(variants).set(data).where(eq(variants.id, variant.existingId))
          : db.insert(variants).values({ id: newId(), productId, ...data }),
      );
    }
    try {
      await batch(queries);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "database write failed";
      for (const variant of group.variants) {
        variant.preview.action = "error";
        variant.preview.messages.push(`import failed: ${message.slice(0, 200)}`);
      }
      group.variants = [];
    }
  }
  return toResult(plan, false);
}
