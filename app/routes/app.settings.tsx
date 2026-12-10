import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getSettings } from "../lib/importer.server";
import { EtsyError, etsyFor } from "../lib/etsy.server";
import { syncReviews } from "../lib/reviews.server";
import { parseRules } from "../lib/rules";
import { RulesFields, type Rules } from "../components/RulesFields";

/** The theme app block in extensions/etsy-reviews (blocks/etsy-reviews.liquid). */
const REVIEWS_BLOCK = "etsy-reviews";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const [settings, conn] = await Promise.all([
    getSettings(session.shop),
    prisma.etsyConnection.findUnique({ where: { shop: session.shop }, select: { etsyCurrency: true } }),
  ]);
  return {
    settings: { ...settings, reviewsSyncedAt: settings.reviewsSyncedAt?.toISOString() ?? null },
    etsyCurrency: conn?.etsyCurrency ?? null,
    connected: Boolean(conn),
    // eslint-disable-next-line no-undef
    addBlockUrl: `shopify://admin/themes/current/editor?template=product&addAppBlockId=${process.env.SHOPIFY_API_KEY}/${REVIEWS_BLOCK}&target=mainSection`,
  };
};

type ActionData = { ok: boolean; error: string | null; message?: string };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionData> => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();

  if (form.get("intent") === "sync-reviews") {
    const etsy = await etsyFor(session.shop);
    if (!etsy) return { ok: false, error: "Connect your Etsy shop first." };
    const settings = await getSettings(session.shop);
    try {
      const r = await syncReviews(admin, etsy, session.shop, settings.reviewStars);
      const message = r.products
        ? `Copied ${r.reviews} review${r.reviews === 1 ? "" : "s"} to ${r.products} product${r.products === 1 ? "" : "s"}`
        : "No reviews of linked listings found on Etsy";
      return { ok: true, error: null, message };
    } catch (e) {
      console.error(e);
      return { ok: false, error: e instanceof EtsyError || e instanceof Error ? e.message : "Couldn’t copy reviews." };
    }
  }

  const adj = parseFloat(String(form.get("priceAdjustment") || "0").replace(",", "."));
  if (!Number.isFinite(adj) || adj < -90 || adj > 1000)
    return { ok: false, error: "Price adjustment must be between -90% and 1000%." };

  const status = form.get("status") === "ACTIVE" ? "ACTIVE" : "DRAFT";
  const previous = await getSettings(session.shop);
  const autoImport = form.get("autoImport") === "true";
  const data = {
    status,
    publish: status === "ACTIVE" && form.get("publish") === "true",
    syncInventory: form.get("syncInventory") === "true",
    priceAdjustment: Math.round(adj * 100) / 100,
    extraTag: String(form.get("extraTag") || "").trim().slice(0, 40),
    vendor: String(form.get("vendor") || "").trim().slice(0, 255),
    ...parseRules(form),
    autoImport,
    // Turning auto-import on starts from now: existing listings are imported by hand, on the home page.
    ...(autoImport && !previous.autoImport ? { autoImportSince: new Date(), autoImportCheckedAt: null } : {}),
    importReviews: form.get("importReviews") === "true",
    reviewStars: form.get("reviewStars") === "true",
  };
  await prisma.importSettings.update({ where: { shop: session.shop }, data });
  return { ok: true, error: null, message: "Settings saved" };
};

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const checked = (e: Event) => (e.currentTarget as HTMLInputElement).checked;

