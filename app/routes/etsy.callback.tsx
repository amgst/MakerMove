import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { redirect, useLoaderData } from "react-router";
import { completeConnect, EtsyError } from "../lib/etsy.server";

import styles from "./_index/styles.module.css";

/**
 * Etsy redirects here (in the top window) after the merchant approves access.
 * The `state` ties the sign-in to the Shopify store that started it.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const denied = url.searchParams.get("error");

  if (denied) return { error: "Etsy access wasn’t granted. Open the app from your Shopify admin to try again." };
  if (!state || !code) return { error: "This link is missing details from Etsy. Start again from the app." };

  try {
    const { shop, grantedWrite } = await completeConnect(state, code);
    // Someone who just allowed listing creation came from Send to Etsy, so return them there.
    throw redirect(`https://${shop}/admin/apps/${process.env.SHOPIFY_API_KEY}${grantedWrite ? "/app/export" : ""}`);
  } catch (e) {
    if (e instanceof Response) throw e;
    console.error(e);
    return { error: e instanceof EtsyError ? e.message : "Couldn’t connect your Etsy shop. Please try again." };
  }
};

export const meta: MetaFunction = () => [{ title: "Connect Etsy — MakerMove" }];

export default function EtsyCallback() {
  const { error } = useLoaderData<typeof loader>();
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <span className={styles.brand}>MakerMove</span>
      </header>
      <main>
        <section className={styles.hero}>
          <h1 className={styles.heading}>Your Etsy shop wasn’t connected</h1>
          <p className={styles.lead}>{error}</p>
        </section>
      </main>
    </div>
  );
}
