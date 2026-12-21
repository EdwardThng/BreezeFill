import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The free trial at /try runs the REAL extension panel in a web page, beside a
 * sample portal (2026-12-21). So the build copies the extension's own files to
 * dist/ext/ — the same code a doctor installs, not a copy that can drift — and
 * adds one script to the panel page: /trial/shim-panel.js, which stands in for
 * the handful of chrome.* calls the panel makes. Nothing in extension/ changes.
 */
function trialExtension(): Plugin {
  const source = resolve(here, "../extension");
  const out = resolve(here, "dist/ext");
  return {
    name: "breezefill-trial-extension",
    apply: "build",
    writeBundle() {
      if (!existsSync(source)) return;
      for (const part of ["panel", "privacy", "fill", "content", "learn", "fonts", "icons", "manifest.json"]) {
        const from = resolve(source, part);
        if (!existsSync(from)) continue;
        cpSync(from, resolve(out, part), {
          recursive: true,
          filter: (path) => !path.endsWith(".test.js"),
        });
      }
      const page = resolve(out, "panel/panel.html");
      const html = readFileSync(page, "utf8");
      const first = html.indexOf("<script");
      if (first < 0) throw new Error("panel.html has no <script> to put the trial shim before");
      writeFileSync(
        page,
        html.slice(0, first) + '<script src="/trial/shim-panel.js"></script>\n    ' + html.slice(first),
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), trialExtension()],
});
