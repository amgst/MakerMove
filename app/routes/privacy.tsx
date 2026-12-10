import type { MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { brand } from "../lib/brand.server";

import styles from "./_index/styles.module.css";

export const loader = () => brand;

export const meta: MetaFunction = () => [{ title: "Privacy policy — MakerMove" }];

export default function Privacy() {
  const { appName, developer, supportEmail, privacyUpdated } = useLoaderData<typeof loader>();
  const contact = supportEmail ? (
    <a href={`mailto:${supportEmail}`}>{supportEmail}</a>
  ) : (
    "the support contact on our Shopify App Store listing"
  );

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <a className={styles.brand} href="/" style={{ color: "inherit", textDecoration: "none" }}>
          {appName}
        </a>
      </header>

      <main>
        <article className={styles.doc}>
          <h1>Privacy policy</h1>
          <p className={styles.updated}>Last updated {privacyUpdated}</p>

          <p>
            {appName} (“the App”) is provided by {developer} (“we”, “us”). The App copies a merchant’s Etsy listings
            into their Shopify store and, if the merchant chooses, sends Shopify products to Etsy as draft listings. This policy explains what information the App collects, how it is used and
            shared, and the choices you have.
          </p>

          <h2>Information we collect</h2>
          <ul>
            <li>
              <strong>Shopify store information.</strong> When you install the App, Shopify gives us your store’s
              domain and an access token so the App can work with your store. We store these to keep you signed in.
            </li>
            <li>
              <strong>Etsy connection.</strong> When you connect Etsy, we store your Etsy user ID, shop ID, shop name,
              shop URL and currency, and the access and refresh tokens Etsy issues. Tokens are encrypted at rest.
            </li>
            <li>
              <strong>Import and listing records.</strong> Your import and Etsy listing settings, and which Etsy listing
              IDs are linked to which Shopify products, so importing or sending again updates the same product or
              listing.
            </li>
            <li>
              <strong>Sync records.</strong> If you turn on stock sync and allow it, the App reads your Etsy orders to see
              which items sold and how many. It keeps the IDs of order lines it has applied, for 30 days, so a sale is
              never counted twice, and a 30-day log of what sync did. It does not store buyers’ names, addresses or
              other details from Etsy orders.
            </li>
            <li>
              <strong>Order records.</strong> If you turn on order sync and allow it, the App reads paid Etsy orders
              (items, prices, shipping, discount, tax, the buyer’s shipping name and address, and any message or gift
              note) and creates the matching order in your Shopify store. The buyer’s name and address go straight to
              that Shopify order; we don’t keep a copy. We keep only which Etsy order ID became which Shopify order ID,
              so an order is never created twice. Buyers’ email addresses are not read, no Shopify customer is created,
              and Shopify sends the buyer nothing.
            </li>
            <li>
              <strong>Etsy reviews.</strong> If you turn on Etsy reviews, the App reads your Etsy shop’s reviews
              (rating, text, date, photo and language, not reviewers’ names or IDs) and saves them on the linked
              products in your Shopify store, where your theme can show them. We don’t keep a copy.
            </li>
          </ul>
          <p>
            Listing content (titles, descriptions, photos, prices, stock) is read from Etsy when you view or import
            listings and written to your Shopify store, or read from your Shopify store and written to Etsy when you send
            products to Etsy; we do not keep a copy. Apart from the order sync described above, which you choose to
            turn on, the App does not access or store information about your customers or orders on Etsy or Shopify.
          </p>

          <h2>How we use information</h2>
          <ul>
            <li>To show your Etsy listings and create or update the matching products in your Shopify store.</li>
            <li>When you send products to Etsy, to create and update the matching draft listings in your Etsy shop.</li>
            <li>If you turn on automatic sync, to keep linked listings’ details and stock in step between both shops.</li>
            <li>If you turn on automatic import, to import new Etsy listings into your Shopify store.</li>
            <li>If you turn on order sync, to create your paid Etsy orders in your Shopify store so you can fulfil them there.</li>
            <li>If you use the Smart Matcher, to compare your Etsy listings’ titles and SKUs with your Shopify products.</li>
            <li>To keep the App secure, fix problems and respond to support requests.</li>
          </ul>

          <h2>Sharing</h2>
          <p>
            We do not sell your information. We share it only with the service providers needed to run the App (our
            hosting and database providers), with Shopify and Etsy as the platforms the App connects, or when required
            by law. The App’s access to Etsy is read-only unless you allow it to create listings; it then edits only the
            listings it created and never publishes or deletes them.
          </p>

          <h2>Retention</h2>
          <p>
            Disconnecting Etsy in the App deletes your Etsy tokens and connection details. When you uninstall the App,
            your store’s session and Etsy connection are deleted, and all remaining data for your store is erased when
            Shopify sends us its data-erasure request after uninstall. You can also revoke the App’s access from your
            Etsy account settings at any time.
          </p>

          <h2>Your rights</h2>
          <p>
            Depending on where you live, you may have the right to access, correct or delete personal information we
            hold about you. To make a request, contact us at {contact}.
          </p>

          <h2>Security</h2>
          <p>
            All traffic to and from the App is encrypted with HTTPS. Etsy tokens are encrypted in our database. Access to
            your Shopify store uses Shopify’s authentication and only the permissions the App needs: products,
            inventory, locations and publishing to sales channels, and creating orders if you turn on order sync.
          </p>

          <h2>Etsy</h2>
          <p>
            The term “Etsy” is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or
            certified by Etsy, Inc.
          </p>

          <h2>Changes</h2>
          <p>
            We may update this policy. We will change the date above when we do, and for significant changes we will
            notify you in the App.
          </p>

          <h2>Contact</h2>
          <p>Questions about this policy or your information: {contact}.</p>
        </article>
      </main>

      <footer className={styles.footer}>
        <span>
          © {new Date().getFullYear()} {developer}
        </span>
      </footer>
    </div>
  );
}
