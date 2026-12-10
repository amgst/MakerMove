import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

/**
 * Mandatory privacy compliance webhooks.
 * authenticate.webhook verifies the HMAC signature and answers 401 if it is invalid.
 *
 * MakerMove stores no customer data: only the shop's session, its Etsy connection,
 * its import and Etsy listing settings, and which Etsy listings are linked to which Shopify products.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);

  switch (topic) {
    case "CUSTOMERS_DATA_REQUEST":
    case "CUSTOMERS_REDACT":
      // No customer data is stored, so there is nothing to export or erase.
      break;
    case "SHOP_REDACT":
      // Sent 48 hours after uninstall: erase everything held for the shop.
      await db.$transaction([
        db.session.deleteMany({ where: { shop } }),
        db.etsyConnection.deleteMany({ where: { shop } }),
        db.etsyOAuthState.deleteMany({ where: { shop } }),
        db.importSettings.deleteMany({ where: { shop } }),
        db.exportSettings.deleteMany({ where: { shop } }),
        db.syncJob.deleteMany({ where: { shop } }),
        db.etsySale.deleteMany({ where: { shop } }),
        db.syncEvent.deleteMany({ where: { shop } }),
        db.importedListing.deleteMany({ where: { shop } }),
      ]);
      break;
  }

  return new Response();
};
