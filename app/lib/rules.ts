/** Price rules and SKU generation, shared by imports (Etsy → Shopify) and sends (Shopify → Etsy). Used in the browser too. */

export const PRICE_ROUNDING = [
  { value: "none", label: "No rounding" },
  { value: "99", label: "End in .99 (12.30 → 12.99)" },
  { value: "95", label: "End in .95 (12.30 → 12.95)" },
  { value: "00", label: "Whole number (12.30 → 13.00)" },
] as const;
export type PriceRounding = (typeof PRICE_ROUNDING)[number]["value"];

export const isRounding = (v: string): v is PriceRounding => PRICE_ROUNDING.some((r) => r.value === v);

const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * Apply a percentage adjustment, then rounding. Rounding goes up to the next ending, so it never takes
 * more than a few cents off a price: 12.30 → 12.99 / 12.95 / 13.00; 13.00 → 12.99 / 12.95 / 13.00.
 */
export function applyPriceRule(price: number, percent: number, rounding: string) {
  const p = cents(price * (1 + percent / 100));
  if (p <= 0) return p;
  switch (rounding) {
    case "99":
      return Math.max(0.99, cents(Math.ceil(p) - 0.01));
    case "95":
      return Math.max(0.95, cents(Math.ceil(p) - 0.05));
    case "00":
      return Math.ceil(p);
    default:
      return p;
  }
}

/** Etsy allows SKUs of up to 32 characters; generated ones stay within that so they work in both shops. */
const MAX_SKU = 32;

const clean = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

/** A short, stable code for an id, so two products with similar titles still get different SKUs. */
function code(id: string) {
  let h = 2166136261;
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(36).toUpperCase().padStart(4, "0").slice(-4);
}

/**
 * A readable SKU like "MM-WMPH-7F3A-S-RED": optional prefix, the title's initials, a code from the
 * product/listing id, then the variant's option values. The same inputs always give the same SKU.
 */
export function makeSku(prefix: string, title: string, id: string, optionValues: string[] = []) {
  const initials =
    clean(title)
      .split(" ")
      .filter(Boolean)
      .slice(0, 4)
      .map((w) => w[0])
      .join("") || "SKU";
  const head = [clean(prefix).replace(/ /g, ""), initials, code(id)].filter(Boolean).join("-");
  const values = optionValues
    .filter((v) => v && v !== "Default Title")
    .map((v) => clean(v).replace(/ /g, "").slice(0, 6))
    .filter(Boolean);
  let sku = [head, ...values].join("-");
  if (sku.length > MAX_SKU) sku = sku.slice(0, MAX_SKU).replace(/-+$/, "");
  return sku;
}

/**
 * Fill in missing SKUs (empty strings) with generated ones, keeping every SKU in the list unique.
 * SKUs the merchant already has are never changed.
 */
export function fillSkus(skus: string[], generate: (index: number) => string) {
  const taken = new Set(skus.filter(Boolean));
  return skus.map((s, i) => {
    if (s) return s;
    const base = generate(i);
    let out = base;
    for (let n = 2; taken.has(out); n++) out = `${base.slice(0, MAX_SKU - String(n).length - 1)}-${n}`;
    taken.add(out);
    return out;
  });
}

/** Read the rule fields of a settings form (both settings pages use the same names). */
export function parseRules(form: FormData) {
  const rounding = String(form.get("priceRounding") || "none");
  return {
    priceRounding: isRounding(rounding) ? rounding : "none",
    generateSkus: form.get("generateSkus") === "true",
    skuPrefix: clean(String(form.get("skuPrefix") || "")).replace(/ /g, "-").slice(0, 8),
  };
}
