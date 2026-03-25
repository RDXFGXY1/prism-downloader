// popup.js — Prism v1.0
// Features: auto-retry, live speed graph, concurrent queue

let SERVER = "http://localhost:9191";

// ─── STATE ──────────────────────────────────────────────
let currentMode          = "video";
let currentJobId         = null;
let pollInterval         = null;
let liveJobsPollInterval = null;
let downloadQueue        = [];
let settings             = {};
let speedHistory         = [];
let peakSpeed            = 0;

// ── TACTICAL FLIGHT CONTROLS STATE ──────────────────────
let tfcExtractionMode  = "standard"; // fast | standard | stealth
let tfcFireMode        = "sequential"; // sequential | parallel
let tfcParallelThreads = 2;
let tfcRetryPressure   = 3;          // 0–5
let tfcAutoQueue       = false;
let abortGuardState    = "idle";     // idle | armed
let abortGuardTimer    = null;

// ─── DOM SHORTCUTS ──────────────────────────────────────
const $  = id => document.getElementById(id);
const $$ = sel => document.querySelectorAll(sel);

// ─── BOOT ────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  initTabs();
  initModes();
  initModeButtons();
  initOverlays();
  initTFC();
  initAccentPicker();
  checkServer();
  grabTabUrl();
  loadQueueFromStorage();
  await loadSettings();
  bindEvents();
  await restoreActiveJob();
});

// ─── TABS ────────────────────────────────────────────────
function initTabs() {
  $$(".ws-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$(".ws-btn").forEach(t => t.classList.remove("active"));
      $$(".tab-panel").forEach(p => p.classList.remove("active"));
      btn.classList.add("active");
      $("tab-" + btn.dataset.tab).classList.add("active");
      if (btn.dataset.tab === "history") loadHistory();
      if (btn.dataset.tab === "jobs")    { startJobsTabPolling(); renderJobsTab(); }
      else stopJobsTabPolling();
      if (btn.dataset.tab === "queue")   startLiveJobsPolling();
      else stopLiveJobsPolling();
    });
  });
}

function switchTab(name) {
  $$(".ws-btn").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  $$(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + name));
  if (name === "history") loadHistory();
  if (name === "jobs")    { startJobsTabPolling(); renderJobsTab(); }
}

// ─── MODE BUTTONS (video/audio/playlist/subs) ────────────
function syncModePanels(mode) {
  // FORMAT overlay — panel-video / panel-audio / panel-playlist / panel-subs
  document.querySelectorAll("#overlay-format .mode-panel").forEach(p => p.classList.remove("active"));
  const fp = document.querySelector(`#overlay-format #panel-${mode}`);
  if (fp) fp.classList.add("active");

  // POST-PROC overlay — pp-panel-video / pp-panel-audio / etc.
  document.querySelectorAll("#overlay-postproc .mode-panel").forEach(p => p.classList.remove("active"));
  const pp = document.querySelector(`#overlay-postproc #pp-panel-${mode}`);
  if (pp) pp.classList.add("active");
}

function initModes() {
  const modeLabels = { video:"VIDEO EXTRACTION", audio:"AUDIO EXTRACTION", playlist:"MULTI-TARGET OPS", subs:"SUBTITLE PULL" };
  $$(".wm-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$(".wm-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      currentMode = btn.dataset.mode;
      syncModePanels(currentMode);
      if ($("wmActiveLabel")) $("wmActiveLabel").textContent = modeLabels[currentMode] || currentMode.toUpperCase();
    });
  });
  // Sync on init so the correct panels are visible from the start
  syncModePanels(currentMode);
}

// ─── OVERLAY OPEN / CLOSE ────────────────────────────────
function openOverlay(panelId) {
  const target = $(panelId);
  if (!target) return;
  // First close all others instantly
  $$(".ctrl-overlay").forEach(o => {
    if (o.id !== panelId) {
      o.classList.remove("open", "animating");
      o.style.display = "none";
    }
  });
  $$(".ctrl-bar-btn").forEach(b => b.classList.remove("active"));
  // Re-sync mode panels whenever format/postproc overlay opens
  if (panelId === "overlay-format" || panelId === "overlay-postproc") {
    syncModePanels(currentMode);
  }
  // Show target with transition
  target.style.display = "block";
  target.classList.add("animating");
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      target.classList.add("open");
      target.classList.remove("animating");
    });
  });
  const barBtn = document.querySelector(`.ctrl-bar-btn[data-panel="${panelId}"]`);
  if (barBtn) barBtn.classList.add("active");
}

function closeOverlay(panelId) {
  const target = $(panelId);
  if (!target) return;
  target.classList.remove("open");
  // Hide after transition completes
  setTimeout(() => {
    if (!target.classList.contains("open")) target.style.display = "none";
  }, 200);
  const barBtn = document.querySelector(`.ctrl-bar-btn[data-panel="${panelId}"]`);
  if (barBtn) barBtn.classList.remove("active");
}

function closeAllOverlays() {
  $$(".ctrl-overlay").forEach(o => {
    o.classList.remove("open");
    setTimeout(() => { if (!o.classList.contains("open")) o.style.display = "none"; }, 200);
  });
  $$(".ctrl-bar-btn").forEach(b => b.classList.remove("active"));
}

function initOverlays() {
  // Hide all overlays on init
  $$(".ctrl-overlay").forEach(o => { o.style.display = "none"; });

  // ctrl-bar buttons
  $$(".ctrl-bar-btn").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const panelId = btn.dataset.panel;
      const target  = $(panelId);
      if (!target) return;
      const isOpen = target.classList.contains("open");
      if (isOpen) {
        closeOverlay(panelId);
      } else {
        openOverlay(panelId);
      }
    });
  });

  // Close buttons inside overlays
  $$(".overlay-close").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      closeOverlay(btn.dataset.panel);
    });
  });

  // Close when clicking outside
  document.addEventListener("click", e => {
    if (!e.target.closest(".ctrl-overlay") && !e.target.closest(".ctrl-bar-btn")) {
      closeAllOverlays();
    }
  });
}

// ─── VIDEO FORMAT CUSTOM ROW ─────────────────────────────
function initModeButtons() {
  $("videoFormatSel").addEventListener("change", () => {
    $("customFormatRow").style.display =
      $("videoFormatSel").value === "custom" ? "block" : "none";
  });
  $("concurrentSlider").addEventListener("input", () => {
    $("concurrentVal").textContent = $("concurrentSlider").value;
  });
}

// ══════════════════════════════════════════════════════════
// G · TACTICAL FLIGHT CONTROLS
// ══════════════════════════════════════════════════════════
function initTFC() {
  initExtractionMode();
  initFireMode();
  initRetryKnob();
  initAutoQueueToggle();
  initAbortGuard();
}

// ── G1: EXTRACTION MODE ──────────────────────────────────
const extractionDescriptions = {
  fast:     "FAST — single stream, no merge, max speed",
  standard: "STANDARD — best quality + ffmpeg merge",
  stealth:  "STEALTH — slow threads, sleep between requests"
};

function initExtractionMode() {
  $$(".seg3-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$(".seg3-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      tfcExtractionMode = btn.dataset.val;
      $("extractionReadout").textContent = extractionDescriptions[tfcExtractionMode];
    });
  });
}

function applyExtractionMode(payload) {
  if (tfcExtractionMode === "fast") {
    // Single best stream, no merging — skip format combining
    if (payload.mode === "video") payload.format_id = "best";
    payload.frag_threads  = 8;
    payload.sleep_interval = 0;
    payload.no_merge      = true;
  } else if (tfcExtractionMode === "standard") {
    payload.frag_threads   = 4;
    payload.sleep_interval = 0;
    payload.no_merge       = false;
  } else if (tfcExtractionMode === "stealth") {
    payload.frag_threads   = 1;
    payload.sleep_interval = 3;
    payload.no_merge       = false;
  }
  return payload;
}

// ── G2: QUEUE FIRE MODE ──────────────────────────────────
function initFireMode() {
  $$(".fmt-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$(".fmt-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      tfcFireMode = btn.dataset.val;
      const parWrap = $("parThreadsWrap");
      if (parWrap) parWrap.style.display = tfcFireMode === "parallel" ? "flex" : "none";
      updateFireModeReadout();
      // Push concurrent setting to server live
      pushConcurrentToServer();
    });
  });

  $$(".thread-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$(".thread-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      tfcParallelThreads = parseInt(btn.dataset.n);
      updateFireModeReadout();
      pushConcurrentToServer();
    });
  });
}

function updateFireModeReadout() {
  const el = $("fireModeReadout");
  if (!el) return;
  if (tfcFireMode === "sequential") {
    el.textContent = "SEQUENTIAL — one job at a time, full bandwidth";
  } else {
    el.textContent = `PARALLEL — ${tfcParallelThreads} concurrent jobs running simultaneously`;
  }
}

async function pushConcurrentToServer() {
  const n = tfcFireMode === "parallel" ? tfcParallelThreads : 1;
  try {
    await fetch(`${SERVER}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ concurrent: n })
    });
    addLog(`FIRE MODE → ${tfcFireMode.toUpperCase()} (${n} thread${n>1?"s":""})`, "info");
  } catch {}
}

// ── G3: RETRY PRESSURE KNOB ──────────────────────────────
const retryLabels = ["NO RETRIES — one shot only", "1 ATTEMPT — minimal recovery",
  "2 ATTEMPTS — light recovery", "3 ATTEMPTS — standard recovery",
  "4 ATTEMPTS — aggressive recovery", "5 ATTEMPTS — maximum persistence"];

function initRetryKnob() {
  drawRetryKnob(tfcRetryPressure);
  updateRetryReadout();

  $("retryDown").addEventListener("click", () => {
    if (tfcRetryPressure > 0) {
      tfcRetryPressure--;
      drawRetryKnob(tfcRetryPressure);
      updateRetryReadout();
      pushRetryToServer();
    }
  });
  $("retryUp").addEventListener("click", () => {
    if (tfcRetryPressure < 5) {
      tfcRetryPressure++;
      drawRetryKnob(tfcRetryPressure);
      updateRetryReadout();
      pushRetryToServer();
    }
  });

  // Scroll wheel on knob
  const canvas = $("retryKnob");
  if (canvas) {
    canvas.addEventListener("wheel", e => {
      e.preventDefault();
      if (e.deltaY < 0 && tfcRetryPressure < 5) tfcRetryPressure++;
      else if (e.deltaY > 0 && tfcRetryPressure > 0) tfcRetryPressure--;
      drawRetryKnob(tfcRetryPressure);
      updateRetryReadout();
      pushRetryToServer();
    }, { passive: false });
  }
}

function drawRetryKnob(val) {
  const canvas = $("retryKnob");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const cx = W/2, cy = H/2, r = 24;
  ctx.clearRect(0, 0, W, H);

  // Outer ring ticks
  for (let i = 0; i <= 5; i++) {
    const a = (0.75 + i * 0.3) * Math.PI;
    const lit = i <= val;
    const inner = r + 3, outer = r + 9;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a)*inner, cy + Math.sin(a)*inner);
    ctx.lineTo(cx + Math.cos(a)*outer, cy + Math.sin(a)*outer);
    ctx.strokeStyle = lit ? (val >= 4 ? "#cc4422" : val >= 2 ? "#cc8822" : "#1a9a3a") : "#1e1e24";
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.stroke();
    // Tick label
    ctx.font = "bold 7px 'Orbitron', monospace";
    ctx.fillStyle = lit ? "#666" : "#2a2a30";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const lx = cx + Math.cos(a) * (outer + 5);
    const ly = cy + Math.sin(a) * (outer + 5);
    ctx.fillText(String(i), lx, ly);
  }

  // Arc fill
  const startA = 0.75 * Math.PI;
  const endA   = (0.75 + val * 0.3) * Math.PI;
  if (val > 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, startA, endA);
    ctx.strokeStyle = val >= 4 ? "#cc1a0f" : val >= 2 ? "#cc7700" : "#1a9a3a";
    ctx.lineWidth = 4;
    ctx.lineCap   = "round";
    ctx.stroke();
  }

  // Background arc
  ctx.beginPath();
  ctx.arc(cx, cy, r, endA, startA + 1.5*Math.PI);
  ctx.strokeStyle = "#1a1a20";
  ctx.lineWidth = 4;
  ctx.stroke();

  // Hub
  ctx.beginPath();
  ctx.arc(cx, cy, 12, 0, Math.PI*2);
  ctx.fillStyle = "#0d0d0f";
  ctx.fill();
  ctx.strokeStyle = val > 0 ? "#330a0a" : "#1e1e24";
  ctx.lineWidth = 1;
  ctx.stroke();

  // Needle
  const needleA = (0.75 + val * 0.3) * Math.PI;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(needleA)*20, cy + Math.sin(needleA)*20);
  ctx.strokeStyle = val >= 4 ? "#cc1a0f" : val >= 2 ? "#cc7700" : "#22aa3a";
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  ctx.stroke();

  // Value display
  if ($("retryKnobVal")) $("retryKnobVal").textContent = val;
}

function updateRetryReadout() {
  const el = $("retryReadout");
  if (el) el.textContent = retryLabels[tfcRetryPressure];
}

async function pushRetryToServer() {
  try {
    await fetch(`${SERVER}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ max_retries: tfcRetryPressure })
    });
    addLog(`RETRY PRESSURE → ${tfcRetryPressure} attempts`, "info");
  } catch {}
}

