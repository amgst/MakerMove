import { createHash } from "node:crypto";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import type { ExportSettings, ImportedListing } from "@prisma/client";
import prisma from "../db.server";
import { decodeEntities, EtsyError, type EtsyClient, type EtsyInventoryInput, type ListingForm } from "./etsy.server";
import { applyPriceRule, fillSkus, makeSku } from "./rules";
import { downloadVideo, pickVideoSource, type VideoSource } from "./media.server";

/**
 * Shopify product → Etsy draft listing.
 * New listings are always drafts: Etsy charges its listing fee only when the merchant publishes one.
 * Sending a product again updates its listing (text, tags, prices, stock, SKUs) and leaves its photos alone.
 */

export type Admin = Pick<AdminApiContext, "graphql">;

const MAX_IMAGES = 20;
const MAX_TITLE = 140;
const MAX_TAGS = 13;
const MAX_TAG_LENGTH = 20;
const MAX_QUANTITY = 999;
const MIN_PRICE = 0.2;
/** Etsy's custom variation properties. Etsy listings can vary on at most two of them. */
const CUSTOM_PROPERTIES = [513, 514];

const WEIGHT_UNITS: Record<string, string> = { GRAMS: "g", KILOGRAMS: "kg", OUNCES: "oz", POUNDS: "lb" };

async function gql<T>(admin: Admin, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await admin.graphql(query, { variables });
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  return json.data;
}

export async function getExportSettings(shop: string): Promise<ExportSettings> {
  return (
    (await prisma.exportSettings.findUnique({ where: { shop } })) ??
    (await prisma.exportSettings.create({ data: { shop } }))
  );
}

/** What is still missing before listings can be created, in the merchant's words. Etsy requires all three. */
export function missingSettings(s: ExportSettings) {
  const missing: string[] = [];
  if (!s.taxonomyId) missing.push("an Etsy category");
  if (!s.shippingProfileId) missing.push("a shipping profile");
  if (!s.readinessStateId) missing.push("a processing profile");
  return missing;
}

const listOf = (items: string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** "an Etsy category, a shipping profile and a processing profile" */
export const missingText = (s: ExportSettings) => listOf(missingSettings(s));

// ---------- Text clean-up for Etsy's rules ----------

/** Named entities Shopify's rich text editor writes, beyond the ones decodeEntities handles. */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  bull: "•",
  middot: "·",
  deg: "°",
  times: "×",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
};

