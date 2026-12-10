import type { ExportSettings, ImportedListing, ImportSettings } from "@prisma/client";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import {
  decodeEntities,
  EtsyError,
  etsyFor,
  money,
  type EtsyClient,
  type EtsyInventoryInput,
  type EtsyReceipt,
  type EtsyTransaction,
} from "./etsy.server";
import { updateSentListing, type Admin } from "./exporter.server";
import { importedMap, importListing, shopContext, type ShopContext } from "./importer.server";
import { REVIEWS_INTERVAL_MS, syncReviews } from "./reviews.server";
import {
  blockingOrderMessage,
  buildOrder,
  createOrder,
  findCopiedOrder,
  isBlockingOrderError,
  orderAccess,
  type OrderLine,
} from "./orders.server";

/**
 * Automatic sync, run every few minutes by /cron/sync:
 *  1. Etsy sales → Shopify: new Etsy order lines lower Shopify stock (stock sync).
 *  2. Etsy orders → Shopify orders (order sync).
 *  3. Shopify changes → Etsy: products queued by the products/update and inventory_levels/update
 *     webhooks get their Etsy listing updated (automatic updates and/or stock sync).
 * Shopify stays the source of truth for stock: Etsy sales are applied to Shopify as a decrease,
 * and Etsy is then given Shopify's quantity.
 */

const DEBOUNCE_MS = 20_000; // a burst of edits becomes one Etsy update
const CLAIM_MS = 5 * 60_000; // a job being processed is hidden from other runs this long
const MAX_ATTEMPTS = 5;
const SALES_INTERVAL_MS = 4 * 60_000; // Etsy limits requests per day, so each shop is checked every ~5 minutes
const SALES_OVERLAP_S = 15 * 60; // re-read a little of the last window in case an order was created late
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_QUANTITY = 999;
const AUTO_IMPORT_INTERVAL_MS = 15 * 60_000;
const AUTO_IMPORT_PER_RUN = 5;
const ORDERS_INTERVAL_MS = 4 * 60_000;
const ORDERS_OVERLAP_S = 15 * 60;
const ORDERS_PER_RUN = 10; // development stores accept at most 5 new orders a minute
const ORDER_ATTEMPTS = 3;
const ORDER_CLAIM_MS = 10 * 60_000; // an order being created is left alone by other runs this long

// ---------- Queue ----------

/** Whether a change to this Shopify product should update its Etsy listing, given the shop's settings. */
export async function wantsSync(shop: string, productId: string) {
  const [settings, link] = await Promise.all([
    prisma.exportSettings.findUnique({ where: { shop }, select: { autoUpdate: true, syncStock: true } }),
    prisma.importedListing.findFirst({ where: { shop, shopifyProductId: productId }, select: { origin: true } }),
  ]);
  if (!settings || !link) return false;
  return link.origin === "shopify" ? settings.autoUpdate || settings.syncStock : settings.syncStock;
}

/** Any sync turned on for this shop at all (checked before doing work in webhooks). */
export async function syncEnabled(shop: string) {
  const s = await prisma.exportSettings.findUnique({ where: { shop }, select: { autoUpdate: true, syncStock: true } });
  return Boolean(s?.autoUpdate || s?.syncStock);
}

export async function enqueueProduct(shop: string, productId: string) {
  const dueAt = new Date(Date.now() + DEBOUNCE_MS);
  await prisma.syncJob.upsert({
    where: { shop_shopifyProductId: { shop, shopifyProductId: productId } },
    create: { shop, shopifyProductId: productId, dueAt },
    update: { dueAt, attempts: 0, lastError: null },
  });
}

// ---------- Activity log ----------

export async function logEvent(shop: string, ok: boolean, message: string) {
  await prisma.syncEvent.create({ data: { shop, ok, message: message.slice(0, 1000) } });
}

/** Log a problem that would otherwise repeat every run at most once an hour. */
async function logProblemOnce(shop: string, message: string) {
  const recent = await prisma.syncEvent.findFirst({
    where: { shop, ok: false, message, createdAt: { gt: new Date(Date.now() - 60 * 60_000) } },
  });
  if (!recent) await logEvent(shop, false, message);
}

