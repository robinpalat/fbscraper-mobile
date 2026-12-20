// Compile-time configuration of FBScraper Mobile.
//
// VAPID_PUBLIC_KEY is the *public* half of the pair generated on the Debian
// machine. Fill it in locally before deploying; never put the private key in
// any frontend file. An empty value keeps the subscription action disabled.

export const APP_NAME = "FBScraper Mobile";

export const VAPID_PUBLIC_KEY =
  "BGEV10Y6msEY3x-1ZPQRoy25b-G5bqJcoA9vpf8-mCRKyQNdOJlSJiT79UvAul4b9wMmwng_qX4crDLaZzH3-Xo";

// Relative on purpose: the PWA must work under a GitHub Pages project subpath
// such as https://robinpalat.github.io/fbscraper-mobile/.
export const SERVICE_WORKER_URL = "./service-worker.js";
export const SERVICE_WORKER_SCOPE = "./";

export const STORAGE_KEYS = Object.freeze({
  deviceId: "fbscraper.device_id",
  deviceName: "fbscraper.device_name",
  imported: "fbscraper.pairing_imported",
});

export function isVapidConfigured(key = VAPID_PUBLIC_KEY) {
  return typeof key === "string" && key.trim().length > 0;
}
