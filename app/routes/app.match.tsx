import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { EtsyError, etsyConfigured, etsyFor } from "../lib/etsy.server";
import { findMatches, linkMatches, type MatchSuggestion } from "../lib/matcher.server";
import { etsyEditUrl } from "../lib/export.shared";

const SHOWN_LINKS = 100;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const connected = etsyConfigured() && Boolean(await prisma.etsyConnection.findUnique({ where: { shop: session.shop }, select: { shop: true } }));
  const [links, linkCount] = await Promise.all([
    prisma.importedListing.findMany({
      where: { shop: session.shop, origin: "matched" },
      orderBy: { importedAt: "desc" },
      take: SHOWN_LINKS,
      select: { id: true, etsyListingId: true, shopifyProductId: true, title: true },
    }),
    prisma.importedListing.count({ where: { shop: session.shop, origin: "matched" } }),
  ]);
  return { connected, links, linkCount };
};

type ActionData =
  | { intent: "scan"; scannedAt: number; suggestions: MatchSuggestion[]; unlinkedListings: number; unlinkedProducts: number; error?: undefined }
  | { intent: "link"; linked: number; listingIds: string[]; error?: undefined }
  | { intent: "unlink"; error?: undefined }
  | { intent: string; error: string };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionData> => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent"));

  if (intent === "scan") {
    const etsy = await etsyFor(session.shop);
    if (!etsy) return { intent, error: "Connect your Etsy shop first." };
    try {
      return { intent, scannedAt: Date.now(), ...(await findMatches(admin, etsy, session.shop)) };
    } catch (e) {
      console.error(e);
      return { intent, error: e instanceof EtsyError || e instanceof Error ? e.message : "Couldn’t look for matches." };
    }
  }

  if (intent === "link") {
    let pairs: { listingId: string; productId: string; title: string }[];
    try {
      pairs = (JSON.parse(String(form.get("pairs") || "[]")) as typeof pairs)
        .filter((p) => /^\d+$/.test(String(p.listingId)) && /^gid:\/\/shopify\/Product\/\d+$/.test(String(p.productId)))
        .slice(0, 1000);
    } catch {
      return { intent, error: "Nothing to link." };
    }
    const linked = await linkMatches(session.shop, pairs.map((p) => ({ ...p, title: String(p.title ?? "") })));
    return { intent, linked, listingIds: pairs.map((p) => p.listingId) };
  }

  if (intent === "unlink") {
    // Only links made here: imported or sent products are unlinked by deleting them.
    await prisma.importedListing.deleteMany({ where: { shop: session.shop, id: String(form.get("id")), origin: "matched" } });
    return { intent };
  }

  return { intent, error: "Unknown action." };
};

const numericId = (gid: string) => gid.split("/").pop();

const HOW: Record<MatchSuggestion["how"], string> = { sku: "Same SKU", title: "Same title", similar: "Similar title" };

