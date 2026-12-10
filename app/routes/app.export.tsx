import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useNavigation, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { beginConnect, ETSY_SCOPES, etsyConfigured, etsyFor } from "../lib/etsy.server";
import { getExportSettings, linkedListings, missingText, type ExportResult } from "../lib/exporter.server";
import { etsyEditUrl } from "../lib/export.shared";
import { CategoryPicker, type Category } from "../components/CategoryPicker";

const PAGE_SIZE = 25;
const BATCH = 2; // matches app.export-batch.tsx

type Row = {
  id: string;
  title: string;
  status: string;
  image: string | null;
  price: number;
  currency: string;
  stock: number | null;
  variants: number;
  link: { listingId: string; origin: string } | null;
};

type ProductsPage = {
  products: {
    nodes: {
      id: string;
      title: string;
      status: string;
      totalInventory: number | null;
      tracksInventory: boolean;
      variantsCount: { count: number } | null;
      featuredMedia: { preview: { image: { url: string } | null } | null } | null;
      priceRangeV2: { minVariantPrice: { amount: string; currencyCode: string } };
    }[];
    pageInfo: { hasNextPage: boolean; hasPreviousPage: boolean; startCursor: string | null; endCursor: string | null };
  };
  productsCount: { count: number } | null;
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").slice(0, 200);
  const after = url.searchParams.get("after");
  const before = url.searchParams.get("before");

  if (!etsyConfigured()) return { q, connection: null };
  const etsy = await etsyFor(session.shop);
  if (!etsy) return { q, connection: null };

  const settings = await getExportSettings(session.shop);
  const connection = {
    shopName: etsy.connection.etsyShopName,
    etsyCurrency: etsy.connection.etsyCurrency,
    canWrite: etsy.canWrite,
    missing: missingText(settings),
    defaultCategory: settings.taxonomyId
      ? { id: settings.taxonomyId, path: settings.taxonomyPath || `Category ${settings.taxonomyId}` }
      : null,
  };

  const res = await admin.graphql(
    `#graphql
    query MakerMoveProducts($first: Int, $last: Int, $after: String, $before: String, $query: String) {
      products(first: $first, last: $last, after: $after, before: $before, query: $query, sortKey: UPDATED_AT, reverse: true) {
        nodes {
          id
          title
          status
          totalInventory
          tracksInventory
          variantsCount { count }
          featuredMedia { preview { image { url(transform: { maxWidth: 120 }) } } }
          priceRangeV2 { minVariantPrice { amount currencyCode } }
        }
        pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      }
      productsCount(query: $query) { count }
    }`,
    {
      variables: before
        ? { last: PAGE_SIZE, before, query: q || null }
        : { first: PAGE_SIZE, after: after || null, query: q || null },
    },
  );
  const json = (await res.json()) as { data?: ProductsPage };
  if (!json.data) throw new Response("Couldn’t load your Shopify products.", { status: 502 });

  const { nodes, pageInfo } = json.data.products;
  const links = await linkedListings(
    session.shop,
    nodes.map((n) => n.id),
  );
  const rows: Row[] = nodes.map((n) => ({
    id: n.id,
    title: n.title,
    status: n.status,
    image: n.featuredMedia?.preview?.image?.url ?? null,
    price: parseFloat(n.priceRangeV2.minVariantPrice.amount),
    currency: n.priceRangeV2.minVariantPrice.currencyCode,
    stock: n.tracksInventory ? n.totalInventory : null,
    variants: n.variantsCount?.count ?? 1,
    link: links[n.id] ?? null,
  }));

  return { q, connection, rows, pageInfo, count: json.data.productsCount?.count ?? rows.length };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  if (form.get("intent") !== "allow") return { url: null, error: "Unknown action" };
  try {
    return { url: await beginConnect(session.shop, [ETSY_SCOPES.write], "/app/export"), error: null };
  } catch (e) {
    console.error(e);
    return { url: null, error: e instanceof Error ? e.message : "Something went wrong." };
  }
};

const numericId = (gid: string) => gid.split("/").pop();

