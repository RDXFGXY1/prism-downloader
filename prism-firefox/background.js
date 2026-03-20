// background.js — YTDL OPS v3
// MV3 service worker for Brave / Chrome / Edge
// Popup communicates directly with localhost:9191 via fetch.
// This service worker is intentionally minimal.

chrome.runtime.onInstalled.addListener(() => {
  console.log("YTDL OPS v3 ready.");
});
