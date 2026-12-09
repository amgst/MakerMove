import { useEffect, useState } from "react";
import { useFetcher } from "react-router";

export type Category = { id: number; path: string };

/** Search Etsy's categories and choose one. Matches load from /app/etsy-categories as the merchant types. */
export function CategoryPicker({
  value,
  onChange,
  label = "Etsy category",
  details,
}: {
  value: Category | null;
  onChange: (category: Category) => void;
  label?: string;
  details?: string;
}) {
  const search = useFetcher<{ results: Category[]; error?: string }>();
  const [q, setQ] = useState("");

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    const t = setTimeout(() => search.load(`/app/etsy-categories?q=${encodeURIComponent(term)}`), 300);
    return () => clearTimeout(t);
    // search.load is stable enough for this; depending on `search` would reload on every response.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const results = search.data?.results ?? [];
  const options = value ? [value, ...results.filter((r) => r.id !== value.id)] : results;
  const searched = q.trim().length >= 2 && search.state === "idle" && search.data;

  return (
    <s-stack direction="block" gap="small-200">
      <s-search-field
        label="Find an Etsy category"
        placeholder="Earrings, candles, art prints…"
        value={q}
        onInput={(e: Event) => setQ((e.currentTarget as HTMLInputElement).value)}
      />
      <s-select
        label={label}
        details={search.data?.error || details}
        value={value ? String(value.id) : ""}
        disabled={!options.length}
        onChange={(e: Event) => {
          const id = Number((e.currentTarget as HTMLSelectElement).value);
          const chosen = options.find((o) => o.id === id);
          if (chosen) onChange(chosen);
        }}
      >
        {!value && (
          <s-option value="">
            {searched && !results.length ? "No categories match your search" : "Search above, then choose a category"}
          </s-option>
        )}
        {options.map((o) => (
          <s-option key={o.id} value={String(o.id)}>
            {o.path}
          </s-option>
        ))}
      </s-select>
    </s-stack>
  );
}