export async function recentEvents(shop: string, take = 15) {
  return prisma.syncEvent.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take });
}

// ---------- Matching Etsy variations to Shopify variants ----------

export type StockVariant = {
  id: string;
  sku: string | null;
  inventoryQuantity: number | null;
  tracked: boolean;
  inventoryItemId: string;
  options: { name: string; value: string }[];
};

const norm = (s: string) => decodeEntities(s).toLowerCase().replace(/\s+/g, " ").trim();
const isDefault = (o: { name: string; value: string }) => o.name === "Title" && o.value === "Default Title";
const pairKey = (ps: { name: string; value: string }[]) =>
  ps
    .filter((p) => !isDefault(p))
    .map((p) => `${norm(p.name)}=${norm(p.value)}`)
    .sort()
    .join("|");
const valueKey = (ps: { name: string; value: string }[]) =>
  ps
    .filter((p) => !isDefault(p))
    .map((p) => norm(p.value))
    .sort()
    .join("|");

/**
 * The Shopify variant for an Etsy variation: by option names and values, then by values alone
 * (option names can differ), then by SKU, then the only variant. Null when it can't be told.
 * Etsy values are joined with " / ", which is how imports name Shopify option values.
 */
export function matchVariant(variants: StockVariant[], pairs: { name: string; value: string }[], sku?: string | null) {
  const given = pairs.filter((p) => p.value);
  if (given.length) {
    const byPair = variants.filter((v) => pairKey(v.options) === pairKey(given));
    if (byPair.length === 1) return byPair[0];
    const byValue = variants.filter((v) => valueKey(v.options) === valueKey(given));
    if (byValue.length === 1) return byValue[0];
  }
  const s = sku?.trim();
  if (s) {
    const bySku = variants.filter((v) => v.sku?.trim() === s);
    if (bySku.length === 1) return bySku[0];
  }
  return variants.length === 1 ? variants[0] : null;
}

async function loadStockVariants(admin: Admin, productId: string) {
  const res = await admin.graphql(
    `#graphql
    query MakerMoveSyncProduct($id: ID!) {
      product(id: $id) {
        id
        title
        variants(first: 250) {
          nodes {
            id
            sku
            inventoryQuantity
            selectedOptions { name value }
            inventoryItem { id tracked }
          }
        }
      }
    }`,
    { variables: { id: productId } },
  );
  const json = (await res.json()) as {
    data?: {
      product: {
        title: string;
        variants: {
          nodes: {
            id: string;
            sku: string | null;
            inventoryQuantity: number | null;
            selectedOptions: { name: string; value: string }[];
            inventoryItem: { id: string; tracked: boolean };
          }[];
        };
      } | null;
    };
    errors?: unknown;
  };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  const p = json.data.product;
  if (!p) return null;
  return {
    title: p.title,
    variants: p.variants.nodes.map(
      (v): StockVariant => ({
        id: v.id,
        sku: v.sku,
        inventoryQuantity: v.inventoryQuantity,
        tracked: v.inventoryItem.tracked,
        inventoryItemId: v.inventoryItem.id,
        options: v.selectedOptions,
      }),
    ),
  };
}

// ---------- Shopify stock → Etsy ----------

/**
 * Give an Etsy listing Shopify's current stock, leaving its prices, SKUs and variations as they are on Etsy.
 * Works for listings imported from Etsy and listings sent from Shopify. Returns what changed, or null.
 */
