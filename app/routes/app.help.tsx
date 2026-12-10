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
    a: "The title, description, photos (up to 20), the listing video, tags, weight, SKUs, and every variation with its own price and quantity. Etsy reviews can be shown on your products too (see below). Etsy’s shipping profiles and sales history stay on Etsy.",
  },
  {
    q: "I already sell the same items on both. Do I have to import them?",
    a: "No. Open Smart Matcher and select Find matches. It pairs each Etsy listing with the Shopify product that has the same SKU or title, and suggests similar titles for you to check. Linked items aren’t copied or changed, but get stock sync and Etsy reviews. You can unlink them on the same page.",
  },
  {
    q: "Can new Etsy listings come to Shopify automatically?",
    a: "Yes. Turn on “Import new Etsy listings automatically” in Import settings. Active listings you create on Etsy from then on are imported within about 15 minutes, with your import settings. Listings you sent from Shopify aren’t imported back.",
  },
  {
    q: "How do Etsy reviews appear on my store?",
    a: "Turn on “Show Etsy reviews on your Shopify products” in Import settings, then select “Add the reviews block to your theme” and save the theme. Reviews of imported, sent and linked listings are copied every 6 hours, or straight away with “Copy reviews now”. With star ratings on, MakerMove also fills Shopify’s standard rating fields, which many themes show as stars. Reviewers’ names aren’t copied.",
  },
  {
    q: "Can prices end in .99, and can MakerMove create SKUs?",
    a: "Yes. In Import settings and in Etsy listing settings you can round prices up to end in .99 or .95 or to a whole number, after the price adjustment. You can also have SKUs created for variants that have none, with an optional prefix. When sending to Etsy, generated SKUs are used on Etsy only.",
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
    q: "Can Etsy orders show up in Shopify?",
    a: "Yes. In Etsy listing settings, turn on “Copy Etsy orders to Shopify” and allow MakerMove to see Etsy orders and to create orders in Shopify. Every few minutes, each new paid Etsy order becomes a paid Shopify order tagged “Etsy”, with its items, shipping address, shipping, discount, tax and the buyer’s message. Items linked to a Shopify product use that product; others are added as custom items. Orders already shipped on Etsy arrive marked fulfilled. It starts with orders placed after you turn it on. It doesn’t email the buyer or change stock: turn on stock sync for that. Your Etsy shop and Shopify store must use the same currency.",
  },
  {
    q: "How does two-way stock sync work?",
    a: "Shopify’s stock is the reference. When it changes, MakerMove gives the linked Etsy listing the same quantity. Every few minutes MakerMove checks Etsy for new orders and lowers Shopify stock at your primary location by what sold. It starts when you turn it on, ignores cancelled orders, and needs your permission to see Etsy orders. MakerMove reads only which items sold and how many, not buyer details.",
  },
  {
    q: "Why was a product skipped when sending to Etsy?",
    a: "Etsy allows at most 2 options per listing (for example Size and Color), needs at least one item in stock, and has a minimum price. The results list says which rule a product didn’t meet. Products imported from Etsy, or linked by the Smart Matcher, are already on Etsy, so they can’t be sent again.",
  },
  {
    q: "What happens if I import a listing again?",
    a: "Its Shopify product is updated with the latest title, description, tags, prices, variations and stock from Etsy. Photos and the video are only copied the first time, so they aren’t duplicated. If you deleted the product in Shopify, a new one is created.",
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
