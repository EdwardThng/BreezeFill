/*
 * The demo's stand-in for Chrome, loaded into the REAL extension panel
 * (dist/ext/panel/panel.html, copied by vite.config.ts) when it runs inside
 * breezefill.com/try instead of Chrome's side panel.
 *
 * It replaces only the chrome.* calls the panel makes; every line of the
 * panel itself is the code a doctor installs. The host page (Trial.tsx) owns
 * the bus.
 *
 *   "On the insurer's website" -> the host shows how to add BreezeFill to
 *                      Chrome: that route needs the insurer's own page, which
 *                      only the installed extension can reach
 *   tabs.create      -> the host page navigates (the panel's PDF route)
 *   storage.local    -> memory only; nothing about the claim reaches disk
 *   fetch            -> api.breezefill.com becomes this site, and
 *                       a subscriber signed in on the site is recognised
 */
(function () {
  "use strict";
  var PRODUCTION_API = "https://api.breezefill.com";
  var bus = window.parent !== window ? window.parent.__breezefillTrial : null;

  var realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    init = init || {};
    var url = typeof input === "string" ? input : input.url;
    if (url.indexOf(PRODUCTION_API) === 0) url = location.origin + url.slice(PRODUCTION_API.length);
    var headers = new Headers(init.headers || (typeof input === "string" ? undefined : input.headers));
    return realFetch(url, Object.assign({}, init, { headers: headers }));
  };

  var manifest = { version: "0.0.0", name: "BreezeFill" };
  try {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", "/ext/manifest.json", false);
    xhr.send();
    if (xhr.status === 200) manifest = JSON.parse(xhr.responseText);
  } catch (e) {
    /* the version check fails open without it */
  }

  var memory = {};
  window.__bfListeners = [];

  var chromeShim = {
    runtime: {
      getURL: function (p) {
        return "/ext/" + String(p).replace(/^\/+/, "");
      },
      getManifest: function () {
        return manifest;
      },
      onMessage: {
        addListener: function (fn) {
          window.__bfListeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        get: function (key) {
          var out = {};
          [].concat(key || []).forEach(function (k) {
            if (k in memory) out[k] = memory[k];
          });
          return Promise.resolve(out);
        },
        set: function (values) {
          Object.assign(memory, values);
          return Promise.resolve();
        },
        remove: function (key) {
          [].concat(key).forEach(function (k) {
            delete memory[k];
          });
          return Promise.resolve();
        },
      },
    },
    tabs: {
      query: function () {
        return Promise.resolve([]);
      },
      sendMessage: function () {
        return Promise.reject(new Error("no insurer page in the demo"));
      },
      create: function (opts) {
        if (bus) bus.openUrl(opts && opts.url);
        return Promise.resolve({ id: 2 });
      },
    },
    scripting: {
      executeScript: function () {
        return Promise.reject(new Error("no insurer page in the demo"));
      },
    },
  };

  // The demo is for people with no account, so nobody signs in inside it: the
  // panel's own sign-in box is hidden, and its link leads to the site's page.
  document.addEventListener("DOMContentLoaded", function () {
    var style = document.createElement("style");
    style.textContent = "#signin-box { display: none !important; }";
    document.head.appendChild(style);
    var link = document.getElementById("signin-open");
    if (!link) return;
    var words = "Have an account? Sign in";
    var reword = function () {
      if (link.textContent !== words) link.textContent = words;
    };
    reword();
    // The panel writes its own words here whenever it checks for a session.
    new MutationObserver(reword).observe(link, { childList: true, characterData: true, subtree: true });
  });

  // Ahead of the panel's own handlers (capture, on the document): the website
  // route continues in Chrome, and signing in on the site, not here.
  document.addEventListener(
    "click",
    function (event) {
      var target = event.target;
      if (!bus || !target || !target.closest) return;
      var website = target.closest("#route-portal");
      if (!website && !target.closest("#signin-open")) return;
      event.preventDefault();
      event.stopPropagation();
      if (website) bus.install();
      else bus.openUrl(location.origin + "/signin");
    },
    true
  );

  try {
    Object.defineProperty(window, "chrome", { value: chromeShim, configurable: true, writable: true });
  } catch (e) {
    window.chrome = chromeShim;
  }
})();