export async function pushStock(admin: Admin, etsy: EtsyClient, link: ImportedListing, settings: ExportSettings) {
  const product = await loadStockVariants(admin, link.shopifyProductId);
  if (!product) return null; // deleted in Shopify: nothing to send

  let inventory;
  try {
    inventory = await etsy.inventory(link.etsyListingId);
  } catch (e) {
    if (e instanceof EtsyError && e.status === 404) {
      await prisma.importedListing.delete({ where: { id: link.id } });
      return `The Etsy listing for ${product.title} was deleted on Etsy, so it’s no longer linked.`;
    }
    throw e;
  }

  const products = inventory.products.filter((p) => !p.is_deleted);
  const fallbackReadiness = settings.readinessStateId ? Number(settings.readinessStateId) : undefined;
  let changed = 0;
  const input: EtsyInventoryInput = {
    products: products.map((p) => {
      const variant = matchVariant(
        product.variants,
        p.property_values.map((pv) => ({ name: pv.property_name, value: pv.values.join(" / ") })),
        p.sku,
      );
      const offering = p.offerings.find((o) => !o.is_deleted) ?? p.offerings[0];
      let { quantity, is_enabled } = offering;
      if (variant?.tracked) {
        const q = Math.min(MAX_QUANTITY, Math.max(0, variant.inventoryQuantity ?? 0));
        if (q !== quantity) {
          changed++;
          // Sold out: unavailable on Etsy. Back in stock: available again, unless it was turned off on purpose.
          is_enabled = q > 0 ? is_enabled || quantity === 0 : false;
          quantity = q;
        }
      }
      const readiness = offering.readiness_state_id ?? fallbackReadiness;
      return {
        sku: p.sku ?? "",
        property_values: p.property_values.map((pv) => ({
          property_id: pv.property_id,
          property_name: pv.property_name,
          value_ids: pv.value_ids ?? [],
          values: pv.values,
        })),
        offerings: [
          { price: money(offering.price), quantity, is_enabled, ...(readiness ? { readiness_state_id: readiness } : {}) },
        ],
      };
    }),
    price_on_property: inventory.price_on_property ?? [],
    // Stock now comes per variant from Shopify, so it varies on every property the listing uses.
    quantity_on_property:
      products.length > 1 ? [...new Set(products.flatMap((p) => p.property_values.map((pv) => pv.property_id)))] : [],
    sku_on_property: inventory.sku_on_property ?? [],
    readiness_state_on_property: inventory.readiness_state_on_property ?? [],
  };

  if (!changed) return null;
  await etsy.updateInventory(link.etsyListingId, input);
  return `Stock updated on Etsy for ${product.title} (${changed} variation${changed === 1 ? "" : "s"}).`;
}

// ---------- Per-shop context ----------

type ShopAdmin = Awaited<ReturnType<typeof unauthenticated.admin>>["admin"];

type ShopSync = {
  shop: string;
  admin: ShopAdmin;
  etsy: EtsyClient;
  /** Null when the shop never opened Etsy listing settings (e.g. it only uses auto-import). */
  settings: ExportSettings | null;
  ctx: ShopContext;
  locationId: string | null;
  products: Map<string, Promise<Awaited<ReturnType<typeof loadStockVariants>>>>;
};

async function shopSync(shop: string): Promise<ShopSync | null> {
  const [settings, etsy] = await Promise.all([prisma.exportSettings.findUnique({ where: { shop } }), etsyFor(shop)]);
  if (!etsy) return null;
  let admin: ShopAdmin;
  try {
    admin = (await unauthenticated.admin(shop)).admin;
  } catch {
    return null; // uninstalled, or no offline session
  }
  const ctx = await shopContext(admin);
  return { shop, admin, etsy, settings, ctx, locationId: ctx.locationId, products: new Map() };
}

/** Update the Etsy listing linked to one Shopify product. Returns a message for the activity log, or null. */
async function syncProduct(c: ShopSync, productId: string) {
  if (!c.settings) return null;
  const link = await prisma.importedListing.findFirst({ where: { shop: c.shop, shopifyProductId: productId } });
  if (!link) return null;
  const { autoUpdate, syncStock } = c.settings;

  if (link.origin === "shopify" && autoUpdate) {
    let updated;
    try {
      updated = await updateSentListing(c.admin, c.etsy, link, c.settings, { onlyIfChanged: true });
    } catch (e) {
      if (e instanceof Error && /no longer exists in Shopify/.test(e.message)) return null;
      throw e;
    }
    if (updated.deleted) return `The Etsy listing for ${link.title} was deleted on Etsy, so it’s no longer linked.`;
    if (updated.contentChanged) return `Updated the Etsy listing for ${updated.title}.`;
  }
  if (link.origin === "shopify" ? autoUpdate || syncStock : syncStock) return pushStock(c.admin, c.etsy, link, c.settings);
  return null;
}

// ---------- Etsy sales → Shopify stock ----------

