/*
 * The free trial's stand-in for Chrome, loaded into the REAL extension panel
 * (dist/ext/panel/panel.html, copied by vite.config.ts) when it runs inside
 * breezefill.com/try instead of Chrome's side panel.
 *
 * It replaces only the chrome.* calls the panel makes; every line of the
 * panel itself — parsing, redaction in this tab, review, fill — is the code a
 * doctor installs. The host page (Trial.tsx) owns the bus that connects this
 * frame to the sample portal beside it.
 *
 *   tabs.query / scripting.executeScript / tabs.sendMessage
 *       -> the sample portal frame, via the host's bus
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
    if (path === "/map-redacted") headers.set("X-BreezeFill-Trial", "1");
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
        return Promise.resolve([{ id: 1, active: true }]);
      },
      sendMessage: function (_tabId, message) {
        return bus ? bus.toPage(message) : Promise.reject(new Error("no portal"));
      },
      create: function (opts) {
        if (bus) bus.openUrl(opts && opts.url);
        return Promise.resolve({ id: 2 });
      },
    },
    scripting: {
      executeScript: function (opts) {
        if (!bus) return Promise.reject(new Error("no portal"));
        return bus.inject((opts && opts.files) || []).then(function () {
          return [{ result: undefined }];
        });
      },
    },
  };

  try {
    Object.defineProperty(window, "chrome", { value: chromeShim, configurable: true, writable: true });
  } catch (e) {
    window.chrome = chromeShim;
  }
})();
