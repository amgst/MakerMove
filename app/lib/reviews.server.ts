import prisma from "../db.server";
import { decodeEntities, type EtsyClient, type EtsyReview } from "./etsy.server";
import type { Admin } from "./exporter.server";

/**
 * Etsy reviews on Shopify: buyer reviews of linked Etsy listings are copied to their Shopify products as
 *  - makermove.etsy_reviews (json): shown by the "Etsy reviews" theme app block, and
 *  - reviews.rating / reviews.rating_count (Shopify's standard review fields): star ratings in themes and Google.
 */

export const REVIEWS_NAMESPACE = "makermove";
export const REVIEWS_KEY = "etsy_reviews";
export const REVIEWS_INTERVAL_MS = 6 * 60 * 60_000;
const MAX_REVIEWS_READ = 2000; // newest first; totals cover the newest 2,000 reviews of the shop
const SHOWN_PER_PRODUCT = 20;
const MAX_TEXT = 1000;
const METAFIELDS_PER_CALL = 25;

export type ProductReviews = {
  count: number;
  average: number;
  reviews: { rating: number; text: string; date: string; image: string | null; language: string | null }[];
};

/** Reviews grouped per Etsy listing id: totals over all of them, and the newest few written ones to show. */
export function groupReviews(reviews: EtsyReview[]) {
  const byListing = new Map<string, EtsyReview[]>();
  for (const r of reviews) {
    if (!r.listing_id || !(r.rating >= 1 && r.rating <= 5)) continue;
    const id = String(r.listing_id);
    byListing.set(id, [...(byListing.get(id) ?? []), r]);
  }
  const out = new Map<string, ProductReviews>();
  for (const [id, list] of byListing) {
    const sorted = [...list].sort((a, b) => b.created_timestamp - a.created_timestamp);
    const average = sorted.reduce((s, r) => s + r.rating, 0) / sorted.length;
    out.set(id, {
      count: sorted.length,
      average: Math.round(average * 10) / 10,
      reviews: sorted
        .filter((r) => r.review?.trim() || r.image_url_fullxfull)
        .slice(0, SHOWN_PER_PRODUCT)
        .map((r) => ({
          rating: r.rating,
          text: decodeEntities(r.review ?? "").trim().slice(0, MAX_TEXT),
          date: new Date(r.created_timestamp * 1000).toISOString().slice(0, 10),
          image: r.image_url_fullxfull ?? null,
          language: r.language ?? null,
        })),
    });
  }
  return out;
}

type MetafieldInput = { ownerId: string; namespace: string; key: string; type: string; value: string };

export function reviewMetafields(productId: string, r: ProductReviews, stars: boolean): MetafieldInput[] {
  const fields: MetafieldInput[] = [
    { ownerId: productId, namespace: REVIEWS_NAMESPACE, key: REVIEWS_KEY, type: "json", value: JSON.stringify(r) },
  ];
  if (stars)
    fields.push(
      {
        ownerId: productId,
        namespace: "reviews",
        key: "rating",
        type: "rating",
        value: JSON.stringify({ value: r.average.toFixed(1), scale_min: "1.0", scale_max: "5.0" }),
      },
      { ownerId: productId, namespace: "reviews", key: "rating_count", type: "number_integer", value: String(r.count) },
    );
  return fields;
}

async function setMetafields(admin: Admin, metafields: MetafieldInput[]) {
  const res = await admin.graphql(
    `#graphql
    mutation MakerMoveReviews($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id }
        userErrors { field message }
      }
    }`,
    { variables: { metafields } },
  );
  const json = (await res.json()) as {
    data?: { metafieldsSet: { userErrors: { message: string }[] } };
    errors?: unknown;
  };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  const errors = json.data.metafieldsSet.userErrors;
  if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
}

/**
 * Copy Etsy reviews to every linked Shopify product. Products whose reviews didn't change are written
 * again too: metafieldsSet is cheap, and it keeps the copy right if a merchant edits the fields by hand.
 */
export async function syncReviews(admin: Admin, etsy: EtsyClient, shop: string, stars: boolean) {
  const reviews: EtsyReview[] = [];
  for (let offset = 0; offset < MAX_REVIEWS_READ; offset += 100) {
    const page = await etsy.reviews(100, offset);
    reviews.push(...page.results);
    if (page.results.length < 100) break;
  }
  const grouped = groupReviews(reviews);
  const links = await prisma.importedListing.findMany({
    where: { shop, etsyListingId: { in: [...grouped.keys()] } },
    select: { etsyListingId: true, shopifyProductId: true },
  });

  // Two Etsy listings can't point at one product, but be safe: a product gets one listing's reviews.
  const perProduct = new Map<string, ProductReviews>();
  for (const l of links) {
    const r = grouped.get(l.etsyListingId);
    if (r && !perProduct.has(l.shopifyProductId)) perProduct.set(l.shopifyProductId, r);
  }

  const perCall = Math.floor(METAFIELDS_PER_CALL / (stars ? 3 : 1));
  const entries = [...perProduct];
  let products = 0;
  let saved = 0; // reviews on products that were saved
  const failed: string[] = [];
  for (let i = 0; i < entries.length; i += perCall) {
    const chunk = entries.slice(i, i + perCall);
    try {
      await setMetafields(admin, chunk.flatMap(([id, r]) => reviewMetafields(id, r, stars)));
      products += chunk.length;
      saved += chunk.reduce((s, [, r]) => s + r.count, 0);
    } catch {
      // metafieldsSet saves all or nothing: retry one by one so a deleted product doesn't block the rest.
      for (const [id, r] of chunk) {
        try {
          await setMetafields(admin, reviewMetafields(id, r, stars));
          products++;
          saved += r.count;
        } catch (e) {
          console.error(`Saving Etsy reviews on ${id} failed`, e);
          failed.push(id);
        }
      }
    }
  }
  await prisma.importSettings.update({ where: { shop }, data: { reviewsSyncedAt: new Date() } });
  return { products, reviews: saved, failed: failed.length };
}