async function lowerShopifyStock(c: ShopSync, inventoryItemId: string, quantity: number, transactionId: string) {
  if (!c.locationId) throw new Error("Your Shopify store has no active location.");
  const res = await c.admin.graphql(
    `#graphql
    mutation MakerMoveEtsySale($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
      inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
        inventoryAdjustmentGroup { id }
        userErrors { field message }
      }
    }`,
    {
      variables: {
        input: {
          name: "available",
          reason: "correction",
          referenceDocumentUri: `gid://makermove/EtsyTransaction/${transactionId}`,
          changes: [{ inventoryItemId, locationId: c.locationId, delta: -quantity, changeFromQuantity: null }],
        },
        // The same Etsy order line can never lower stock twice, even if a run is retried.
        idempotencyKey: `etsy-sale-${c.shop}-${transactionId}`,
      },
    },
  );
  const json = (await res.json()) as {
    data?: { inventoryAdjustQuantities: { userErrors: { message: string }[] } };
    errors?: unknown;
  };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  const errors = json.data.inventoryAdjustQuantities.userErrors;
  if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
}

/** The linked Shopify product and variant of an Etsy order line. */
async function variantForLine(c: ShopSync, t: EtsyTransaction) {
  if (!t.listing_id) return "not linked" as const;
  const link = await prisma.importedListing.findFirst({ where: { shop: c.shop, etsyListingId: String(t.listing_id) } });
  if (!link) return "not linked" as const;

  let loading = c.products.get(link.shopifyProductId);
  if (!loading) {
    loading = loadStockVariants(c.admin, link.shopifyProductId);
    c.products.set(link.shopifyProductId, loading);
  }
  const product = await loading;
  if (!product) return "product deleted" as const;

  const pairs = t.product_data?.length
    ? t.product_data.map((d) => ({ name: d.property_name ?? "", value: (d.values ?? []).join(" / ") }))
    : (t.variations ?? []).map((v) => ({ name: v.formatted_name ?? "", value: v.formatted_value ?? "" }));
  return { product, variant: matchVariant(product.variants, pairs, t.sku), pairs };
}

async function applySale(c: ShopSync, t: EtsyTransaction) {
  const transactionId = String(t.transaction_id);
  const key = { shop_transactionId: { shop: c.shop, transactionId } };
  if (await prisma.etsySale.findUnique({ where: key })) return;
  const record = (result: string) =>
    prisma.etsySale.upsert({ where: key, create: { shop: c.shop, transactionId, result }, update: { result } });

  if (!t.listing_id || t.is_digital) return record("skipped");
  const found = await variantForLine(c, t);
  if (found === "not linked") return record("not linked");
  if (found === "product deleted") return record("product deleted");
  const { product, variant, pairs } = found;
  const what = `${t.quantity} × ${product.title}${pairs.length ? ` (${pairs.map((p) => decodeEntities(p.value)).join(", ")})` : ""}`;
  if (!variant) {
    await logEvent(c.shop, false, `Sold on Etsy: ${what}. MakerMove couldn’t tell which Shopify variant it was, so stock wasn’t changed.`);
    return record("no matching variant");
  }
  if (!variant.tracked) return record("stock not tracked");

  await lowerShopifyStock(c, variant.inventoryItemId, t.quantity, transactionId);
  variant.inventoryQuantity = (variant.inventoryQuantity ?? 0) - t.quantity;
  await record("applied");
  await logEvent(c.shop, true, `Sold on Etsy: ${what}. Shopify stock lowered by ${t.quantity}.`);
}

