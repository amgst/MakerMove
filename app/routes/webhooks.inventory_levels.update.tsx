import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { enqueueProduct, syncEnabled, wantsSync } from "../lib/sync.server";

/**
 * inventory_levels/update: stock changed at a location. Finds the product and queues its Etsy listing
 * for a stock update when sync is on. /cron/sync does the work.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload, admin } = await authenticate.webhook(request);
  const itemId = (payload as { inventory_item_id?: number | string }).inventory_item_id;
  if (!itemId || !admin || !(await syncEnabled(shop))) return new Response();

  const res = await admin.graphql(
    `#graphql
    query MakerMoveInventoryItemProduct($id: ID!) {
      inventoryItem(id: $id) {
        variants(first: 1) { nodes { product { id } } }
      }
    }`,
    { variables: { id: `gid://shopify/InventoryItem/${itemId}` } },
  );
  const json = (await res.json()) as {
    data?: { inventoryItem: { variants: { nodes: { product: { id: string } }[] } } | null };
  };
  const productId = json.data?.inventoryItem?.variants.nodes[0]?.product.id;
  if (productId && (await wantsSync(shop, productId))) await enqueueProduct(shop, productId);
  return new Response();
};
