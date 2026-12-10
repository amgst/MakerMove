import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  beginConnect,
  ETSY_SCOPES,
  EtsyError,
  etsyFor,
  type EtsyProcessingProfile,
  type EtsyReturnPolicy,
  type EtsyShippingProfile,
} from "../lib/etsy.server";
import { getExportSettings } from "../lib/exporter.server";
import { recentEvents } from "../lib/sync.server";
import { ORDER_SCOPE, orderAccess } from "../lib/orders.server";
import { WHEN_MADE, WHO_MADE } from "../lib/export.shared";
import { CategoryPicker, type Category } from "../components/CategoryPicker";
import { RulesFields, type Rules } from "../components/RulesFields";
import { parseRules } from "../lib/rules";

const SHIPPING_PROFILES_URL = "https://www.etsy.com/your/shops/me/tools/shipping-profiles";
const SHOP_MANAGER_URL = "https://www.etsy.com/your/shops/me";

// Side by side when there's room, stacked on narrow screens.
const TWO_COLUMNS = "@container (inline-size > 500px) 1fr 1fr, 1fr";
const THREE_COLUMNS = "@container (inline-size > 700px) 1fr 1fr 1fr, @container (inline-size > 500px) 1fr 1fr, 1fr";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const etsy = await etsyFor(session.shop);
  const settings = await getExportSettings(session.shop);
  if (!etsy) return { settings, connected: false as const };

  // Each list loads on its own, so one failing doesn't hide the others.
  const load = async <T,>(fn: () => Promise<{ results: T[] }>) => {
    try {
      return { items: (await fn()).results, error: null as string | null };
    } catch (e) {
      console.error(e);
      return { items: [] as T[], error: e instanceof EtsyError ? e.message : "Couldn’t load this from Etsy." };
    }
  };
  const [shipping, processing, returns, events, access] = await Promise.all([
    load<EtsyShippingProfile>(etsy.shippingProfiles),
    load<EtsyProcessingProfile>(etsy.processingProfiles),
    load<EtsyReturnPolicy>(etsy.returnPolicies),
    recentEvents(session.shop),
    orderAccess(admin).catch((e) => {
      console.error(e);
      return null;
    }),
  ]);

  return {
    settings,
    connected: true as const,
    etsyCurrency: etsy.connection.etsyCurrency,
    canReadOrders: etsy.canReadOrders,
    canCreateOrders: access?.canCreateOrders ?? false,
    shopCurrency: access?.currency ?? null,
    events: events.map((e) => ({ id: e.id, ok: e.ok, message: e.message, at: e.createdAt.toISOString() })),
    shipping: { error: shipping.error, items: shipping.items.map((p) => ({ id: String(p.shipping_profile_id), label: p.title })) },
    processing: processingOptions(processing),
    returns: { error: returns.error, items: returns.items.map((p) => ({ id: String(p.return_policy_id), label: returnLabel(p) })) },
  };
};

function processingOptions({ items, error }: { items: EtsyProcessingProfile[]; error: string | null }) {
  const options = items.flatMap((p) => {
    const id = p.readiness_state_id ?? p.readiness_state_definition_id;
    return id ? [{ id: String(id), label: processingLabel(p) }] : [];
  });
  if (items.length && !options.length) {
    console.error("Etsy processing profiles have no recognised id field:", Object.keys(items[0]));
    return { items: options, error: "Etsy returned your processing profiles in a form MakerMove doesn’t recognise. Contact support." };
  }
  return { items: options, error };
}

function processingLabel(p: EtsyProcessingProfile) {
  const kind = p.readiness_state === "made_to_order" ? "Made to order" : "Ready to ship";
  if (p.processing_days_display_label) return `${kind}: ${p.processing_days_display_label}`;
  const min = p.min_processing_days ?? p.min_processing_time;
  const max = p.max_processing_days ?? p.max_processing_time;
  if (min == null || max == null) return kind;
  const unit = p.min_processing_days == null && p.processing_time_unit === "weeks" ? "weeks" : "days";
  return `${kind}, ${min === max ? min : `${min}–${max}`} ${unit}`;
}