/** Apply Etsy order lines created since the last check to Shopify stock. */
async function pollSales(c: ShopSync, now = new Date()) {
  if (!c.settings?.syncStock) return 0;
  if (!c.etsy.canReadOrders) {
    await logProblemOnce(c.shop, "Stock sync can’t see Etsy sales yet. Allow MakerMove to see Etsy orders in Etsy listing settings.");
    return 0;
  }
  const since = c.settings.salesCheckedAt;
  if (since && now.getTime() - since.getTime() < SALES_INTERVAL_MS) return 0;
  if (!since) {
    // First check after turning sync on: start from now, never from past orders.
    await prisma.exportSettings.update({ where: { shop: c.shop }, data: { salesCheckedAt: now } });
    return 0;
  }

  const minCreated = Math.floor(since.getTime() / 1000) - SALES_OVERLAP_S;
  let lines = 0;
  for (let offset = 0; offset < 1000; offset += 100) {
    const page = await c.etsy.receipts(minCreated, 100, offset);
    for (const receipt of page.results) {
      // A cancelled order gives its stock back on Etsy, so it doesn't lower Shopify stock.
      if (/cancel/i.test(receipt.status ?? "")) continue;
      for (const t of receipt.transactions ?? []) {
        try {
          await applySale(c, t);
        } catch (e) {
          // One sale that can't be applied (e.g. the item isn't stocked at the primary location) mustn't
          // hold up the others: tell the merchant, record it, and move on. Etsy sign-in problems stop the run.
          if (e instanceof EtsyError) throw e;
          console.error(`Applying Etsy order line ${t.transaction_id} for ${c.shop} failed`, e);
          await logEvent(
            c.shop,
            false,
            `An Etsy sale (order line ${t.transaction_id}) couldn’t lower Shopify stock: ${errorText(e)} Adjust that stock in Shopify yourself.`,
          );
          await prisma.etsySale.upsert({
            where: { shop_transactionId: { shop: c.shop, transactionId: String(t.transaction_id) } },
            create: { shop: c.shop, transactionId: String(t.transaction_id), result: "failed" },
            update: { result: "failed" },
          });
        }
        lines++;
      }
    }
    if (page.results.length < 100) break;
  }
  await prisma.exportSettings.update({ where: { shop: c.shop }, data: { salesCheckedAt: now } });
  return lines;
}

// ---------- Etsy orders → Shopify orders ----------

class BlockingOrderError extends Error {}

/**
 * Copy one paid Etsy order to Shopify, at most once. Returns true when an order was created.
 * An EtsyOrder row is claimed first, so overlapping runs never both create it; a retry first looks for an
 * order a previous attempt may have created (orderCreate has no idempotency key) before creating one.
 */
async function copyOrder(c: ShopSync, receipt: EtsyReceipt, currency: string, now = new Date()) {
  const receiptId = String(receipt.receipt_id);
  const key = { shop_receiptId: { shop: c.shop, receiptId } };
  const row = await prisma.etsyOrder.findUnique({ where: key });
  if (row?.status === "created") return false;
  if (row?.status === "failed" && row.attempts >= ORDER_ATTEMPTS) return false;
  if (row?.status === "pending" && now.getTime() - row.updatedAt.getTime() < ORDER_CLAIM_MS) return false;

  if (!row) {
    try {
      await prisma.etsyOrder.create({ data: { shop: c.shop, receiptId, status: "pending" } });
    } catch {
      return false; // another run claimed it first
    }
  } else {
    const claim = await prisma.etsyOrder.updateMany({
      where: { shop: c.shop, receiptId, status: row.status, updatedAt: row.updatedAt },
      data: { status: "pending" },
    });
    if (!claim.count) return false;
  }

  try {
    if (row) {
      const existing = await findCopiedOrder(c.admin, receiptId);
      if (existing) {
        await prisma.etsyOrder.update({ where: key, data: { status: "created", shopifyOrderId: existing.id, lastError: null } });
        return false;
      }
    }

    const lines: OrderLine[] = [];
    for (const t of receipt.transactions ?? []) {
      const found = await variantForLine(c, t);
      lines.push({ transaction: t, variantId: typeof found === "string" ? null : (found.variant?.id ?? null) });
    }
    if (!lines.length) throw new Error("Etsy returned the order without any items.");

    const order = await createOrder(c.admin, buildOrder(receipt, lines, currency));
    await prisma.etsyOrder.update({ where: key, data: { status: "created", shopifyOrderId: order.id, lastError: null } });
    const custom = lines.filter((l) => !l.variantId).length;
    await logEvent(
      c.shop,
      true,
      `Etsy order #${receiptId} copied to Shopify as ${order.name}.` +
        (custom ? ` ${custom} item${custom === 1 ? " isn’t" : "s aren’t"} linked to a Shopify product, so ${custom === 1 ? "it was" : "they were"} added as custom items.` : ""),
    );
    return true;
  } catch (e) {
    if (isBlockingOrderError(e)) {
      // Not this order's fault: put it back as it was, so it's copied once the merchant fixes it.
      if (row) await prisma.etsyOrder.update({ where: key, data: { status: row.status } });
      else await prisma.etsyOrder.delete({ where: key });
      throw new BlockingOrderError(blockingOrderMessage(e));
    }
    if (e instanceof EtsyError) throw e;
    console.error(`Copying Etsy order ${receiptId} for ${c.shop} failed`, e);
    const attempts = (row?.attempts ?? 0) + 1;
    await prisma.etsyOrder.update({ where: key, data: { status: "failed", attempts, lastError: errorText(e).slice(0, 500) } });
    if (attempts >= ORDER_ATTEMPTS)
      await logEvent(c.shop, false, `Couldn’t copy Etsy order #${receiptId} to Shopify: ${errorText(e)} Add it in Shopify yourself.`);
    return false;
  }
}