// ── G4: AUTO-QUEUE DETECT ────────────────────────────────
function initAutoQueueToggle() {
  const tog = $("autoQueueToggle");
  if (!tog) return;
  tog.addEventListener("click", () => {
    tfcAutoQueue = !tfcAutoQueue;
    tog.dataset.state = tfcAutoQueue ? "on" : "off";
    const dot  = $("autoQueueIndicator")?.querySelector(".fi-dot");
    const txt  = $("autoQueueStatus");
    const ro   = $("autoQueueReadout");
    if (dot) { dot.className = "fi-dot " + (tfcAutoQueue ? "on" : "off"); }
    if (txt) txt.textContent = tfcAutoQueue ? "ARMED" : "DISABLED";
    if (ro)  ro.textContent  = tfcAutoQueue
      ? "Playlist URLs will be routed to queue automatically"
      : "Playlist URLs go to single download";
    addLog(`AUTO-QUEUE DETECT → ${tfcAutoQueue ? "ENABLED" : "DISABLED"}`, "info");
  });
}

// intercept URL when auto-queue is on
function checkAutoQueue(url) {
  if (!tfcAutoQueue) return false;
  const isPlaylist = url.includes("list=") && !url.includes("&index=");
  if (isPlaylist) {
    addToQueue();
    showBanner("ok", "AUTO-QUEUE: PLAYLIST DETECTED → ROUTED TO QUEUE");
    return true; // caller should not proceed with single download
  }
  return false;
}

// ── G5: ABORT GUARD ──────────────────────────────────────
function initAbortGuard() {
  const btn = $("abortGuardBtn");
  if (!btn) return;
  btn.addEventListener("click", () => {
    if (abortGuardState === "idle") {
      armAbortGuard();
    } else if (abortGuardState === "armed") {
      fireAbortGuard();
    }
  });
}

function armAbortGuard() {
  abortGuardState = "armed";
  const btn = $("abortGuardBtn");
  const timer = $("abortGuardTimer");
  const ro  = $("abortGuardReadout");
  const bar = $("agTimerBar");

  if (btn) {
    btn.dataset.state = "armed";
    $("abortGuardLabel").textContent = "CONFIRM";
    $("abortGuardSub").textContent   = "press again to kill all";
  }
  if (timer) timer.style.display = "block";
  if (bar) bar.style.animation = "none"; // reset
  requestAnimationFrame(() => {
    if (bar) bar.style.animation = "ag-drain 3s linear forwards";
  });
  if (ro) ro.textContent = "ARMED — press CONFIRM within 3s to abort all jobs";

  // Auto-disarm after 3s
  clearTimeout(abortGuardTimer);
  abortGuardTimer = setTimeout(disarmAbortGuard, 3000);
}

async function fireAbortGuard() {
  clearTimeout(abortGuardTimer);
  disarmAbortGuard();
  try {
    await fetch(`${SERVER}/cancel/all`, { method: "POST" });
    stopPolling();
    setDeploying(false);
    addLog("ABORT GUARD FIRED — ALL JOBS TERMINATED", "err");
    showBanner("err", "⚠ ALL OPERATIONS ABORTED");
    $("abortGuardReadout").textContent = "FIRED — all jobs cancelled";
    currentJobId = null;
    clearActiveJobStorage();
  } catch (e) {
    addLog("ABORT GUARD FAILED: " + e.message, "err");
  }
}

function disarmAbortGuard() {
  abortGuardState = "idle";
  const btn   = $("abortGuardBtn");
  const timer = $("abortGuardTimer");
  const ro    = $("abortGuardReadout");
  if (btn) {
    btn.dataset.state = "idle";
    $("abortGuardLabel").textContent = "ARM";
    $("abortGuardSub").textContent   = "all jobs protected";
  }
  if (timer) timer.style.display = "none";
  if (ro) ro.textContent = "STANDBY — no jobs will be cancelled";
}

// ─── SERVER CHECK ────────────────────────────────────────
async function checkServer() {
  try {
    const r = await fetch(`${SERVER}/ping`, { signal: AbortSignal.timeout(2000) });
    setServerStatus(r.ok);
  } catch { setServerStatus(false); }
}

function setServerStatus(online) {
  const dot   = $("srvDot");
  const txt   = $("srvTxt");
  if (dot) dot.className   = "srv-dot " + (online ? "on" : "off");
  if (txt) txt.textContent = online ? "SRV:ON" : "OFFLINE";
}

// ─── GRAB TAB URL ────────────────────────────────────────
function grabTabUrl() {
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    const url = tabs?.[0]?.url || "";
    if (url.includes("youtube.com/watch") || url.includes("youtu.be/")) {
      $("urlInput").value = url;
    }
  });
}

// ─── BIND EVENTS ────────────────────────────────────────
function bindEvents() {
  $("grabTabBtn").addEventListener("click", grabTabUrl);

  $("pasteBtn").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) $("urlInput").value = text.trim();
    } catch { addLog("CLIPBOARD ACCESS DENIED", "err"); }
  });

  $("scanInfoBtn").addEventListener("click", scanInfo);
  $("loadVideoFormatsBtn").addEventListener("click", loadVideoFormats);
  $("refreshServerBtn").addEventListener("click", checkServer);

  $("deployBtn").addEventListener("click", executeDownload);
  $("addQueueBtn").addEventListener("click", addToQueue);
  $("cancelJobBtn").addEventListener("click", cancelJob);

  $("runQueueBtn").addEventListener("click", runQueue);
  $("clearQueueBtn").addEventListener("click", clearQueue);
  $("clearHistoryBtn").addEventListener("click", clearHistory);
  $("saveSettingsBtn").addEventListener("click", saveSettings);
  $("batchImportBtn").addEventListener("click", toggleBatchPanel);
  $("batchCancelBtn").addEventListener("click", toggleBatchPanel);
  $("batchAddBtn").addEventListener("click", addBatchToQueue);
  $("testWebhookBtn").addEventListener("click", testDiscordWebhook);
  $("importCookieBtn").addEventListener("click", importCookiesFromBrowser);

  // Jobs tab
  $("refreshJobsBtn").addEventListener("click",    renderJobsTab);
  $("abortAllBtn").addEventListener("click",       abortAllJobs);
  $("clearCompletedBtn").addEventListener("click", clearCompletedJobs);
}

// ─── SCAN VIDEO INFO ────────────────────────────────────
async function scanInfo() {
  const url = $("urlInput").value.trim();
  if (!url) return showBanner("err", "NO URL PROVIDED");

  $("scanInfoBtn").textContent = "...";
  $("infoCard").style.display = "none";

  try {
    const res = await fetch(`${SERVER}/info`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url })
    });
    if (!res.ok) throw new Error("Server error " + res.status);
    const d = await res.json();
    if (d.error) throw new Error(d.error);
    renderInfoCard(d);
  } catch (e) {
    showBanner("err", "SCAN FAILED: " + e.message.toUpperCase());
  } finally {
    $("scanInfoBtn").textContent = "SCAN";
  }
}

