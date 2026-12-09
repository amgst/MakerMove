import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getSettings } from "../lib/importer.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const [settings, conn] = await Promise.all([
    getSettings(session.shop),
    prisma.etsyConnection.findUnique({ where: { shop: session.shop }, select: { etsyCurrency: true } }),
  ]);
  return { settings, etsyCurrency: conn?.etsyCurrency ?? null };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const adj = parseFloat(String(form.get("priceAdjustment") || "0").replace(",", "."));
  if (!Number.isFinite(adj) || adj < -90 || adj > 1000)
    return { ok: false, error: "Price adjustment must be between -90% and 1000%." };

  const status = form.get("status") === "ACTIVE" ? "ACTIVE" : "DRAFT";
  const data = {
    status,
    publish: status === "ACTIVE" && form.get("publish") === "true",
    syncInventory: form.get("syncInventory") === "true",
    priceAdjustment: Math.round(adj * 100) / 100,
    extraTag: String(form.get("extraTag") || "").trim().slice(0, 40),
    vendor: String(form.get("vendor") || "").trim().slice(0, 255),
  };
  await prisma.importSettings.upsert({ where: { shop: session.shop }, create: { shop: session.shop, ...data }, update: data });
  return { ok: true, error: null };
};

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const checked = (e: Event) => (e.currentTarget as HTMLInputElement).checked;

export default function Settings() {
  const { settings, etsyCurrency } = useLoaderData<typeof loader>();
  const save = useFetcher<typeof action>();
  const app = useAppBridge();
  const [status, setStatus] = useState(settings.status);
  const [publish, setPublish] = useState(settings.publish);
  const [syncInventory, setSyncInventory] = useState(settings.syncInventory);
  const [priceAdjustment, setPriceAdjustment] = useState(String(settings.priceAdjustment));
  const [extraTag, setExtraTag] = useState(settings.extraTag);
  const [vendor, setVendor] = useState(settings.vendor);

  useEffect(() => {
    if (save.state === "idle" && save.data?.ok) app.toast.show("Settings saved");
  }, [save.state, save.data, app]);

  const submit = () =>
    save.submit(
      { status, publish: String(publish), syncInventory: String(syncInventory), priceAdjustment, extraTag, vendor },
      { method: "post" },
    );

  return (
    <s-page heading="Import settings" inlineSize="base">
      <s-button slot="primary-action" variant="primary" loading={save.state !== "idle"} onClick={submit}>
        Save
      </s-button>

      {save.data?.error && <s-banner tone="critical">{save.data.error}</s-banner>}

      <s-section heading="New products">
        <s-stack direction="block" gap="base">
          <s-select label="Product status" value={status} onChange={(e: Event) => setStatus(value(e))}>
            <s-option value="DRAFT">Draft — review before selling</s-option>
            <s-option value="ACTIVE">Active — ready to sell</s-option>
          </s-select>
          <s-checkbox
            label="Publish active products to the Online Store"
            checked={publish}
            disabled={status !== "ACTIVE"}
            onChange={(e: Event) => setPublish(checked(e))}
          />
          <s-text-field
            label="Vendor"
            details="Leave empty to use your store name."
            value={vendor}
            onInput={(e: Event) => setVendor(value(e))}
          />
          <s-text-field
            label="Tag added to imported products"
            details="Etsy tags are always copied. This extra tag makes imported products easy to find."
            value={extraTag}
            onInput={(e: Event) => setExtraTag(value(e))}
          />
        </s-stack>
      </s-section>

      <s-section heading="Prices and stock">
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
          <s-checkbox
            label="Copy stock quantities"
            details="Tracks inventory at your primary location with the quantity from Etsy."
            checked={syncInventory}
            onChange={(e: Event) => setSyncInventory(checked(e))}
          />
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
