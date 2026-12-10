import { timingSafeEqual } from "node:crypto";
import type { LoaderFunctionArgs } from "react-router";
import { runSync } from "../lib/sync.server";

/**
 * GET /cron/sync — runs automatic sync for every shop (see app/lib/sync.server.ts).
 * Call it every few minutes with the header "Authorization: Bearer <CRON_SECRET>".
 * Vercel Cron sends that header itself when CRON_SECRET is set on the project.
 */

export const config = { maxDuration: 60 };

function authorized(header: string | null, secret: string) {
  const a = Buffer.from(header ?? "");
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return Response.json({ error: "CRON_SECRET is not set." }, { status: 503 });
  if (!authorized(request.headers.get("authorization"), secret)) return new Response("Unauthorized", { status: 401 });

  const summary = await runSync({ budgetMs: 50_000 });
  return Response.json(summary);
};
