import prisma from "../db.server";
import { decrypt, encrypt, pkceChallenge, randomToken } from "./crypto.server";

/**
 * Etsy Open API v3: OAuth 2.0 (authorization code + PKCE) and the listing reads the importer needs.
 * Docs: https://developers.etsy.com/documentation/
 */

const AUTHORIZE_URL = "https://www.etsy.com/oauth/connect";
const TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";
const API = "https://api.etsy.com/v3/application";
const SCOPES = ["listings_r", "shops_r"];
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

/** Start "Connect Etsy": store a PKCE verifier for this shop and return Etsy's consent URL. */
export async function beginConnect(shop: string) {
  const state = randomToken(24);
  const codeVerifier = randomToken(48);
  await prisma.etsyOAuthState.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - STATE_TTL_MS) } } });
  await prisma.etsyOAuthState.create({ data: { state, shop, codeVerifier } });

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId());
  url.searchParams.set("redirect_uri", redirectUri());
  url.searchParams.set("scope", SCOPES.join(" "));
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
    accessToken: encrypt(token.access_token),
    refreshToken: encrypt(token.refresh_token),
    expiresAt: new Date(Date.now() + token.expires_in * 1000),
  };
  await prisma.etsyConnection.upsert({ where: { shop: pending.shop }, create: { shop: pending.shop, ...data }, update: data });
  return pending.shop;
}

export async function disconnect(shop: string) {
  await prisma.etsyConnection.deleteMany({ where: { shop } });
}

// ---------- API calls ----------

async function call<T>(accessToken: string, path: string, query?: Record<string, string | number | undefined>): Promise<T> {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { "x-api-key": apiKeyHeader(), Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    // Etsy allows ~10 requests a second; back off briefly when limited.
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new EtsyError(json.error || `Etsy request failed (${res.status})`, res.status, res.status === 401);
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

  const get = async <T,>(path: string, query?: Record<string, string | number | undefined>): Promise<T> => {
    if (expiresAt.getTime() < Date.now() + 60_000) await refresh();
    try {
      return await call<T>(accessToken, path, query);
    } catch (e) {
      if (e instanceof EtsyError && e.status === 401) {
        await refresh();
        return call<T>(accessToken, path, query);
      }
      throw e;
    }
  };

  return {
    connection: conn,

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
  };
}

export type EtsyClient = NonNullable<Awaited<ReturnType<typeof etsyFor>>>;

// ---------- Types (the fields this app uses) ----------

import { LISTING_STATES, type ListingState } from "./etsy.shared";
export { LISTING_STATES, type ListingState };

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
};

export type EtsyInventory = {
  products: {
    product_id: number;
    sku: string;
    is_deleted?: boolean;
    property_values: { property_id: number; property_name: string; values: string[] }[];
    offerings: { offering_id: number; quantity: number; is_enabled: boolean; is_deleted?: boolean; price: EtsyMoney }[];
  }[];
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
