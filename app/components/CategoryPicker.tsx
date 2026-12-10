import { useEffect, useState } from "react";
import { useFetcher } from "react-router";

export type Category = { id: number; path: string };

type Option = { id: number; name: string; path: string; hasChildren: boolean };
type Level = { options: Option[]; selected: number | null };

/**
 * Choose an Etsy category by browsing it level by level (Jewelry → Earrings → Stud earrings),
 * or by searching. Data comes from /app/etsy-categories.
 */
export function CategoryPicker({
  value,
  onChange,
  label = "Etsy category",
  details,
  columns = 1,
}: {
  value: Category | null;
  onChange: (category: Category) => void;
  label?: string;
  details?: string;
  /** 2: search and dropdowns side by side when there's room (stacked on narrow screens). */
  columns?: 1 | 2;
}) {
  const browse = useFetcher<{ levels: Level[]; error?: string }>();
  const search = useFetcher<{ results: Category[]; error?: string }>();
  const [q, setQ] = useState("");
  const searching = q.trim().length >= 2;

  // Load the dropdowns leading to the chosen category (or the top level when none is chosen).
  useEffect(() => {
    browse.load(`/app/etsy-categories?browse=${value?.id ?? ""}`);
    // browse.load changes identity on every render; reload only when the category changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value?.id]);

  useEffect(() => {
    if (!searching) return;
    const t = setTimeout(() => search.load(`/app/etsy-categories?q=${encodeURIComponent(q.trim())}`), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const levels = browse.data?.levels ?? [];
  const results = search.data?.results ?? [];
  const error = browse.data?.error || search.data?.error;

  const pick = (category: Category) => {
    setQ("");
    onChange(category);
  };

  const fields = (
    <>
      <s-search-field
        label="Search Etsy categories"
        placeholder="Earrings, candles, phone cases…"
        value={q}
        onInput={(e: Event) => setQ((e.currentTarget as HTMLInputElement).value)}
      />

      {searching ? (
        <s-select
          label="Matching categories"
          details={error || "Choose one to use it, or clear the search to browse instead."}
          value=""
          disabled={!results.length}
          onChange={(e: Event) => {
            const id = Number((e.currentTarget as HTMLSelectElement).value);
            const chosen = results.find((r) => r.id === id);
            if (chosen) pick(chosen);
          }}
        >
          <s-option value="">
            {search.state !== "idle"
              ? "Searching…"
              : results.length
                ? `${results.length} matching categories — choose one`
                : "No categories match your search"}
          </s-option>
          {results.map((r) => (
            <s-option key={r.id} value={String(r.id)}>
              {r.path}
            </s-option>
          ))}
        </s-select>
      ) : (
        <>
          {levels.length === 0 && (
            <s-text color="subdued">{error || (browse.state !== "idle" ? "Loading Etsy categories…" : "")}</s-text>
          )}
          {levels.map((level, i) => {
            const parent = i > 0 ? levels[i - 1].options.find((o) => o.id === levels[i - 1].selected) : null;
            const last = i === levels.length - 1;
            return (
              <s-select
                key={`${i}-${parent?.id ?? "top"}`}
                label={i === 0 ? label : "Subcategory"}
                details={last ? error || details : undefined}
                value={level.selected ? String(level.selected) : ""}
                disabled={browse.state !== "idle"}
                onChange={(e: Event) => {
                  const id = Number((e.currentTarget as HTMLSelectElement).value);
                  const chosen = level.options.find((o) => o.id === id);
                  // "All of …" keeps the parent category.
                  if (chosen) pick({ id: chosen.id, path: chosen.path });
                  else if (parent) pick({ id: parent.id, path: parent.path });
                }}
              >
                {i === 0 ? (
                  !level.selected && <s-option value="">Choose a category</s-option>
                ) : (
                  <s-option value="">{parent ? `All of ${parent.name}` : "Any"}</s-option>
                )}
                {level.options.map((o) => (
                  <s-option key={o.id} value={String(o.id)}>
                    {o.hasChildren ? `${o.name} ›` : o.name}
                  </s-option>
                ))}
              </s-select>
            );
          })}
        </>
      )}
    </>
  );

  if (columns === 2)
    return (
      <s-query-container>
        <s-grid gridTemplateColumns="@container (inline-size > 500px) 1fr 1fr, 1fr" gap="base" alignItems="start">
          {fields}
        </s-grid>
      </s-query-container>
    );
  return (
    <s-stack direction="block" gap="small-200">
      {fields}
    </s-stack>
  );
}
