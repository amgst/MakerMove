/** Values used by both the server and the browser. */
export const LISTING_STATES = ["active", "draft", "inactive", "sold_out", "expired"] as const;
export type ListingState = (typeof LISTING_STATES)[number];
