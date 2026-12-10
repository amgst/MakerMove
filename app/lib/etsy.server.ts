import prisma from "../db.server";
import { decrypt, encrypt, pkceChallenge, randomToken } from "./crypto.server";

/**
 * Etsy Open API v3: OAuth 2.0 (authorization code + PKCE), the listing reads the importer needs,
 * and the listing writes used to send Shopify products to Etsy.
 * Docs: https://developers.etsy.com/documentation/
 */

const AUTHORIZE_URL = "https://www.etsy.com/oauth/connect";
const TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";
const API = "https://api.etsy.com/v3/application";
/**
 * Read-only by default. More is asked for only when the merchant turns a feature on:
 * listings_w to send products to Etsy, transactions_r to see Etsy orders for stock and order sync.
 */
const READ_SCOPES = ["listings_r", "shops_r"];
export const ETSY_SCOPES = { write: "listings_w", orders: "transactions_r" } as const;
const hasScope = (scopes: string | null | undefined, scope: string) => (scopes ?? "").split(" ").includes(scope);
export const canWrite = (scopes: string | null | undefined) => hasScope(scopes, ETSY_SCOPES.write);
export const canReadOrders = (scopes: string | null | undefined) => hasScope(scopes, ETSY_SCOPES.orders);
const STATE_TTL_MS = 15 * 60 * 1000;

export class EtsyError extends Error {
  constructor(
    message: string,
    public status = 0,
    public reconnect = false,
  ) {
    super(message);
    this.name = "EtsyError";
  }
}

const clientId = () => {
  const id = process.env.ETSY_API_KEY;
  if (!id) throw new EtsyError("ETSY_API_KEY is not set.");
  return id;
};

/** Etsy expects "keystring:shared_secret" in x-api-key; older apps accepted the keystring alone. */
const apiKeyHeader = () => {
  const secret = process.env.ETSY_SHARED_SECRET;
  return secret ? `${clientId()}:${secret}` : clientId();
};

export const redirectUri = () => {
  if (process.env.ETSY_REDIRECT_URI) return process.env.ETSY_REDIRECT_URI;
  const base = (process.env.SHOPIFY_APP_URL || "").trim().replace(/\/+$/, "");
  return `${/^https?:\/\//.test(base) ? base : `https://${base}`}/etsy/callback`;
};

export const etsyConfigured = () => Boolean(process.env.ETSY_API_KEY && process.env.ENCRYPTION_KEY);

// ---------- OAuth ----------

/**
 * Start "Connect Etsy": store a PKCE verifier for this shop and return Etsy's consent URL.
 * Asks for the read scopes, everything the current connection already has (so reconnecting never
 * quietly takes away access the merchant granted), and `add`. After Etsy, the merchant returns to `returnTo`.
 */
export async function beginConnect(shop: string, add: string[] = [], returnTo?: string) {
  const state = randomToken(24);
  const codeVerifier = randomToken(48);
  const conn = await prisma.etsyConnection.findUnique({ where: { shop }, select: { scopes: true } });
  const known = new Set<string>(Object.values(ETSY_SCOPES));
  const current = (conn?.scopes ?? "").split(" ").filter((s) => known.has(s));
  const scopes = [...new Set([...READ_SCOPES, ...current, ...add])].join(" ");
  await prisma.etsyOAuthState.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - STATE_TTL_MS) } } });
  await prisma.etsyOAuthState.create({
    data: { state, shop, codeVerifier, scopes, returnTo: returnTo?.startsWith("/app") ? returnTo : null },
  });

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId());
  url.searchParams.set("redirect_uri", redirectUri());
  url.searchParams.set("scope", scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

type TokenResponse = { access_token: string; refresh_token: string; expires_in: number; token_type: string };

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(body),
  });
  const json = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; error_description?: string };
  if (!res.ok || !json.access_token || !json.refresh_token) {
    const reconnect = res.status === 400 || res.status === 401;
    throw new EtsyError(json.error_description || json.error || `Etsy sign-in failed (${res.status})`, res.status, reconnect);
  }
  return json as TokenResponse;
}

