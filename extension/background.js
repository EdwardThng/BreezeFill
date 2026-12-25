/**
 * BreezeFill service worker.
 *
 * ---------------------------------------------------------------------------
 * Why this file is nearly empty, and should stay that way
 * ---------------------------------------------------------------------------
 *
 * The obvious MV3 shape is a service worker acting as a message broker between
 * the side panel and the injected content script. That would be wrong here on
 * two counts.
 *
 * First, it is unnecessary. The side panel is an extension page, so it already
 * has the full extension API surface — it can call `chrome.scripting`,
 * `chrome.tabs`, and `chrome.permissions` itself. Routing through here would
 * add a hop and no capability.
 *
 * Second, and worse, it would put patient data somewhere it does not need to
 * be. An MV3 service worker is evicted after about thirty seconds idle and
 * restarted on demand, so a broker holding a clinical note either loses it
 * mid-claim or has to persist it to survive — and persisting it means
 * `chrome.storage`, which means patient data on disk. Neither is acceptable.
 *
 * The note lives in the panel's memory for exactly as long as the doctor has
 * the panel open, and nowhere else. Keeping this worker stateless is what
 * makes that true. If something here ever needs to remember a value between
 * two events, that is the signal it belongs in the panel instead.
 *
 * ---------------------------------------------------------------------------
 * Opening the panel, and the call that is deliberately absent
 * ---------------------------------------------------------------------------
 *
 * The one-liner for this is `setPanelBehavior({ openPanelOnActionClick: true })`
 * and it does open the panel. But Chrome then handles the toolbar click
 * itself, `action.onClicked` never fires, and — the part that matters — the
 * click does not count as invoking the extension, so **no `activeTab` is
 * granted**. The panel opens and cannot touch the tab beside it. Verified on
 * Chrome 150: the panel reported "no access to this tab" on a page the doctor
 * was plainly looking at.
 *
 * Taking the click here instead is what earns the grant. An `action.onClicked`
 * handler is the canonical `activeTab` trigger, and opening the panel from
 * inside it keeps the same single click. The grant lasts until that tab
 * navigates or closes, which is the whole claim.
 *
 * There is no `setPanelBehavior({ openPanelOnActionClick: false })` call to
 * match. `false` is already the default, so it cannot help a clean install,
 * and it threw `Error: No SW` on Chrome 150 from the worker's top level *and*
 * from `onInstalled` — the side panel API refuses to attach a behaviour to a
 * worker it does not consider active, and there is no reliable moment at which
 * it does. Since the default is correct, the call was pure liability: an error
 * on every start, fixing nothing.
 *
 * The consequence to know: a stored `true` from an earlier build is cleared by
 * removing the extension and loading it again, not by calling this API. If the
 * panel ever opens without the listener below running, that flag is the reason.
 */

/**
 * The window the site last opened the panel in, until that panel loads and
 * asks: a moment later, with this worker still awake from the click. If the
 * worker is gone by then the panel shows its first question, as it does for the
 * icon. A window id and a time, and it must never hold more than that.
 */
let openedFromSite = null;
const SITE_OPEN_MS = 10_000;

chrome.action.onClicked.addListener((tab) => {
  openedFromSite = null;
  // Must stay synchronous with the click: `sidePanel.open` requires the user
  // gesture, and awaiting anything first can spend it. This listener firing at
  // all is also the signal that `activeTab` was granted.
  chrome.sidePanel.open({ tabId: tab.id }).catch((error) => {
    // No patient data can reach here — this fires before any claim exists —
    // but keep it terse regardless, out of habit rather than necessity.
    console.error("BreezeFill: could not open the side panel", error);
  });
});

/**
 * "On the insurer's website", clicked in My forms on breezefill.com, opens the
 * panel too (2026-12-25, the owner's call). It opens for the window rather
 * than the tab, so it is still there when the doctor switches to the insurer's
 * tab. Chrome counts the click on the site as the gesture `open` needs, and
 * refuses a page that asks without one.
 *
 * This grants NO access to any page: the doctor still clicks the icon on the
 * insurer's tab, which keeps this same panel and whatever is typed in it.
 *
 * The message is a request to open and nothing more. The one other message the
 * site may send is the session for a sign-in the panel asked for, and the panel
 * takes that itself (panel.js, onSiteMessage). Never accept a note or a
 * demographic from the site, and never answer it with one.
 */
chrome.runtime.onMessageExternal.addListener((message, sender, reply) => {
  if (sender.origin !== "https://breezefill.com" || !sender.tab) return false;
  if (!message || message.type !== "open-panel") return false;
  openedFromSite = { windowId: sender.tab.windowId, at: Date.now() };
  chrome.sidePanel.open({ windowId: sender.tab.windowId }).then(
    () => reply({ opened: true }),
    () => reply({ opened: false }),
  );
  return true;
});

/** The panel, on loading: did the site open me? Answered yes once per click. */
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.target !== "breezefill-worker" || message.action !== "opened-from-site") return;
  const yes =
    openedFromSite?.windowId === message.windowId && Date.now() - openedFromSite.at < SITE_OPEN_MS;
  if (yes) openedFromSite = null;
  reply(yes);
});
