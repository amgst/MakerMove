import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  // Webhooks can arrive more than once, so every step must be safe to repeat.
  // Etsy tokens are removed and sync stops right away; import history stays until shop/redact.
  await db.$transaction([
    db.session.deleteMany({ where: { shop } }),
    db.etsyConnection.deleteMany({ where: { shop } }),
    db.etsyOAuthState.deleteMany({ where: { shop } }),
    db.syncJob.deleteMany({ where: { shop } }),
    db.exportSettings.updateMany({ where: { shop }, data: { autoUpdate: false, syncStock: false, syncOrders: false } }),
    db.importSettings.updateMany({ where: { shop }, data: { autoImport: false, importReviews: false } }),
  ]);

  return new Response();
};