export default function SmartMatcher() {
  const { connected, links, linkCount } = useLoaderData<typeof loader>();
  const scan = useFetcher<typeof action>();
  const link = useFetcher<typeof action>();
  const unlink = useFetcher<typeof action>();
  const app = useAppBridge();

  const scanned = scan.data?.intent === "scan" && !scan.data.error ? scan.data : null;
  const scannedAt = scanned && "scannedAt" in scanned ? scanned.scannedAt : 0;
  const suggestions = scanned && "suggestions" in scanned ? scanned.suggestions : [];

  // Listings linked since this scan drop out of the list.
  const [done, setDone] = useState<string[]>([]);
  const shown = suggestions.filter((s) => !done.includes(s.listingId));

  // Sure matches start ticked; similar titles are left for the merchant to check. Reset by each new scan.
  const [selection, setSelection] = useState<{ key: number; ids: string[] }>({ key: 0, ids: [] });
  const selected =
    selection.key === scannedAt ? selection.ids : suggestions.filter((s) => s.how !== "similar").map((s) => s.listingId);
  const setSelected = (fn: (ids: string[]) => string[]) => setSelection({ key: scannedAt, ids: fn(selected) });
  const chosen = shown.filter((s) => selected.includes(s.listingId));
  const allSelected = shown.length > 0 && chosen.length === shown.length;

  useEffect(() => {
    if (link.state !== "idle" || link.data?.intent !== "link" || link.data.error) return;
    if ("linked" in link.data) app.toast.show(`${link.data.linked} listing${link.data.linked === 1 ? "" : "s"} linked`);
  }, [link.state, link.data, app]);

  const error = [scan.data, link.data, unlink.data].find((d) => d?.error)?.error;

  if (!connected)
    return (
      <s-page heading="Smart Matcher">
        <s-section>
          <s-paragraph>Connect your Etsy shop on the home page first.</s-paragraph>
          <s-button href="/app">Go to home</s-button>
        </s-section>
      </s-page>
    );

  return (
    <s-page heading="Smart Matcher" inlineSize="base">
      {error && <s-banner tone="critical">{error}</s-banner>}

      <s-section>
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Already selling the same items on Etsy and Shopify? The Smart Matcher finds the Etsy listing for each Shopify
            product by SKU and title and links them, without copying anything. Linked items get stock sync and Etsy
            reviews like imported ones.
          </s-paragraph>
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button
              variant="primary"
              loading={scan.state !== "idle"}
              onClick={() => {
                setDone([]);
                scan.submit({ intent: "scan" }, { method: "post" });
              }}
            >
              {scanned ? "Look again" : "Find matches"}
            </s-button>
            {scan.state !== "idle" && <s-text color="subdued">Reading your Etsy listings and Shopify products…</s-text>}
          </s-stack>
        </s-stack>
      </s-section>

      {scanned && "suggestions" in scanned && (
        <s-section heading={`Suggested matches (${shown.length})`} padding="none">
          {shown.length === 0 ? (
            <s-box padding="base">
              <s-paragraph>
                {suggestions.length
                  ? "All suggested matches are linked."
                  : `No matches found among ${scanned.unlinkedListings} unlinked Etsy listings and ${scanned.unlinkedProducts} unlinked Shopify products. Matching needs the same SKU or a similar title.`}
              </s-paragraph>
            </s-box>
          ) : (
            <>
              <s-box padding="base">
                <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                  <s-text color="subdued">Check “Similar title” matches before linking them.</s-text>
                  <s-button
                    variant="primary"
                    disabled={!chosen.length}
                    loading={link.state !== "idle"}
                    onClick={() => {
                      link.submit(
                        {
                          intent: "link",
                          pairs: JSON.stringify(
                            chosen.map((s) => ({ listingId: s.listingId, productId: s.productId, title: s.productTitle })),
                          ),
                        },
                        { method: "post" },
                      );
                      // Linking skips anything taken meanwhile, so these can leave the list right away.
                      setDone((d) => [...d, ...chosen.map((s) => s.listingId)]);
                    }}
                  >
                    Link selected{chosen.length ? ` (${chosen.length})` : ""}
                  </s-button>
                </s-stack>
              </s-box>
              <s-table>
                <s-table-header-row>
                  <s-table-header>
                    <s-checkbox
                      accessibilityLabel="Select all matches"
                      checked={allSelected}
                      indeterminate={chosen.length > 0 && !allSelected}
                      onChange={(e: Event) =>
                        setSelected(() => ((e.currentTarget as HTMLInputElement).checked ? shown.map((s) => s.listingId) : []))
                      }
                    />
                  </s-table-header>
                  <s-table-header listSlot="primary">Etsy listing</s-table-header>
                  <s-table-header listSlot="secondary">Shopify product</s-table-header>
                  <s-table-header listSlot="inline">Match</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {shown.map((s) => (
                    <s-table-row key={s.listingId}>
                      <s-table-cell>
                        <s-checkbox
                          accessibilityLabel={`Link ${s.listingTitle}`}
                          checked={selected.includes(s.listingId)}
                          onChange={(e: Event) => {
                            const on = (e.currentTarget as HTMLInputElement).checked;
                            setSelected((ids) => (on ? [...ids, s.listingId] : ids.filter((x) => x !== s.listingId)));
                          }}
                        />
                      </s-table-cell>
                      <s-table-cell>
                        <s-grid gridTemplateColumns="auto 1fr" gap="small" alignItems="center">
                          <s-thumbnail src={s.listingImage ?? undefined} alt="" size="small" />
                          <s-stack direction="block" gap="small-300">
                            <s-link href={etsyEditUrl(s.listingId)} target="_blank">
                              {s.listingTitle}
                            </s-link>
                            {s.listingState !== "active" && (
                              <s-text color="subdued">{s.listingState.charAt(0).toUpperCase() + s.listingState.slice(1).replace("_", " ")}</s-text>
                            )}
                          </s-stack>
                        </s-grid>
                      </s-table-cell>
                      <s-table-cell>
                        <s-grid gridTemplateColumns="auto 1fr" gap="small" alignItems="center">
                          <s-thumbnail src={s.productImage ?? undefined} alt="" size="small" />
                          <s-link href={`shopify://admin/products/${numericId(s.productId)}`} target="_blank">
                            {s.productTitle}
                          </s-link>
                        </s-grid>
                      </s-table-cell>
                      <s-table-cell>
                        <s-badge tone={s.how === "similar" ? "warning" : "success"}>
                          {s.how === "similar" ? `${HOW[s.how]} · ${Math.round(s.score * 100)}%` : HOW[s.how]}
                        </s-badge>
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            </>
          )}
        </s-section>
      )}

      <s-section heading={`Linked by the Smart Matcher (${linkCount})`} padding={links.length ? "none" : "base"}>
        {links.length === 0 ? (
          <s-paragraph>Nothing linked yet.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Shopify product</s-table-header>
              <s-table-header listSlot="secondary">Etsy listing</s-table-header>
              <s-table-header listSlot="inline">
                <s-text accessibilityVisibility="exclusive">Actions</s-text>
              </s-table-header>
            </s-table-header-row>
            <s-table-body>
              {links.map((l) => (
                <s-table-row key={l.id}>
                  <s-table-cell>
                    <s-link href={`shopify://admin/products/${numericId(l.shopifyProductId)}`} target="_blank">
                      {l.title}
                    </s-link>
                  </s-table-cell>
                  <s-table-cell>
                    <s-link href={etsyEditUrl(l.etsyListingId)} target="_blank">
                      {l.etsyListingId}
                    </s-link>
                  </s-table-cell>
                  <s-table-cell>
                    <s-button
                      variant="tertiary"
                      tone="critical"
                      loading={unlink.state !== "idle" && unlink.formData?.get("id") === l.id}
                      onClick={() => unlink.submit({ intent: "unlink", id: l.id }, { method: "post" })}
                    >
                      Unlink
                    </s-button>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        {linkCount > links.length && (
          <s-box padding="base">
            <s-text color="subdued">Showing the newest {links.length}.</s-text>
          </s-box>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