/** Finish "Connect Etsy": exchange the code, look up the Etsy shop and save the connection. */
export async function completeConnect(state: string, code: string) {
  const pending = await prisma.etsyOAuthState.findUnique({ where: { state } });
  if (!pending) throw new EtsyError("This Etsy sign-in link has expired. Start again from the app.");
  await prisma.etsyOAuthState.delete({ where: { state } });
  if (pending.createdAt.getTime() < Date.now() - STATE_TTL_MS)
    throw new EtsyError("This Etsy sign-in link has expired. Start again from the app.");

  const token = await tokenRequest({
    grant_type: "authorization_code",
    client_id: clientId(),
    redirect_uri: redirectUri(),
    code,
    code_verifier: pending.codeVerifier,
  });

  const me = await call<{ user_id: number; shop_id?: number }>(token.access_token, "/users/me");
  if (!me.shop_id) throw new EtsyError("This Etsy account doesn’t have a shop. Sign in with the account that owns your Etsy shop.");
  const shop = await call<EtsyShop>(token.access_token, `/shops/${me.shop_id}`);

  const data = {
    etsyUserId: String(me.user_id),
    etsyShopId: String(me.shop_id),
    etsyShopName: shop.shop_name,
    etsyShopUrl: shop.url ?? null,
    etsyCurrency: shop.currency_code ?? null,
    scopes: pending.scopes,
    accessToken: encrypt(token.access_token),
    refreshToken: encrypt(token.refresh_token),
    expiresAt: new Date(Date.now() + token.expires_in * 1000),
  };
  await prisma.etsyConnection.upsert({ where: { shop: pending.shop }, create: { shop: pending.shop, ...data }, update: data });
  return { shop: pending.shop, returnTo: pending.returnTo };
}

export async function disconnect(shop: string) {
  await prisma.etsyConnection.deleteMany({ where: { shop } });
}

// ---------- API calls ----------

type Query = Record<string, string | number | undefined>;

/** A request body: form fields (Etsy's listing endpoints), JSON (inventory) or multipart (images). */
type Body = { form: Record<string, string | number | boolean | undefined> } | { json: unknown } | { multipart: FormData };

type Request = { method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; query?: Query; body?: Body };

async function call<T>(accessToken: string, path: string, req: Request = {}): Promise<T> {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));

  const headers: Record<string, string> = {
    "x-api-key": apiKeyHeader(),
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  let body: BodyInit | undefined;
  const b = req.body;
  if (b && "form" in b) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(b.form)) if (v !== undefined && v !== "") params.set(k, String(v));
    body = params;
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (b && "json" in b) {
    body = JSON.stringify(b.json);
    headers["Content-Type"] = "application/json";
  } else if (b && "multipart" in b) {
    body = b.multipart; // fetch sets the multipart boundary itself
  }

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { method: req.method ?? "GET", headers, body });
    // Etsy allows ~10 requests a second; back off briefly when limited.
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (res.status === 204) return undefined as T;
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      const message =
        res.status === 403 && req.method && req.method !== "GET"
          ? "Etsy didn’t allow MakerMove to change this listing. Reconnect Etsy and allow MakerMove to create listings."
          : json.error || `Etsy request failed (${res.status})`;
      throw new EtsyError(message, res.status, res.status === 401);
    }
    return json;
  }
}

