import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useNavigation, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  beginConnect,
  decodeEntities,
  disconnect,
  EtsyError,
  etsyConfigured,
  etsyFor,
  listingsPage,
  money,
} from "../lib/etsy.server";
import { LISTING_FILTERS, type ListingFilter } from "../lib/etsy.shared";
import { importedMap, shopContext } from "../lib/importer.server";

const PAGE_SIZE = 25;
const BATCH = 5; // matches app.import.tsx

const STATE_LABELS: Record<ListingFilter, string> = {
  all: "All",
  active: "Active",
  draft: "Draft",
  inactive: "Inactive",
  sold_out: "Sold out",
  expired: "Expired",
};

type Row = {
  id: string;
  title: string;
  price: number;
  currency: string;
  quantity: number;
  image: string | null;
  url: string;
  hasVariations: boolean;
  productId: string | null;
  origin: string | null;
  state: ListingFilter;
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);
  const param = url.searchParams.get("state") as ListingFilter;
  const state = LISTING_FILTERS.includes(param) ? param : "all";
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);

  const base = { configured: etsyConfigured(), state, page };
  if (!base.configured) return { ...base, connection: null, listings: null };

  const etsy = await etsyFor(shop);
  if (!etsy) return { ...base, connection: null, listings: null };

  const { connection: c } = etsy;
  const [ctx, importedCount] = await Promise.all([
    shopContext(admin),
    prisma.importedListing.count({ where: { shop, origin: "etsy" } }),
  ]);
  const connection = {
    shopName: c.etsyShopName,
    shopUrl: c.etsyShopUrl,
    etsyCurrency: c.etsyCurrency,
    shopCurrency: ctx.currency,
    importedCount,
  };

  try {
    const res = await listingsPage(etsy, state, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    const ids = res.results.map((l) => String(l.listing_id));
    const imported = await importedMap(shop, ids);
    const rows: Row[] = res.results.map((l) => {
      const img = [...(l.images ?? [])].sort((a, b) => a.rank - b.rank)[0];
      return {
        id: String(l.listing_id),
        title: decodeEntities(l.title),
        price: money(l.price),
        currency: l.price?.currency_code || c.etsyCurrency || "USD",
        quantity: l.quantity,
        image: img?.url_570xN ?? null,
        url: l.url,
        hasVariations: l.has_variations,
        productId: imported[String(l.listing_id)]?.productId ?? null,
        origin: imported[String(l.listing_id)]?.origin ?? null,
        state: (LISTING_FILTERS.includes(l.state as ListingFilter) ? l.state : "active") as ListingFilter,
      };
    });
    return { ...base, connection, listings: { rows, count: res.count, error: null as string | null, reconnect: false } };
  } catch (e) {
    console.error(e);
    const reconnect = e instanceof EtsyError && e.reconnect;
    const error = reconnect
      ? "Etsy signed this app out. Reconnect your Etsy shop to continue."
      : e instanceof EtsyError
        ? e.message
        : "Couldn’t load your Etsy listings.";
    return { ...base, connection, listings: { rows: [] as Row[], count: 0, error, reconnect } };
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  try {
    if (intent === "connect") return { url: await beginConnect(session.shop), error: null };
    if (intent === "disconnect") {
      await disconnect(session.shop);
      return { url: null, error: null };
    }
  } catch (e) {
    console.error(e);
    return { url: null, error: e instanceof Error ? e.message : "Something went wrong." };
  }
  return { url: null, error: "Unknown action" };
};

type ImportResult =
  | { listingId: string; ok: true; action: "created" | "updated"; productId: string; title: string }
  | { listingId: string; ok: false; error: string };

const numericId = (gid: string) => gid.split("/").pop();

function formatMoney(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

export default function Index() {
  const data = useLoaderData<typeof loader>();
  const app = useAppBridge();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const connect = useFetcher<typeof action>();
  // Selection belongs to one page of one status, so it clears when either changes.
  const pageKey = `${data.state}|${data.page}`;
  const [selection, setSelection] = useState<{ key: string; ids: string[] }>({ key: pageKey, ids: [] });
  const selected = selection.key === pageKey ? selection.ids : [];
  const setSelected = (next: string[] | ((ids: string[]) => string[])) =>
    setSelection({ key: pageKey, ids: typeof next === "function" ? next(selected) : next });
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [results, setResults] = useState<ImportResult[]>([]);
  const [importError, setImportError] = useState("");

  useEffect(() => {
    // Etsy's sign-in page can't open inside the Shopify admin frame, so leave it for the top window.
    if (connect.data?.url) window.open(connect.data.url, "_top");
  }, [connect.data]);

  const rows = data.listings?.rows ?? [];
  const importing = progress !== null;
  const loading = navigation.state !== "idle";

  const go = (state: string, page: number) => navigate(`/app?state=${state}&page=${page}`);

  async function runImport(ids: string[]) {
    if (!ids.length) return;
    setResults([]);
    setImportError("");
    setProgress({ done: 0, total: ids.length });
    const all: ImportResult[] = [];
    try {
      for (let i = 0; i < ids.length; i += BATCH) {
        const body = new FormData();
        body.set("ids", ids.slice(i, i + BATCH).join(","));
        const res = await fetch("/app/import", { method: "POST", body });
        const json = (await res.json()) as { results?: ImportResult[]; error?: string };
        if (!res.ok || !json.results) throw new Error(json.error || `Import failed (${res.status})`);
        all.push(...json.results);
        setResults([...all]);
        setProgress({ done: Math.min(i + BATCH, ids.length), total: ids.length });
      }
      const ok = all.filter((r) => r.ok).length;
      app.toast.show(`${ok} of ${ids.length} listings imported`, { isError: ok < ids.length });
    } catch (e) {
      setImportError(e instanceof Error ? e.message : "Import failed");
    } finally {
      setProgress(null);
      setSelected([]);
      revalidator.revalidate();
    }
  }

  async function importAll() {
    setImportError("");
    setProgress({ done: 0, total: data.listings?.count ?? 0 });
    try {
      const res = await fetch(`/app/import?state=${data.state}`);
      const json = (await res.json()) as { ids?: string[]; skipped?: number; error?: string };
      if (!res.ok || !json.ids) throw new Error(json.error || "Couldn’t load your Etsy listings.");
      if (!json.ids.length) {
        setProgress(null);
        app.toast.show("Nothing to import: every listing here came from Shopify.");
        return;
      }
      await runImport(json.ids);
    } catch (e) {
      setImportError(e instanceof Error ? e.message : "Import failed");
      setProgress(null);
    }
  }

  if (!data.configured) {
    return (
      <s-page heading="MakerMove">
        <s-banner tone="critical" heading="Etsy isn’t set up yet">
          <s-paragraph>
            Set ETSY_API_KEY, ETSY_SHARED_SECRET and ENCRYPTION_KEY in the app’s environment, then reload this page.
          </s-paragraph>
        </s-banner>
      </s-page>
    );
  }

  if (!data.connection) {
    return (
      <s-page heading="MakerMove">
        {connect.data?.error && <s-banner tone="critical">{connect.data.error}</s-banner>}
        <s-section heading="Connect your Etsy shop">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Sign in to Etsy to give MakerMove read-only access to your listings. You choose which listings to copy into
              Shopify, with their photos, variations, prices and stock. To send Shopify products to Etsy as well, you
              can allow that later from Send to Etsy.
            </s-paragraph>
            <s-stack direction="inline" gap="base">
              <s-button
                variant="primary"
                loading={connect.state !== "idle" || Boolean(connect.data?.url)}
                onClick={() => connect.submit({ intent: "connect" }, { method: "post" })}
              >
                Connect Etsy
              </s-button>
            </s-stack>
            <s-text color="subdued">
              Until you allow it, MakerMove only reads from Etsy and never changes anything in your Etsy shop.
            </s-text>
          </s-stack>
        </s-section>
        <EtsyNotice />
      </s-page>
    );
  }

  const { connection, listings } = data;
  const count = listings?.count ?? 0;
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  // Listings sent from Shopify or linked by the Smart Matcher already have their product; importing would overwrite it.
  const importable = rows.filter((r) => !r.origin || r.origin === "etsy");
  const allSelected = importable.length > 0 && selected.length === importable.length;
  const currencyMismatch =
    connection.etsyCurrency && connection.shopCurrency && connection.etsyCurrency !== connection.shopCurrency;

  return (
    <s-page heading="Etsy listings">
      <s-button slot="secondary-actions" href="/app/settings">
        Import settings
      </s-button>

      {currencyMismatch && (
        <s-banner tone="warning" heading="Different currencies">
          <s-paragraph>
            Your Etsy shop prices in {connection.etsyCurrency} and your Shopify store sells in {connection.shopCurrency}.
            Prices are copied as numbers, so set a price adjustment in{" "}
            <s-link href="/app/settings">Import settings</s-link> to convert them.
          </s-paragraph>
        </s-banner>
      )}

      {listings?.error && (
        <s-banner tone="critical" heading="Couldn’t load your listings">
          <s-paragraph>{listings.error}</s-paragraph>
          {listings.reconnect && (
            <s-button slot="secondary-actions" onClick={() => connect.submit({ intent: "connect" }, { method: "post" })}>
              Reconnect Etsy
            </s-button>
          )}
        </s-banner>
      )}

      {importError && (
        <s-banner tone="critical" heading="Import stopped">
          <s-paragraph>{importError}</s-paragraph>
        </s-banner>
      )}

      {progress && (
        <s-banner tone="info" heading={`Importing ${progress.done} of ${progress.total}…`}>
          <s-paragraph>Keep this page open until the import finishes.</s-paragraph>
        </s-banner>
      )}

      {!progress && results.length > 0 && <Results results={results} />}

      <s-section padding="none">
        <s-box padding="base">
          <s-stack direction="inline" gap="base" alignItems="end" justifyContent="space-between">
            <s-select
              label="Etsy status"
              value={data.state}
              onChange={(e: Event) => go((e.currentTarget as HTMLSelectElement).value, 1)}
            >
              {LISTING_FILTERS.map((s) => (
                <s-option key={s} value={s}>
                  {STATE_LABELS[s]}
                </s-option>
              ))}
            </s-select>
            <s-stack direction="inline" gap="small-200">
              <s-button
                disabled={importing || !count}
                onClick={() => {
                  const what = data.state === "all" ? `all ${count} listings` : `all ${count} ${STATE_LABELS[data.state].toLowerCase()} listings`;
                  if (confirm(`Import ${what}? Listings that came from Shopify are skipped.`)) importAll();
                }}
              >
                Import all ({count})
              </s-button>
              <s-button variant="primary" disabled={importing || !selected.length} loading={importing} onClick={() => runImport(selected)}>
                Import selected{selected.length ? ` (${selected.length})` : ""}
              </s-button>
            </s-stack>
          </s-stack>
        </s-box>

        {rows.length === 0 && !listings?.error ? (
          <s-box padding="base">
            <s-text color="subdued">
              {data.state === "all" ? "Your Etsy shop has no listings." : `No ${STATE_LABELS[data.state].toLowerCase()} listings in your Etsy shop.`}
            </s-text>
          </s-box>
        ) : (
          <s-table
            loading={loading}
            paginate={pages > 1}
            hasPreviousPage={data.page > 1}
            hasNextPage={data.page < pages}
            onPreviousPage={() => go(data.state, data.page - 1)}
            onNextPage={() => go(data.state, data.page + 1)}
          >
            <s-table-header-row>
              <s-table-header>
                <s-checkbox
                  accessibilityLabel="Select all listings on this page"
                  checked={allSelected}
                  indeterminate={selected.length > 0 && !allSelected}
                  onChange={(e: Event) =>
                    setSelected((e.currentTarget as HTMLInputElement).checked ? importable.map((r) => r.id) : [])
                  }
                />
              </s-table-header>
              <s-table-header listSlot="primary">Listing</s-table-header>
              <s-table-header format="currency">Price</s-table-header>
              <s-table-header format="numeric">Quantity</s-table-header>
              <s-table-header listSlot="inline">Shopify</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {rows.map((r) => (
                <s-table-row key={r.id}>
                  <s-table-cell>
                    <s-checkbox
                      accessibilityLabel={`Select ${r.title}`}
                      disabled={Boolean(r.origin && r.origin !== "etsy")}
                      checked={selected.includes(r.id)}
                      onChange={(e: Event) => {
                        const on = (e.currentTarget as HTMLInputElement).checked;
                        setSelected((s) => (on ? [...s, r.id] : s.filter((x) => x !== r.id)));
                      }}
                    />
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small" alignItems="center">
                      <s-thumbnail src={r.image ?? undefined} alt="" size="small" />
                      <s-stack direction="block" gap="small-300">
                        <s-link href={r.url} target="_blank">
                          {r.title}
                        </s-link>
                        {(data.state === "all" || r.hasVariations) && (
                          <s-text color="subdued">
                            {[data.state === "all" && STATE_LABELS[r.state], r.hasVariations && "Has variations"]
                              .filter(Boolean)
                              .join(" · ")}
                          </s-text>
                        )}
                      </s-stack>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{formatMoney(r.price, r.currency)}</s-table-cell>
                  <s-table-cell>{r.quantity}</s-table-cell>
                  <s-table-cell>
                    {r.productId ? (
                      <s-link href={`shopify://admin/products/${numericId(r.productId)}`} target="_blank">
                        <s-badge tone="success">{r.origin === "shopify" ? "From Shopify" : r.origin === "matched" ? "Linked" : "Imported"}</s-badge>
                      </s-link>
                    ) : (
                      <s-badge tone="neutral">Not imported</s-badge>
                    )}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section slot="aside" heading="Etsy shop">
        <s-stack direction="block" gap="base">
          <s-stack direction="block" gap="small-300">
            {connection.shopUrl ? (
              <s-link href={connection.shopUrl} target="_blank">
                {connection.shopName}
              </s-link>
            ) : (
              <s-text type="strong">{connection.shopName}</s-text>
            )}
            <s-text color="subdued">
              {connection.importedCount} listing{connection.importedCount === 1 ? "" : "s"} imported
            </s-text>
            <s-link href="/app/export">Send Shopify products to Etsy</s-link>
          </s-stack>
          <s-button
            tone="critical"
            variant="tertiary"
            loading={connect.state !== "idle" && connect.formData?.get("intent") === "disconnect"}
            onClick={() => {
              if (confirm("Disconnect your Etsy shop? Products already imported stay in Shopify."))
                connect.submit({ intent: "disconnect" }, { method: "post" });
            }}
          >
            Disconnect
          </s-button>
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Importing again">
        <s-paragraph>
          Importing a listing a second time updates its Shopify product — title, description, tags, prices, variants and
          stock — and keeps its images.
        </s-paragraph>
      </s-section>

      <EtsyNotice />
    </s-page>
  );
}

function Results({ results }: { results: ImportResult[] }) {
  const failed = results.filter((r): r is Extract<ImportResult, { ok: false }> => !r.ok);
  const ok = results.length - failed.length;
  return (
    <s-banner tone={failed.length ? "warning" : "success"} heading={`${ok} of ${results.length} listings imported`}>
      {failed.length > 0 && (
        <s-unordered-list>
          {failed.map((f) => (
            <s-list-item key={f.listingId}>
              Listing {f.listingId}: {f.error}
            </s-list-item>
          ))}
        </s-unordered-list>
      )}
    </s-banner>
  );
}

/** Required by the Etsy API Terms of Use for apps that use the Etsy API. */
function EtsyNotice() {
  return (
    <s-box padding="base">
      <s-text color="subdued">
        The term “Etsy” is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified
        by Etsy, Inc.
      </s-text>
    </s-box>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
