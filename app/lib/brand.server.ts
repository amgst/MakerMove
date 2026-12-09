/** Public details shown on the landing, privacy and help pages. Set the env vars on Vercel. */
export const brand = {
  appName: "MakerMove",
  developer: process.env.APP_DEVELOPER_NAME || "Wbify",
  supportEmail: process.env.SUPPORT_EMAIL || "",
  privacyUpdated: "9 December 2026",
};
