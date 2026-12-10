import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { brand } from "../lib/brand.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return { supportEmail: brand.supportEmail, developer: brand.developer };
};

const FAQ = [
  {
    q: "What does MakerMove copy from Etsy?",
    a: "The title, description, photos (up to 20), tags, weight, SKUs, and every variation with its own price and quantity. Etsy’s shipping profiles, reviews and sales history stay on Etsy.",
  },
  {
    q: "Does MakerMove change my Etsy shop?",
    a: "Only if you allow it. Importing needs read-only access. If you choose Send to Etsy and allow MakerMove to create listings, it creates new listings as drafts and edits only the listings it created. It never publishes, deactivates or deletes anything on Etsy.",
  },
  {
    q: "How do I send Shopify products to Etsy?",
    a: "Open Send to Etsy, allow MakerMove to create listings, and fill in Etsy listing settings: who made your items, a category, a shipping profile and, if your shop uses them, a processing profile. Then choose products and an Etsy category and select Send. Each product becomes a draft listing with its photos, description, tags, variations, prices, SKUs and stock.",
  },
  {
    q: "Will sending products to Etsy cost money?",
    a: "Not by itself. MakerMove creates drafts, and Etsy charges its listing fee when you publish a draft on Etsy.",
  },
  {
    q: "Can MakerMove keep Etsy up to date automatically?",
    a: "Yes. In Etsy listing settings, turn on “Update Etsy listings when products change in Shopify” to send changes to title, description, tags, prices, SKUs and stock a few minutes after you make them. Turn on “Keep stock in sync both ways” so Shopify stock changes reach Etsy and Etsy sales lower Shopify stock. Recent sync activity, including any problems, is listed on the same page.",
  },
  {
    q: "How does two-way stock sync work?",
    a: "Shopify’s stock is the reference. When it changes, MakerMove gives the linked Etsy listing the same quantity. Every few minutes MakerMove checks Etsy for new orders and lowers Shopify stock at your primary location by what sold. It starts when you turn it on, ignores cancelled orders, and needs your permission to see Etsy orders. MakerMove reads only which items sold and how many, not buyer details.",
  },
  {
    q: "Why was a product skipped when sending to Etsy?",
    a: "Etsy allows at most 2 options per listing (for example Size and Color), needs at least one item in stock, and has a minimum price. The results list says which rule a product didn’t meet. Products imported from Etsy are already on Etsy, so they can’t be sent back.",
  },
  {
    q: "What happens if I import a listing again?",
    a: "Its Shopify product is updated with the latest title, description, tags, prices, variations and stock from Etsy. Images are only copied the first time, so they aren’t duplicated. If you deleted the product in Shopify, a new one is created.",
  },
  {
    q: "My Etsy shop uses a different currency.",
    a: "Prices are copied as numbers. Set a price adjustment in Import settings to convert them, for example 35% to go from 100 to 135.",
  },
  {
    q: "Where does stock go?",
    a: "Quantities are set at your store’s primary location. Turn off “Copy stock quantities” in Import settings to leave inventory untracked.",
  },
  {
    q: "Can I import my whole shop at once?",
    a: "Yes. Choose a status and select Import all. Keep the page open while it runs: listings are imported a few at a time and you’ll see the progress.",
  },
];

export default function Help() {
  const { supportEmail, developer } = useLoaderData<typeof loader>();

  return (
    <s-page heading="Help" inlineSize="base">
      <s-section heading="Frequently asked questions">
        <s-stack direction="block" gap="base">
          {FAQ.map((item, i) => (
            <s-stack key={item.q} direction="block" gap="small-200">
              {i > 0 && <s-divider />}
              <s-heading>{item.q}</s-heading>
              <s-paragraph>{item.a}</s-paragraph>
            </s-stack>
          ))}
        </s-stack>
      </s-section>

      <s-section heading="Contact support">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Questions, problems or feedback? Get in touch with the {developer} team and we’ll help.
          </s-paragraph>
          {supportEmail ? (
            <s-stack direction="inline" gap="base">
              <s-button variant="primary" icon="email" href={`mailto:${supportEmail}`} target="_blank">
                Email support
              </s-button>
              <s-button href="/privacy" target="_blank">
                Privacy policy
              </s-button>
            </s-stack>
          ) : (
            <s-button href="/privacy" target="_blank">
              Privacy policy
            </s-button>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