function formatMoney(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

export default function SendToEtsy() {
  const data = useLoaderData<typeof loader>();
  const app = useAppBridge();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const allow = useFetcher<typeof action>();
  const [search, setSearch] = useState(data.q);
  // Selection belongs to one page of results, so it clears when the search or page changes.
  const pageKey = `${data.q}|${data.pageInfo?.startCursor ?? ""}`;
  const [selection, setSelection] = useState<{ key: string; ids: string[] }>({ key: pageKey, ids: [] });
  const selected = selection.key === pageKey ? selection.ids : [];
  const setSelected = (next: string[] | ((ids: string[]) => string[])) =>
    setSelection({ key: pageKey, ids: typeof next === "function" ? next(selected) : next });
  const [category, setCategory] = useState<Category | null>(data.connection?.defaultCategory ?? null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [results, setResults] = useState<ExportResult[]>([]);
  const [sendError, setSendError] = useState("");

  useEffect(() => {
    // Etsy's sign-in page can't open inside the Shopify admin frame, so leave it for the top window.
    if (allow.data?.url) window.open(allow.data.url, "_top");
  }, [allow.data]);

  // Search as the merchant types, after a short pause.
  useEffect(() => {
    if (search === data.q) return;
    const t = setTimeout(() => navigate(`/app/export${search ? `?q=${encodeURIComponent(search)}` : ""}`), 400);
    return () => clearTimeout(t);
  }, [search, data.q, navigate]);

  if (!data.connection) {
    return (
      <s-page heading="Send to Etsy">
        <s-banner tone="warning" heading="Connect your Etsy shop first">
          <s-paragraph>Connect the Etsy shop you want to send products to, then come back here.</s-paragraph>
          <s-button slot="secondary-actions" href="/app">
            Go to home
          </s-button>
        </s-banner>
      </s-page>
    );
  }

  const { connection } = data;
  const rows = data.rows ?? [];
  const sending = progress !== null;
  const ready = connection.canWrite && !connection.missing && Boolean(category);
  const sendable = rows.filter((r) => !r.link || r.link.origin === "shopify");
  const allSelected = sendable.length > 0 && selected.length === sendable.length;
  const shopCurrency = rows[0]?.currency;
  const currencyMismatch = connection.etsyCurrency && shopCurrency && connection.etsyCurrency !== shopCurrency;

  async function send(ids: string[]) {
    if (!ids.length || !category) return;
    setResults([]);
    setSendError("");
    setProgress({ done: 0, total: ids.length });
    const all: ExportResult[] = [];
    try {
      for (let i = 0; i < ids.length; i += BATCH) {
        const body = new FormData();
        body.set("ids", ids.slice(i, i + BATCH).join(","));
        body.set("taxonomyId", String(category.id));
        const res = await fetch("/app/export-batch", { method: "POST", body });
        const json = (await res.json()) as { results?: ExportResult[]; error?: string };
        if (!res.ok || !json.results) throw new Error(json.error || `Sending stopped (${res.status})`);
        all.push(...json.results);
        setResults([...all]);
        setProgress({ done: Math.min(i + BATCH, ids.length), total: ids.length });
      }
      const ok = all.filter((r) => r.ok).length;
      app.toast.show(`${ok} of ${ids.length} products sent to Etsy`, { isError: ok < ids.length });
    } catch (e) {
      setSendError(e instanceof Error ? e.message : "Sending stopped");
    } finally {
      setProgress(null);
      setSelected([]);
      revalidator.revalidate();
    }
  }

  async function sendAll() {
    setSendError("");
    setProgress({ done: 0, total: data.count ?? 0 });
    try {
      const res = await fetch(`/app/export-batch?q=${encodeURIComponent(data.q)}`);
      const json = (await res.json()) as { ids?: string[]; error?: string };
      if (!res.ok || !json.ids) throw new Error(json.error || "Couldn’t load your Shopify products.");
      await send(json.ids);
    } catch (e) {
      setSendError(e instanceof Error ? e.message : "Sending stopped");
      setProgress(null);
    }
  }

  if (!connection.canWrite) {
    return (
      <s-page heading="Send to Etsy" inlineSize="base">
        {allow.data?.error && <s-banner tone="critical">{allow.data.error}</s-banner>}
        <s-section heading="Allow MakerMove to create Etsy listings">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Right now MakerMove can only read your Etsy shop ({connection.shopName}). To send Shopify products to
              Etsy, sign in to Etsy again and allow MakerMove to create and edit listings.
            </s-paragraph>
            <s-paragraph>
              MakerMove creates new listings as drafts and only edits listings it created. It never publishes, deletes
              or deactivates anything on Etsy.
            </s-paragraph>
            <s-stack direction="inline" gap="base">
              <s-button
                variant="primary"
                loading={allow.state !== "idle" || Boolean(allow.data?.url)}
                onClick={() => allow.submit({ intent: "allow" }, { method: "post" })}
              >
                Allow on Etsy
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
        <EtsyNotice />
      </s-page>
    );
  }

  return (
    <s-page heading="Send to Etsy">
      <s-button slot="secondary-actions" href="/app/export-settings">
        Etsy listing settings
      </s-button>

      {connection.missing && (
        <s-banner tone="warning" heading="Finish your Etsy listing settings">
          <s-paragraph>Etsy needs {connection.missing} for every listing. Choose them before sending products.</s-paragraph>
          <s-button slot="secondary-actions" href="/app/export-settings">
            Open Etsy listing settings
          </s-button>
        </s-banner>
      )}

      {currencyMismatch && (
        <s-banner tone="warning" heading="Different currencies">
          <s-paragraph>
            Your Shopify store sells in {shopCurrency} and your Etsy shop prices in {connection.etsyCurrency}. Prices
            are copied as numbers, so set a price adjustment in{" "}
            <s-link href="/app/export-settings">Etsy listing settings</s-link> to convert them.
          </s-paragraph>
        </s-banner>
      )}

      {sendError && (
        <s-banner tone="critical" heading="Sending stopped">
          <s-paragraph>{sendError}</s-paragraph>
        </s-banner>
      )}

      {progress && (
        <s-banner tone="info" heading={`Sending ${progress.done} of ${progress.total}…`}>
          <s-paragraph>Keep this page open until it finishes. Photos are uploaded one by one, so this can take a while.</s-paragraph>
        </s-banner>
      )}

      {!progress && results.length > 0 && <Results results={results} />}

      <s-section padding="none">
        <s-box padding="base">
          <s-stack direction="block" gap="base">
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-search-field
                label="Search products"
                placeholder="Title, tag, type or vendor"
                value={search}
                onInput={(e: Event) => setSearch((e.currentTarget as HTMLInputElement).value)}
              />
              <CategoryPicker
                value={category}
                onChange={setCategory}
                label="Etsy category for these products"
                details="New listings get this category. Search to find matching products, then choose their category."
              />
            </s-grid>
            <s-stack direction="inline" gap="small-200" justifyContent="end">
              <s-button
                disabled={sending || !ready || !data.count}
                onClick={() => {
                  const what = data.q ? `all ${data.count} products matching “${data.q}”` : `all ${data.count} products`;
                  if (confirm(`Send ${what} to Etsy as drafts in “${category?.path}”?`)) sendAll();
                }}
              >
                Send all ({data.count})
              </s-button>
              <s-button variant="primary" disabled={sending || !ready || !selected.length} loading={sending} onClick={() => send(selected)}>
                Send selected{selected.length ? ` (${selected.length})` : ""}
              </s-button>
            </s-stack>
          </s-stack>
        </s-box>

        {rows.length === 0 ? (
          <s-box padding="base">
            <s-text color="subdued">{data.q ? "No products match your search." : "Your Shopify store has no products yet."}</s-text>
          </s-box>
        ) : (
          <s-table
            loading={navigation.state !== "idle"}
            paginate={Boolean(data.pageInfo?.hasNextPage || data.pageInfo?.hasPreviousPage)}
            hasPreviousPage={data.pageInfo?.hasPreviousPage}
            hasNextPage={data.pageInfo?.hasNextPage}
            onPreviousPage={() => navigate(`/app/export?q=${encodeURIComponent(data.q)}&before=${data.pageInfo?.startCursor}`)}
            onNextPage={() => navigate(`/app/export?q=${encodeURIComponent(data.q)}&after=${data.pageInfo?.endCursor}`)}
          >
            <s-table-header-row>
              <s-table-header>
                <s-checkbox
                  accessibilityLabel="Select all products on this page"
                  checked={allSelected}
                  indeterminate={selected.length > 0 && !allSelected}
                  onChange={(e: Event) =>
                    setSelected((e.currentTarget as HTMLInputElement).checked ? sendable.map((r) => r.id) : [])
                  }
                />
              </s-table-header>
              <s-table-header listSlot="primary">Product</s-table-header>
              <s-table-header format="currency">Price</s-table-header>
              <s-table-header format="numeric">Stock</s-table-header>
              <s-table-header listSlot="inline">Etsy</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {rows.map((r) => (
                <s-table-row key={r.id}>
                  <s-table-cell>
                    <s-checkbox
                      accessibilityLabel={`Select ${r.title}`}
                      disabled={Boolean(r.link && r.link.origin !== "shopify")}
                      checked={selected.includes(r.id)}
                      onChange={(e: Event) => {
                        const on = (e.currentTarget as HTMLInputElement).checked;
                        setSelected((s) => (on ? [...s, r.id] : s.filter((x) => x !== r.id)));
                      }}
                    />
                  </s-table-cell>
                  <s-table-cell>
                    {/* A grid keeps the thumbnail beside long titles instead of wrapping above them. */}
                    <s-grid gridTemplateColumns="auto 1fr" gap="small" alignItems="center">
                      <s-thumbnail src={r.image ?? undefined} alt="" size="small" />
                      <s-stack direction="block" gap="small-300">
                        <s-link href={`shopify://admin/products/${numericId(r.id)}`} target="_blank">
                          {r.title}
                        </s-link>
                        <s-text color="subdued">
                          {[r.status !== "ACTIVE" && r.status.charAt(0) + r.status.slice(1).toLowerCase(), r.variants > 1 && `${r.variants} variants`]
                            .filter(Boolean)
                            .join(" · ")}
                        </s-text>
                      </s-stack>
                    </s-grid>
                  </s-table-cell>
                  <s-table-cell>{formatMoney(r.price, r.currency)}</s-table-cell>
                  <s-table-cell>{r.stock ?? "Not tracked"}</s-table-cell>
                  <s-table-cell>
                    {r.link?.origin === "etsy" ? (
                      <s-badge tone="info">Imported from Etsy</s-badge>
                    ) : r.link?.origin === "matched" ? (
                      <s-link href={etsyEditUrl(r.link.listingId)} target="_blank">
                        <s-badge tone="info">Linked to Etsy</s-badge>
                      </s-link>
                    ) : r.link ? (
                      <s-link href={etsyEditUrl(r.link.listingId)} target="_blank">
                        <s-badge tone="success">On Etsy</s-badge>
                      </s-link>
                    ) : (
                      <s-badge tone="neutral">Not on Etsy</s-badge>
                    )}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section slot="aside" heading="How it works">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Each product becomes a <s-text type="strong">draft</s-text> listing in {connection.shopName}, with its
            photos, description, tags, variations, prices, SKUs and stock. Review drafts on Etsy and publish them when
            they’re ready.
          </s-paragraph>
          <s-paragraph>
            Etsy charges its listing fee when you publish a draft, not when MakerMove creates it.
          </s-paragraph>
          <s-paragraph>
            Sending a product again updates its Etsy listing with the latest title, description, tags, prices and stock,
            and keeps its photos.
          </s-paragraph>
          <s-paragraph>Etsy allows up to 2 options per listing, so products with 3 options are skipped.</s-paragraph>
        </s-stack>
      </s-section>

      <EtsyNotice />
    </s-page>
  );
}

function Results({ results }: { results: ExportResult[] }) {
  const failed = results.filter((r): r is Extract<ExportResult, { ok: false }> => !r.ok);
  const warned = results.filter((r): r is Extract<ExportResult, { ok: true }> => r.ok && r.warnings.length > 0);
  const ok = results.length - failed.length;
  return (
    <s-banner
      tone={failed.length ? "warning" : warned.length ? "info" : "success"}
      heading={`${ok} of ${results.length} products sent to Etsy`}
    >
      {(failed.length > 0 || warned.length > 0) && (
        <s-unordered-list>
          {failed.map((f) => (
            <s-list-item key={f.productId}>
              Product {numericId(f.productId)}: {f.error}
            </s-list-item>
          ))}
          {warned.map((w) => (
            <s-list-item key={w.productId}>
              <s-link href={etsyEditUrl(w.listingId)} target="_blank">
                {w.title}
              </s-link>
              : {w.warnings.join(" ")}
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
