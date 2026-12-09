import type { Config } from "@react-router/dev/config";
import { vercelPreset } from "@vercel/react-router/vite";

export default {
  ssr: true,
  // Only applies the Vercel build output when building on Vercel,
  // so `npm run build` / `npm start` still work locally and in Docker.
  presets: process.env.VERCEL ? [vercelPreset()] : [],
} satisfies Config;
