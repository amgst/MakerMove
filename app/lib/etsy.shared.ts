/** Values used by both the server and the browser. */
export const LISTING_STATES = ["active", "draft", "inactive", "sold_out", "expired"] as const;
export type ListingState = (typeof LISTING_STATES)[number];

/** The status filter on the listings page: one status, or all of them. */
export const LISTING_FILTERS = ["all", ...LISTING_STATES] as const;
export type ListingFilter = (typeof LISTING_FILTERS)[number];