/** A client for one shop's connection; refreshes the access token when it is about to expire. */
export async function etsyFor(shop: string) {
  const conn = await prisma.etsyConnection.findUnique({ where: { shop } });
  if (!conn) return null;

  let accessToken = decrypt(conn.accessToken);
  let expiresAt = conn.expiresAt;

  const refresh = async () => {
    const token = await tokenRequest({
      grant_type: "refresh_token",
      client_id: clientId(),
      refresh_token: decrypt(conn.refreshToken),
    });
    accessToken = token.access_token;
    expiresAt = new Date(Date.now() + token.expires_in * 1000);
    await prisma.etsyConnection.update({
      where: { shop },
      data: { accessToken: encrypt(token.access_token), refreshToken: encrypt(token.refresh_token), expiresAt },
    });
  };

  const send = async <T,>(path: string, req: Request = {}): Promise<T> => {
    if (expiresAt.getTime() < Date.now() + 60_000) await refresh();
    try {
      return await call<T>(accessToken, path, req);
    } catch (e) {
      if (e instanceof EtsyError && e.status === 401) {
        await refresh();
        return call<T>(accessToken, path, req);
      }
      throw e;
    }
  };
  const get = <T,>(path: string, query?: Query) => send<T>(path, { query });
  const shopPath = `/shops/${conn.etsyShopId}`;

  return {
    connection: conn,
    canWrite: canWrite(conn.scopes),
    canReadOrders: canReadOrders(conn.scopes),

    listings: (state: ListingState, limit: number, offset: number) =>
      get<{ count: number; results: EtsyListing[] }>(`/shops/${conn.etsyShopId}/listings`, {
        state,
        limit,
        offset,
        includes: "Images",
        sort_on: "created",
        sort_order: "desc",
      }),

    listing: (id: string) => get<EtsyListing>(`/listings/${id}`, { includes: "Images" }),

    inventory: (id: string) => get<EtsyInventory>(`/listings/${id}/inventory`),

    videos: (id: string) => get<{ count: number; results: EtsyVideo[] }>(`/listings/${id}/videos`),

    /** The shop's buyer reviews, newest first. */
    reviews: (limit: number, offset: number) =>
      get<{ count: number; results: EtsyReview[] }>(`${shopPath}/reviews`, { limit, offset }),

    /** Orders created since `minCreated` (unix seconds), oldest first. Needs transactions_r. */
    receipts: (minCreated: number, limit: number, offset: number) =>
      get<{ count: number; results: EtsyReceipt[] }>(`${shopPath}/receipts`, {
        min_created: minCreated,
        limit,
        offset,
        sort_on: "created",
        sort_order: "asc",
      }),

    /** Paid, not cancelled orders changed since `minModified` (unix seconds), oldest change first. Needs transactions_r. */
    paidReceipts: (minModified: number, limit: number, offset: number) =>
      get<{ count: number; results: EtsyReceipt[] }>(`${shopPath}/receipts`, {
        min_last_modified: minModified,
        was_paid: "true",
        was_canceled: "false",
        limit,
        offset,
        sort_on: "updated",
        sort_order: "asc",
      }),

    /** One order. Needs transactions_r. */
    receipt: (id: string) => get<EtsyReceipt>(`${shopPath}/receipts/${id}`),

    taxonomy: () => get<{ results: TaxonomyNode[] }>(`/seller-taxonomy/nodes`),

    // Etsy-only details a new listing needs.
    shippingProfiles: () => get<{ results: EtsyShippingProfile[] }>(`${shopPath}/shipping-profiles`),
    returnPolicies: () => get<{ results: EtsyReturnPolicy[] }>(`${shopPath}/policies/return`),
    processingProfiles: () =>
      get<{ results: EtsyProcessingProfile[] }>(`${shopPath}/readiness-state-definitions`, { limit: 100 }),

    // Writes (need listings_w).
    createDraftListing: (form: ListingForm) =>
      send<EtsyListing>(`${shopPath}/listings`, { method: "POST", body: { form } }),
    updateListing: (id: string, form: ListingForm) =>
      send<EtsyListing>(`${shopPath}/listings/${id}`, { method: "PATCH", body: { form } }),
    updateInventory: (id: string, inventory: EtsyInventoryInput) =>
      send<EtsyInventory>(`/listings/${id}/inventory`, { method: "PUT", body: { json: inventory } }),
    uploadImage: (id: string, image: Blob, filename: string, rank: number, altText?: string) => {
      const form = new FormData();
      form.set("image", image, filename);
      form.set("rank", String(rank));
      if (altText) form.set("alt_text", altText.slice(0, 500));
      return send<EtsyImage>(`${shopPath}/listings/${id}/images`, { method: "POST", body: { multipart: form } });
    },
    uploadVideo: (id: string, video: Blob, name: string) => {
      const form = new FormData();
      form.set("video", video, name);
      form.set("name", name);
      return send<EtsyVideo>(`${shopPath}/listings/${id}/videos`, { method: "POST", body: { multipart: form } });
    },
  };
}

// ---------- Seller taxonomy (Etsy categories) ----------

export type EtsyCategory = { id: number; path: string };

/** A category in the tree: its name, full path, parent (null at the top) and children, in Etsy's order. */
type CategoryNode = EtsyCategory & { name: string; parentId: number | null; childIds: number[] };

type TaxonomyNode = { id: number; name: string; children?: TaxonomyNode[] };

type Taxonomy = { list: CategoryNode[]; byId: Map<number, CategoryNode>; rootIds: number[] };

let taxonomyCache: { at: number; taxonomy: Taxonomy } | null = null;

/** Etsy's category tree. It rarely changes, so it is kept for a day. */
async function taxonomy(etsy: EtsyClient): Promise<Taxonomy> {
  if (taxonomyCache && taxonomyCache.at > Date.now() - 24 * 60 * 60 * 1000) return taxonomyCache.taxonomy;
  const res = await etsy.taxonomy();
  const list: CategoryNode[] = [];
  const walk = (nodes: TaxonomyNode[], parent: CategoryNode | null) => {
    for (const n of nodes) {
      const node: CategoryNode = {
        id: n.id,
        name: n.name,
        path: parent ? `${parent.path} > ${n.name}` : n.name,
        parentId: parent?.id ?? null,
        childIds: (n.children ?? []).map((c) => c.id),
      };
      list.push(node);
      if (n.children?.length) walk(n.children, node);
    }
  };
  walk(res.results, null);
  const result = { list, byId: new Map(list.map((n) => [n.id, n])), rootIds: res.results.map((n) => n.id) };
  taxonomyCache = { at: Date.now(), taxonomy: result };
  return result;
}