function returnLabel(p: EtsyReturnPolicy) {
  const what = [p.accepts_returns && "returns", p.accepts_exchanges && "exchanges"].filter(Boolean).join(" and ");
  if (!what) return "No returns or exchanges";
  return `Accepts ${what}${p.return_deadline ? ` within ${p.return_deadline} days` : ""}`;
}

const optionalId = (v: FormDataEntryValue | null) => (v && /^\d+$/.test(String(v)) ? String(v) : null);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();

  if (form.get("intent") === "allow-orders") {
    try {
      const url = await beginConnect(session.shop, [ETSY_SCOPES.orders], "/app/export-settings");
      return { ok: false, error: null, url };
    } catch (e) {
      console.error(e);
      return { ok: false, error: e instanceof Error ? e.message : "Something went wrong.", url: null };
    }
  }

  const adj = parseFloat(String(form.get("priceAdjustment") || "0").replace(",", "."));
  if (!Number.isFinite(adj) || adj < -90 || adj > 1000)
    return { ok: false, error: "Price adjustment must be between -90% and 1000%.", url: null };
  const qty = parseInt(String(form.get("untrackedQuantity") || "1"), 10);
  if (!Number.isFinite(qty) || qty < 1 || qty > 999)
    return { ok: false, error: "Quantity for products that don’t track stock must be between 1 and 999.", url: null };

  const whoMade = String(form.get("whoMade"));
  const whenMade = String(form.get("whenMade"));
  const taxonomyId = optionalId(form.get("taxonomyId"));
  const data = {
    whoMade: WHO_MADE.some((o) => o.value === whoMade) ? whoMade : "i_did",
    whenMade: WHEN_MADE.some((o) => o.value === whenMade) ? whenMade : "made_to_order",
    isSupply: form.get("isSupply") === "true",
    taxonomyId: taxonomyId ? Number(taxonomyId) : null,
    taxonomyPath: taxonomyId ? String(form.get("taxonomyPath") || "").slice(0, 500) || null : null,
    shippingProfileId: optionalId(form.get("shippingProfileId")),
    readinessStateId: optionalId(form.get("readinessStateId")),
    returnPolicyId: optionalId(form.get("returnPolicyId")),
    priceAdjustment: Math.round(adj * 100) / 100,
    untrackedQuantity: qty,
    autoUpdate: form.get("autoUpdate") === "true",
    syncStock: form.get("syncStock") === "true",
    syncOrders: form.get("syncOrders") === "true",
    ...parseRules(form),
  };
  const previous = await getExportSettings(session.shop);
  const now = new Date();
  // Turning stock sync on starts from now: earlier Etsy sales are already reflected in both shops.
  const salesCheckedAt = data.syncStock && !previous.syncStock ? { salesCheckedAt: now } : {};
  // Order sync copies only orders placed after it was turned on.
  const ordersSince = data.syncOrders && !previous.syncOrders ? { ordersSince: now, ordersCheckedAt: now } : {};
  await prisma.exportSettings.update({
    where: { shop: session.shop },
    data: { ...data, ...salesCheckedAt, ...ordersSince },
  });
  return { ok: true, error: null, url: null };
};

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const checked = (e: Event) => (e.currentTarget as HTMLInputElement).checked;

