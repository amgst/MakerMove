/** Values for sending products to Etsy, used by both the server and the browser. */

export const WHO_MADE = [
  { value: "i_did", label: "I did" },
  { value: "collective", label: "A member of my shop" },
  { value: "someone_else", label: "Another company or person" },
] as const;

export const WHEN_MADE = [
  { value: "made_to_order", label: "Made to order" },
  { value: "2020_2026", label: "2020 – 2026" },
  { value: "2010_2019", label: "2010 – 2019" },
  { value: "2007_2009", label: "2007 – 2009" },
  { value: "before_2007", label: "Before 2007" },
  { value: "2000_2006", label: "2000 – 2006 (vintage)" },
  { value: "1990s", label: "1990s (vintage)" },
  { value: "1980s", label: "1980s (vintage)" },
  { value: "1970s", label: "1970s (vintage)" },
  { value: "1960s", label: "1960s (vintage)" },
  { value: "1950s", label: "1950s (vintage)" },
  { value: "1940s", label: "1940s (vintage)" },
  { value: "1930s", label: "1930s (vintage)" },
  { value: "1920s", label: "1920s (vintage)" },
  { value: "1910s", label: "1910s (vintage)" },
  { value: "1900s", label: "1900s (vintage)" },
  { value: "1800s", label: "1800s (vintage)" },
  { value: "1700s", label: "1700s (vintage)" },
  { value: "before_1700", label: "Before 1700 (vintage)" },
] as const;

/** Etsy's listing editor for a listing, where drafts are reviewed and published. */
export const etsyEditUrl = (listingId: string) => `https://www.etsy.com/your/shops/me/listing-editor/edit/${listingId}`;