/** Every Etsy category as "Parent > Child" paths, for search. */
export async function etsyCategories(etsy: EtsyClient): Promise<EtsyCategory[]> {
  return (await taxonomy(etsy)).list;
}

export type CategoryLevel = {
  options: { id: number; name: string; path: string; hasChildren: boolean }[];
  selected: number | null;
};

/**
 * The dropdowns for browsing to a category: one level per step from the top down to `id`,
 * plus its subcategories when it has any. With no id, just the top-level categories.
 */
export async function categoryLevels(etsy: EtsyClient, id: number | null): Promise<CategoryLevel[]> {
  const { byId, rootIds } = await taxonomy(etsy);
  const trail: CategoryNode[] = [];
  for (let n = id ? byId.get(id) : undefined; n; n = n.parentId ? byId.get(n.parentId) : undefined) trail.unshift(n);

  const options = (ids: number[]) =>
    ids.flatMap((i) => {
      const n = byId.get(i);
      return n ? [{ id: n.id, name: n.name, path: n.path, hasChildren: n.childIds.length > 0 }] : [];
    });
  const levels: CategoryLevel[] = [{ options: options(rootIds), selected: trail[0]?.id ?? null }];
  trail.forEach((n, i) => {
    if (n.childIds.length) levels.push({ options: options(n.childIds), selected: trail[i + 1]?.id ?? null });
  });
  return levels;
}

export function searchCategories(list: EtsyCategory[], q: string, limit = 30) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return list
    .filter((c) => words.every((w) => c.path.toLowerCase().includes(w)))
    .map((c) => {
      // Prefer matches in the last part of the path ("Earrings" before "Jewelry > ... > Earring hooks").
      const leaf = c.path.slice(c.path.lastIndexOf(">") + 1).toLowerCase();
      return { c, score: words.filter((w) => leaf.includes(w)).length * 10 - c.path.length / 100 };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.c);
}

export type EtsyClient = NonNullable<Awaited<ReturnType<typeof etsyFor>>>;

/**
 * One page of listings for a status filter. Etsy lists one status at a time, so "all" counts each
 * status, then reads the page across them in LISTING_STATES order (active first, expired last).
 */
export async function listingsPage(etsy: EtsyClient, filter: ListingFilter, limit: number, offset: number) {
  if (filter !== "all") return etsy.listings(filter, limit, offset);

  const counts = await Promise.all(LISTING_STATES.map((s) => etsy.listings(s, 1, 0).then((r) => r.count)));
  const results: EtsyListing[] = [];
  let skip = offset;
  for (const [i, state] of LISTING_STATES.entries()) {
    const need = limit - results.length;
    if (need <= 0) break;
    if (skip >= counts[i]) {
      skip -= counts[i];
      continue;
    }
    const page = await etsy.listings(state, Math.min(need, counts[i] - skip), skip);
    results.push(...page.results);
    skip = 0;
  }
  return { count: counts.reduce((a, b) => a + b, 0), results };
}

/** Every listing id for a status filter, for "Import all". */
export async function allListingIds(etsy: EtsyClient, filter: ListingFilter) {
  const ids: string[] = [];
  for (const state of filter === "all" ? LISTING_STATES : [filter]) {
    for (let offset = 0, seen = 0; ; offset += 100) {
      const page = await etsy.listings(state, 100, offset);
      ids.push(...page.results.map((l) => String(l.listing_id)));
      seen += page.results.length;
      if (page.results.length < 100 || seen >= page.count) break;
    }
  }
  return ids;
}

// ---------- Types (the fields this app uses) ----------

import { LISTING_FILTERS, LISTING_STATES, type ListingFilter, type ListingState } from "./etsy.shared";
export { LISTING_FILTERS, LISTING_STATES, type ListingFilter, type ListingState };

export type EtsyMoney = { amount: number; divisor: number; currency_code: string };

export type EtsyShop = { shop_id: number; shop_name: string; url?: string; currency_code?: string };

export type EtsyImage = { listing_image_id: number; rank: number; url_570xN: string; url_fullxfull: string; alt_text?: string | null };