function renderInfoCard(d) {
  $("infoThumb").src    = d.thumbnail || "";
  $("infoTitle").textContent   = d.title || "UNKNOWN TITLE";
  $("infoChannel").textContent = d.uploader || d.channel || "";
  $("infoDur").textContent     = formatDuration(d.duration);
  const tags = $("infoTags");
  tags.innerHTML = "";
  const meta = [];
  if (d.view_count) meta.push(formatNum(d.view_count) + " VIEWS");
  if (d.like_count) meta.push(formatNum(d.like_count) + " ♥");
  if (d.upload_date) meta.push(d.upload_date.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"));
  if (d.is_live) meta.push("LIVE");
  meta.forEach(t => {
    const el = document.createElement("span");
    el.className = "info-tag";
    el.textContent = t;
    tags.appendChild(el);
  });
  $("infoCard").style.display = "flex";
}

function formatDuration(s) {
  if (!s) return "";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return `${h}:${String(m).padStart(2,"0")}:${String(sec).padStart(2,"0")}`;
  return `${m}:${String(sec).padStart(2,"0")}`;
}

function formatNum(n) {
  if (n >= 1e9) return (n/1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n/1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n/1e3).toFixed(1) + "K";
  return String(n);
}

// ─── LOAD VIDEO FORMATS ──────────────────────────────────
async function loadVideoFormats() {
  const url = $("urlInput").value.trim();
  if (!url) return;
  const btn = $("loadVideoFormatsBtn");
  btn.textContent = "...";
  btn.disabled = true;
  try {
    const res = await fetch(`${SERVER}/formats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, mode: "video" })
    });
    const d = await res.json();
    const sel = $("videoFormatSel");
    // Keep preset options, add divider + raw formats
    while (sel.options.length > 6) sel.remove(6);
    const div = document.createElement("option");
    div.disabled = true;
    div.textContent = "── RAW FORMATS ──";
    sel.appendChild(div);
    (d.formats || []).forEach(f => {
      const opt = document.createElement("option");
      const res = f.resolution || (f.height ? f.height + "p" : "");
      const size = f.filesize ? " ~" + (f.filesize/1e6).toFixed(1) + "MB" : "";
      opt.value = f.format_id;
      opt.textContent = `[${f.format_id}] ${(f.ext||"").toUpperCase()} ${res} ${f.format_note||""} ${size}`.trim();
      sel.appendChild(opt);
    });
    addLog(`${(d.formats||[]).length} FORMATS LOADED`, "ok");
  } catch (e) {
    addLog("FORMAT LOAD FAILED: " + e.message, "err");
  } finally {
    btn.textContent = "↺";
    btn.disabled = false;
  }
}

// ─── BUILD PAYLOAD ───────────────────────────────────────
function stripPlaylistParams(url) {
  // Remove &list=... and &index=... from YouTube URLs when downloading a single video
  // e.g. https://youtube.com/watch?v=abc&list=RDxyz&index=7 → https://youtube.com/watch?v=abc
  try {
    const u = new URL(url);
    if (u.hostname.includes("youtube.com") || u.hostname.includes("youtu.be")) {
      u.searchParams.delete("list");
      u.searchParams.delete("index");
      u.searchParams.delete("start_radio");
    }
    return u.toString();
  } catch { return url; }
}

function buildPayload(url) {
  // For non-playlist modes, always strip list/index params so yt-dlp downloads only that video
  const cleanUrl = currentMode === "playlist" ? url : stripPlaylistParams(url);
  const payload = { url: cleanUrl, mode: currentMode };

  if (currentMode === "video") {
    let fmt = $("videoFormatSel").value;
    if (fmt === "custom") fmt = $("customFormatInput").value.trim() || "best";
    payload.format_id        = fmt;
    payload.container        = $("videoContainerSel").value;
    payload.embed_thumbnail  = $("embedThumbChk").checked;
    payload.embed_subs       = $("embedSubsChk").checked;
    payload.sponsorblock     = $("sponsorblockChk").checked;
  } else if (currentMode === "audio") {
    payload.audio_codec      = $("audioCodecSel").value;
    payload.audio_quality    = $("audioQualSel").value;
    payload.embed_thumbnail  = $("embedThumbAudioChk").checked;
    payload.write_metadata   = $("writeMetaChk").checked;
  } else if (currentMode === "playlist") {
    payload.format_id        = $("plFormatSel").value;
    payload.playlist_start   = parseInt($("plStart").value) || 1;
    payload.playlist_end     = parseInt($("plEnd").value)   || null;
    payload.playlist_reverse = $("plReverseChk").checked;
    payload.playlist_folder  = $("plFolderChk").checked;
    // Include selected items from preview if any are loaded
    if (plSelectedItems.length > 0) {
      payload.selected_items = plSelectedItems.map(i => ({ index: i.index, title: i.title, url: i.url }));
    }
  } else if (currentMode === "subs") {
    payload.sub_lang         = $("subsLangSel").value;
    payload.sub_format       = $("subsFormatSel").value;
    payload.auto_subs        = $("autoSubsChk")?.checked ?? true;
    payload.subs_only        = $("subsOnlyChk").checked;
  }

  // Apply extraction mode settings on top
  applyExtractionMode(payload);

  return payload;
}

// ─── EXECUTE DOWNLOAD ────────────────────────────────────
async function executeDownload() {
  const url = $("urlInput").value.trim();
  if (!url) return showBanner("err", "URL REQUIRED");

  // Auto-queue intercept — if auto-queue is on and URL is a playlist, queue it instead
  if (checkAutoQueue(url)) return;

  setDeploying(true);
  $("resultBanner").innerHTML = "";
  showJobPanel(true);  // resets drawer state internally
  showDlPhase();
  stopReelAnimation();
  setProgress(0, "LAUNCHING...");
  clearLog();
  lastLogLine  = "";
  speedHistory = [];
  peakSpeed    = 0;
  clearGraph();
  if ($("retryBadge")) $("retryBadge").style.display = "none";
  addLog("OPERATION INITIATED", "warn");

  const payload = buildPayload(url);
  const displayUrl = payload.url;

  // Warn in log if playlist params were stripped
  if (currentMode !== "playlist" && displayUrl !== url) {
    addLog("LIST PARAMS STRIPPED — downloading single video only", "warn");
  }

  try {
    const res = await fetch(`${SERVER}/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Server error " + res.status);
    }
    const d = await res.json();
    if (d.job_id) {
      currentJobId = d.job_id;
      chrome.storage.local.set({
        activeJob: {
          job_id: d.job_id,
          url: displayUrl,
          mode: currentMode,
          started: Date.now()
        }
      });
      $("jobTitleLine").textContent = `JOB: ${d.job_id} // ${currentMode.toUpperCase()} // ${displayUrl.slice(-30)}`;
      addLog("JOB DEPLOYED // ID: " + d.job_id, "ok");
      startPolling(d.job_id);
    } else {
      handleComplete(d);
    }
  } catch (e) {
    setDeploying(false);
    addLog("LAUNCH FAILED: " + e.message, "err");
    showBanner("err", "FAILED: " + e.message.toUpperCase());
  }
}

// ─── RESTORE ACTIVE JOB ON POPUP REOPEN ─────────────────
async function restoreActiveJob() {
  return new Promise(resolve => {
    chrome.storage.local.get("activeJob", async data => {
      const saved = data.activeJob;
      if (!saved || !saved.job_id) return resolve();

      // Check if still running on server
      try {
        const res = await fetch(`${SERVER}/status/${saved.job_id}`);
        if (!res.ok) { clearActiveJobStorage(); return resolve(); }
        const job = await res.json();

        if (job.status === "running") {
          // Restore UI fully
          currentJobId = saved.job_id;
          showJobPanel(true);
          setDeploying(true);
          clearLog();
          addLog("RESUMED JOB: " + saved.job_id, "warn");
          addLog("MODE: " + (saved.mode || "").toUpperCase(), "info");
          addLog("URL: " + (saved.url || "").slice(-40), "info");
          $("jobTitleLine").textContent =
            `JOB: ${saved.job_id} // ${(saved.mode||"").toUpperCase()} // ${(saved.url||"").slice(-30)}`;

          // Replay latest progress immediately
          if (job.progress) setProgress(parseFloat(job.progress), buildStatStr(job));
          if (job.log_line) addLog(job.log_line);

          // Resume live polling
          startPolling(saved.job_id);
          addLog("POLLING RESUMED — download still running in server", "ok");

        } else if (job.status === "done") {
          // Finished while popup was closed — show result
          showJobPanel(true);
          setProgress(100, "COMPLETE WHILE POPUP WAS CLOSED");
          addLog("JOB " + saved.job_id + " FINISHED WHILE AWAY", "ok");
          addLog("FILE: " + (job.filename || "check output folder"), "ok");
          showBanner("ok", "✓ DONE WHILE CLOSED // " + (job.filename || "").toUpperCase());
          clearActiveJobStorage();
          setDeploying(false);

        } else {
          // Error / cancelled
          showJobPanel(true);
          setProgress(0, "JOB ENDED");
          addLog("JOB " + saved.job_id + " ENDED: " + job.status.toUpperCase(), "err");
          if (job.error) addLog("ERROR: " + job.error, "err");
          showBanner("err", "JOB " + job.status.toUpperCase() + ": " + (job.error || "").toUpperCase());
          clearActiveJobStorage();
          setDeploying(false);
        }
      } catch {
        // Server unreachable — show stale warning
        showJobPanel(true);
        addLog("SERVER OFFLINE — cannot resume job " + saved.job_id, "err");
        addLog("JOB MAY STILL BE RUNNING IN BACKGROUND", "warn");
        $("jobTitleLine").textContent = `LAST JOB: ${saved.job_id} (SERVER OFFLINE)`;
        clearActiveJobStorage();
      }
      resolve();
    });
  });
}

function clearActiveJobStorage() {
  chrome.storage.local.remove("activeJob");
}

// ─── POLLING ────────────────────────────────────────────
let lastLogLine = ""; // deduplicate spam

function startPolling(jobId) {
  lastLogLine = "";
  drawProgressArc(0);
  pollInterval = setInterval(async () => {
    try {
      const res = await fetch(`${SERVER}/status/${jobId}`);
      if (!res.ok) return;
      const d = await res.json();
      updateJobStatus(d);
    } catch {}
  }, 400);
}

function updateJobStatus(d) {
  if (d.progress !== undefined) {
    const pct = Math.min(100, Math.max(0, parseFloat(d.progress) || 0));
    setProgress(pct, buildStatStr(d));
    updateStatFields(d);
  }

  // ── Smart log: only write when something meaningful changes ──
  if (d.log_line) {
    const line = d.log_line;
    const isProgressLine = /^\d+\.\d+%/.test(line);
    const isQueueNoise   = /queued|waiting for slot/i.test(line) && d.status === "queued";
    if (!isProgressLine && !isQueueNoise && line !== lastLogLine) {
      let type = "info";
      if (/post.proc|merging|ffmpeg|converting|embed|thumbnail|extracting/i.test(line)) type = "warn";
      else if (/error|failed|abort|cancel/i.test(line)) type = "err";
      else if (/complete|done|success/i.test(line)) type = "ok";
      else if (/retry|attempt/i.test(line)) type = "warn";
      addLog(line, type);
      lastLogLine = line;
    }
  }

  // Retry badge
  const badge = $("retryBadge");
  if (badge) {
    if (d.attempt > 1 && d.status !== "done") {
      badge.style.display = "inline";
      badge.textContent   = `RETRY ${d.attempt - 1}/${d.max_retries}`;
    } else if (d.status === "done") {
      badge.style.display = "none";
    }
  }

  // Speed graph
  if (d.speed_history && d.speed_history.length > 1) {
    speedHistory = d.speed_history;
    drawSpeedGraph(speedHistory);
  }

  // Playlist per-video progress
  if (d.pl_items && d.pl_items.length) {
    if ($("plProgressPanel") && $("plProgressPanel").style.display === "none") {
      const items = plSelectedItems.length > 0 ? plSelectedItems : d.pl_items;
      initPlProgressPanel(items.length ? items : d.pl_items);
    }
    updatePlProgress(d.pl_items, d.pl_current, d.pl_total);
  }

  // Phase switching: dl panel ↔ tape deck
  if (d.post_proc) {
    showPpPhase(d.pp_step, d.pp_tool, d.filename);
  } else if (_inPostProc && !d.post_proc && d.status !== "done") {
    // postprocessor finished but job not done yet (multi-step)
    showDlPhase();
  }

  if (d.status === "done")  { stopPolling(); handleComplete(d); }
  else if (d.status === "error") {
    stopPolling();
    setDeploying(false);
    const errMsg = (d.error || d.log_line || "UNKNOWN ERROR").toUpperCase();
    addLog("ERROR: " + errMsg, "err");
    showBanner("err", errMsg);
  }
  else if (d.status === "cancelled") {
    stopPolling();
    setDeploying(false);
    addLog("OPERATION ABORTED", "warn");
    showBanner("err", "ABORTED");
  }
  else if (d.status === "paused") {
    // Keep polling while paused
    setDeploying(true);
    if (d.status === "paused") {
      const line = "PAUSED — WAITING FOR RESUME";
      if (line !== lastLogLine) {
        addLog(line, "warn");
        lastLogLine = line;
      }
    }
    if ($("jobStats")) $("jobStats").textContent = "PAUSED";
  }
}

function buildStatStr(d) {
  const parts = [];
  if (d.speed)    parts.push(d.speed);
  if (d.eta)      parts.push("ETA:" + d.eta);
  if (d.progress) parts.push(Math.min(100, parseFloat(d.progress)).toFixed(1) + "%");
  if (d.size)     parts.push(d.size);
  return parts.join("  //  ") || "DOWNLOADING...";
}

function handleComplete(d) {
  stopReelAnimation();
  showDlPhase();
  setProgress(100, "OPERATION COMPLETE");
  setDeploying(false);
  addLog("MISSION COMPLETE", "ok");
  const file = d.filename || d.file || "file saved";
  showBanner("ok", "✓ COMPLETE // " + file.toUpperCase());
  currentJobId = null;
  clearActiveJobStorage();
  // Discord webhook notification
  sendDiscordNotification(d, true);
  // Refresh jobs tab badge immediately
  fetch(`${SERVER}/jobs`).then(r => r.json()).then(all => {
    const active = Object.values(all).filter(j => ["running","retrying","queued"].includes(j.status)).length;
    $("activeJobCount").textContent = active > 0 ? active : "";
  }).catch(() => {});
  setTimeout(saveToHistory, 500);
}

function stopPolling() {
  if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
}

// ─── CANCEL JOB ─────────────────────────────────────────
async function cancelJob() {
  if (!currentJobId) return;
  try {
    await fetch(`${SERVER}/cancel/${currentJobId}`, { method: "POST" });
    stopPolling();
    setDeploying(false);
    addLog("OPERATION ABORTED", "warn");
    showBanner("err", "ABORTED BY OPERATOR");
    currentJobId = null;
    clearActiveJobStorage(); // clear persisted state on abort
  } catch (e) { addLog("ABORT FAILED: " + e.message, "err"); }
}

// ─── QUEUE ───────────────────────────────────────────────
function addToQueue() {
  const url = $("urlInput").value.trim();
  if (!url) return showBanner("err", "NO URL TO QUEUE");

  const title = $("infoTitle").textContent || url.slice(-30);
  const item = {
    id:      Date.now().toString(36),
    url,
    mode:    currentMode,
    title,
    options: buildPayload(url),
    status:  "pending"
  };
  downloadQueue.push(item);
  saveQueueToStorage();
  renderQueue();
  updateQueueBadge();
  showBanner("ok", "ADDED TO QUEUE // " + title.slice(0,30).toUpperCase());
}

function renderQueue() {
  const list = $("queueList");
  if (!downloadQueue.length) {
    list.innerHTML = '<div class="empty-ops">QUEUE EMPTY — STANDBY</div>';
    return;
  }
  list.innerHTML = "";
  downloadQueue.forEach((item, idx) => {
    const el = document.createElement("div");
    el.className = "q-item";
    el.dataset.id = item.id;
    el.draggable = item.status === "pending";
    el.innerHTML = `
      <div class="q-drag-handle" title="Drag to reorder">
        <div class="q-drag-dot"></div>
        <div class="q-drag-dot"></div>
        <div class="q-drag-dot"></div>
        <div class="q-drag-dot"></div>
        <div class="q-drag-dot"></div>
        <div class="q-drag-dot"></div>
      </div>
      <div class="q-icon ${item.mode}">${modeIcon(item.mode)}</div>
      <div class="q-info">
        <div class="q-title">${escHtml(item.title.slice(0,50))}</div>
        <div class="q-meta">${item.mode.toUpperCase()} // ${item.url.slice(-28)}</div>
      </div>
      <span class="q-status ${item.status}">${item.status.toUpperCase()}</span>
      <button class="q-remove" data-id="${item.id}" title="Remove">✕</button>
    `;
    el.querySelector(".q-remove").addEventListener("click", e => {
      e.stopPropagation();
      removeFromQueue(item.id);
    });

    // ── Drag-and-drop ──
    let dragSrcId = null;
    el.addEventListener("dragstart", e => {
      dragSrcId = item.id;
      el.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.id);
    });
    el.addEventListener("dragend", () => {
      el.classList.remove("dragging");
      list.querySelectorAll(".q-item").forEach(r => r.classList.remove("drag-over"));
    });
    el.addEventListener("dragover", e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      list.querySelectorAll(".q-item").forEach(r => r.classList.remove("drag-over"));
      if (item.id !== e.dataTransfer.getData("text/plain")) {
        el.classList.add("drag-over");
      }
    });
    el.addEventListener("drop", e => {
      e.preventDefault();
      const srcId = e.dataTransfer.getData("text/plain");
      if (srcId === item.id) return;
      const srcIdx = downloadQueue.findIndex(i => i.id === srcId);
      const dstIdx = downloadQueue.findIndex(i => i.id === item.id);
      if (srcIdx < 0 || dstIdx < 0) return;
      const [moved] = downloadQueue.splice(srcIdx, 1);
      downloadQueue.splice(dstIdx, 0, moved);
      saveQueueToStorage();
      renderQueue();
      updateQueueBadge();
    });

    list.appendChild(el);
  });
}