export default function Settings() {
  const { settings, etsyCurrency, connected, addBlockUrl } = useLoaderData<typeof loader>();
  const save = useFetcher<typeof action>();
  const reviews = useFetcher<typeof action>();
  const app = useAppBridge();
  const [status, setStatus] = useState(settings.status);
  const [publish, setPublish] = useState(settings.publish);
  const [syncInventory, setSyncInventory] = useState(settings.syncInventory);
  const [priceAdjustment, setPriceAdjustment] = useState(String(settings.priceAdjustment));
  const [extraTag, setExtraTag] = useState(settings.extraTag);
  const [vendor, setVendor] = useState(settings.vendor);
  const [rules, setRules] = useState<Rules>({
    priceRounding: settings.priceRounding,
    generateSkus: settings.generateSkus,
    skuPrefix: settings.skuPrefix,
  });
  const [autoImport, setAutoImport] = useState(settings.autoImport);
  const [importReviews, setImportReviews] = useState(settings.importReviews);
  const [reviewStars, setReviewStars] = useState(settings.reviewStars);

  useEffect(() => {
    if (save.state === "idle" && save.data?.ok) app.toast.show(save.data.message ?? "Settings saved");
  }, [save.state, save.data, app]);
  useEffect(() => {
    if (reviews.state === "idle" && reviews.data?.ok) app.toast.show(reviews.data.message ?? "Reviews copied");
  }, [reviews.state, reviews.data, app]);

  const submit = () =>
    save.submit(
      {
        status,
        publish: String(publish),
        syncInventory: String(syncInventory),
        priceAdjustment,
        extraTag,
        vendor,
        priceRounding: rules.priceRounding,
        generateSkus: String(rules.generateSkus),
        skuPrefix: rules.skuPrefix,
        autoImport: String(autoImport),
        importReviews: String(importReviews),
        reviewStars: String(reviewStars),
      },
      { method: "post" },
    );

  const unsavedReviews = importReviews !== settings.importReviews || reviewStars !== settings.reviewStars;

  return (
    <s-page heading="Import settings" inlineSize="base">
      <s-button slot="primary-action" variant="primary" loading={save.state !== "idle"} onClick={submit}>
        Save
      </s-button>

      {save.data?.error && <s-banner tone="critical">{save.data.error}</s-banner>}
      {reviews.data?.error && <s-banner tone="critical">{reviews.data.error}</s-banner>}

      <s-section heading="New products">
        <s-stack direction="block" gap="base">
          <s-query-container>
            <s-grid gridTemplateColumns="@container (inline-size > 500px) 1fr 1fr, 1fr" gap="base">
              <s-select label="Product status" value={status} onChange={(e: Event) => setStatus(value(e))}>
                <s-option value="DRAFT">Draft — review before selling</s-option>
                <s-option value="ACTIVE">Active — ready to sell</s-option>
              </s-select>
              <s-text-field
                label="Vendor"
                details="Leave empty to use your store name."
                value={vendor}
                onInput={(e: Event) => setVendor(value(e))}
              />
            </s-grid>
          </s-query-container>
          <s-checkbox
            label="Publish active products to the Online Store"
            checked={publish}
            disabled={status !== "ACTIVE"}
            onChange={(e: Event) => setPublish(checked(e))}
          />
          <s-text-field
            label="Tag added to imported products"
            details="Etsy tags are always copied. This extra tag makes imported products easy to find."
            value={extraTag}
            onInput={(e: Event) => setExtraTag(value(e))}
          />
        </s-stack>
      </s-section>

      <s-section heading="Prices, SKUs and stock">
        <s-stack direction="block" gap="base">
          <s-number-field
            label="Price adjustment"
            suffix="%"
            details={
              etsyCurrency
                ? `Etsy prices (${etsyCurrency}) are changed by this percentage. Use it for a markup, or to convert currency.`
                : "Etsy prices are changed by this percentage. Use it for a markup, or to convert currency."
            }
            value={priceAdjustment}
            min={-90}
            max={1000}
            step={0.01}
            onInput={(e: Event) => setPriceAdjustment(value(e))}
          />
          <RulesFields
            rules={rules}
            onChange={setRules}
            skuDetails="Etsy listings without SKUs get one in Shopify. Existing SKUs are kept."
          />
          <s-checkbox
            label="Copy stock quantities"
            details="Tracks inventory at your primary location with the quantity from Etsy."
            checked={syncInventory}
            onChange={(e: Event) => setSyncInventory(checked(e))}
          />
        </s-stack>
      </s-section>

      <s-section heading="Automatic import">
        <s-checkbox
          label="Import new Etsy listings automatically"
          details="Active listings you create on Etsy after turning this on are imported within about 15 minutes, with the settings above. Listings sent from Shopify aren’t imported back."
          checked={autoImport}
          disabled={!connected}
          onChange={(e: Event) => setAutoImport(checked(e))}
        />
      </s-section>

      <s-section heading="Etsy reviews">
        <s-stack direction="block" gap="base">
          <s-checkbox
            label="Show Etsy reviews on your Shopify products"
            details="Buyer reviews of imported, sent and linked listings are copied every 6 hours."
            checked={importReviews}
            disabled={!connected}
            onChange={(e: Event) => setImportReviews(checked(e))}
          />
          <s-checkbox
            label="Use them for star ratings"
            details="Fills Shopify’s standard product rating fields, which many themes show as stars and Google can use in search results. Leave this off if another reviews app fills them."
            checked={reviewStars}
            disabled={!importReviews}
            onChange={(e: Event) => setReviewStars(checked(e))}
          />
          {settings.importReviews && (
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-button
                disabled={unsavedReviews}
                loading={reviews.state !== "idle"}
                onClick={() => reviews.submit({ intent: "sync-reviews" }, { method: "post" })}
              >
                Copy reviews now
              </s-button>
              <s-button href={addBlockUrl} target="_blank" variant="tertiary">
                Add the reviews block to your theme
              </s-button>
              <s-text color="subdued">
                {unsavedReviews
                  ? "Save first."
                  : settings.reviewsSyncedAt
                    ? `Last copied ${new Date(settings.reviewsSyncedAt).toLocaleString()}.`
                    : "Not copied yet."}
              </s-text>
            </s-stack>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
