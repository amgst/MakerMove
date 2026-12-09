// Runs `prisma migrate deploy` using whichever Postgres URL the host provides.
// Neon's Vercel integration may add a custom prefix (e.g. SNAP_DATABASE_URL),
// so variables are matched by suffix. Migrations prefer a direct connection.
import { execSync } from "node:child_process";

const env = process.env;
const find = (suffix) =>
  env[suffix] ||
  Object.entries(env).find(([k, v]) => k.endsWith(`_${suffix}`) && v)?.[1];

const url =
  find("DATABASE_URL_UNPOOLED") ||
  find("POSTGRES_URL_NON_POOLING") ||
  find("DATABASE_URL") ||
  find("POSTGRES_PRISMA_URL") ||
  find("POSTGRES_URL");

if (!url) {
  const found = Object.keys(env).filter((k) => /DATABASE|POSTGRES|PG/.test(k));
  console.error(
    "No Postgres URL found. Connect Neon to this Vercel project (Storage tab) " +
      "for this environment, then redeploy.\n" +
      `Database-looking variables present: ${found.join(", ") || "none"}`,
  );
  process.exit(1);
}

execSync("prisma migrate deploy", {
  stdio: "inherit",
  env: { ...env, DATABASE_URL: url },
});
