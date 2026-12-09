import { PrismaClient } from "@prisma/client";

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient;
}

// Pooled connection preferred at runtime. Neon's Vercel integration may add a
// custom prefix (e.g. SNAP_DATABASE_URL), so variables are matched by suffix.
const find = (suffix: string) =>
  process.env[suffix] ||
  Object.entries(process.env).find(
    ([k, v]) => k.endsWith(`_${suffix}`) && v,
  )?.[1];

const datasourceUrl =
  find("DATABASE_URL") || find("POSTGRES_PRISMA_URL") || find("POSTGRES_URL");

// A serverless Postgres (Neon) may need several seconds to wake up. Prisma's defaults
// (5s connect, 10s pool wait) then fail the request, so allow longer unless the URL says otherwise.
const withTimeouts = (url?: string) => {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has("connect_timeout")) u.searchParams.set("connect_timeout", "20");
    if (!u.searchParams.has("pool_timeout")) u.searchParams.set("pool_timeout", "20");
    return u.toString();
  } catch {
    return url;
  }
};

const create = () => new PrismaClient({ datasourceUrl: withTimeouts(datasourceUrl) });

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = create();
  }
}

const prisma = global.prismaGlobal ?? create();

export default prisma;
