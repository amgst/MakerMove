/** Public details shown on the landing, privacy and help pages. Set the env vars on Vercel. */
export const brand = {
  appName: "MakerMove",
  developer: process.env.APP_DEVELOPER_NAME || "Wbify",
  supportEmail: process.env.SUPPORT_EMAIL || "",
  privacyUpdated: "10 December 2026",
};