function removeFromQueue(id) {
  downloadQueue = downloadQueue.filter(i => i.id !== id);
  saveQueueToStorage();
  renderQueue();
  updateQueueBadge();
}

function clearQueue() {
  downloadQueue = [];
  saveQueueToStorage();
  renderQueue();
  updateQueueBadge();
}

async function runQueue() {
  const pending = downloadQueue.filter(i => i.status === "pending");
  if (!pending.length) return;

  switchTab("download");

  for (const item of pending) {
    item.status = "running";
    renderQueue();
    showJobPanel(true);
    clearLog();
    setProgress(0, "QUEUE ITEM: " + item.title.slice(0,30));
    addLog("EXECUTING: " + item.title.slice(0,40), "warn");
    setDeploying(true);
    $("jobTitleLine").textContent = "QUEUE: " + item.title.slice(0,40);

    try {
      const res = await fetch(`${SERVER}/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(item.options)
      });
      const d = await res.json();
      if (d.job_id) {
        currentJobId = d.job_id;
        await waitForJob(d.job_id);
      }
      item.status = "done";
    } catch (e) {
      item.status = "error";
      addLog("ERROR: " + e.message, "err");
    }

    renderQueue();
  }
  setDeploying(false);
  addLog("QUEUE COMPLETE", "ok");
  saveQueueToStorage();
}

function waitForJob(jobId) {
  return new Promise(resolve => {
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`${SERVER}/status/${jobId}`);
        const d = await res.json();
        updateJobStatus(d);
        if (d.status === "done" || d.status === "error") {
          clearInterval(interval);
          resolve(d);
        }
      } catch { clearInterval(interval); resolve({}); }
    }, 700);
  });
}

function modeIcon(mode) {
  return { video: "▶", audio: "♪", playlist: "≡", subs: "✎" }[mode] || "?";
}

function updateQueueBadge() {
  const count = downloadQueue.filter(i => i.status === "pending").length;
  const el = $("queueCount");
  if (el) el.textContent = count > 0 ? count : "";
}

function saveQueueToStorage() {
  chrome.storage.local.set({ downloadQueue: JSON.stringify(downloadQueue) });
}

function loadQueueFromStorage() {
  chrome.storage.local.get("downloadQueue", data => {
    if (data.downloadQueue) {
      try {
        downloadQueue = JSON.parse(data.downloadQueue);
        // Reset running -> pending on reload
        downloadQueue.forEach(i => { if (i.status === "running") i.status = "pending"; });
        renderQueue();
        updateQueueBadge();
      } catch {}
    }
  });
}

// ─── HISTORY ────────────────────────────────────────────
function saveToHistory() {
  chrome.storage.local.get("dlHistory", data => {
    let history = [];
    try { history = JSON.parse(data.dlHistory || "[]"); } catch {}
    // History is managed server-side — just reload
  });
}

async function loadHistory() {
  try {
    const res = await fetch(`${SERVER}/history`);
    const d   = await res.json();
    renderHistory(d.history || []);
  } catch {
    $("historyList").innerHTML = '<div class="empty-state">SERVER OFFLINE</div>';
  }
}

function renderHistory(items) {
  const list = $("historyList");
  if (!items.length) {
    list.innerHTML = '<div class="empty-state">NO HISTORY YET</div>';
    return;
  }
  list.innerHTML = "";
  [...items].reverse().forEach(item => {
    const el = document.createElement("div");
    el.className = "h-item";
    const ts = item.timestamp ? new Date(item.timestamp * 1000).toLocaleString() : "";
    el.innerHTML = `
      <div class="h-top">
        <span class="h-filename">${escHtml(item.filename || item.url || "UNKNOWN")}</span>
        <span class="h-badge ${item.status === "done" ? "ok" : "err"}">${item.status.toUpperCase()}</span>
      </div>
      <div class="h-meta">${item.mode?.toUpperCase() || ""} // ${ts}</div>
    `;
    list.appendChild(el);
  });
}

async function clearHistory() {
  try {
    await fetch(`${SERVER}/history/clear`, { method: "POST" });
    $("historyList").innerHTML = '<div class="empty-state">HISTORY CLEARED</div>';
  } catch {}
}

// ─── SETTINGS ────────────────────────────────────────────
async function loadSettings() {
  try {
    const res = await fetch(`${SERVER}/settings`);
    const d = await res.json();
    settings = d;
    // Existing fields
    if (d.output_dir)    $("outputDirInput").value    = d.output_dir;
    if (d.output_dir_video) $("outputDirVideoInput").value = d.output_dir_video;
    if (d.output_dir_audio) $("outputDirAudioInput").value = d.output_dir_audio;
    if (d.port)          $("serverPortInput").value   = d.port;
    if (d.filename_tpl)  $("filenameTplSel").value    = d.filename_tpl;
    if (d.concurrent)    { $("concurrentSlider").value = d.concurrent; $("concurrentVal").textContent = d.concurrent; }
    if (d.rate_limit    !== undefined) $("rateLimitInput").value   = d.rate_limit;
    if (d.ffmpeg_path   !== undefined) $("ffmpegPathInput").value  = d.ffmpeg_path;
    if (d.max_retries   !== undefined) $("maxRetriesSel").value    = d.max_retries;
    if (d.retry_wait    !== undefined) $("retryWaitInput").value   = d.retry_wait;
    if (d.notify        !== undefined) $("notifyChk").checked      = d.notify;
    if (d.auto_open     !== undefined) $("autoOpenChk").checked    = d.auto_open;
    if (d.use_cookies   !== undefined) $("cookieChk").checked      = d.use_cookies;
    // New fields
    if (d.archive_file        ) $("archiveFileInput").value        = d.archive_file;
    if (d.socket_timeout      ) $("socketTimeoutInput").value      = d.socket_timeout;
    if (d.frag_retries        ) $("fragRetriesSel").value          = d.frag_retries;
    if (d.retry_http_codes    ) $("retryHttpCodesInput").value     = d.retry_http_codes;
    if (d.proxy               ) $("proxyInput").value              = d.proxy;
    if (d.source_address      ) $("sourceAddressInput").value      = d.source_address;
    if (d.geo_bypass_country  ) $("geoBypassCountryInput").value   = d.geo_bypass_country;
    if (d.thumb_format  !== undefined) $("thumbFormatSel").value   = d.thumb_format;
    if (d.sub_encoding  !== undefined) $("subEncodingSel").value   = d.sub_encoding;
    if (d.write_info_json  !== undefined) $("writeInfoJsonChk").checked   = d.write_info_json;
    if (d.keep_video       !== undefined) $("keepVideoChk").checked       = d.keep_video;
    if (d.add_chapters     !== undefined) $("addChaptersChk").checked     = d.add_chapters;
    if (d.split_chapters   !== undefined) $("splitChaptersChk").checked   = d.split_chapters;
    if (d.remux_video      !== undefined) $("remuxVideoChk").checked      = d.remux_video;
    if (d.max_history      !== undefined) $("maxHistorySel").value        = d.max_history;
    if (d.dup_check        !== undefined) $("dupCheckSel").value          = d.dup_check;
    if (d.clear_hist_on_start !== undefined) $("clearHistOnStartChk").checked = d.clear_hist_on_start;
    if (d.skip_if_in_archive  !== undefined) $("skipIfInArchiveChk").checked  = d.skip_if_in_archive;
    if (d.scanline !== undefined) {
      $("scanlineChk").checked = d.scanline;
      document.body.classList.toggle("no-scanline", !d.scanline);
    }
    if (d.accent) applyAccent(d.accent);
    // Filesize: parse "500M" → value=500, unit=M
    if (d.min_filesize) { const m = d.min_filesize.match(/^(\d+)([KMG]?)$/); if (m) { $("minFilesizeInput").value = m[1]; $("minFilesizeUnit").value = m[2] || ""; } }
    if (d.max_filesize) { const m = d.max_filesize.match(/^(\d+)([KMG]?)$/); if (m) { $("maxFilesizeInput").value = m[1]; $("maxFilesizeUnit").value = m[2] || ""; } }
    // User-agent select
    if (d.user_agent !== undefined) {
      const sel = $("userAgentSel");
      const match = sel && [...sel.options].some(o => o.value === d.user_agent);
      if (match) { sel.value = d.user_agent; }
      else if (d.user_agent) { if (sel) sel.value = "custom"; $("customUARow").style.display = "block"; $("customUAInput").value = d.user_agent; }
    }
    // Notifications + Auth fields
    if (d.discord_webhook       !== undefined) $("discordWebhookInput").value      = d.discord_webhook;
    if (d.webhook_on_complete   !== undefined) $("webhookOnCompleteChk").checked   = d.webhook_on_complete;
    if (d.webhook_on_error      !== undefined) $("webhookOnErrorChk").checked      = d.webhook_on_error;
    if (d.webhook_include_thumb !== undefined) $("webhookIncludeThumbChk").checked = d.webhook_include_thumb;
    if (d.cookie_file_path      !== undefined) $("cookieFilePathInput").value      = d.cookie_file_path;
    if (d.use_cookie_file       !== undefined) $("useCookieFileChk").checked       = d.use_cookie_file;
  } catch {}
}

async function saveSettings() {
  // Build filesize strings
  const minFsVal  = $("minFilesizeInput").value.trim();
  const minFsUnit = $("minFilesizeUnit").value;
  const maxFsVal  = $("maxFilesizeInput").value.trim();
  const maxFsUnit = $("maxFilesizeUnit").value;
  const uaSel     = $("userAgentSel").value;
  const ua        = uaSel === "custom" ? $("customUAInput").value.trim() : uaSel;

  const s = {
    output_dir:          $("outputDirInput").value.trim(),
    output_dir_video:    $("outputDirVideoInput").value.trim(),
    output_dir_audio:    $("outputDirAudioInput").value.trim(),
    port:                parseInt($("serverPortInput").value),
    filename_tpl:        $("filenameTplSel").value,
    concurrent:          parseInt($("concurrentSlider").value),
    rate_limit:          parseInt($("rateLimitInput").value) || 0,
    ffmpeg_path:         $("ffmpegPathInput").value.trim(),
    max_retries:         parseInt($("maxRetriesSel").value),
    retry_wait:          parseInt($("retryWaitInput").value) || 5,
    notify:              $("notifyChk").checked,
    auto_open:           $("autoOpenChk").checked,
    use_cookies:         $("cookieChk").checked,
    // New
    archive_file:        $("archiveFileInput").value.trim(),
    socket_timeout:      parseInt($("socketTimeoutInput").value) || 30,
    frag_retries:        $("fragRetriesSel").value,
    retry_http_codes:    $("retryHttpCodesInput").value.trim(),
    proxy:               $("proxyInput").value.trim(),
    user_agent:          ua,
    source_address:      $("sourceAddressInput").value.trim(),
    geo_bypass_country:  $("geoBypassCountryInput").value.trim().toUpperCase(),
    thumb_format:        $("thumbFormatSel").value,
    sub_encoding:        $("subEncodingSel").value,
    write_info_json:     $("writeInfoJsonChk").checked,
    keep_video:          $("keepVideoChk").checked,
    add_chapters:        $("addChaptersChk").checked,
    split_chapters:      $("splitChaptersChk").checked,
    remux_video:         $("remuxVideoChk").checked,
    max_history:         parseInt($("maxHistorySel").value) || 200,
    dup_check:           $("dupCheckSel").value,
    clear_hist_on_start: $("clearHistOnStartChk").checked,
    skip_if_in_archive:  $("skipIfInArchiveChk").checked,
    accent:              document.body.dataset.accent || "red",
    scanline:            $("scanlineChk").checked,
    min_filesize:        minFsVal && minFsUnit ? minFsVal + minFsUnit : "",
    max_filesize:        maxFsVal && maxFsUnit ? maxFsVal + maxFsUnit : "",
    // Notifications
    discord_webhook:       $("discordWebhookInput").value.trim(),
    webhook_on_complete:   $("webhookOnCompleteChk").checked,
    webhook_on_error:      $("webhookOnErrorChk").checked,
    webhook_include_thumb: $("webhookIncludeThumbChk").checked,
    // Auth
    cookie_file_path:      $("cookieFilePathInput").value.trim(),
    use_cookie_file:       $("useCookieFileChk").checked,
  };
  try {
    const res = await fetch(`${SERVER}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(s)
    });
    if (res.ok) {
      $("settingsNote").textContent = "✓ CONFIG SAVED";
      $("settingsNote").style.color = "";
      settings = s;
      SERVER = `http://localhost:${s.port || 9191}`;
      document.body.classList.toggle("no-scanline", !s.scanline);
      applyAccent(s.accent);
      setTimeout(() => { $("settingsNote").textContent = ""; }, 2500);
    }
  } catch (e) {
    $("settingsNote").style.color = "#e03030";
    $("settingsNote").textContent = "SAVE FAILED: " + e.message;
  }
}

