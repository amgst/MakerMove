import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { categoryLevels, EtsyError, etsyCategories, etsyFor, searchCategories } from "../lib/etsy.server";

/**
 * Resource route for the category picker.
 * GET ?q=earrings  → up to 30 matching Etsy categories.
 * GET ?browse=123  → the dropdowns from the top-level categories down to category 123 (?browse= for the top level).
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const etsy = await etsyFor(session.shop);
  if (!etsy) return Response.json({ results: [], error: "Connect your Etsy shop first." }, { status: 400 });

  const params = new URL(request.url).searchParams;
  const q = (params.get("q") || "").slice(0, 100);
  try {
    if (params.has("browse")) {
      const id = Number(params.get("browse"));
      return Response.json({ levels: await categoryLevels(etsy, Number.isInteger(id) && id > 0 ? id : null) });
    }
    return Response.json({ results: searchCategories(await etsyCategories(etsy), q) });
  } catch (e) {
    console.error(e);
    const error = e instanceof EtsyError ? e.message : "Couldn’t load Etsy’s categories.";
    return Response.json({ results: [], levels: [], error }, { status: 502 });
  }
};
