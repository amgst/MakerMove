import type { LoaderFunctionArgs } from "react-router";

import { login } from "../../shopify.server";

import styles from "../_index/styles.module.css";

// Shopify passes `shop` when the app is opened from the admin or installed: login() then
// redirects to OAuth. Merchants are never asked to type their store domain.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  await login(request);
  return null;
};

export default function Auth() {
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <a className={styles.brand} href="/" style={{ color: "inherit", textDecoration: "none" }}>
          MakerMove
        </a>
      </header>
      <main>
        <section className={styles.hero}>
          <h1 className={styles.heading}>Open MakerMove from Shopify</h1>
          <p className={styles.lead}>
            MakerMove runs inside your Shopify admin. Go to <strong>Apps</strong> in your admin and choose{" "}
            <strong>MakerMove</strong>. If you haven’t installed it yet, install it from the Shopify App Store.
          </p>
        </section>
      </main>
    </div>
  );
}
