import { makeSku, PRICE_ROUNDING } from "../lib/rules";

export type Rules = { priceRounding: string; generateSkus: boolean; skuPrefix: string };

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;

/** Price rounding and SKU generation: the same controls on the import and the Etsy listing settings pages. */
export function RulesFields({
  rules,
  onChange,
  skuDetails,
}: {
  rules: Rules;
  onChange: (rules: Rules) => void;
  skuDetails: string;
}) {
  const example = makeSku(rules.skuPrefix, "Handmade wool scarf", "example", ["Red"]);
  return (
    <s-query-container>
      <s-grid gridTemplateColumns="@container (inline-size > 500px) 1fr 1fr, 1fr" gap="base">
        <s-select
          label="Price rounding"
          details="Applied after the price adjustment."
          value={rules.priceRounding}
          onChange={(e: Event) => onChange({ ...rules, priceRounding: value(e) })}
        >
          {PRICE_ROUNDING.map((r) => (
            <s-option key={r.value} value={r.value}>
              {r.label}
            </s-option>
          ))}
        </s-select>
        <s-stack direction="block" gap="small">
          <s-checkbox
            label="Create SKUs for variants that have none"
            details={skuDetails}
            checked={rules.generateSkus}
            onChange={(e: Event) => onChange({ ...rules, generateSkus: (e.currentTarget as HTMLInputElement).checked })}
          />
          {rules.generateSkus && (
            <s-text-field
              label="SKU prefix"
              details={`Optional, up to 8 letters or numbers. Example: ${example}`}
              value={rules.skuPrefix}
              maxLength={8}
              onInput={(e: Event) => onChange({ ...rules, skuPrefix: value(e) })}
            />
          )}
        </s-stack>
      </s-grid>
    </s-query-container>
  );
}
