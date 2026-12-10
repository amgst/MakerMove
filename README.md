# MakerMove — Etsy to Shopify importer

Embedded Shopify app (React Router + Prisma/Neon, deploys to Vercel) that copies a merchant's Etsy listings into Shopify, and can send Shopify products to Etsy as draft listings.

- **Connect Etsy** — OAuth 2.0 with PKCE, read-only scopes `listings_r shops_r`. Tokens are AES-256-GCM encrypted and refreshed automatically.
- **Browse listings** — all statuses by default (Etsy lists one status at a time, so "All" reads them in turn: active, draft, inactive, sold out, expired), or one status; 25 per page, showing which are already imported.
- **Import all** skips listings MakerMove created from Shopify products, so a bulk import never overwrites those products.
- **Import** selected listings or the whole shop. Runs in batches of 5 from the browser, so it stays within serverless time limits.
- **What's copied** — title, description, up to 20 images, tags, weight, SKUs, variations (Etsy properties become Shopify options), per-variant price and stock at the primary location.
- **Re-import** updates the same product (matched by `ImportedListing`), keeps variant IDs where the options match, and leaves images alone.
- **Settings** — Draft or Active, publish to Online Store, price adjustment % (for markup or currency conversion), extra tag, vendor, and whether to copy stock.

### Shopify → Etsy (Send to Etsy)

- **Permission** — off by default. The merchant chooses "Allow on Etsy", which reconnects with `listings_w` added. Reconnecting keeps write access once granted (`EtsyConnection.scopes`).
- **Etsy listing settings** — fields Etsy requires that Shopify doesn't have: who made / when made / craft supply, a default category (seller taxonomy), shipping profile, processing profile (readiness state), optional return policy, price adjustment %, and the quantity for products that don't track stock.
- **Send** selected products, or all products matching a search, with an Etsy category chosen per run. Runs in batches of 2 from the browser, because photos upload one at a time.
- **What's sent** — title (cleaned to Etsy's character rules, max 140), description (HTML → plain text), up to 13 valid tags, weight, up to 20 photos, and variants as Etsy custom variations (at most 2 options) with price, stock (max 999) and SKU. `price_on_property` / `quantity_on_property` / `sku_on_property` are worked out from the data.
- **Always drafts** — Etsy charges the listing fee when the merchant publishes, not when MakerMove creates the draft. MakerMove never publishes or deletes.
- **Sending again** updates the same listing (text, tags, inventory) and leaves photos alone. If the listing was deleted on Etsy, a new draft is created.
- Links for both directions live in `ImportedListing` (`origin` = `etsy` or `shopify`), so products imported from Etsy can't be sent back as duplicates, and re-importing a listing that came from Shopify updates the original product.

## Setup

1. **Shopify app**: `npm run config:link` to create or link the app in the Partner Dashboard, then set `application_url` and `redirect_urls` in `shopify.app.toml` to your production URL and run `npm run deploy`.
2. **Etsy app**: create one at <https://www.etsy.com/developers/your-apps>. Add the callback URL `https://<your-app-url>/etsy/callback`. It must match exactly, so use the fixed production URL, not a dev tunnel. Copy the keystring and shared secret.
3. **Environment**: copy `.env.example` → `.env` (or set the values on Vercel). Fill in the Shopify keys, the Neon database URLs, `ETSY_API_KEY`, `ETSY_SHARED_SECRET` and `ENCRYPTION_KEY`.
4. `npm install`, then `npm run setup` to apply the migrations, then `npm run dev`.

## Files

| Path | What it does |
| --- | --- |
| `app/lib/etsy.server.ts` | Etsy OAuth, token refresh, API reads, listing writes, and the category list |
| `app/lib/importer.server.ts` | Etsy listing → Shopify `productSet`, inventory, publishing |
| `app/lib/exporter.server.ts` | Shopify product → Etsy draft listing, inventory, photos |
| `app/routes/app.export.tsx` | Send to Etsy: Shopify products table with search, category and progress |
| `app/routes/app.export-batch.tsx` | Resource route: list matching product IDs (GET), send a batch (POST) |
| `app/routes/app.export-settings.tsx` | Etsy listing settings |
| `app/routes/app.etsy-categories.tsx` | Resource route: Etsy category search for the category picker |
| `app/lib/crypto.server.ts` | Token encryption, PKCE |
| `app/routes/app._index.tsx` | Connect screen and listings table with import progress |
| `app/routes/app.import.tsx` | Resource route: list all IDs (GET), import a batch (POST) |
| `app/routes/app.settings.tsx` | Import settings |
| `app/routes/etsy.callback.tsx` | Etsy OAuth redirect target, sends the merchant back to the Shopify admin |

## Notes

- Etsy's API terms require the trademark notice shown in the app and on the landing page. Keep "Etsy" out of the app name itself and use it only in the subtitle and description (e.g. "MakerMove — Import Etsy listings, photos, variants and stock").
- Etsy apps begin with personal access, which only works for your own Etsy account. Request commercial access from Etsy before other merchants can connect.