/** Copy paid Etsy orders placed since order sync was turned on, and retry ones that failed. */
async function pollOrders(c: ShopSync, now = new Date()) {
  const settings = c.settings;
  if (!settings?.syncOrders) return 0;
  if (!c.etsy.canReadOrders) {
    await logProblemOnce(c.shop, "Order sync can’t see Etsy orders yet. Allow MakerMove to see Etsy orders in Etsy listing settings.");
    return 0;
  }
  const checked = settings.ordersCheckedAt;
  if (checked && now.getTime() - checked.getTime() < ORDERS_INTERVAL_MS) return 0;
  if (!settings.ordersSince || !checked) {
    await prisma.exportSettings.update({
      where: { shop: c.shop },
      data: { ordersSince: settings.ordersSince ?? now, ordersCheckedAt: now },
    });
    return 0;
  }

  const access = await orderAccess(c.admin);
  if (!access.canCreateOrders) {
    await logProblemOnce(c.shop, blockingOrderMessage(new Error("access denied")));
    return 0;
  }
  const etsyCurrency = c.etsy.connection.etsyCurrency;
  if (etsyCurrency && etsyCurrency !== access.currency) {
    await logProblemOnce(
      c.shop,
      `Your Etsy shop sells in ${etsyCurrency} and your Shopify store uses ${access.currency}, so Etsy orders can’t be copied: Shopify orders must be in the store’s currency.`,
    );
    return 0;
  }

  const since = Math.floor(settings.ordersSince.getTime() / 1000);
  const minModified = Math.floor(checked.getTime() / 1000) - ORDERS_OVERLAP_S;
  let created = 0;
  let finished = true;

  try {
    // Orders that failed for a passing reason (a few minutes later each time), or whose run stopped midway.
    const retries = await prisma.etsyOrder.findMany({
      where: { shop: c.shop, status: { in: ["failed", "pending"] }, attempts: { lt: ORDER_ATTEMPTS } },
      orderBy: { updatedAt: "asc" },
      take: 5,
    });
    for (const r of retries) {
      const wait = r.status === "pending" ? ORDER_CLAIM_MS : 2 ** r.attempts * 5 * 60_000;
      if (now.getTime() - r.updatedAt.getTime() < wait) continue;
      const receipt = await c.etsy.receipt(r.receiptId);
      if (/cancel|refund/i.test(receipt.status ?? "")) {
        await prisma.etsyOrder.update({
          where: { shop_receiptId: { shop: c.shop, receiptId: r.receiptId } },
          data: { status: "failed", attempts: ORDER_ATTEMPTS, lastError: "Cancelled on Etsy before it could be copied." },
        });
        continue;
      }
      if (await copyOrder(c, receipt, access.currency, now)) created++;
    }

    pages: for (let offset = 0; offset < 1000; offset += 100) {
      const page = await c.etsy.paidReceipts(minModified, 100, offset);
      for (const receipt of page.results) {
        if (/cancel|refund/i.test(receipt.status ?? "") || receipt.is_paid === false) continue;
        // Orders placed before order sync was turned on stay on Etsy only.
        if ((receipt.created_timestamp ?? receipt.create_timestamp ?? 0) < since) continue;
        if (created >= ORDERS_PER_RUN) {
          finished = false; // the rest next run
          break pages;
        }
        if (await copyOrder(c, receipt, access.currency, now)) created++;
      }
      if (page.results.length < 100) break;
    }
  } catch (e) {
    if (e instanceof BlockingOrderError) {
      await logProblemOnce(c.shop, e.message);
      return created;
    }
    throw e;
  }
  if (finished) await prisma.exportSettings.update({ where: { shop: c.shop }, data: { ordersCheckedAt: now } });
  return created;
}

