/*
 * The free trial's stand-in for Chrome, loaded into the REAL extension panel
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
 *   storage.local    -> memory only; nothing about the trial reaches disk
 *   fetch            -> api.breezefill.com becomes this site, and the
 *                       mapping call says it is a trial (X-BreezeFill-Trial),
 *                       which is what the server counts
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
    var path = new URL(url, location.href).pathname;
    if (path === "/map-redacted") {
      headers.set("X-BreezeFill-Trial", "1");
      // Signed in on the site with a subscription or master access: the
      // host hands over that key, and a real key is never counted.
      if (bus && bus.licence && !headers.has("Authorization")) {
        headers.set("Authorization", "Bearer " + bus.licence);
      }
    }
    return realFetch(url, Object.assign({}, init, { headers: headers })).then(function (res) {
      if (bus) {
        var used = res.headers.get("X-Trial-Used");
        if (used) bus.counted(Number(used));
        if (res.status === 402) {
          res.clone().json().then(function (body) {
            if (body && body.detail && body.detail.code === "trial_exhausted") bus.exhausted();
          }, function () {});
        }
      }
      return res;
    });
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
        return Promise.reject(new Error("no insurer page in the trial"));
      },
      create: function (opts) {
        if (bus) bus.openUrl(opts && opts.url);
        return Promise.resolve({ id: 2 });
      },
    },
    scripting: {
      executeScript: function () {
        return Promise.reject(new Error("no insurer page in the trial"));
      },
    },
  };

  // Ahead of the panel's own handler (capture, on the document): the website
  // route continues in Chrome, not here.
  document.addEventListener(
    "click",
    function (event) {
      var target = event.target;
      if (!bus || !target || !target.closest || !target.closest("#route-portal")) return;
      event.preventDefault();
      event.stopPropagation();
      bus.install();
    },
    true
  );

  try {
    Object.defineProperty(window, "chrome", { value: chromeShim, configurable: true, writable: true });
  } catch (e) {
    window.chrome = chromeShim;
  }
})();