// ─── ACCENT COLOR ────────────────────────────────────────
const accentColors = {
  red:    { main:"#cc1a0f", dim:"#3a0704", border:"#660a05" },
  amber:  { main:"#d4600a", dim:"#3a1a04", border:"#7a3006" },
  green:  { main:"#1a7a2a", dim:"#04200a", border:"#0a4414" },
  blue:   { main:"#1a4a9a", dim:"#04102a", border:"#0a2466" },
  purple: { main:"#6a1a9a", dim:"#1a0430", border:"#3a0a66" },
};

function applyAccent(name) {
  const c = accentColors[name] || accentColors.red;
  document.documentElement.style.setProperty("--red",  c.main);
  document.documentElement.style.setProperty("--red2", c.border);
  document.documentElement.style.setProperty("--red3", c.border);
  document.documentElement.style.setProperty("--red-dim", c.dim);
  document.documentElement.style.setProperty("--tx-red",  c.main);
  document.body.dataset.accent = name;
  // Update swatch active state
  $$(".accent-swatch").forEach(s => s.classList.toggle("active", s.dataset.accent === name));
}

function initAccentPicker() {
  $$(".accent-swatch").forEach(btn => {
    btn.addEventListener("click", () => {
      applyAccent(btn.dataset.accent);
    });
  });
  $("userAgentSel")?.addEventListener("change", () => {
    $("customUARow").style.display = $("userAgentSel").value === "custom" ? "block" : "none";
  });
  $("scanlineChk")?.addEventListener("change", () => {
    document.body.classList.toggle("no-scanline", !$("scanlineChk").checked);
  });
}

// ─── UI HELPERS ──────────────────────────────────────────
function setDeploying(active) {
  $("deployBtn").disabled = active;
  $("deployLabel").textContent = active ? "OPERATION IN PROGRESS..." : "⬇ EXECUTE";
}

// ─── BOTTOM DRAWER ───────────────────────────────────────
let _drawerOpen    = false;
let _drawerInited  = false;
let _firstTick     = true; // auto-open on first progress tick

function showJobPanel(v) {
  const root = $("activeJob");
  if (!root) return;
  root.style.display = v ? "block" : "none";
  if (v) {
    _drawerOpen   = false;
    _drawerInited = false;
    _firstTick    = true;
    root.classList.remove("open");
    showDlPhase();
    initDrawerHandle();
    drawRunwayGauge(0);
  } else {
    root.classList.remove("open");
    _drawerOpen = false;
  }
}

function initDrawerHandle() {
  if (_drawerInited) return;
  _drawerInited = true;
  const handle = $("drawerHandle");
  if (handle) handle.addEventListener("click", toggleDrawer);
}

function toggleDrawer() {
  _drawerOpen = !_drawerOpen;
  const root  = $("activeJob");
  if (root) root.classList.toggle("open", _drawerOpen);
  const chev = $("dhChevron");
  if (chev) chev.textContent = _drawerOpen ? "▼" : "▲";
}

function openDrawer() {
  if (_drawerOpen) return;
  _drawerOpen = true;
  const root = $("activeJob");
  if (root) root.classList.add("open");
  const chev = $("dhChevron");
  if (chev) chev.textContent = "▼";
}

function closeDrawer() {
  _drawerOpen = false;
  const root  = $("activeJob");
  if (root) root.classList.remove("open");
  const chev = $("dhChevron");
  if (chev) chev.textContent = "▲";
}

// ─── PHASE SWITCHING ─────────────────────────────────────
let _inPostProc = false;

function showDlPhase() {
  if ($("dlPhase")) $("dlPhase").style.display = "block";
  if ($("ppPhase")) $("ppPhase").style.display = "none";
  _inPostProc = false;
}

function showPpPhase(step, tool, filename) {
  if ($("dlPhase")) $("dlPhase").style.display = "none";
  if ($("ppPhase")) $("ppPhase").style.display = "block";
  if ($("ppStep"))  $("ppStep").textContent    = step || "PROCESSING...";
  if ($("ppTool"))  $("ppTool").textContent    = tool || "ffmpeg";
  if ($("ppFilename") && filename) {
    $("ppFilename").textContent = filename;
  }
  if (!_inPostProc) {
    _inPostProc = true;
    startReelAnimation();
  }
}

// ─── TAPE DECK REEL ANIMATION ────────────────────────────
let _reelAngle  = 0;
let _reelRafId  = null;
let _reelActive = false;

function startReelAnimation() {
  if (_reelRafId) return;
  _reelActive = true;
  function tick() {
    _reelAngle = (_reelAngle + 2.5) % 360;
    drawReel("reelL", _reelAngle, true);
    drawReel("reelR", _reelAngle * 0.7, false);
    if (_reelActive) _reelRafId = requestAnimationFrame(tick);
  }
  _reelRafId = requestAnimationFrame(tick);
}

function stopReelAnimation() {
  _reelActive = false;
  if (_reelRafId) { cancelAnimationFrame(_reelRafId); _reelRafId = null; }
  drawReel("reelL", 0, true, true);
  drawReel("reelR", 0, false, true);
}

function drawReel(canvasId, angle, isLeft, stopped) {
  const c = $(canvasId);
  if (!c) return;
  const ctx = c.getContext("2d");
  const W = c.width, H = c.height, cx = W/2, cy = H/2;
  ctx.clearRect(0, 0, W, H);
  const rad = angle * Math.PI / 180;

  // Outer ring
  ctx.beginPath();
  ctx.arc(cx, cy, 28, 0, Math.PI*2);
  ctx.strokeStyle = stopped ? "#1e1e24" : "#2a1010";
  ctx.lineWidth = 1;
  ctx.stroke();

  // Spokes (3 arms rotating)
  const spokeColor = stopped ? "#1e1e24" : "#660a05";
  const tipColor   = stopped ? "#1e1e24" : "#cc1a0f";
  for (let i = 0; i < 3; i++) {
    const a = rad + (i / 3) * Math.PI * 2;
    const x1 = cx + Math.cos(a) * 8;
    const y1 = cy + Math.sin(a) * 8;
    const x2 = cx + Math.cos(a) * 24;
    const y2 = cy + Math.sin(a) * 24;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = spokeColor;
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.stroke();
    // tip dot
    ctx.beginPath();
    ctx.arc(x2, y2, 3, 0, Math.PI*2);
    ctx.fillStyle = tipColor;
    ctx.fill();
  }

  // Hub
  ctx.beginPath();
  ctx.arc(cx, cy, 7, 0, Math.PI*2);
  ctx.fillStyle = "#0d0d0f";
  ctx.fill();
  ctx.strokeStyle = stopped ? "#1e1e24" : "#cc1a0f";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Hub centre dot
  ctx.beginPath();
  ctx.arc(cx, cy, 2, 0, Math.PI*2);
  ctx.fillStyle = stopped ? "#1e1e24" : "#cc1a0f";
  ctx.fill();
}

// ─── HUD CLOCK ───────────────────────────────────────────
function tickClock() {
  const now = new Date();
  const hh  = String(now.getHours()).padStart(2,"0");
  const mm  = String(now.getMinutes()).padStart(2,"0");
  const ss  = String(now.getSeconds()).padStart(2,"0");
  if ($("hudClock")) $("hudClock").textContent = `${hh}:${mm}:${ss}`;
  if ($("hudDate")) {
    const dd = String(now.getDate()).padStart(2,"0");
    const mo = String(now.getMonth()+1).padStart(2,"0");
    const yy = now.getFullYear();
    $("hudDate").textContent = `${dd}/${mo}/${yy}`;
  }
}
setInterval(tickClock, 1000);
tickClock();

