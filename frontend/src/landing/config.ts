/**
 * The listing, live and public since 2026-08-17.
 *
 * The id is Google's, not ours, and it is permanent for the life of the item —
 * so it is written here once and imported everywhere rather than repeated.
 */
export const STORE_ID = "efkojikbkmdglnjljmadmoboifjbblkm";
export const STORE_URL = `https://chromewebstore.google.com/detail/${STORE_ID}`;

/**
 * Whether the store serves a build the server accepts. It still serves 0.2.1
 * (checked 2026-12-25) and the server refuses anything under 0.3.0, so until
 * this is true the welcome page (/install) hands out DOWNLOAD_URL with the
 * by-hand steps, and after it, one button to STORE_URL. Turn it on the day the
 * store's own page shows 0.4.0; nothing else needs changing.
 */
export const STORE_READY: boolean = false;

/**
 * The by-hand install, and only a stopgap: it needs Developer mode and does not
 * update itself. The server zips it from `extension/` on request, so it is
 * always the build that server accepts.
 */
export const DOWNLOAD_URL = "/download/breezefill-extension.zip";

/**
 * Where every "get it" control on the site now goes.
 *
 * One funnel, not two. The store link and the Subscribe button used to be
 * separate offers on the same page, which asked a doctor to work out for
 * themselves whether installing meant paying. `#/get` puts the two in order
 * and says which one is required.
 */
export const GET_ROUTE = "/get";

/**
 * ---------------------------------------------------------------------------
 * Two places to drop an asset in
 * ---------------------------------------------------------------------------
 *
 * Put the file in `frontend/public/` and set the path here — `public/` is
 * copied to the site root at build time, so a file at
 * `frontend/public/hero.png` is served as `/hero.png`.
 *
 * Local paths only. The page loads nothing from another origin and there is a
 * test asserting it, so a CDN or a YouTube embed would fail the suite as well
 * as the privacy argument the page makes.
 *
 * Until they are set, the hero falls back to the built-from-markup mock and
 * the video area shows a labelled placeholder.
 */
export const HERO_SHOT = "";
export const DEMO_VIDEO = "";
/** A still shown under the video before it plays. Optional. */
export const DEMO_VIDEO_POSTER = "";

/** 259.99 SGD/month (was 200 until 2026-12-04), stated once so the page and the tests cannot drift apart. The charge itself is the Stripe price STRIPE_PRICE_ID names — change both. */
export const PRICE = { amount: "259.99", currency: "SGD", period: "month" };

/** Where "Talk to us" writes to: the site's one public mailbox. */
export const CONTACT_EMAIL = "privacy@breezefill.com";
