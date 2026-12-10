import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { enqueueProduct, wantsSync } from "../lib/sync.server";

/**
 * products/update (payload trimmed to id and updated_at in shopify.app.toml).
 * Queues the product's Etsy listing for an update when automatic sync covers it; /cron/sync does the work,
 * so this answers Shopify quickly.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload } = await authenticate.webhook(request);
  const id = (payload as { id?: number | string }).id;
  if (!id) return new Response();

  const productId = `gid://shopify/Product/${id}`;
  if (await wantsSync(shop, productId)) await enqueueProduct(shop, productId);
  return new Response();
};