function setProgress(pct, label) {
  const clamped = Math.min(100, Math.max(0, pct || 0));
  const rounded = Math.round(clamped) + "%";
  drawRunwayGauge(clamped);
  // strip percentage (always visible)
  if ($("progPct"))  $("progPct").textContent  = rounded;
  // panel percentage (inside drawer)
  if ($("rwPctFull")) $("rwPctFull").textContent = rounded;
  // panel status label
  if ($("jobStats")) $("jobStats").textContent = label || "";
  // auto-open drawer on first real progress
  if (_firstTick && clamped > 0) {
    _firstTick = false;
    openDrawer();
  }
}

// ─── RUNWAY LIGHTS GAUGE ─────────────────────────────────
const RW_DOT_COUNT = 12;

function initRunwayDots() {
  const dots = $("rwDots");
  if (!dots || dots.children.length === RW_DOT_COUNT) return;
  dots.innerHTML = "";
  for (let i = 0; i < RW_DOT_COUNT; i++) {
    const d = document.createElement("div");
    d.className = "rw-dot";
    d.id = `rwd${i}`;
    dots.appendChild(d);
  }
}

function drawRunwayGauge(pct) {
  initRunwayDots();
  const isDone = pct >= 100;
  const isProc = pct >= 99 && !isDone;

  // Bar fill + pulse
  const fill  = $("rwBarFill");
  const pulse = $("rwBarPulse");
  if (fill) {
    fill.style.width = pct + "%";
    fill.className   = "rw-bar-fill" + (isDone ? " done" : "");
  }
  if (pulse) {
    pulse.style.left    = (pct - 3) + "%";
    pulse.style.display = (isDone || pct === 0) ? "none" : "block";
  }

  // Panel pct element — class only (text set by setProgress)
  const pctEl = $("rwPctFull");
  if (pctEl) pctEl.className = isDone ? "rw-pct done" : "rw-pct";

  // State label
  const lbl = $("sgLabel");
  if (lbl) {
    if      (isDone)  { lbl.textContent = "COMPLETE"; lbl.className = "rw-state done";   }
    else if (isProc)  { lbl.textContent = "PROC...";  lbl.className = "rw-state proc";   }
    else if (pct > 0) { lbl.textContent = "ACTIVE";   lbl.className = "rw-state active"; }
    else              { lbl.textContent = "STANDBY";  lbl.className = "rw-state";        }
  }

  // Runway dots
  const litCount = Math.round(pct / 100 * RW_DOT_COUNT);
  for (let i = 0; i < RW_DOT_COUNT; i++) {
    const dot = $(`rwd${i}`);
    if (!dot) return;
    const isLit = i < litCount;
    const isHi  = isLit && i >= RW_DOT_COUNT - 3 && !isDone;
    dot.className = "rw-dot" +
      (isLit            ? " lit"  : "") +
      (isHi             ? " hi"   : "") +
      (isDone && isLit  ? " done" : "");
  }
}

function drawProgressArc(pct) { drawRunwayGauge(pct); }
function drawSegGauge(pct)    { drawRunwayGauge(pct); }

function updateStatFields(d) {
  if ($("gSpeed")) $("gSpeed").textContent = d.speed || "—";
  if ($("gEta"))   $("gEta").textContent   = d.eta   || "—";
  if ($("gSize"))  $("gSize").textContent  = d.size  || "—";
  // Color the strip progPct on done
  const stripPct = $("progPct");
  if (stripPct) stripPct.className = "dsb-val" + (d.status === "done" ? " done" : "");
  if ($("jobStats")) {
    const pct = d.progress ? Math.min(100, parseFloat(d.progress)).toFixed(1) + "%" : "";
    if      (d.status === "running"  && pct) $("jobStats").textContent = "DOWNLOADING " + pct;
    else if (d.status === "retrying")        $("jobStats").textContent = "RETRYING...";
    else if (d.status === "queued")          $("jobStats").textContent = "QUEUED";
    else if (d.status === "running")         $("jobStats").textContent = "STARTING...";
  }
}

function clearLog() { $("logTerminal").innerHTML = ""; }

function addLog(msg, type = "") {
  const line = document.createElement("span");
  line.className = "log-line " + type;
  line.textContent = "> " + msg;
  $("logTerminal").appendChild(line);
  $("logTerminal").scrollTop = $("logTerminal").scrollHeight;
}

function showBanner(type, msg) {
  $("resultBanner").innerHTML = `<div class="banner-${type}">${msg}</div>`;
}

