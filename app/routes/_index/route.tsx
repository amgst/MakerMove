import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { redirect, useLoaderData } from "react-router";
import { brand } from "../../lib/brand.server";

import styles from "./styles.module.css";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);

  // Opened from the Shopify admin: go straight into the app.
  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }

  return { developer: brand.developer, supportEmail: brand.supportEmail };
};

export const meta: MetaFunction = () => [
  { title: "MakerMove — move your Etsy listings to Shopify" },
  {
    name: "description",
    content:
      "Copy your Etsy listings into Shopify with their photos, variations, prices, SKUs and stock. Pick listings one by one or import your whole shop.",
  },
];

const STEPS = [
  { title: "Connect Etsy", text: "Sign in to Etsy and give MakerMove read-only access to your listings." },
  { title: "Pick listings", text: "Browse active, draft, sold out and expired listings, and choose what to bring over." },
  { title: "Import", text: "Products are created in Shopify as drafts or live products, ready to sell." },
];

const FEATURES = [
  { title: "Complete products", text: "Title, description, photos, tags, weight, SKUs and every variation with its own price." },
  { title: "Stock included", text: "Quantities from Etsy are set at your primary location, or skip stock if you prefer." },
  { title: "Re-sync anytime", text: "Import a listing again to update its Shopify product with the latest from Etsy." },
  { title: "Shopify to Etsy too", text: "Send Shopify products to Etsy as draft listings, ready for you to review and publish." },
];

export default function Landing() {
  const { developer, supportEmail } = useLoaderData<typeof loader>();

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <span className={styles.brand}>MakerMove</span>
      </header>

      <main>
        <section className={styles.hero}>
          <h1 className={styles.heading}>Move your Etsy listings to Shopify</h1>
          <p className={styles.lead}>
            MakerMove copies your Etsy listings into your Shopify store — photos, variations, prices and stock — so you can
            open your own store without retyping a single product.
          </p>
          <p className={styles.note}>
            Install MakerMove from the Shopify App Store, then open it from <strong>Apps</strong> in your Shopify admin.
          </p>
        </section>

        <section className={styles.section} aria-labelledby="how">
          <h2 id="how" className={styles.subheading}>How it works</h2>
          <ol className={styles.steps}>
            {STEPS.map((s, i) => (
              <li key={s.title} className={styles.card}>
                <span className={styles.number}>{i + 1}</span>
                <h3 className={styles.cardTitle}>{s.title}</h3>
                <p className={styles.cardText}>{s.text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.section} aria-labelledby="features">
          <h2 id="features" className={styles.subheading}>What gets copied</h2>
          <ul className={styles.features}>
            {FEATURES.map((f) => (
              <li key={f.title} className={styles.card}>
                <h3 className={styles.cardTitle}>{f.title}</h3>
                <p className={styles.cardText}>{f.text}</p>
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer className={styles.footer}>
        <span>
          © {new Date().getFullYear()} {developer}. The term “Etsy” is a trademark of Etsy, Inc. This application uses
          the Etsy API but is not endorsed or certified by Etsy, Inc.
        </span>
        <nav className={styles.footerLinks} aria-label="Legal">
          <a href="/privacy">Privacy policy</a>
          {supportEmail && <a href={`mailto:${supportEmail}`}>Support</a>}
        </nav>
      </footer>
    </div>
  );
}
