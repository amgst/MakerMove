import prisma from "../db.server";
import { decodeEntities, LISTING_STATES, type EtsyClient, type EtsyListing } from "./etsy.server";
import type { Admin } from "./exporter.server";

/**
 * Smart Matcher: link Etsy listings to Shopify products that already exist (for stores that had both before
 * MakerMove), so stock sync and reviews work without importing or sending anything.
 */

const MAX_LISTINGS_PER_STATE = 1000;
const MAX_PRODUCTS = 5000;
const MAX_VARIANTS = 10000;
const SIMILAR = 0.6;

export type MatchHow = "sku" | "title" | "similar";

export type MatchSuggestion = {
  listingId: string;
  listingTitle: string;
  listingState: string;
  listingImage: string | null;
  productId: string;
  productTitle: string;
  productImage: string | null;
  how: MatchHow;
  score: number;
};

export type MatchProduct = { id: string; title: string; image: string | null; skus: string[] };
export type MatchListing = { id: string; title: string; state: string; image: string | null; skus: string[] };

const STOP_WORDS = new Set(["a", "an", "and", "the", "for", "of", "with", "in", "on", "to", "by", "or"]);

export const normTitle = (s: string) =>
  decodeEntities(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const words = (s: string) => new Set(normTitle(s).split(" ").filter((w) => w && !STOP_WORDS.has(w)));

/** How alike two titles are, 0–1: shared words over all words (Jaccard). */
export function similarity(a: string, b: string) {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}

const normSku = (s: string) => s.trim().toLowerCase();

/**
 * Pair listings with products, each used at most once:
 *  1. a SKU found on exactly one product,
 *  2. the same title (ignoring case, accents and punctuation), when it's unique on both sides,
 *  3. a similar title, best pairs first: offered unticked, for the merchant to check.
 */
export function suggestMatches(listings: MatchListing[], products: MatchProduct[]): MatchSuggestion[] {
  const usedListings = new Set<string>();
  const usedProducts = new Set<string>();
  const out: MatchSuggestion[] = [];
  const productById = new Map(products.map((p) => [p.id, p]));
  const add = (l: MatchListing, p: MatchProduct, how: MatchHow, score: number) => {
    usedListings.add(l.id);
    usedProducts.add(p.id);
    out.push({
      listingId: l.id,
      listingTitle: l.title,
      listingState: l.state,
      listingImage: l.image,
      productId: p.id,
      productTitle: p.title,
      productImage: p.image,
      how,
      score,
    });
  };

  // 1. SKU
  const bySku = new Map<string, Set<string>>();
  for (const p of products)
    for (const s of p.skus) {
      const k = normSku(s);
      if (k) bySku.set(k, (bySku.get(k) ?? new Set()).add(p.id));
    }
  for (const l of listings) {
    const candidates = new Set<string>();
    for (const s of l.skus) for (const id of bySku.get(normSku(s)) ?? []) candidates.add(id);
    const ids = [...candidates].filter((id) => !usedProducts.has(id));
    if (candidates.size === 1 && ids.length === 1) add(l, productById.get(ids[0])!, "sku", 1);
  }

  // 2. Same title
  const count = <T,>(items: T[], key: (t: T) => string) => {
    const m = new Map<string, T[]>();
    for (const t of items) {
      const k = key(t);
      if (k) m.set(k, [...(m.get(k) ?? []), t]);
    }
    return m;
  };
  const productsByTitle = count(products.filter((p) => !usedProducts.has(p.id)), (p) => normTitle(p.title));
  const listingsByTitle = count(listings.filter((l) => !usedListings.has(l.id)), (l) => normTitle(l.title));
  for (const [title, ls] of listingsByTitle) {
    const ps = productsByTitle.get(title);
    if (ls.length === 1 && ps?.length === 1) add(ls[0], ps[0], "title", 1);
  }

  // 3. Similar title
  const restListings = listings.filter((l) => !usedListings.has(l.id));
  const restProducts = products.filter((p) => !usedProducts.has(p.id));
  const pairs: { l: MatchListing; p: MatchProduct; score: number }[] = [];
  const productWords = restProducts.map((p) => ({ p, w: words(p.title) }));
  for (const l of restListings) {
    const lw = words(l.title);
    if (!lw.size) continue;
    for (const { p, w } of productWords) {
      if (!w.size) continue;
      let shared = 0;
      for (const x of lw) if (w.has(x)) shared++;
      const score = shared / (lw.size + w.size - shared);
      if (score >= SIMILAR) pairs.push({ l, p, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const free = (x: { l: MatchListing; p: MatchProduct }) => !usedListings.has(x.l.id) && !usedProducts.has(x.p.id);
  for (const pair of pairs) {
    if (!free(pair)) continue;
    // A tie (e.g. two listings with the same title for one product) isn't guessed.
    const tied = pairs.some(
      (q) => q !== pair && q.score === pair.score && (q.l === pair.l || q.p === pair.p) && free(q),
    );
    if (!tied) add(pair.l, pair.p, "similar", Math.round(pair.score * 100) / 100);
  }

  const order: Record<MatchHow, number> = { sku: 0, title: 1, similar: 2 };
  return out.sort((a, b) => order[a.how] - order[b.how] || b.score - a.score || a.listingTitle.localeCompare(b.listingTitle));
}

async function gql<T>(admin: Admin, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await admin.graphql(query, { variables });
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  return json.data;
}

/** Products and their SKUs. Two flat queries keep each request cheap, even for large catalogues. */
export async function loadMatchProducts(admin: Admin): Promise<MatchProduct[]> {
  const products = new Map<string, MatchProduct>();
  let after: string | null = null;
  do {
    const data: {
      products: {
        nodes: { id: string; title: string; featuredMedia: { preview: { image: { url: string } | null } | null } | null }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await gql(
      admin,
      `#graphql
      query MakerMoveMatchProducts($after: String) {
        products(first: 250, after: $after) {
          nodes { id title status featuredMedia { preview { image { url(transform: { maxWidth: 100 }) } } } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after },
    );
    for (const n of data.products.nodes)
      products.set(n.id, { id: n.id, title: n.title, image: n.featuredMedia?.preview?.image?.url ?? null, skus: [] });
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after && products.size < MAX_PRODUCTS);

  let variants = 0;
  after = null;
  do {
    const data: {
      productVariants: {
        nodes: { sku: string | null; product: { id: string } }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await gql(
      admin,
      `#graphql
      query MakerMoveMatchSkus($after: String) {
        productVariants(first: 250, after: $after, query: "sku:*") {
          nodes { sku product { id } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after },
    );
    for (const v of data.productVariants.nodes) if (v.sku?.trim()) products.get(v.product.id)?.skus.push(v.sku);
    variants += data.productVariants.nodes.length;
    after = data.productVariants.pageInfo.hasNextPage ? data.productVariants.pageInfo.endCursor : null;
  } while (after && variants < MAX_VARIANTS);

  return [...products.values()];
}

export async function loadMatchListings(etsy: EtsyClient): Promise<MatchListing[]> {
  const out: MatchListing[] = [];
  for (const state of LISTING_STATES) {
    for (let offset = 0; offset < MAX_LISTINGS_PER_STATE; offset += 100) {
      const page = await etsy.listings(state, 100, offset);
      out.push(...page.results.map((l: EtsyListing) => toMatchListing(l)));
      if (page.results.length < 100) break;
    }
  }
  return out;
}

const toMatchListing = (l: EtsyListing): MatchListing => ({
  id: String(l.listing_id),
  title: decodeEntities(l.title),
  state: l.state,
  image: [...(l.images ?? [])].sort((a, b) => a.rank - b.rank)[0]?.url_570xN ?? null,
  skus: (l.skus ?? []).filter(Boolean),
});

/** Suggestions for everything not linked yet. */
export async function findMatches(admin: Admin, etsy: EtsyClient, shop: string) {
  const [listings, products, links] = await Promise.all([
    loadMatchListings(etsy),
    loadMatchProducts(admin),
    prisma.importedListing.findMany({ where: { shop }, select: { etsyListingId: true, shopifyProductId: true } }),
  ]);
  const linkedListings = new Set(links.map((l) => l.etsyListingId));
  const linkedProducts = new Set(links.map((l) => l.shopifyProductId));
  const freeListings = listings.filter((l) => !linkedListings.has(l.id));
  const freeProducts = products.filter((p) => !linkedProducts.has(p.id));
  return {
    suggestions: suggestMatches(freeListings, freeProducts),
    unlinkedListings: freeListings.length,
    unlinkedProducts: freeProducts.length,
  };
}

/** Link the chosen pairs, skipping any listing or product that got linked meanwhile. */
export async function linkMatches(shop: string, pairs: { listingId: string; productId: string; title: string }[]) {
  let linked = 0;
  for (const p of pairs) {
    const taken = await prisma.importedListing.findFirst({
      where: { shop, OR: [{ etsyListingId: p.listingId }, { shopifyProductId: p.productId }] },
      select: { id: true },
    });
    if (taken) continue;
    await prisma.importedListing.create({
      data: { shop, etsyListingId: p.listingId, shopifyProductId: p.productId, title: p.title.slice(0, 255), origin: "matched" },
    });
    linked++;
  }
  return linked;
}