function escHtml(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

// ─── SPEED GRAPH ─────────────────────────────────────────
function drawSpeedGraph(history) {
  const canvas = $("speedGraph");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;

  ctx.clearRect(0, 0, W, H);

  // Background
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);

  if (!history || history.length < 2) return;

  const values = history.map(p => p[1]);
  const maxVal = Math.max(...values, 1);

  // Update peak
  const currentPeak = Math.max(...values);
  if (currentPeak > peakSpeed) {
    peakSpeed = currentPeak;
    $("graphPeak").textContent = `PEAK: ${formatKbps(peakSpeed)}`;
  }

  // Grid lines — horizontal
  ctx.strokeStyle = "#1a1a1a";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = Math.floor(H * (i / 4)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }

  // Keep last N points that fit the canvas width
  const points = history.slice(-W);
  const step   = W / Math.max(points.length - 1, 1);

  // Fill area under graph
  ctx.beginPath();
  ctx.moveTo(0, H);
  points.forEach((p, i) => {
    const x = i * step;
    const y = H - (p[1] / maxVal) * (H - 4);
    if (i === 0) ctx.lineTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.lineTo((points.length - 1) * step, H);
  ctx.closePath();

  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0,   "rgba(204,26,15,0.4)");
  grad.addColorStop(0.6, "rgba(204,26,15,0.08)");
  grad.addColorStop(1,   "rgba(204,26,15,0)");
  ctx.fillStyle = grad;
  ctx.fill();

  // Line
  ctx.beginPath();
  ctx.strokeStyle = "#cc1a0f";
  ctx.lineWidth   = 1.5;
  ctx.lineJoin    = "round";
  points.forEach((p, i) => {
    const x = i * step;
    const y = H - (p[1] / maxVal) * (H - 4);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Current speed dot
  if (points.length > 0) {
    const last = points[points.length - 1];
    const x = (points.length - 1) * step;
    const y = H - (last[1] / maxVal) * (H - 4);
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
  }
}

function clearGraph() {
  const canvas = $("speedGraph");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#080809";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if ($("graphPeak")) $("graphPeak").textContent = "";
  peakSpeed = 0;
}

function formatKbps(kbps) {
  if (kbps >= 1024) return (kbps / 1024).toFixed(1) + " MB/S";
  return Math.round(kbps) + " KB/S";
}

// ─── LIVE JOBS (concurrent queue tab) ────────────────────
function startLiveJobsPolling() {
  if (liveJobsPollInterval) return;
  pollLiveJobs();
  liveJobsPollInterval = setInterval(pollLiveJobs, 1000);
}

function stopLiveJobsPolling() {
  if (liveJobsPollInterval) {
    clearInterval(liveJobsPollInterval);
    liveJobsPollInterval = null;
  }
}

async function pollLiveJobs() {
  try {
    const res = await fetch(`${SERVER}/status/all`);
    if (!res.ok) return;
    const all = await res.json();
    renderLiveJobs(all);
  } catch {}
}

function renderLiveJobs(all) {
  const section = $("liveJobsSection");
  const list    = $("liveJobsList");
  const active  = Object.entries(all).filter(
    ([, j]) => ["running","retrying","queued","paused"].includes(j.status)
  );

  if (!active.length) {
    section.style.display = "none";
    return;
  }

  section.style.display = "block";
  list.innerHTML = "";

  active.forEach(([jid, j]) => {
    const card = document.createElement("div");
    card.className = `live-job-card ${j.status}`;

    const pct   = Math.round(parseFloat(j.progress) || 0);
    const spd   = j.speed || "";
    const eta   = j.eta   || "";
    const retry = j.attempt > 1 ? ` · RETRY ${j.attempt - 1}` : "";
    const statLabel = j.status === "retrying"
      ? `⟳ RETRYING${retry}`
      : j.status === "queued"
        ? "⋯ QUEUED"
        : `▶ ${pct}%`;

    card.innerHTML = `
      <div class="live-job-top">
        <span class="live-job-id">${jid}${retry}</span>
        <span class="live-job-pct">${statLabel}</span>
      </div>
      <div class="live-mini-bar">
        <div class="live-mini-fill ${j.status}" style="width:${pct}%"></div>
      </div>
      <div class="live-job-speed">${spd ? spd + (eta ? "  ETA " + eta : "") : j.status.toUpperCase()}</div>
    `;
    list.appendChild(card);
  });
}

// ══════════════════════════════════════════════════════════
// JOBS TAB — OPERATIONS CENTER
// ══════════════════════════════════════════════════════════

let jobsTabPollInterval = null;
let completedJobsCache  = {}; // persisted locally so clear works

function startJobsTabPolling() {
  renderJobsTab();
  jobsTabPollInterval = setInterval(renderJobsTab, 1000);
}

function stopJobsTabPolling() {
  if (jobsTabPollInterval) { clearInterval(jobsTabPollInterval); jobsTabPollInterval = null; }
}

async function renderJobsTab() {
  let all = {};
  try {
    const res = await fetch(`${SERVER}/jobs`);
    if (res.ok) all = await res.json();
  } catch { return; }

  const entries   = Object.entries(all);
  const active    = entries.filter(([, j]) => ["running","retrying","queued","paused"].includes(j.status));
  const done      = entries.filter(([, j]) => j.status === "done");
  const failed    = entries.filter(([, j]) => j.status === "error");
  const completed = [...done, ...failed];

  // ── Stats bar ──
  const totalSpeed = active.reduce((sum, [, j]) => {
    const kbps = parseSpeedToKbps(j.speed);
    return sum + kbps;
  }, 0);

  $("jstatActive").textContent  = active.length;
  $("jstatDone").textContent    = done.length;
  $("jstatFailed").textContent  = failed.length;
  $("jstatSpeed").textContent   = totalSpeed > 0 ? formatSpeed(totalSpeed) : "—";
  $("activeJobCount").textContent = active.length > 0 ? active.length : "";

  // ── Active downloads ──
  $("activeCount").textContent = active.length;
  const activeList = $("activeDownloadsList");

  if (!active.length) {
    activeList.innerHTML = '<div class="empty-state-sm">NO ACTIVE DOWNLOADS</div>';
  } else {
    // Update existing cards or create new ones (avoid full re-render flicker)
    const existingIds = new Set([...activeList.querySelectorAll(".dl-card")].map(c => c.dataset.jobId));
    const incomingIds = new Set(active.map(([id]) => id));

    // Remove cards no longer active
    activeList.querySelectorAll(".dl-card").forEach(card => {
      if (!incomingIds.has(card.dataset.jobId)) card.remove();
    });

    active.forEach(([jid, j]) => {
      const pct = parseFloat(j.progress) || 0;
      const rawPct = parseFloat(j.progress) || 0;
      let card  = activeList.querySelector(`[data-job-id="${jid}"]`);

      if (!card) {
        card = buildActiveCard(jid, j);
        activeList.appendChild(card);
      } else {
        updateActiveCard(card, jid, j, rawPct);
      }
    });
  }

  // ── Completed downloads ──
  $("completedCount").textContent = completed.length;
  const compList = $("completedDownloadsList");

  if (!completed.length) {
    compList.innerHTML = '<div class="empty-state-sm">NO COMPLETED DOWNLOADS</div>';
  } else {
    const existingCompIds = new Set([...compList.querySelectorAll(".dl-card")].map(c => c.dataset.jobId));
    completed.forEach(([jid, j]) => {
      if (!existingCompIds.has(jid)) {
        const card = buildCompletedCard(jid, j);
        compList.insertBefore(card, compList.firstChild); // newest first
      }
    });
  }
}

// ── Build a new active card ──
function buildActiveCard(jid, j) {
  const card = document.createElement("div");
  card.className    = "dl-card";
  card.dataset.jobId = jid;

  const pct    = Math.min(100, Math.max(0, parseFloat(j.progress) || 0));
  const modeClass = "mode-" + (j.mode || "video");
  const elapsed   = j.elapsed ? formatElapsed(j.elapsed) : "";

  card.innerHTML = `
    <div class="dl-card-hdr">
      <div class="dl-card-left">
        <div class="dl-card-title">${escHtml((j.title || j.url || jid).slice(0, 52))}</div>
        <div class="dl-card-meta">
          <span class="dl-chip ${modeClass}">${(j.mode || "VIDEO").toUpperCase()}</span>
          <span class="dl-chip" id="chip-status-${jid}">▶ RUNNING</span>
          ${j.attempt > 1 ? `<span class="dl-chip" style="color:#ff9800;border-color:#7a4400">⟳ RETRY ${j.attempt-1}</span>` : ""}
        </div>
      </div>
      <div class="dl-card-actions">
        <button class="dl-act-btn abort" id="abort-btn-${jid}" title="Abort">✕</button>
        <button class="dl-act-btn pause" id="pause-btn-${jid}" data-job-id="${jid}" title="${j.paused || j.status === 'paused' ? 'Resume' : 'Pause'}">${j.paused || j.status === 'paused' ? '▶' : '⏸'}</button>
      </div>
    </div>
    <div class="dl-prog-row">
      <div class="dl-prog-track">
        <div class="dl-prog-fill ${pct === 0 ? 'indeterminate' : ''}" id="fill-${jid}" style="width:${pct}%"></div>
      </div>
      <span class="dl-pct" id="pct-${jid}">${Math.round(pct)}%</span>
    </div>
    <div class="dl-stats-row">
      <div class="dl-stats-left">
        <span class="dl-stat">SPD <span id="spd-${jid}">${j.speed || "—"}</span></span>
        <span class="dl-stat">ETA <span id="eta-${jid}">${j.eta   || "—"}</span></span>
        <span class="dl-stat">SIZE <span id="sz-${jid}">${j.size  || "—"}</span></span>
      </div>
      <canvas class="dl-sparkline" id="spark-${jid}" width="64" height="18"></canvas>
    </div>
  `;

  drawSparkline(card.querySelector(`#spark-${jid}`), j.speed_history || []);

  card.querySelector(`#abort-btn-${jid}`).addEventListener("click", () => abortJob(jid));
  card.querySelector(`#pause-btn-${jid}`).addEventListener("click", () => togglePauseJob(jid));

  return card;
}

// ── Update an existing active card in-place (no flicker) ──
function updateActiveCard(card, jid, j, rawPct) {
  const pct = Math.min(100, Math.max(0, rawPct || 0));
  const fill   = card.querySelector(`#fill-${jid}`);
  const pctEl  = card.querySelector(`#pct-${jid}`);
  const spdEl  = card.querySelector(`#spd-${jid}`);
  const etaEl  = card.querySelector(`#eta-${jid}`);
  const szEl   = card.querySelector(`#sz-${jid}`);
  const spark  = card.querySelector(`#spark-${jid}`);
  const status = card.querySelector(`#chip-status-${jid}`);

  if (fill) {
    if (pct > 0) fill.classList.remove("indeterminate");
    fill.style.width = pct + "%";
  }
  if (pctEl)  pctEl.textContent  = Math.round(pct) + "%";
  if (spdEl)  spdEl.textContent  = j.speed || "—";
  if (etaEl)  etaEl.textContent  = j.eta   || "—";
  if (szEl)   szEl.textContent   = j.size  || "—";
  if (status) {
    if      (j.status === "retrying") status.textContent = "⟳ RETRYING";
    else if (j.status === "queued")   status.textContent = "⋯ QUEUED";
    else if (j.status === "paused")   status.textContent = "⏸ PAUSED";
    else                               status.textContent = "▶ RUNNING";
  }

  const pauseBtn = card.querySelector(`#pause-btn-${jid}`);
  const isPaused = j.paused || j.status === "paused";
  if (pauseBtn) {
    pauseBtn.title = isPaused ? "Resume" : "Pause";
    pauseBtn.textContent = isPaused ? "▶" : "⏸";
  }

  if (spark && j.speed_history) drawSparkline(spark, j.speed_history);
}

// ── Build a completed card ──
function buildCompletedCard(jid, j) {
  const card = document.createElement("div");
  card.className    = "dl-card " + (j.status === "error" ? "error" : "done");
  card.dataset.jobId = jid;

  const modeClass = "mode-" + (j.mode || "video");
  const ts = j.timestamp ? new Date(j.timestamp * 1000).toLocaleTimeString() : "";
  const elapsed = j.elapsed ? formatElapsed(j.elapsed) : "";

  if (j.status === "error") {
    card.innerHTML = `
      <div class="dl-card-hdr">
        <div class="dl-card-left">
          <div class="dl-card-title">${escHtml((j.title || j.url || jid).slice(0, 52))}</div>
          <div class="dl-card-meta">
            <span class="dl-chip ${modeClass}">${(j.mode||"VIDEO").toUpperCase()}</span>
            <span class="dl-chip" style="color:#ef5350;border-color:var(--red2)">✕ FAILED</span>
            ${ts ? `<span class="dl-chip">${ts}</span>` : ""}
          </div>
        </div>
        <div class="dl-card-actions">
          <button class="dl-act-btn rerun" id="rerun-btn-${jid}" title="Re-download">↺</button>
        </div>
      </div>
      <div class="dl-error-msg">${escHtml((j.error || "UNKNOWN ERROR").slice(0, 80))}</div>
    `;
  } else {
    card.innerHTML = `
      <div class="dl-card-hdr">
        <div class="dl-card-left">
          <div class="dl-card-title">${escHtml((j.title || j.filename || jid).slice(0, 52))}</div>
          <div class="dl-card-meta">
            <span class="dl-chip ${modeClass}">${(j.mode||"VIDEO").toUpperCase()}</span>
            <span class="dl-chip" style="color:#43a047;border-color:var(--green2)">✓ DONE</span>
            ${elapsed ? `<span class="dl-chip">${elapsed}</span>` : ""}
            ${ts ? `<span class="dl-chip">${ts}</span>` : ""}
          </div>
        </div>
        <div class="dl-card-actions">
          <button class="dl-act-btn open"  id="open-btn-${jid}"  title="Open folder">⎙</button>
          <button class="dl-act-btn rerun" id="rerun-btn-${jid}" title="Re-download">↺</button>
        </div>
      </div>
      <div class="dl-done-row">
        <span class="dl-done-file">${escHtml((j.filename || "").slice(0, 55))}</span>
        <span class="dl-done-size">${j.filesize_str || ""}</span>
      </div>
    `;
  }

  // Attach listeners (CSP forbids inline onclick in extensions)
  const rerunBtn = card.querySelector(`#rerun-btn-${jid}`);
  const openBtn  = card.querySelector(`#open-btn-${jid}`);
  if (rerunBtn) rerunBtn.addEventListener("click", () => rerunJob(jid));
  if (openBtn)  openBtn.addEventListener("click",  () => openFolder(jid));

  return card;
}

// ── Sparkline canvas ──
function drawSparkline(canvas, history) {
  if (!canvas || !history || history.length < 2) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(...history, 1);
  ctx.beginPath();
  ctx.strokeStyle = "#c8a84b";
  ctx.lineWidth   = 1.5;
  history.forEach((v, i) => {
    const x = (i / (history.length - 1)) * w;
    const y = h - (v / max) * (h - 2) - 1;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
  // Fill under
  ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath();
  ctx.fillStyle = "rgba(200,168,75,0.08)";
  ctx.fill();
}

// ── Action handlers ──
async function abortJob(jid) {
  try {
    await fetch(`${SERVER}/cancel/${jid}`, { method: "POST" });
    renderJobsTab();
  } catch (err) {
    console.log(`Cannoot abort job ${jid}\nERROR TYPE : ${err.name}\nERROR MSG  : ${err.message}`);
  }
}

async function togglePauseJob(jid) {
  try {
    const res = await fetch(`${SERVER}/status/${jid}`);
    if (!res.ok) return;
    const job = await res.json();
    if (job.paused || job.status === "paused") {
      await resumeJob(jid);
    } else {
      await pauseJob(jid);
    }
  } catch (error) {
    console.log(`Cannot toggle pause job ${jid}\nERROR: ${error.message}`);
  }
}

async function pauseJob(jid) {
  try {
    await fetch(`${SERVER}/pause/${jid}`, { method: "POST" });
    renderJobsTab();
  } catch (error) {
    console.log(`Cannot pause job ${jid}\nERROR TYPE : ${error.name}\nERROR MSG  : ${error.message}`);
  }
}

async function resumeJob(jid) {
  try {
    await fetch(`${SERVER}/resume/${jid}`, { method: "POST" });
    renderJobsTab();
  } catch (error) {
    console.log(`Cannot resume job ${jid}\nERROR TYPE : ${error.name}\nERROR MSG  : ${error.message}`);
  }
}

async function abortAllJobs() {
  try {
    await fetch(`${SERVER}/cancel/all`, { method: "POST" });
    renderJobsTab();
  } catch {}
}

async function openFolder(jid) {
  try {
    await fetch(`${SERVER}/open/${jid}`, { method: "POST" });
  } catch {}
}

async function rerunJob(jid) {
  try {
    const res = await fetch(`${SERVER}/rerun/${jid}`, { method: "POST" });
    if (res.ok) {
      switchTab("jobs");
      renderJobsTab();
    }
  } catch {}
}

function clearCompletedJobs() {
  // Remove done/error cards from DOM only (server keeps them for history)
  $("completedDownloadsList").innerHTML = '<div class="empty-state-sm">CLEARED</div>';
  $("completedCount").textContent = "0";
  // Also wipe from server jobs store
  fetch(`${SERVER}/jobs/clear_completed`, { method: "POST" }).catch(() => {});
}

// ── Helpers ──
function parseSpeedToKbps(speedStr) {
  if (!speedStr) return 0;
  const n = parseFloat(speedStr);
  if (isNaN(n)) return 0;
  if (speedStr.includes("MiB") || speedStr.includes("MB")) return n * 1024;
  if (speedStr.includes("GiB") || speedStr.includes("GB")) return n * 1024 * 1024;
  return n; // assume KiB/s
}

function formatSpeed(kbps) {
  if (kbps >= 1024 * 1024) return (kbps / 1024 / 1024).toFixed(1) + " GiB/s";
  if (kbps >= 1024)         return (kbps / 1024).toFixed(1)         + " MiB/s";
  return kbps.toFixed(0) + " KiB/s";
}

function formatElapsed(s) {
  if (!s) return "";
  if (s < 60) return s.toFixed(1) + "s";
  return Math.floor(s / 60) + "m " + Math.round(s % 60) + "s";
}


// ══════════════════════════════════════════════════════════
// PLAYLIST RECON + PER-VIDEO PROGRESS
// ══════════════════════════════════════════════════════════

let plEntries      = [];   // all fetched entries
let plSelectedItems = [];  // currently selected subset

// ─── INIT ────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  $("plLoadBtn")?.addEventListener("click", loadPlaylistPreview);
  $("plSelectAllBtn")?.addEventListener("click", () => {
    plSelectedItems = [...plEntries];
    renderPlList();
  });
  $("plDeselectAllBtn")?.addEventListener("click", () => {
    plSelectedItems = [];
    renderPlList();
  });
});

// ─── LOAD PLAYLIST ───────────────────────────────────────
async function loadPlaylistPreview() {
  const url = $("urlInput").value.trim();
  if (!url) { showBanner("err", "NO URL PROVIDED"); return; }

  // Show loading
  $("plEmpty").style.display    = "none";
  $("plList").style.display     = "none";
  $("plLoading").style.display  = "flex";
  $("plLoadBtn").disabled       = true;
  $("plLoadBtn").textContent    = "SCANNING...";
  $("plSelectAllBtn").style.display   = "none";
  $("plDeselectAllBtn").style.display = "none";

  try {
    const res = await fetch(`${SERVER}/playlist/info`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url })
    });
    if (!res.ok) throw new Error("Server error " + res.status);
    const d = await res.json();
    if (d.error) throw new Error(d.error);

    plEntries       = d.entries || [];
    plSelectedItems = [...plEntries]; // select all by default
    renderPlList();

    $("plLoading").style.display = "none";
    $("plList").style.display    = "block";
    $("plSelectAllBtn").style.display   = "inline-block";
    $("plDeselectAllBtn").style.display = "inline-block";
    if (d.is_mix) {
      addLog(`MIX PLAYLIST — showing first ${plEntries.length} tracks (capped to avoid infinite scroll)`, "warn");
    } else {
      addLog(`PLAYLIST LOADED: ${plEntries.length} TARGETS`, "ok");
    }

  } catch (e) {
    $("plLoading").style.display = "none";
    $("plEmpty").style.display   = "block";
    $("plEmpty").textContent     = "SCAN FAILED: " + e.message.toUpperCase();
    addLog("PLAYLIST SCAN FAILED: " + e.message, "err");
  } finally {
    $("plLoadBtn").disabled    = false;
    $("plLoadBtn").textContent = "LOAD TARGETS";
  }
}