/** Shopify descriptions are HTML; Etsy's are plain text. */
export function htmlToText(html: string) {
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr|table|blockquote)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
  return decodeEntities(text)
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Etsy titles: letters, numbers, punctuation and symbols; %, :, & and + at most once each. */
export function etsyTitle(title: string) {
  const seen = new Set<string>();
  const clean = [...title.replace(/[^\p{L}\p{Nd}\p{P}\p{Sm}\p{Zs}™©®]/gu, " ")]
    .filter((ch) => {
      if (!"%:&+".includes(ch)) return true;
      if (seen.has(ch)) return false;
      seen.add(ch);
      return true;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > MAX_TITLE ? clean.slice(0, MAX_TITLE).replace(/\s+\S*$/, "") || clean.slice(0, MAX_TITLE) : clean;
}

/** Etsy tags: up to 13, each up to 20 characters of letters, numbers, spaces, - and '. Longer tags are dropped. */
export function etsyTags(tags: string[], exclude: string[] = []) {
  const skip = new Set(exclude.map((t) => t.toLowerCase()));
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.replace(/[^\p{L}\p{Nd}\p{Zs}\-'™©®]/gu, " ").replace(/\s+/g, " ").trim();
    if (!tag || tag.length > MAX_TAG_LENGTH || skip.has(tag.toLowerCase())) continue;
    if (out.some((t) => t.toLowerCase() === tag.toLowerCase())) continue;
    out.push(tag);
    if (out.length === MAX_TAGS) break;
  }
  return out;
}

// ---------- Shopify product ----------

type ShopifyVariant = {
  sku: string | null;
  price: string;
  inventoryQuantity: number | null;
  selectedOptions: { name: string; value: string }[];
  inventoryItem: { tracked: boolean; measurement: { weight: { value: number; unit: string } | null } | null };
};

type ShopifyProduct = {
  id: string;
  title: string;
  descriptionHtml: string;
  tags: string[];
  hasOnlyDefaultVariant: boolean;
  options: { name: string; position: number }[];
  media: { nodes: { image?: { url: string; altText: string | null } | null }[] };
  videos?: { nodes: { sources?: VideoSource[] }[] };
  variants: { nodes: ShopifyVariant[] };
};

async function loadProduct(admin: Admin, id: string) {
  const data = await gql<{ product: ShopifyProduct | null }>(
    admin,
    `#graphql
    query MakerMoveExportProduct($id: ID!) {
      product(id: $id) {
        id
        title
        descriptionHtml
        tags
        hasOnlyDefaultVariant
        options { name position }
        media(first: 20, query: "media_type:IMAGE") {
          nodes {
            ... on MediaImage { image { url(transform: { preferredContentType: JPG }) altText } }
          }
        }
        videos: media(first: 5, query: "media_type:VIDEO") {
          nodes {
            ... on Video { sources { url mimeType format height fileSize } }
          }
        }
        variants(first: 250) {
          nodes {
            sku
            price
            inventoryQuantity
            selectedOptions { name value }
            inventoryItem { tracked measurement { weight { value unit } } }
          }
        }
      }
    }`,
    { id },
  );
  return data.product;
}

// ---------- Inventory planning ----------

type Offer = { values: string[]; sku: string; price: number; quantity: number };

/**
 * The smallest set of properties that decides `pick` for every product. Etsy needs to know whether
 * price, stock and SKU differ per variation (e.g. price only varies by Size), or are the same for all.
 */
function onProperty(offers: Offer[], props: number[], pick: (o: Offer) => string | number) {
  const subsets: number[][] = props.length === 2 ? [[], [0], [1], [0, 1]] : props.length === 1 ? [[], [0]] : [[]];
  for (const subset of subsets) {
    const seen = new Map<string, string | number>();
    const ok = offers.every((o) => {
      const key = subset.map((i) => o.values[i]).join("\u0000");
      const v = pick(o);
      if (!seen.has(key)) seen.set(key, v);
      return seen.get(key) === v;
    });
    if (ok) return subset.map((i) => props[i]);
  }
  return props;
}

export function planInventory(
  product: Pick<ShopifyProduct, "hasOnlyDefaultVariant" | "options" | "variants"> & Partial<Pick<ShopifyProduct, "id" | "title">>,
  settings: Pick<ExportSettings, "priceAdjustment" | "untrackedQuantity" | "readinessStateId"> &
    Partial<Pick<ExportSettings, "priceRounding" | "generateSkus" | "skuPrefix">>,
  /** Updating a listing that exists: a fully sold-out product is sent as sold out instead of refused. */
  { forUpdate = false } = {},
) {
  const options = product.hasOnlyDefaultVariant
    ? []
    : [...product.options].sort((a, b) => a.position - b.position).map((o) => o.name);
  if (options.length > CUSTOM_PROPERTIES.length)
    throw new Error(
      `Etsy listings can vary on at most 2 options, and this product has ${options.length} (${options.join(", ")}). Combine or remove an option in Shopify first.`,
    );

  const adjust = (n: number) => applyPriceRule(n, settings.priceAdjustment, settings.priceRounding ?? "none");
  const offers: Offer[] = product.variants.nodes.map((v) => ({
    values: options.map((name) => v.selectedOptions.find((o) => o.name === name)?.value ?? ""),
    sku: (v.sku ?? "").trim(),
    price: adjust(parseFloat(v.price) || 0),
    quantity: Math.min(
      MAX_QUANTITY,
      Math.max(0, v.inventoryItem.tracked ? (v.inventoryQuantity ?? 0) : settings.untrackedQuantity),
    ),
  }));
  if (!offers.length) throw new Error("This product has no variants.");
  if (settings.generateSkus) {
    // Generated SKUs go to Etsy only; the Shopify product isn't changed.
    const skus = fillSkus(
      offers.map((o) => o.sku),
      (i) => makeSku(settings.skuPrefix ?? "", product.title ?? "", product.id ?? "", offers[i].values),
    );
    offers.forEach((o, i) => (o.sku = skus[i]));
  }

  const cheap = offers.filter((o) => o.price < MIN_PRICE);
  if (cheap.length) throw new Error(`Etsy’s lowest price is ${MIN_PRICE.toFixed(2)}. Raise the price in Shopify first.`);
  const inStock = offers.filter((o) => o.quantity > 0);
  if (!inStock.length && !forUpdate)
    throw new Error("Out of stock. Etsy needs at least one item in stock to create a listing.");

  const props = CUSTOM_PROPERTIES.slice(0, options.length);
  const readiness = settings.readinessStateId ? Number(settings.readinessStateId) : undefined;
  const inventory: EtsyInventoryInput = {
    products: offers.map((o) => ({
      sku: o.sku,
      property_values: props.map((property_id, i) => ({
        property_id,
        property_name: options[i],
        value_ids: [],
        values: [o.values[i]],
      })),
      offerings: [
        {
          price: o.price,
          quantity: o.quantity,
          // A sold-out variation stays on the listing but can't be bought.
          is_enabled: o.quantity > 0,
          ...(readiness ? { readiness_state_id: readiness } : {}),
        },
      ],
    })),
    price_on_property: onProperty(offers, props, (o) => o.price),
    quantity_on_property: onProperty(offers, props, (o) => o.quantity),
    sku_on_property: onProperty(offers, props, (o) => o.sku),
    readiness_state_on_property: [],
  };

  return {
    inventory,
    /** Listing-level values createDraftListing asks for; the inventory call then sets the real ones. */
    price: Math.min(...(inStock.length ? inStock : offers).map((o) => o.price)),
    quantity: Math.min(MAX_QUANTITY, inStock.reduce((n, o) => n + o.quantity, 0)),
    hasVariations: props.length > 0,
    hasSku: offers.some((o) => o.sku),
  };
}

// ---------- Listing content ----------

/** Everything MakerMove writes to an Etsy listing for a product, plus a fingerprint of it. */
function listingContent(product: ShopifyProduct, settings: ExportSettings, forUpdate: boolean) {
  const plan = planInventory(product, settings, { forUpdate });
  const title = etsyTitle(product.title);
  if (!title) throw new Error("The title has no characters Etsy accepts.");
  const description = htmlToText(product.descriptionHtml) || title;
  const tags = etsyTags(product.tags);
  const weight = product.variants.nodes.find((v) => v.inventoryItem.measurement?.weight?.value)?.inventoryItem
    .measurement?.weight;
  const weightUnit = weight ? WEIGHT_UNITS[weight.unit] : undefined;

  const content: ListingForm = {
    title,
    description,
    tags: tags.join(","),
    ...(weight && weightUnit ? { item_weight: weight.value, item_weight_unit: weightUnit } : {}),
  };
  // Stock is left out: it changes often, and stock-only changes are sent more cheaply (see sync.server.ts).
  const withoutStock = plan.inventory.products.map((p) => ({
    sku: p.sku,
    values: p.property_values.map((v) => [v.property_name, v.values]),
    prices: p.offerings.map((o) => o.price),
  }));
  const hash = createHash("sha256")
    .update(JSON.stringify({ content, withoutStock, readiness: settings.readinessStateId, on: plan.inventory.price_on_property }))
    .digest("base64url");
  return { plan, content, hash };
}

/**
 * Bring an Etsy listing created from a Shopify product up to date: its text, tags, prices and SKUs
 * when they changed since the last send, and its stock. Returns false when the listing was deleted on
 * Etsy (the link is then removed), true otherwise. Photos are never changed.
 */
export async function updateSentListing(
  admin: Admin,
  etsy: EtsyClient,
  link: ImportedListing,
  settings: ExportSettings,
  { onlyIfChanged = false } = {},
): Promise<{ deleted: true } | { deleted: false; contentChanged: boolean; title: string }> {
  const product = await loadProduct(admin, link.shopifyProductId);
  if (!product) throw new Error("This product no longer exists in Shopify.");
  const { plan, content, hash } = listingContent(product, settings, true);
  const contentChanged = !onlyIfChanged || hash !== link.contentHash;
  try {
    if (contentChanged) {
      await etsy.updateListing(link.etsyListingId, content);
      await etsy.updateInventory(link.etsyListingId, plan.inventory);
    }
  } catch (e) {
    if (!(e instanceof EtsyError && e.status === 404)) throw e;
    await prisma.importedListing.delete({ where: { id: link.id } });
    return { deleted: true };
  }
  await prisma.importedListing.update({
    where: { id: link.id },
    data: { title: product.title, ...(contentChanged ? { contentHash: hash } : {}) },
  });
  return { deleted: false, contentChanged, title: product.title };
}

// ---------- Export ----------

export type ExportResult =
  | { productId: string; ok: true; action: "created" | "updated"; listingId: string; title: string; warnings: string[] }
  | { productId: string; ok: false; error: string };

/** Etsy listing ids already linked to these Shopify products, with where the link came from. */
export async function linkedListings(shop: string, productIds: string[]) {
  const rows = await prisma.importedListing.findMany({
    where: { shop, shopifyProductId: { in: productIds } },
    select: { etsyListingId: true, shopifyProductId: true, origin: true },
  });
  return Object.fromEntries(rows.map((r) => [r.shopifyProductId, { listingId: r.etsyListingId, origin: r.origin }]));
}

export async function exportProduct(
  admin: Admin,
  etsy: EtsyClient,
  shop: string,
  productId: string,
  settings: ExportSettings,
  taxonomyId: number,
): Promise<ExportResult> {
  try {
    const product = await loadProduct(admin, productId);
    if (!product) throw new Error("This product no longer exists in Shopify.");

    const link = await prisma.importedListing.findFirst({ where: { shop, shopifyProductId: productId } });
    if (link?.origin === "etsy")
      throw new Error("This product was imported from Etsy, so it’s already on Etsy. Re-import it from the Etsy listings page instead.");
    if (link?.origin === "matched")
      throw new Error("This product is linked to an Etsy listing by the Smart Matcher, so it’s already on Etsy. Stock sync keeps them in step.");

    // Sent before: update that listing. If it was deleted on Etsy, create a new one.
    if (link) {
      const updated = await updateSentListing(admin, etsy, link, settings);
      if (!updated.deleted)
        return { productId, ok: true, action: "updated", listingId: link.etsyListingId, title: updated.title, warnings: [] };
    }

    const { plan, content, hash } = listingContent(product, settings, false);

    const listing = await etsy.createDraftListing({
      ...content,
      quantity: plan.quantity,
      price: plan.price.toFixed(2),
      who_made: settings.whoMade,
      when_made: settings.whenMade,
      is_supply: settings.isSupply,
      taxonomy_id: taxonomyId,
      type: "physical",
      shipping_profile_id: settings.shippingProfileId ?? undefined,
      readiness_state_id: settings.readinessStateId ?? undefined,
      return_policy_id: settings.returnPolicyId ?? undefined,
    });
    const listingId = String(listing.listing_id);

    // Link right away, so a retry after a later failure updates this draft instead of making another.
    await prisma.importedListing.upsert({
      where: { shop_etsyListingId: { shop, etsyListingId: listingId } },
      create: {
        shop,
        etsyListingId: listingId,
        shopifyProductId: productId,
        title: product.title,
        origin: "shopify",
        contentHash: hash,
      },
      update: { shopifyProductId: productId, title: product.title, origin: "shopify", contentHash: hash },
    });

    const warnings: string[] = [];
    if (plan.hasVariations || plan.hasSku) {
      try {
        await etsy.updateInventory(listingId, plan.inventory);
      } catch (e) {
        // Not in step with Etsy, so the next automatic update sends everything again.
        await prisma.importedListing.update({
          where: { shop_etsyListingId: { shop, etsyListingId: listingId } },
          data: { contentHash: null },
        });
        warnings.push(
          `The draft was created, but its variations, prices and SKUs couldn’t be saved (${e instanceof Error ? e.message : "Etsy error"}). Send it again to retry.`,
        );
      }
    }

    const images = product.media.nodes.flatMap((n) => (n.image ? [n.image] : [])).slice(0, MAX_IMAGES);
    let failedImages = 0;
    for (const [i, img] of images.entries()) {
      try {
        const res = await fetch(img.url);
        if (!res.ok) throw new Error(`download failed (${res.status})`);
        const blob = await res.blob();
        await etsy.uploadImage(listingId, blob, `photo-${i + 1}.jpg`, i + 1, img.altText || undefined);
      } catch (e) {
        failedImages++;
        console.error(`Photo ${i + 1} of ${productId} wasn’t uploaded to Etsy listing ${listingId}`, e);
      }
    }
    if (failedImages)
      warnings.push(`${failedImages} of ${images.length} photos couldn’t be uploaded. Add them in the Etsy listing editor.`);
    if (!images.length) warnings.push("This product has no photos. Etsy needs at least one before you can publish it.");

    // Etsy listings have one video: send the product's first one.
    const source = product.videos?.nodes.map((n) => pickVideoSource(n.sources ?? [])).find(Boolean);
    if (source) {
      try {
        const blob = await downloadVideo(source.url);
        await etsy.uploadVideo(listingId, blob, "video.mp4");
      } catch (e) {
        console.error(`The video of ${productId} wasn’t uploaded to Etsy listing ${listingId}`, e);
        warnings.push(
          `The video couldn’t be uploaded (${e instanceof Error ? e.message : "Etsy error"}). Etsy takes videos of 5 to 15 seconds; add it in the Etsy listing editor.`,
        );
      }
    }

    return { productId, ok: true, action: "created", listingId, title: product.title, warnings };
  } catch (e) {
    console.error(`Export of ${productId} to Etsy failed`, e);
    return { productId, ok: false, error: e instanceof Error ? e.message : "Couldn’t send this product to Etsy." };
  }
}
