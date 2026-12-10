import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { etsyFor } from "../lib/etsy.server";
import { exportProduct, getExportSettings, missingText, type ExportResult } from "../lib/exporter.server";

/**
 * Resource route used by the "Send to Etsy" page (App Bridge adds the session token to these fetches).
 * GET  ?q=…                        → every matching Shopify product id that can be sent, for "Send all".
 * POST ids=gid,gid&taxonomyId=123 → sends up to BATCH products and returns one result per product.
 */

const BATCH = 2;
const MAX_ALL = 2000;

// Uploading photos to Etsy one by one can take a while.
export const config = { maxDuration: 300 };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const q = new URL(request.url).searchParams.get("q") || "";

  const ids: string[] = [];
  let after: string | null = null;
  do {
    const res = await admin.graphql(
      `#graphql
      query MakerMoveProductIds($after: String, $query: String) {
        products(first: 250, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
          nodes { id }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { variables: { after, query: q || null } },
    );
    const json = (await res.json()) as {
      data?: { products: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
    };
    if (!json.data) return Response.json({ error: "Couldn’t load your Shopify products." }, { status: 502 });
    ids.push(...json.data.products.nodes.map((n) => n.id));
    after = json.data.products.pageInfo.hasNextPage ? json.data.products.pageInfo.endCursor : null;
  } while (after && ids.length < MAX_ALL);

  // Products imported from Etsy, or linked to a listing by the Smart Matcher, are already there.
  const fromEtsy = await prisma.importedListing.findMany({
    where: { shop: session.shop, origin: { not: "shopify" }, shopifyProductId: { in: ids } },
    select: { shopifyProductId: true },
  });
  const skip = new Set(fromEtsy.map((r) => r.shopifyProductId));
  return Response.json({ ids: ids.filter((id) => !skip.has(id)).slice(0, MAX_ALL) });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const etsy = await etsyFor(session.shop);
  if (!etsy) return Response.json({ error: "Connect your Etsy shop first." }, { status: 400 });
  if (!etsy.canWrite)
    return Response.json({ error: "Allow MakerMove to create Etsy listings first." }, { status: 403 });

  const settings = await getExportSettings(session.shop);
  const missing = missingText(settings);
  if (missing) return Response.json({ error: `Choose ${missing} in Etsy listing settings first.` }, { status: 400 });

  const form = await request.formData();
  const ids = String(form.get("ids") || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^gid:\/\/shopify\/Product\/\d+$/.test(s))
    .slice(0, BATCH);
  if (!ids.length) return Response.json({ error: "Choose products to send." }, { status: 400 });

  const chosen = String(form.get("taxonomyId") || "");
  const taxonomyId = /^\d+$/.test(chosen) ? Number(chosen) : settings.taxonomyId!;

  const results: ExportResult[] = [];
  // One at a time keeps well inside Etsy's and Shopify's rate limits.
  for (const id of ids) results.push(await exportProduct(admin, etsy, session.shop, id, settings, taxonomyId));
  return Response.json({ results });
};