// ─── RENDER LIST ─────────────────────────────────────────
function renderPlList() {
  const list = $("plList");
  if (!list) return;

  const selectedIds = new Set(plSelectedItems.map(i => i.id));
  $("plSelectedCount").textContent = `${plSelectedItems.length}/${plEntries.length}`;

  list.innerHTML = plEntries.map(e => {
    const sel = selectedIds.has(e.id);
    const dur = e.duration ? formatDuration(e.duration) : "—:——";
    const thumb = e.thumbnail
      ? `<img class="pl-item-thumb" src="${escHtml(e.thumbnail)}" loading="lazy" onerror="this.style.display='none'">`
      : `<div class="pl-item-thumb-ph">▶</div>`;
    return `
      <div class="pl-item${sel ? " selected" : ""}" data-id="${escHtml(e.id)}" data-idx="${e.index}">
        <div class="pl-item-check"></div>
        <div class="pl-item-idx">${e.index}</div>
        ${thumb}
        <div class="pl-item-info">
          <div class="pl-item-title">${escHtml(e.title)}</div>
          <div class="pl-item-meta">${escHtml(e.uploader || "")}${e.uploader && dur ? " · " : ""}${dur}</div>
        </div>
      </div>`;
  }).join("");

  // Click to toggle
  list.querySelectorAll(".pl-item").forEach(row => {
    row.addEventListener("click", () => {
      const id  = row.dataset.id;
      const idx = parseInt(row.dataset.idx);
      const entry = plEntries.find(e => e.id === id);
      if (!entry) return;
      const pos = plSelectedItems.findIndex(e => e.id === id);
      if (pos >= 0) {
        plSelectedItems.splice(pos, 1);
      } else {
        // Insert in order
        plSelectedItems.push(entry);
        plSelectedItems.sort((a, b) => a.index - b.index);
      }
      renderPlList();
    });
  });
}

// ─── PER-VIDEO PROGRESS ──────────────────────────────────
function initPlProgressPanel(items) {
  const panel = $("plProgressPanel");
  const list  = $("plProgList");
  if (!panel || !list) return;

  panel.style.display = "block";
  $("plProgSummary").textContent = `0 / ${items.length}`;

  list.innerHTML = items.map(it => `
    <div class="pl-pv pending" id="plpv-${it.index}">
      <div class="pl-pv-idx">${it.index}</div>
      <div class="pl-pv-info">
        <div class="pl-pv-title">${escHtml(it.title.slice(0, 50))}</div>
        <div class="pl-pv-bar-wrap"><div class="pl-pv-bar" id="plpvbar-${it.index}"></div></div>
      </div>
      <div class="pl-pv-status" id="plpvst-${it.index}">PENDING</div>
    </div>
  `).join("");
}

function updatePlProgress(plItems, current, total) {
  if (!plItems || !plItems.length) return;
  let doneCount = 0;
  plItems.forEach(item => {
    const row  = $(`plpv-${item.index}`);
    const bar  = $(`plpvbar-${item.index}`);
    const stat = $(`plpvst-${item.index}`);
    if (!row) return;
    row.className  = "pl-pv " + (item.status || "pending");
    if (bar)  bar.style.width = Math.min(100, item.pct || 0) + "%";
    if (stat) {
      if      (item.status === "running") stat.textContent = Math.round(item.pct) + "%";
      else if (item.status === "done")    stat.textContent = "DONE";
      else if (item.status === "error")   stat.textContent = "ERR";
      else                                stat.textContent = "WAIT";
    }
    if (item.status === "done") doneCount++;
    // Auto-scroll running item into view
    if (item.status === "running") row.scrollIntoView({ block: "nearest" });
  });
  if ($("plProgSummary")) $("plProgSummary").textContent = `${doneCount} / ${total || plItems.length}`;
}

// Playlist per-video progress is now handled directly inside updateJobStatus above.

// ══════════════════════════════════════════════════════════
// BATCH URL IMPORT
// ══════════════════════════════════════════════════════════

function toggleBatchPanel() {
  const panel = $("batchPanel");
  const visible = panel.style.display !== "none";
  panel.style.display = visible ? "none" : "block";
  if (!visible) {
    $("batchTextarea").focus();
    $("batchTextarea").addEventListener("input", updateBatchCount);
    updateBatchCount();
  }
}

function updateBatchCount() {
  const urls = parseBatchUrls();
  const el = $("batchCount");
  el.textContent = urls.length === 0
    ? "0 URLs detected"
    : `${urls.length} URL${urls.length > 1 ? "s" : ""} ready to queue`;
  el.className = "batch-count" + (urls.length > 0 ? " has-urls" : "");
}

function parseBatchUrls() {
  const raw = $("batchTextarea").value;
  return raw.split("\n")
    .map(l => l.trim())
    .filter(l => l.startsWith("http") && (l.includes("youtube.com") || l.includes("youtu.be")));
}

function addBatchToQueue() {
  const urls = parseBatchUrls();
  if (!urls.length) return showBanner("err", "NO VALID YOUTUBE URLS FOUND");
  const mode = $("batchModeSel").value;
  let added = 0;
  urls.forEach(url => {
    const cleanUrl = mode !== "playlist" ? stripPlaylistParams(url) : url;
    const item = {
      id:      Date.now().toString(36) + Math.random().toString(36).slice(2,5),
      url:     cleanUrl,
      mode,
      title:   cleanUrl.slice(-40),
      options: buildPayloadFromUrl(cleanUrl, mode),
      status:  "pending"
    };
    downloadQueue.push(item);
    added++;
  });
  saveQueueToStorage();
  renderQueue();
  updateQueueBadge();
  $("batchTextarea").value = "";
  updateBatchCount();
  toggleBatchPanel();
  showBanner("ok", `${added} URL${added > 1 ? "S" : ""} ADDED TO QUEUE`);
}

// Builds a minimal payload from just a URL + mode (no form inputs)
function buildPayloadFromUrl(url, mode) {
  const payload = { url, mode };
  if (mode === "video") {
    payload.format_id   = "bestvideo+bestaudio/best";
    payload.container   = "mp4";
  } else if (mode === "audio") {
    payload.audio_codec   = "mp3";
    payload.audio_quality = "192";
    payload.write_metadata = true;
  } else if (mode === "playlist") {
    payload.format_id      = "bestvideo+bestaudio/best";
    payload.playlist_folder = true;
  } else if (mode === "subs") {
    payload.sub_lang   = "en";
    payload.sub_format = "srt";
    payload.auto_subs  = true;
  }
  applyExtractionMode(payload);
  return payload;
}

// ══════════════════════════════════════════════════════════
// DISCORD WEBHOOK
// ══════════════════════════════════════════════════════════

async function sendDiscordNotification(job, success) {
  const webhookUrl = settings.discord_webhook;
  if (!webhookUrl) return;
  if (success  && !settings.webhook_on_complete) return;
  if (!success && !settings.webhook_on_error)    return;

  const color = success ? 0x1a7a2a : 0xcc1a0f;
  const title = success ? "✓ Download Complete" : "✕ Download Failed";
  const filename = job.filename || "unknown";
  const mode     = (job.mode || "").toUpperCase();
  const elapsed  = job.elapsed ? `${job.elapsed}s` : "—";
  const size     = job.filesize_str || job.size || "—";

  const embed = {
    title,
    color,
    fields: [
      { name: "File",    value: filename,          inline: true },
      { name: "Mode",    value: mode,              inline: true },
      { name: "Time",    value: elapsed,           inline: true },
      { name: "Size",    value: size,              inline: true },
    ],
    footer: { text: "Prism Downloader" },
    timestamp: new Date().toISOString(),
  };

  if (success && settings.webhook_include_thumb && job.thumbnail) {
    embed.thumbnail = { url: job.thumbnail };
  }
  if (!success && job.error) {
    embed.description = "```\n" + job.error.slice(0, 200) + "\n```";
  }

  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] })
    });
  } catch (e) {
    console.warn("Discord webhook failed:", e.message);
  }
}

async function testDiscordWebhook() {
  const url = $("discordWebhookInput").value.trim();
  const btn = $("testWebhookBtn");
  if (!url) { btn.textContent = "NO URL"; setTimeout(() => btn.textContent = "TEST", 2000); return; }
  btn.textContent = "...";
  btn.disabled = true;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "✓ Prism webhook connected",
          color: 0x1a7a2a,
          description: "Test message from Prism Downloader",
          footer: { text: "Prism" },
          timestamp: new Date().toISOString()
        }]
      })
    });
    btn.textContent = res.ok ? "SENT ✓" : "FAILED ✕";
    btn.style.color = res.ok ? "var(--tx-green)" : "var(--tx-red)";
  } catch (e) {
    btn.textContent = "ERR ✕";
    btn.style.color = "var(--tx-red)";
  } finally {
    btn.disabled = false;
    setTimeout(() => { btn.textContent = "TEST"; btn.style.color = ""; }, 3000);
  }
}

// Playlist per-video progress is now handled directly inside updateJobStatus above.

// ══════════════════════════════════════════════════════════
// COOKIE FILE IMPORTER
// ══════════════════════════════════════════════════════════

async function importCookiesFromBrowser() {
  const statusBlock = $("cookieImportStatus");
  const logEl       = $("cookieImportLog");
  if (statusBlock) statusBlock.style.display = "block";
  if (logEl) logEl.innerHTML = "<span>Requesting cookie export from server...</span>";

  const outputPath = $("cookieFilePathInput").value.trim()
    || "~/Downloads/Prism/cookies.txt";

  try {
    const res = await fetch(`${SERVER}/export_cookies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ output_path: outputPath })
    });
    const d = await res.json();
    if (d.error) throw new Error(d.error);
    if (logEl) logEl.innerHTML = `
      <span class="ok">✓ Cookies exported: ${d.count} entries</span><br>
      <span class="ok">✓ Saved to: ${d.path}</span>
    `;
    $("cookieFilePathInput").value = d.path;
    $("useCookieFileChk").checked  = true;
    addLog(`COOKIES IMPORTED: ${d.count} entries → ${d.path}`, "ok");
  } catch (e) {
    if (logEl) logEl.innerHTML = `<span class="err">✕ ${e.message}</span>`;
    addLog("COOKIE IMPORT FAILED: " + e.message, "err");
  }
}