// ---------- New Etsy listings → Shopify ----------

/** When a listing appeared on Etsy (unix seconds). */
const listedAt = (l: { original_creation_timestamp?: number; created_timestamp?: number }) =>
  l.created_timestamp ?? l.original_creation_timestamp ?? 0;

/**
 * Import active Etsy listings created since auto-import was turned on that aren't linked to a product yet.
 * Listings sent from Shopify are linked, so they never come back as duplicates.
 */
async function autoImport(c: ShopSync, settings: ImportSettings, now = new Date()) {
  const checked = settings.autoImportCheckedAt;
  if (checked && now.getTime() - checked.getTime() < AUTO_IMPORT_INTERVAL_MS) return 0;
  const since = Math.floor((settings.autoImportSince ?? now).getTime() / 1000);

  const page = await c.etsy.listings("active", 25, 0); // newest first
  const fresh = page.results.filter((l) => listedAt(l) >= since);
  const linked = await importedMap(c.shop, fresh.map((l) => String(l.listing_id)));
  const todo = fresh.filter((l) => !linked[String(l.listing_id)]).reverse(); // oldest first

  let imported = 0;
  for (const l of todo.slice(0, AUTO_IMPORT_PER_RUN)) {
    const result = await importListing(c.admin, c.etsy, c.shop, String(l.listing_id), settings, c.ctx);
    if (result.ok) {
      imported++;
      await logEvent(c.shop, true, `New Etsy listing imported: ${result.title}.`);
    } else {
      await logProblemOnce(c.shop, `Couldn’t import the new Etsy listing ${decodeEntities(l.title)}: ${result.error}`);
    }
  }
  // More waiting than one run takes: look again next run instead of in 15 minutes.
  if (todo.length <= AUTO_IMPORT_PER_RUN)
    await prisma.importSettings.update({ where: { shop: c.shop }, data: { autoImportCheckedAt: now } });
  return imported;
}

// ---------- The scheduled run ----------

const errorText = (e: unknown) =>
  e instanceof EtsyError && e.reconnect
    ? "Etsy signed MakerMove out. Reconnect Etsy on the home page to keep syncing."
    : e instanceof Error
      ? e.message
      : "Sync failed";

