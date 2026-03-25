/**
 * parts-loader.js — Injects HTML parts into mount points.
 *
 * Runs synchronously via XMLHttpRequest BEFORE popup.js so all
 * DOM elements exist when DOMContentLoaded fires.
 *
 * ── HOW TO ADD A NEW TAB ────────────────────────────────
 *  1. Create  popup/parts/mytab.html   (just the inner HTML, no <html>/<body>)
 *  2. Add     <div id="mount-mytab"></div>  in popup.html
 *  3. Add     { id: "mount-mytab", file: "parts/mytab.html" }  to PARTS below
 *  4. Add a nav <button data-tab="mytab"> in parts/canopy.html
 *  That's it — no other files need changing.
 * ────────────────────────────────────────────────────────
 */

const PARTS = [
  { id: "mount-canopy",    file: "parts/canopy.html"    },
  { id: "mount-acquire",   file: "parts/acquire.html"   },
  { id: "mount-active-op", file: "parts/active-op.html" },
  { id: "mount-overlays",  file: "parts/overlays.html"  },
  { id: "mount-ops",       file: "parts/ops.html"       },
  { id: "mount-queue",     file: "parts/queue.html"     },
  { id: "mount-intel",     file: "parts/intel.html"     },
  { id: "mount-config",    file: "parts/config.html"    },
];

(function loadParts() {
  PARTS.forEach(({ id, file }) => {
    const mount = document.getElementById(id);
    if (!mount) {
      console.warn(`[parts-loader] mount point #${id} not found`);
      return;
    }
    // Synchronous XHR so all DOM is ready before popup.js runs
    const xhr = new XMLHttpRequest();
    xhr.open("GET", file, false);           // false = synchronous
    try {
      xhr.send();
      if (xhr.status === 0 || xhr.status === 200) {
        mount.outerHTML = xhr.responseText; // replace mount div with actual content
      } else {
        console.error(`[parts-loader] failed to load ${file}: HTTP ${xhr.status}`);
      }
    } catch (e) {
      console.error(`[parts-loader] error loading ${file}:`, e);
    }
  });
})();
