import { decodeEntities, type EtsyMoney, type EtsyReceipt, type EtsyTransaction } from "./etsy.server";
import type { Admin } from "./exporter.server";

/**
 * Etsy orders → Shopify orders. A paid Etsy order (receipt) becomes one Shopify order, marked paid,
 * with the same items, prices, shipping, discount and tax, so it shows up in Shopify for fulfilment and reports.
 *
 * - Lines whose Etsy listing is linked to a Shopify product use that product's variant; others become custom lines.
 * - Etsy variations (including personalization) are kept as line item properties.
 * - Stock is never changed here (inventoryBehaviour BYPASS): lowering stock for Etsy sales is stock sync's job,
 *   so turning both on never counts a sale twice.
 * - The buyer gets no email from Shopify, and no Shopify customer is created: only the shipping name and
 *   address are copied, because the merchant needs them to ship. MakerMove itself doesn't store them.
 */

export const ORDER_SCOPE = "write_orders";
export const ORDER_TAG = "Etsy";
export const orderTag = (receiptId: string | number) => `etsy-order-${receiptId}`;

type UserError = { field?: string[] | null; message: string };

async function gql<T>(admin: Admin, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await admin.graphql(query, { variables });
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  return json.data;
}

/** Whether the merchant has let MakerMove create orders, and the store's currency. */
export async function orderAccess(admin: Admin) {
  const data = await gql<{
    currentAppInstallation: { accessScopes: { handle: string }[] };
    shop: { currencyCode: string };
  }>(
    admin,
    `#graphql
    query MakerMoveOrderAccess {
      currentAppInstallation { accessScopes { handle } }
      shop { currencyCode }
    }`,
  );
  return {
    canCreateOrders: data.currentAppInstallation.accessScopes.some((s) => s.handle === ORDER_SCOPE),
    currency: data.shop.currencyCode,
  };
}

/**
 * Shopify refuses the order for a reason that will repeat for every order until the merchant acts:
 * missing permission, or the app not yet approved for protected customer data.
 */
export const isBlockingOrderError = (e: unknown) =>
  e instanceof Error && /access denied|not approved|protected customer data|write_orders/i.test(e.message);

/** The merchant-facing explanation for a blocking error. */
export const blockingOrderMessage = (e: unknown) =>
  e instanceof Error && /not approved|protected customer data/i.test(e.message)
    ? "Shopify hasn’t approved MakerMove to create orders with customer names and addresses yet, so Etsy orders weren’t copied. They will be once it is."
    : "MakerMove isn’t allowed to create orders in Shopify, so Etsy orders weren’t copied. Allow it in Etsy listing settings.";

// ---------- Building the order ----------

/** Etsy amounts in cents, to add up without rounding errors. */
const cents = (m: EtsyMoney | undefined) => (m && m.divisor ? Math.round((m.amount * 100) / m.divisor) : 0);
const amount = (c: number) => (c / 100).toFixed(2);

export type OrderLine = {
  transaction: EtsyTransaction;
  /** The linked Shopify variant, or null to add the line as a custom item. */
  variantId: string | null;
};

const text = (s: string | null | undefined) => decodeEntities(s ?? "").trim();