export async function runSync({ budgetMs = 50_000 } = {}) {
  const started = Date.now();
  const left = () => budgetMs - (Date.now() - started);
  const contexts = new Map<string, Promise<ShopSync | null>>();
  const ctxFor = (shop: string) => {
    if (!contexts.has(shop)) contexts.set(shop, shopSync(shop));
    return contexts.get(shop)!;
  };
  const summary = {
    shopsChecked: 0,
    orderLines: 0,
    ordersCopied: 0,
    listingsUpdated: 0,
    listingsImported: 0,
    reviewProducts: 0,
    errors: 0,
  };

  // 1. Etsy sales first, so stock sent to Etsy below already includes them.
  const shops = await prisma.exportSettings.findMany({ where: { syncStock: true }, select: { shop: true } });
  for (const { shop } of shops) {
    if (left() < 20_000) break;
    try {
      const c = await ctxFor(shop);
      if (!c) continue;
      summary.orderLines += await pollSales(c);
      summary.shopsChecked++;
    } catch (e) {
      summary.errors++;
      console.error(`Checking Etsy sales for ${shop} failed`, e);
      await logProblemOnce(shop, `Couldn’t check Etsy for new sales: ${errorText(e)}`);
    }
  }

  // 1b. Etsy orders → Shopify orders.
  const orderShops = await prisma.exportSettings.findMany({ where: { syncOrders: true }, select: { shop: true } });
  for (const { shop } of orderShops) {
    if (left() < 25_000) break;
    try {
      const c = await ctxFor(shop);
      if (c) summary.ordersCopied += await pollOrders(c);
    } catch (e) {
      summary.errors++;
      console.error(`Copying Etsy orders for ${shop} failed`, e);
      await logProblemOnce(shop, `Couldn’t check Etsy for new orders: ${errorText(e)}`);
    }
  }

  // 2. Listings to update, oldest first.
  while (left() > 10_000) {
    const job = await prisma.syncJob.findFirst({ where: { dueAt: { lte: new Date() } }, orderBy: { dueAt: "asc" } });
    if (!job) break;
    const claimedUntil = new Date(Date.now() + CLAIM_MS);
    const claim = await prisma.syncJob.updateMany({ where: { id: job.id, dueAt: job.dueAt }, data: { dueAt: claimedUntil } });
    if (!claim.count) continue; // another run took it

    try {
      const c = await ctxFor(job.shop);
      const message = c ? await syncProduct(c, job.shopifyProductId) : null;
      // If the product changed again meanwhile, the webhook moved dueAt, and the job stays for next time.
      await prisma.syncJob.deleteMany({ where: { id: job.id, dueAt: claimedUntil } });
      if (message && c) {
        await logEvent(job.shop, !/deleted on Etsy/.test(message), message);
        summary.listingsUpdated++;
      }
    } catch (e) {
      summary.errors++;
      console.error(`Syncing ${job.shopifyProductId} for ${job.shop} failed`, e);
      const attempts = job.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await prisma.syncJob.deleteMany({ where: { id: job.id, dueAt: claimedUntil } });
        const link = await prisma.importedListing.findFirst({ where: { shop: job.shop, shopifyProductId: job.shopifyProductId } });
        await logEvent(job.shop, false, `Couldn’t update the Etsy listing for ${link?.title ?? "a product"}: ${errorText(e)}`);
      } else {
        await prisma.syncJob.updateMany({
          where: { id: job.id, dueAt: claimedUntil },
          data: { attempts, lastError: errorText(e).slice(0, 500), dueAt: new Date(Date.now() + 2 ** attempts * 60_000) },
        });
      }
    }
  }

  // 3. New Etsy listings, for shops with auto-import on.
  const autoShops = await prisma.importSettings.findMany({ where: { autoImport: true } });
  for (const settings of autoShops) {
    if (left() < 25_000) break;
    try {
      const c = await ctxFor(settings.shop);
      if (c) summary.listingsImported += await autoImport(c, settings);
    } catch (e) {
      summary.errors++;
      console.error(`Auto-import for ${settings.shop} failed`, e);
      await logProblemOnce(settings.shop, `Couldn’t check Etsy for new listings: ${errorText(e)}`);
    }
  }

  // 4. Etsy reviews, every few hours.
  const reviewShops = await prisma.importSettings.findMany({
    where: {
      importReviews: true,
      OR: [{ reviewsSyncedAt: null }, { reviewsSyncedAt: { lt: new Date(Date.now() - REVIEWS_INTERVAL_MS) } }],
    },
  });
  for (const settings of reviewShops) {
    if (left() < 20_000) break;
    try {
      const c = await ctxFor(settings.shop);
      if (!c) continue;
      const r = await syncReviews(c.admin, c.etsy, settings.shop, settings.reviewStars);
      summary.reviewProducts += r.products;
    } catch (e) {
      summary.errors++;
      console.error(`Copying Etsy reviews for ${settings.shop} failed`, e);
      // Don't retry every run: wait for the next interval.
      await prisma.importSettings.update({ where: { shop: settings.shop }, data: { reviewsSyncedAt: new Date() } });
      await logProblemOnce(settings.shop, `Couldn’t copy Etsy reviews: ${errorText(e)}`);
    }
  }

  // 5. Housekeeping.
  const cutoff = new Date(Date.now() - RETENTION_MS);
  await prisma.etsySale.deleteMany({ where: { createdAt: { lt: cutoff } } });
  await prisma.syncEvent.deleteMany({ where: { createdAt: { lt: cutoff } } });

  return summary;
}
