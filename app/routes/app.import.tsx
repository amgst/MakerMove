import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { allListingIds, EtsyError, etsyFor, LISTING_FILTERS, type ListingFilter } from "../lib/etsy.server";
import { getSettings, importListing, shopContext, type ImportResult } from "../lib/importer.server";

/**
 * Resource route used by the listings page (App Bridge adds the session token to these fetches).
 * GET  ?state=all     → every listing id for that status filter, for "Import all". Listings MakerMove
 *                       created from Shopify products are left out, so a bulk import can't overwrite those products.
 * POST ids=1,2,3      → imports up to BATCH listings and returns one result per listing.
 */

const BATCH = 5;

// Copying images can take a while; allow longer than the default function limit.
export const config = { maxDuration: 300 };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const etsy = await etsyFor(session.shop);
  if (!etsy) return Response.json({ error: "Connect your Etsy shop first." }, { status: 400 });

  const param = new URL(request.url).searchParams.get("state") as ListingFilter;
  const filter = LISTING_FILTERS.includes(param) ? param : "all";
  try {
    const ids = await allListingIds(etsy, filter);
    // Listings sent from Shopify, or linked to a product by the Smart Matcher, already have their Shopify product.
    const fromShopify = await prisma.importedListing.findMany({
      where: { shop: session.shop, origin: { not: "etsy" }, etsyListingId: { in: ids } },
      select: { etsyListingId: true },
    });
    const skip = new Set(fromShopify.map((r) => r.etsyListingId));
    return Response.json({ ids: ids.filter((id) => !skip.has(id)), skipped: skip.size });
  } catch (e) {
    console.error(e);
    return Response.json({ error: e instanceof EtsyError ? e.message : "Couldn’t load your Etsy listings." }, { status: 502 });
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const etsy = await etsyFor(session.shop);
  if (!etsy) return Response.json({ error: "Connect your Etsy shop first." }, { status: 400 });

  const form = await request.formData();
  const ids = String(form.get("ids") || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .slice(0, BATCH);
  if (!ids.length) return Response.json({ error: "Choose listings to import." }, { status: 400 });

  const [settings, ctx] = await Promise.all([getSettings(session.shop), shopContext(admin)]);
  const results: ImportResult[] = [];
  // One at a time keeps well inside Etsy's and Shopify's rate limits.
  for (const id of ids) results.push(await importListing(admin, etsy, session.shop, id, settings, ctx));
  return Response.json({ results });
};
