// background.js — YTDL OPS (Brave/Chrome MV3 Service Worker)
const SERVER = "http://localhost:9191";

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const routes = {
    CHECK_SERVER: () => fetch(`${SERVER}/ping`, { signal: AbortSignal.timeout(2000) })
      .then(r => sendResponse({ online: r.ok })).catch(() => sendResponse({ online: false })),
    GET_INFO: () => fetch(`${SERVER}/info`, { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ url: msg.url }) })
      .then(r => r.json()).then(d => sendResponse({ success: true, data: d })).catch(e => sendResponse({ success: false, error: e.message })),
    START_DOWNLOAD: () => fetch(`${SERVER}/download`, { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(msg.payload) })
      .then(r => r.json()).then(d => sendResponse({ success: true, data: d })).catch(e => sendResponse({ success: false, error: e.message })),
    CANCEL_JOB: () => fetch(`${SERVER}/cancel/${msg.job_id}`, { method:"POST" })
      .then(() => sendResponse({ success: true })).catch(() => sendResponse({ success: false })),
    GET_HISTORY: () => fetch(`${SERVER}/history`)
      .then(r => r.json()).then(d => sendResponse({ success: true, data: d })).catch(e => sendResponse({ success: false, error: e.message })),
    CLEAR_HISTORY: () => fetch(`${SERVER}/history/clear`, { method:"POST" })
      .then(() => sendResponse({ success: true })).catch(() => sendResponse({ success: false })),
    GET_SETTINGS: () => fetch(`${SERVER}/settings`)
      .then(r => r.json()).then(d => sendResponse({ success: true, data: d })).catch(e => sendResponse({ success: false, error: e.message })),
    SAVE_SETTINGS: () => fetch(`${SERVER}/settings`, { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(msg.settings) })
      .then(() => sendResponse({ success: true })).catch(() => sendResponse({ success: false })),
  };
  if (routes[msg.type]) { routes[msg.type](); return true; }
});
