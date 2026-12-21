/*
 * The sample portal's half of the free trial's stand-in for Chrome.
 *
 * The extension's content scripts (content/fill.js and the three it needs)
 * are injected into this page by the host, exactly as Chrome injects them
 * into an insurer's tab. They listen with chrome.runtime.onMessage and report
 * page changes with chrome.runtime.sendMessage; this gives them both, wired
 * to the panel through the host page's bus.
 */
(function () {
  "use strict";
  var bus = window.parent !== window ? window.parent.__breezefillTrial : null;
  window.__bfListeners = [];
  var shim = {
    runtime: {
      onMessage: {
        addListener: function (fn) {
          window.__bfListeners.push(fn);
        },
      },
      sendMessage: function (message) {
        return bus ? bus.toPanel(message) : Promise.resolve();
      },
    },
  };
  try {
    Object.defineProperty(window, "chrome", { value: shim, configurable: true, writable: true });
  } catch (e) {
    window.chrome = shim;
  }
})();
