// shim.js — browser API compatibility (external, CSP-safe)
if (typeof browser === "undefined" && typeof chrome !== "undefined") {
  window.browser = chrome;
}