/** Etsy gives the buyer's full name in one field; Shopify wants first and last. */
export function splitName(name: string | null | undefined) {
  const parts = text(name).split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstName: "", lastName: parts[0] ?? "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

/** Etsy's state is a code for some countries (US "CA") and a full name for others; Shopify needs a code. */
const provinceCode = (state: string | null | undefined) => {
  const s = text(state);
  return /^[A-Za-z0-9]{1,3}$/.test(s) ? s.toUpperCase() : null;
};

export function shippingAddress(r: EtsyReceipt) {
  const country = text(r.country_iso).toUpperCase();
  if (!text(r.first_line) && !country) return null;
  const province = provinceCode(r.state);
  return {
    address: {
      ...splitName(r.name),
      address1: text(r.first_line) || undefined,
      address2: text(r.second_line) || undefined,
      city: text(r.city) || undefined,
      zip: text(r.zip) || undefined,
      countryCode: /^[A-Z]{2}$/.test(country) ? country : undefined,
      provinceCode: province ?? undefined,
    },
    // A region Shopify can't take as a code goes in the order note instead, so it isn't lost.
    unplacedRegion: !province && text(r.state) ? text(r.state) : null,
  };
}

const lineProperties = (t: EtsyTransaction) =>
  (t.variations ?? [])
    .map((v) => ({ name: text(v.formatted_name), value: text(v.formatted_value) }))
    .filter((p) => p.name && p.value);

/** The orderCreate input for an Etsy order. `currency` is the Shopify store's, which must be the Etsy shop's too. */
export function buildOrder(receipt: EtsyReceipt, lines: OrderLine[], currency: string) {
  const id = receipt.receipt_id;
  const money = (c: number) => ({ shopMoney: { amount: amount(c), currencyCode: currency } });

  const lineItems: Record<string, unknown>[] = lines.map(({ transaction: t, variantId }) => {
    const properties = lineProperties(t);
    const common = {
      quantity: Math.max(1, t.quantity),
      priceSet: money(cents(t.price)),
      requiresShipping: !t.is_digital,
      ...(t.sku?.trim() ? { sku: t.sku.trim() } : {}),
      ...(properties.length ? { properties } : {}),
    };
    return variantId
      ? { variantId, ...common }
      : {
          title: text(t.title).slice(0, 255) || "Etsy item",
          ...(properties.length ? { variantTitle: properties.map((p) => p.value).join(" / ").slice(0, 255) } : {}),
          ...common,
        };
  });

  const itemsTotal = lines.reduce((sum, { transaction: t }) => sum + cents(t.price) * Math.max(1, t.quantity), 0);
  const giftWrap = cents(receipt.gift_wrap_price);
  if (giftWrap > 0) lineItems.push({ title: "Gift wrap", quantity: 1, priceSet: money(giftWrap), requiresShipping: false });

  const discount = Math.min(cents(receipt.discount_amt), itemsTotal);
  const shipping = cents(receipt.total_shipping_cost);
  const tax = cents(receipt.total_tax_cost) + cents(receipt.total_vat_cost);
  const taxBase = itemsTotal - discount + shipping + giftWrap;
  const total = taxBase + tax;
  const physical = lines.some((l) => !l.transaction.is_digital);

  const where = shippingAddress(receipt);
  const note = [
    `Etsy order #${id}`,
    where?.unplacedRegion ? `Region: ${where.unplacedRegion}` : "",
    text(receipt.message_from_buyer) ? `Message from buyer: ${text(receipt.message_from_buyer)}` : "",
    receipt.is_gift ? `Gift${text(receipt.gift_message) ? `, message: ${text(receipt.gift_message)}` : ""}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const createdAt = receipt.created_timestamp ?? receipt.create_timestamp;
  const processedAt = createdAt ? new Date(createdAt * 1000).toISOString() : undefined;

  return {
    lineItems,
    ...(physical || shipping > 0 ? { shippingLines: [{ title: "Etsy shipping", code: "etsy", priceSet: money(shipping) }] } : {}),
    ...(discount > 0 ? { discountCode: { itemFixedDiscountCode: { code: "Etsy discount", amountSet: money(discount) } } } : {}),
    ...(tax > 0
      ? {
          taxLines: [
            {
              title: "Tax collected by Etsy",
              rate: taxBase > 0 ? (tax / taxBase).toFixed(4) : "0",
              priceSet: money(tax),
              channelLiable: true,
            },
          ],
        }
      : {}),
    ...(where && physical ? { shippingAddress: where.address } : {}),
    financialStatus: "PAID",
    transactions: [
      { kind: "SALE", status: "SUCCESS", gateway: "Etsy Payments", amountSet: money(total), ...(processedAt ? { processedAt } : {}) },
    ],
    ...(receipt.is_shipped ? { fulfillmentStatus: "FULFILLED" } : {}),
    ...(processedAt ? { processedAt } : {}),
    sourceIdentifier: String(id),
    sourceUrl: `https://www.etsy.com/your/orders/sold?order_id=${id}`,
    tags: [ORDER_TAG, orderTag(id)],
    note,
  };
}

// ---------- Shopify calls ----------

export async function createOrder(admin: Admin, order: ReturnType<typeof buildOrder>) {
  const data = await gql<{ orderCreate: { order: { id: string; name: string } | null; userErrors: UserError[] } }>(
    admin,
    `#graphql
    mutation MakerMoveEtsyOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
      orderCreate(order: $order, options: $options) {
        order { id name }
        userErrors { field message }
      }
    }`,
    {
      order,
      options: { inventoryBehaviour: "BYPASS", sendReceipt: false, sendFulfillmentReceipt: false },
    },
  );
  const { order: created, userErrors } = data.orderCreate;
  if (userErrors.length) throw new Error(userErrors.map((e) => e.message).join("; "));
  if (!created) throw new Error("Shopify didn’t create the order.");
  return created;
}

/** The Shopify order already made for an Etsy order, if a previous attempt got that far. */
export async function findCopiedOrder(admin: Admin, receiptId: string) {
  const data = await gql<{ orders: { nodes: { id: string; name: string }[] } }>(
    admin,
    `#graphql
    query MakerMoveFindEtsyOrder($query: String!) {
      orders(first: 1, query: $query) { nodes { id name } }
    }`,
    { query: `tag:'${orderTag(receiptId)}'` },
  );
  return data.orders.nodes[0] ?? null;
}
