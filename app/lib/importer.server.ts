import { randomUUID } from "node:crypto";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import type { ImportSettings } from "@prisma/client";
import prisma from "../db.server";
import { decodeEntities, money, type EtsyClient, type EtsyInventory, type EtsyListing } from "./etsy.server";
import { applyPriceRule, fillSkus, makeSku } from "./rules";
import { stageVideo } from "./media.server";

type Admin = AdminApiContext;
type UserError = { field: string[] | null; message: string };

const MAX_IMAGES = 20;
const MAX_OPTIONS = 3;

async function gql<T>(admin: Admin, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await admin.graphql(query, { variables });
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  return json.data;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Etsy descriptions are plain text: blank lines become paragraphs, single newlines line breaks. */
export function descriptionHtml(text: string) {
  return decodeEntities(text)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export async function getSettings(shop: string): Promise<ImportSettings> {
  return (
    (await prisma.importSettings.findUnique({ where: { shop } })) ??
    (await prisma.importSettings.create({ data: { shop } }))
  );
}

/** Store details the importer needs once per batch. */
export async function shopContext(admin: Admin) {
  const data = await gql<{
    shop: { currencyCode: string; myshopifyDomain: string };
    locations: { nodes: { id: string; name: string }[] };
    publications: { nodes: { id: string; name: string }[] };
  }>(
    admin,
    `#graphql
    query MakerMoveShopContext {
      shop { currencyCode myshopifyDomain }
      locations(first: 1, query: "active:true") { nodes { id name } }
      publications(first: 25) { nodes { id name } }
    }`,
  );
  return {
    currency: data.shop.currencyCode,
    domain: data.shop.myshopifyDomain,
    locationId: data.locations.nodes[0]?.id ?? null,
    onlineStoreId: data.publications.nodes.find((p) => p.name === "Online Store")?.id ?? null,
  };
}

export type ShopContext = Awaited<ReturnType<typeof shopContext>>;

type VariantPlan = { options: { optionName: string; name: string }[]; price: number; sku: string; quantity: number };

const WEIGHT_UNITS: Record<string, string> = { oz: "OUNCES", lb: "POUNDS", g: "GRAMS", kg: "KILOGRAMS" };

/** Turn Etsy's inventory (products × property values × offerings) into Shopify options and variants. */
export function planVariants(listing: EtsyListing, inventory: EtsyInventory | null, adjust: (n: number) => number) {
  const products = (inventory?.products ?? []).filter((p) => !p.is_deleted);
  const optionNames: string[] = [];
  for (const p of products)
    for (const v of p.property_values)
      if (!optionNames.includes(v.property_name) && optionNames.length < MAX_OPTIONS) optionNames.push(v.property_name);

  const variants: VariantPlan[] = [];
  const seen = new Set<string>();
  for (const p of products) {
    const offering = p.offerings.find((o) => !o.is_deleted);
    if (!offering || !offering.is_enabled) continue;
    const options = optionNames.map((name) => {
      const pv = p.property_values.find((v) => v.property_name === name);
      return { optionName: name, name: decodeEntities(pv?.values.join(" / ") || "Default") };
    });
    const key = options.map((o) => o.name).join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    variants.push({ options, price: adjust(money(offering.price)), sku: p.sku || "", quantity: offering.quantity });
  }

  if (!optionNames.length || !variants.length) {
    const p = products[0];
    const offering = p?.offerings.find((o) => !o.is_deleted);
    return {
      optionNames: ["Title"],
      variants: [
        {
          options: [{ optionName: "Title", name: "Default Title" }],
          price: adjust(offering ? money(offering.price) : money(listing.price)),
          sku: p?.sku || listing.skus?.[0] || "",
          quantity: offering?.quantity ?? listing.quantity ?? 0,
        },
      ],
    };
  }
  return { optionNames, variants };
}

const optionKey = (opts: { name: string; value?: string }[] | { optionName: string; name: string }[]) =>
  (opts as { name: string; value?: string; optionName?: string }[])
    .map((o) => ("optionName" in o && o.optionName ? `${o.optionName}=${o.name}` : `${o.name}=${o.value}`))
    .join("|");

export type ImportResult =
  | { listingId: string; ok: true; action: "created" | "updated"; productId: string; title: string }
  | { listingId: string; ok: false; error: string };

/** Copy one Etsy listing into Shopify, creating the product or updating the one imported before. */
export async function importListing(
  admin: Admin,
  etsy: EtsyClient,
  shop: string,
  listingId: string,
  settings: ImportSettings,
  ctx: ShopContext,
): Promise<ImportResult> {
  try {
    const [listing, inventory] = await Promise.all([
      etsy.listing(listingId),
      etsy.inventory(listingId).catch(() => null),
    ]);
    const adjust = (n: number) => applyPriceRule(n, settings.priceAdjustment, settings.priceRounding);
    const { optionNames, variants } = planVariants(listing, inventory, adjust);
    const title = decodeEntities(listing.title).slice(0, 255);
    if (settings.generateSkus) {
      const skus = fillSkus(
        variants.map((v) => v.sku),
        (i) => makeSku(settings.skuPrefix, title, `etsy-${listingId}`, variants[i].options.map((o) => o.name)),
      );
      variants.forEach((v, i) => (v.sku = skus[i]));
    }
    const tags = [...new Set([...(listing.tags ?? []), settings.extraTag].map((t) => decodeEntities(t || "").trim()).filter(Boolean))];

    const previous = await prisma.importedListing.findUnique({
      where: { shop_etsyListingId: { shop, etsyListingId: listingId } },
    });
    if (previous && previous.origin !== "etsy")
      throw new Error(
        previous.origin === "shopify"
          ? "This listing was sent from Shopify, so its product is already in your store."
          : "This listing is linked to a Shopify product by the Smart Matcher. Unlink it on the Smart Matcher page to import it as a new product.",
      );
    const existing = previous ? await existingVariants(admin, previous.shopifyProductId) : null;
    const updating = Boolean(existing);

    const weightUnit = listing.item_weight_unit ? WEIGHT_UNITS[listing.item_weight_unit] : undefined;
    const weight =
      weightUnit && listing.item_weight ? { weight: { value: listing.item_weight, unit: weightUnit } } : undefined;
    const track = settings.syncInventory && Boolean(ctx.locationId);
    const video = updating ? null : await etsyVideo(admin, etsy, listingId);

    const input = {
      title,
      descriptionHtml: descriptionHtml(listing.description || ""),
      vendor: settings.vendor || undefined,
      tags,
      status: settings.status === "ACTIVE" ? "ACTIVE" : "DRAFT",
      productOptions: optionNames.map((name, i) => ({
        name,
        position: i + 1,
        values: [...new Set(variants.map((v) => v.options[i].name))].map((value) => ({ name: value })),
      })),
      variants: variants.map((v) => ({
        id: existing?.get(optionKey(v.options))?.id,
        optionValues: v.options,
        price: v.price.toFixed(2),
        inventoryItem: { sku: v.sku || undefined, tracked: track, ...(weight ? { measurement: weight } : {}) },
        // New variants get their stock here; existing ones are set after the product is saved.
        ...(track && !existing?.get(optionKey(v.options))
          ? { inventoryQuantities: [{ locationId: ctx.locationId, name: "available", quantity: v.quantity }] }
          : {}),
      })),
      // Images are copied on the first import only, so re-syncing doesn't duplicate them.
      ...(updating
        ? {}
        : {
            files: [...(listing.images ?? [])]
              .sort((a, b) => a.rank - b.rank)
              .slice(0, MAX_IMAGES)
              .map((img) => ({
                originalSource: img.url_fullxfull,
                contentType: "IMAGE",
                alt: decodeEntities(img.alt_text || title).slice(0, 512),
              }))
              .concat(video ? [{ originalSource: video, contentType: "VIDEO", alt: title.slice(0, 512) }] : []),
          }),
    };

    const data = await gql<{
      productSet: {
        product: {
          id: string;
          title: string;
          variants: { nodes: { selectedOptions: { name: string; value: string }[]; inventoryItem: { id: string } }[] };
        } | null;
        userErrors: UserError[];
      };
    }>(
      admin,
      `#graphql
      mutation MakerMoveProductSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
        productSet(input: $input, identifier: $identifier, synchronous: true) {
          product {
            id
            title
            variants(first: 250) { nodes { selectedOptions { name value } inventoryItem { id } } }
          }
          userErrors { field message }
        }
      }`,
      { input, identifier: updating ? { id: previous!.shopifyProductId } : undefined },
    );
    const { product, userErrors } = data.productSet;
    if (userErrors.length || !product) throw new Error(userErrors.map((e) => e.message).join("; ") || "Product was not saved");

    if (updating && track) {
      const qty = new Map(variants.map((v) => [optionKey(v.options), v.quantity]));
      const quantities = product.variants.nodes
        .map((n) => ({ inventoryItemId: n.inventoryItem.id, quantity: qty.get(optionKey(n.selectedOptions)) }))
        .filter((q): q is { inventoryItemId: string; quantity: number } => q.quantity !== undefined)
        .map((q) => ({ ...q, locationId: ctx.locationId, changeFromQuantity: null }));
      if (quantities.length) await setQuantities(admin, quantities);
    }

    if (settings.publish && settings.status === "ACTIVE" && ctx.onlineStoreId) {
      await publish(admin, product.id, ctx.onlineStoreId);
    }

    await prisma.importedListing.upsert({
      where: { shop_etsyListingId: { shop, etsyListingId: listingId } },
      create: { shop, etsyListingId: listingId, shopifyProductId: product.id, title: product.title, origin: "etsy" },
      update: { shopifyProductId: product.id, title: product.title },
    });

    return { listingId, ok: true, action: updating ? "updated" : "created", productId: product.id, title: product.title };
  } catch (e) {
    console.error(`Import of Etsy listing ${listingId} failed`, e);
    return { listingId, ok: false, error: e instanceof Error ? e.message : "Import failed" };
  }
}

/**
 * The listing's video (Etsy allows one), staged in Shopify for the product's media. A video that can't be
 * copied is skipped rather than failing the import: the photos and details matter more.
 */
async function etsyVideo(admin: Admin, etsy: EtsyClient, listingId: string) {
  try {
    const { results } = await etsy.videos(listingId);
    const video = results.find((v) => (v.video_state ?? "active") === "active" && v.video_url);
    return video ? await stageVideo(admin, video.video_url, `etsy-${listingId}-${video.video_id}.mp4`) : null;
  } catch (e) {
    console.error(`The video of Etsy listing ${listingId} wasn’t copied`, e);
    return null;
  }
}

/** Variants of a product imported before, keyed by their options; null if the product was deleted. */
async function existingVariants(admin: Admin, productId: string) {
  const data = await gql<{
    product: { variants: { nodes: { id: string; selectedOptions: { name: string; value: string }[] }[] } } | null;
  }>(
    admin,
    `#graphql
    query MakerMoveExistingVariants($id: ID!) {
      product(id: $id) {
        variants(first: 250) { nodes { id selectedOptions { name value } } }
      }
    }`,
    { id: productId },
  );
  if (!data.product) return null;
  return new Map(data.product.variants.nodes.map((v) => [optionKey(v.selectedOptions), v]));
}

async function setQuantities(
  admin: Admin,
  quantities: { inventoryItemId: string; locationId: string | null; quantity: number; changeFromQuantity: null }[],
) {
  const data = await gql<{ inventorySetQuantities: { userErrors: UserError[] } }>(
    admin,
    `#graphql
    mutation MakerMoveSetQuantities($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
      inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
        userErrors { field message }
      }
    }`,
    { input: { name: "available", reason: "correction", quantities }, idempotencyKey: randomUUID() },
  );
  const errors = data.inventorySetQuantities.userErrors;
  if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
}

async function publish(admin: Admin, productId: string, publicationId: string) {
  await gql(
    admin,
    `#graphql
    mutation MakerMovePublish($id: ID!, $input: [PublicationInput!]!) {
      publishablePublish(id: $id, input: $input) { userErrors { message } }
    }`,
    { id: productId, input: [{ publicationId }] },
  );
}

/** Etsy listing ids linked to a Shopify product (imported, or sent from Shopify), with that product and where the link came from. */
export async function importedMap(shop: string, listingIds: string[]) {
  const rows = await prisma.importedListing.findMany({
    where: { shop, etsyListingId: { in: listingIds } },
    select: { etsyListingId: true, shopifyProductId: true, origin: true },
  });
  return Object.fromEntries(rows.map((r) => [r.etsyListingId, { productId: r.shopifyProductId, origin: r.origin }]));
}