export default function ExportSettingsPage() {
  const data = useLoaderData<typeof loader>();
  const { settings } = data;
  const save = useFetcher<typeof action>();
  const app = useAppBridge();

  const [whoMade, setWhoMade] = useState(settings.whoMade);
  const [whenMade, setWhenMade] = useState(settings.whenMade);
  const [isSupply, setIsSupply] = useState(settings.isSupply);
  const [category, setCategory] = useState<Category | null>(
    settings.taxonomyId ? { id: settings.taxonomyId, path: settings.taxonomyPath || `Category ${settings.taxonomyId}` } : null,
  );
  const [shippingProfileId, setShippingProfileId] = useState(settings.shippingProfileId ?? "");
  const [readinessStateId, setReadinessStateId] = useState(settings.readinessStateId ?? "");
  const [returnPolicyId, setReturnPolicyId] = useState(settings.returnPolicyId ?? "");
  const [priceAdjustment, setPriceAdjustment] = useState(String(settings.priceAdjustment));
  const [untrackedQuantity, setUntrackedQuantity] = useState(String(settings.untrackedQuantity));
  const [autoUpdate, setAutoUpdate] = useState(settings.autoUpdate);
  const [syncStock, setSyncStock] = useState(settings.syncStock);
  const [syncOrders, setSyncOrders] = useState(settings.syncOrders);
  const [askingShopify, setAskingShopify] = useState(false);
  const revalidator = useRevalidator();
  const [rules, setRules] = useState<Rules>({
    priceRounding: settings.priceRounding,
    generateSkus: settings.generateSkus,
    skuPrefix: settings.skuPrefix,
  });
  const allow = useFetcher<typeof action>();

  useEffect(() => {
    if (save.state === "idle" && save.data?.ok) app.toast.show("Settings saved");
  }, [save.state, save.data, app]);

  useEffect(() => {
    // Etsy's sign-in page can't open inside the Shopify admin frame, so leave it for the top window.
    if (allow.data?.url) window.open(allow.data.url, "_top");
  }, [allow.data]);

  if (!data.connected) {
    return (
      <s-page heading="Etsy listing settings" inlineSize="base">
        <s-banner tone="warning" heading="Connect your Etsy shop first">
          <s-paragraph>These settings come from your Etsy shop, so connect it on the home page.</s-paragraph>
          <s-button slot="secondary-actions" href="/app">
            Go to home
          </s-button>
        </s-banner>
      </s-page>
    );
  }

  const { shipping, processing, returns } = data;
  // Pick the only choice automatically when there is just one.
  const shippingValue = shippingProfileId || (shipping.items.length === 1 ? shipping.items[0].id : "");
  const processingValue = readinessStateId || (processing.items.length === 1 ? processing.items[0].id : "");

  const submit = () =>
    save.submit(
      {
        whoMade,
        whenMade,
        isSupply: String(isSupply),
        taxonomyId: category ? String(category.id) : "",
        taxonomyPath: category?.path ?? "",
        shippingProfileId: shippingValue,
        readinessStateId: processingValue,
        returnPolicyId,
        priceAdjustment,
        untrackedQuantity,
        autoUpdate: String(autoUpdate),
        syncStock: String(syncStock),
        syncOrders: String(syncOrders),
        priceRounding: rules.priceRounding,
        generateSkus: String(rules.generateSkus),
        skuPrefix: rules.skuPrefix,
      },
      { method: "post" },
    );

  return (
    <s-page heading="Etsy listing settings" inlineSize="base">
      <s-button slot="primary-action" variant="primary" loading={save.state !== "idle"} onClick={submit}>
        Save
      </s-button>

      {save.data?.error && <s-banner tone="critical">{save.data.error}</s-banner>}
      {allow.data?.error && <s-banner tone="critical">{allow.data.error}</s-banner>}

      <s-section heading="Listing details">
        <s-stack direction="block" gap="base">
          <s-query-container>
            <s-grid gridTemplateColumns={TWO_COLUMNS} gap="base">
              <s-select label="Who made them?" value={whoMade} onChange={(e: Event) => setWhoMade(value(e))}>
                {WHO_MADE.map((o) => (
                  <s-option key={o.value} value={o.value}>
                    {o.label}
                  </s-option>
                ))}
              </s-select>
              <s-select label="When were they made?" value={whenMade} onChange={(e: Event) => setWhenMade(value(e))}>
                {WHEN_MADE.map((o) => (
                  <s-option key={o.value} value={o.value}>
                    {o.label}
                  </s-option>
                ))}
              </s-select>
            </s-grid>
          </s-query-container>
          <s-checkbox
            label="These are craft supplies or tools, not finished products"
            checked={isSupply}
            onChange={(e: Event) => setIsSupply(checked(e))}
          />
          <s-divider />
          <CategoryPicker
            value={category}
            onChange={setCategory}
            label="Default Etsy category"
            details="You can pick another category each time you send products."
            columns={2}
          />
          <s-text color="subdued">These apply to every product you send. You can change any listing on Etsy before publishing it.</s-text>
        </s-stack>
      </s-section>

      <s-section heading="Shipping and processing">
        <s-stack direction="block" gap="base">
          {shipping.error && <s-banner tone="critical">{shipping.error}</s-banner>}
          {!shipping.error && shipping.items.length === 0 && (
            <s-banner tone="warning" heading="No shipping profiles on Etsy">
              <s-paragraph>Etsy needs one for every physical listing. Create one on Etsy, then reload this page.</s-paragraph>
              <s-button slot="secondary-actions" href={SHIPPING_PROFILES_URL} target="_blank">
                Open Etsy shipping settings
              </s-button>
            </s-banner>
          )}
          {processing.error && <s-banner tone="critical">{processing.error}</s-banner>}
          {!processing.error && processing.items.length === 0 && (
            <s-banner tone="warning" heading="No processing profiles on Etsy">
              <s-paragraph>
                Etsy needs one (how long you take to make or ship an item) for every physical listing. Create one in Etsy
                Shop Manager, then reload this page.
              </s-paragraph>
              <s-button slot="secondary-actions" href={SHOP_MANAGER_URL} target="_blank">
                Open Etsy Shop Manager
              </s-button>
            </s-banner>
          )}
          {returns.error && <s-banner tone="critical">{returns.error}</s-banner>}

          <s-query-container>
            <s-grid gridTemplateColumns={THREE_COLUMNS} gap="base">
              {shipping.items.length > 0 && (
                <s-select label="Shipping profile" value={shippingValue} onChange={(e: Event) => setShippingProfileId(value(e))}>
                  {!shippingValue && <s-option value="">Choose a shipping profile</s-option>}
                  {shipping.items.map((p) => (
                    <s-option key={p.id} value={p.id}>
                      {p.label}
                    </s-option>
                  ))}
                </s-select>
              )}
              {processing.items.length > 0 && (
                <s-select
                  label="Processing profile"
                  value={processingValue}
                  onChange={(e: Event) => setReadinessStateId(value(e))}
                >
                  {!processingValue && <s-option value="">Choose a processing profile</s-option>}
                  {processing.items.map((p) => (
                    <s-option key={p.id} value={p.id}>
                      {p.label}
                    </s-option>
                  ))}
                </s-select>
              )}
              {!returns.error && (
                <s-select label="Return policy" value={returnPolicyId} onChange={(e: Event) => setReturnPolicyId(value(e))}>
                  <s-option value="">Etsy’s default for your shop</s-option>
                  {returns.items.map((p) => (
                    <s-option key={p.id} value={p.id}>
                      {p.label}
                    </s-option>
                  ))}
                </s-select>
              )}
            </s-grid>
          </s-query-container>
        </s-stack>
      </s-section>

      <s-section heading="Prices and stock">
        <s-query-container>
          <s-grid gridTemplateColumns={TWO_COLUMNS} gap="base">
            <s-number-field
              label="Price adjustment"
              suffix="%"
              details={
                data.etsyCurrency
                  ? `Listed in ${data.etsyCurrency}. Covers Etsy fees or converts currency.`
                  : "Covers Etsy fees or converts currency."
              }
              value={priceAdjustment}
              min={-90}
              max={1000}
              step={0.01}
              onInput={(e: Event) => setPriceAdjustment(value(e))}
            />
            <s-number-field
              label="Quantity when stock isn’t tracked"
              details="Tracked products use their Shopify stock, up to 999."
              value={untrackedQuantity}
              min={1}
              max={999}
              step={1}
              onInput={(e: Event) => setUntrackedQuantity(value(e))}
            />
          </s-grid>
        </s-query-container>
        <s-box paddingBlockStart="base">
          <RulesFields
            rules={rules}
            onChange={setRules}
            skuDetails="The SKUs are used on Etsy only; your Shopify products aren’t changed."
          />
        </s-box>
      </s-section>

      <s-section heading="Automatic sync">
        <s-stack direction="block" gap="base">
          <s-checkbox
            label="Update Etsy listings when products change in Shopify"
            details="Title, description, tags, prices, SKUs and stock of products you sent. Photos aren’t changed."
            checked={autoUpdate}
            onChange={(e: Event) => setAutoUpdate(checked(e))}
          />
          <s-checkbox
            label="Keep stock in sync both ways"
            details="Shopify stock changes go to Etsy; Etsy sales lower Shopify stock at your primary location. Starts when turned on; cancelled Etsy orders aren’t added back."
            checked={syncStock}
            onChange={(e: Event) => setSyncStock(checked(e))}
          />
          <s-checkbox
            label="Copy Etsy orders to Shopify"
            details="Each paid Etsy order becomes a paid Shopify order with its items, shipping address, shipping, discount and tax, so you can fulfil and report on it in Shopify. Starts with orders placed after you turn it on. Doesn’t change stock (that’s stock sync) or email the buyer."
            checked={syncOrders}
            onChange={(e: Event) => setSyncOrders(checked(e))}
          />
          {syncOrders && !data.canCreateOrders && (
            <s-banner tone="warning" heading="Allow MakerMove to create orders in Shopify">
              <s-paragraph>Needed to add your Etsy orders to Shopify.</s-paragraph>
              <s-button
                slot="secondary-actions"
                loading={askingShopify}
                onClick={async () => {
                  setAskingShopify(true);
                  try {
                    await app.scopes.request([ORDER_SCOPE]);
                    revalidator.revalidate();
                  } finally {
                    setAskingShopify(false);
                  }
                }}
              >
                Allow in Shopify
              </s-button>
            </s-banner>
          )}
          {syncOrders && data.shopCurrency && data.etsyCurrency && data.shopCurrency !== data.etsyCurrency && (
            <s-banner tone="critical" heading="Your shops use different currencies">
              <s-paragraph>
                Your Etsy shop sells in {data.etsyCurrency} and your Shopify store uses {data.shopCurrency}. Shopify orders
                must be in the store’s currency, so Etsy orders can’t be copied.
              </s-paragraph>
            </s-banner>
          )}
          {(syncStock || syncOrders) && !data.canReadOrders && (
            <s-banner tone="warning" heading="Allow MakerMove to see Etsy orders">
              <s-paragraph>
                {syncOrders
                  ? "Needed to copy Etsy orders to Shopify and to lower stock when something sells. MakerMove passes the shipping name and address to your Shopify order and doesn’t keep them."
                  : "Needed to lower Shopify stock when something sells on Etsy. MakerMove reads only which items sold and how many."}{" "}
                Save first, then allow it on Etsy.
              </s-paragraph>
              <s-button
                slot="secondary-actions"
                loading={allow.state !== "idle" || Boolean(allow.data?.url)}
                onClick={() => allow.submit({ intent: "allow-orders" }, { method: "post" })}
              >
                Allow on Etsy
              </s-button>
            </s-banner>
          )}
        </s-stack>
      </s-section>

      {data.events.length > 0 && (
        <s-section heading="Recent sync activity">
          <s-stack direction="block" gap="small">
            {data.events.map((e) => (
              <s-stack key={e.id} direction="inline" gap="small" alignItems="center">
                <s-badge tone={e.ok ? "success" : "critical"}>{e.ok ? "Done" : "Problem"}</s-badge>
                <s-text color="subdued">{new Date(e.at).toLocaleString()}</s-text>
                <s-text>{e.message}</s-text>
              </s-stack>
            ))}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
