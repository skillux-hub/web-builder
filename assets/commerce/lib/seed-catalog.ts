import { count } from "drizzle-orm";
import { batch, db } from "./db";
import { digest } from "./digest";
import { categories, products, variants } from "./schema";

/** Idempotent first-publish/local seed; never overwrites an existing catalogue. */
export async function seedCatalog() {
  const categoryName = "Demo / 演示商品";
  const categoryId = `category_${digest(categoryName).slice(0, 32)}`;
  const productId = "demo_product_shirt";
  const rows = await db.select({ value: count() }).from(products);
  const queries: unknown[] = [
    db
      .insert(categories)
      .values({ id: categoryId, name: categoryName })
      .onConflictDoNothing(),
  ];
  if ((rows[0]?.value ?? 0) === 0) {
    queries.push(
      db
        .insert(products)
        .values({
          id: productId,
          name: "Demo cotton shirt / 演示棉衬衫",
          description: "Sample product for local testing. Replace with your own catalogue.",
          image: "",
          active: true,
          categoryId,
        })
        .onConflictDoNothing(),
      db
        .insert(variants)
        .values([
          { id: "demo_variant_s_white", productId, sku: "DEMO-S-WHITE", size: "S", color: "White", price: 9900, stock: 8, active: true },
          { id: "demo_variant_m_white", productId, sku: "DEMO-M-WHITE", size: "M", color: "White", price: 9900, stock: 12, active: true },
          { id: "demo_variant_m_black", productId, sku: "DEMO-M-BLACK", size: "M", color: "Black", price: 10900, stock: 4, active: true },
        ])
        .onConflictDoNothing(),
    );
  }
  await batch(queries);
}