export type EtsyListing = {
  listing_id: number;
  title: string;
  description: string;
  state: string;
  quantity: number;
  url: string;
  tags: string[];
  materials: string[];
  price: EtsyMoney;
  has_variations: boolean;
  skus?: string[];
  item_weight?: number | null;
  item_weight_unit?: string | null;
  who_made?: string;
  images?: EtsyImage[];
  created_timestamp?: number;
  original_creation_timestamp?: number;
};

export type EtsyVideo = {
  video_id: number;
  video_url: string;
  thumbnail_url?: string;
  video_state?: string; // active | inactive | deleted | flagged
};

export type EtsyReview = {
  listing_id: number;
  transaction_id?: number;
  rating: number;
  review: string | null;
  language?: string;
  image_url_fullxfull?: string | null;
  created_timestamp: number;
};

export type EtsyShippingProfile = { shipping_profile_id: number; title: string };

export type EtsyReturnPolicy = {
  return_policy_id: number;
  accepts_returns: boolean;
  accepts_exchanges: boolean;
  return_deadline: number | null;
};

/**
 * A processing profile ("readiness state definition"). Etsy's reference and its migration guide name the
 * processing-time fields differently (…_days vs …_time with a unit), so both are accepted.
 */
export type EtsyProcessingProfile = {
  readiness_state_id: number;
  readiness_state_definition_id?: number;
  readiness_state: "ready_to_ship" | "made_to_order";
  min_processing_days?: number;
  max_processing_days?: number;
  min_processing_time?: number;
  max_processing_time?: number;
  processing_time_unit?: string;
  processing_days_display_label?: string;
};

/** Form fields for createDraftListing / updateListing. Arrays (tags) are sent comma-separated. */
export type ListingForm = Record<string, string | number | boolean | undefined>;

export type EtsyInventoryInput = {
  products: {
    sku: string;
    property_values: { property_id: number; property_name: string; value_ids: number[]; values: string[] }[];
    /** readiness_state_id is the processing profile; shops that don't use them leave it out. */
    offerings: { price: number; quantity: number; is_enabled: boolean; readiness_state_id?: number }[];
  }[];
  price_on_property: number[];
  quantity_on_property: number[];
  sku_on_property: number[];
  readiness_state_on_property: number[];
};

export type EtsyInventory = {
  products: {
    product_id: number;
    sku: string;
    is_deleted?: boolean;
    property_values: { property_id: number; property_name: string; value_ids?: number[]; values: string[] }[];
    offerings: {
      offering_id: number;
      quantity: number;
      is_enabled: boolean;
      is_deleted?: boolean;
      price: EtsyMoney;
      readiness_state_id?: number | null;
    }[];
  }[];
  price_on_property?: number[];
  quantity_on_property?: number[];
  sku_on_property?: number[];
  readiness_state_on_property?: number[] | null;
};

/** One line of an Etsy order. */
export type EtsyTransaction = {
  transaction_id: number;
  listing_id: number | null;
  product_id?: number | null;
  title?: string | null;
  quantity: number;
  price?: EtsyMoney;
  sku?: string | null;
  is_digital?: boolean;
  variations?: { formatted_name?: string; formatted_value?: string }[];
  product_data?: { property_name?: string; values?: string[] }[];
};

/**
 * An Etsy order. Stock sync uses only the status and lines. Order sync also passes the shipping name and
 * address straight to the Shopify order; MakerMove never stores them. Buyer email and Etsy user IDs aren't read.
 */
export type EtsyReceipt = {
  receipt_id: number;
  status?: string;
  is_paid?: boolean;
  is_shipped?: boolean;
  name?: string | null;
  first_line?: string | null;
  second_line?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  country_iso?: string | null;
  message_from_buyer?: string | null;
  is_gift?: boolean;
  gift_message?: string | null;
  created_timestamp?: number;
  create_timestamp?: number;
  subtotal?: EtsyMoney;
  total_shipping_cost?: EtsyMoney;
  total_tax_cost?: EtsyMoney;
  total_vat_cost?: EtsyMoney;
  discount_amt?: EtsyMoney;
  gift_wrap_price?: EtsyMoney;
  grandtotal?: EtsyMoney;
  transactions?: EtsyTransaction[];
};

export const money = (m: EtsyMoney | undefined) => (m && m.divisor ? m.amount / m.divisor : 0);

/** Etsy returns HTML entities in titles and descriptions (e.g. &quot;, &#39;). */
export const decodeEntities = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
