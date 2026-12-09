import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { EtsyError, etsyCategories, etsyFor, searchCategories } from "../lib/etsy.server";

/** Resource route: GET ?q=earrings → up to 30 matching Etsy categories, for the category picker. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const etsy = await etsyFor(session.shop);
  if (!etsy) return Response.json({ results: [], error: "Connect your Etsy shop first." }, { status: 400 });

  const q = (new URL(request.url).searchParams.get("q") || "").slice(0, 100);
  try {
    return Response.json({ results: searchCategories(await etsyCategories(etsy), q) });
  } catch (e) {
    console.error(e);
    const error = e instanceof EtsyError ? e.message : "Couldn’t load Etsy’s categories.";
    return Response.json({ results: [], error }, { status: 502 });
  }
};
