# Prism — Technical Documentation

Full technical reference for the Prism extension. This covers the internal architecture, all server endpoints in detail, the UI system, and how to extend or modify the codebase.

**NOTE** : Im a bit lazy to write the full README file so this was made by Ai ( u may find mistakes in explanation)

---

## Table of Contents

1. [Project Structure](#1-project-structure)
2. [Server Architecture](#2-server-architecture)
3. [API Reference](#3-api-reference)
4. [Download Modes](#4-download-modes)
5. [Job Lifecycle](#5-job-lifecycle)
6. [UI Architecture](#6-ui-architecture)
7. [Overlay Panel System](#7-overlay-panel-system)
8. [Tactical Flight Controls](#8-tactical-flight-controls)
9. [Playlist System](#9-playlist-system)
10. [Post-Processing Screen](#10-post-processing-screen)
11. [Settings System](#11-settings-system)
12. [Log System](#12-log-system)
13. [Extension Manifest Differences](#13-extension-manifest-differences)

---

## 1. Project Structure

```
prism-firefox/
├── manifest.json           MV2 manifest
├── background.js           Service worker (minimal — just keeps alive)
├── shim.js                 browser.* → chrome.* compatibility, CSP-safe external file
├── server.py               Flask backend (identical in both builds)
├── popup/
│   ├── popup.html          Single-page popup UI (~700 lines)
│   ├── popup.css           Blood Red Spec-Ops styles (~2100 lines)
│   └── popup.js            All UI logic (~2100 lines)
└── icons/
    ├── icon48.png
    └── icon96.png
```

The only difference between `prism-firefox` and `prism-brave` is:
- `manifest.json` — MV2 vs MV3 format
- `background.js` — different service worker syntax
- `popup.js` — `browser.*` API calls replaced with `chrome.*`

---

## 2. Server Architecture

`server.py` is a single-file Flask app (~990 lines). It manages:

### Job Storage

Jobs are stored in an in-memory dict `jobs = {}`. Each job ID is an 8-character uppercase hex string (e.g. `A1B2C3D4`). Jobs are never persisted to disk — they reset when the server restarts.

```python
jobs[job_id] = {
    "status":        "queued",    # queued | running | retrying | done | error | cancelled
    "progress":      0,           # 0.0 – 100.0
    "speed":         "",          # "3.57MiB/s"
    "eta":           "",          # "00:12"
    "size":          "",          # "12.4MiB"
    "log_line":      "",          # latest status message
    "filename":      "",          # basename of output file
    "error":         "",          # error message if failed
    "attempt":       0,           # current attempt number (1-indexed)
    "max_retries":   3,
    "speed_history": [],          # [[timestamp, kbps], ...] last 60 entries
    "cancelled":     False,
    "url":           "",
    "mode":          "video",
    "title":         "",          # filled from progress_hook info_dict
    "timestamp":     0,           # unix timestamp of job creation
    "elapsed":       0,           # seconds taken (set on completion)
    "filesize_str":  "",          # human-readable final file size
    "post_proc":     False,       # True when ffmpeg postprocessor is running
    "pp_step":       "",          # "EXTRACTING AUDIO" / "MERGING STREAMS" etc.
    "pp_tool":       "",          # "FFmpegExtractAudio" etc.
    "pl_items":      [],          # playlist per-video progress [{index, title, status, pct}]
    "pl_current":    0,
    "pl_total":      0,
    "payload":       {},          # original request data, stored for /rerun
}
```

### Thread Pool

Downloads run in a `ThreadPoolExecutor`. The pool is rebuilt when `concurrent` changes in settings:

```python
def get_executor():
    global _executor
    with _executor_lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=settings.get("concurrent", 2))
    return _executor
```

Calling `/settings POST` with `{ concurrent: N }` triggers `rebuild_executor()` which shuts down the old pool (without waiting for running jobs) and creates a new one.

### Settings Persistence

Settings are stored in `settings.json` in the same directory as `server.py`. On startup: `settings = load_settings()` merges `DEFAULT_SETTINGS` with whatever is in the file, so new keys always have defaults.

---

## 3. API Reference

### `GET /ping`

Health check. Returns server status and active job count.

**Response:**
```json
{ "status": "ok", "active_jobs": 2, "concurrent": 3 }
```

---

### `POST /info`

Fetch metadata for a single video URL (no download).

**Request:**
```json
{ "url": "https://youtube.com/watch?v=..." }
```

**Response:**
```json
{
  "title": "Video Title",
  "uploader": "Channel Name",
  "duration": 243,
  "thumbnail": "https://...",
  "upload_date": "20240115",
  "view_count": 1234567,
  "is_live": false,
  "description": "First 200 chars..."
}
```

---

### `POST /playlist/info`

Fetch all entries from a playlist without downloading. Uses `extract_flat: "in_playlist"` for speed.

**Request:**
```json
{ "url": "https://youtube.com/playlist?list=PL...", "limit": 500 }
```

Mix playlists (`list=RD...`, `list=RL...`) are automatically capped at 50 entries.

**Response:**
```json
{
  "title": "Playlist Name",
  "count": 42,
  "is_mix": false,
  "entries": [
    {
      "index": 1,
      "id": "dQw4w9WgXcQ",
      "title": "Video Title",
      "duration": 212,
      "thumbnail": "https://...",
      "url": "https://youtube.com/watch?v=dQw4w9WgXcQ",
      "uploader": "Channel"
    }
  ]
}
```

---

### `POST /formats`

List all available formats for a URL.

**Request:**
```json
{ "url": "https://youtube.com/watch?v=...", "mode": "video" }
```

**Response:**
```json
{
  "title": "Video Title",
  "formats": [
    { "format_id": "137", "ext": "mp4", "height": 1080, "resolution": "1920x1080",
      "format_note": "1080p", "filesize": 52428800 }
  ]
}
```

---

### `POST /download`

Start a download job.

**Request body (all modes share these base fields):**
```json
{
  "url":  "https://youtube.com/watch?v=...",
  "mode": "video",

  // Tactical Flight Control overrides (optional)
  "frag_threads":   4,
  "sleep_interval": 0,
  "no_merge":       false
}
```

**Video mode additional fields:**
```json
{
  "format_id":       "bestvideo[height<=1080]+bestaudio",
  "container":       "mp4",
  "embed_thumbnail": false,
  "embed_subs":      false,
  "sponsorblock":    false
}
```

**Audio mode additional fields:**
```json
{
  "audio_codec":    "mp3",
  "audio_quality":  "192",
  "embed_thumbnail": false,
  "write_metadata":  true
}
```

**Playlist mode additional fields:**
```json
{
  "format_id":       "bestvideo+bestaudio/best",
  "playlist_start":  1,
  "playlist_end":    null,
  "playlist_reverse": false,
  "playlist_folder": true,
  "selected_items": [
    { "index": 1, "title": "Track 1", "url": "https://..." },
    { "index": 3, "title": "Track 3", "url": "https://..." }
  ]
}
```

When `selected_items` is provided, the server builds a yt-dlp `playlist_items` string (e.g. `"1,3"`) to download only those specific videos.

**Response:**
```json
{ "job_id": "A1B2C3D4", "status": "queued" }
```

---

### `GET /status/<job_id>`

Poll a job's current state. Call every 700ms while a download is running.

**Response:** Full job object (see Job Storage above). `payload` is stripped from the response.

---

### `POST /cancel/<job_id>` / `POST /cancel/all`

Cancel a job and delete its partial file. The server sets `job["cancelled"] = True` which is checked in the progress hook — the hook raises an exception on the next tick, cleanly stopping yt-dlp.

Partial file cleanup checks for: `filename`, `filename.part`, `filename.ytdl` in the output directory.

Use `cancel/all` to stop every running job at once (used by Abort Guard G5).

---

### `POST /settings`

Save config. Any key from `DEFAULT_SETTINGS` is valid.

If `concurrent` changes, the executor is rebuilt immediately. Output directories are created with `os.makedirs(..., exist_ok=True)`.

**Response:**
```json
{ "saved": true }
```

---

## 4. Download Modes

### Video

Format string defaults to `bestvideo+bestaudio/best`. The server uses `merge_output_format` to mux into the chosen container (mp4/mkv/webm/avi/mov) via ffmpeg.

**Postprocessors added automatically based on options:**
- `embed_thumbnail: true` → `EmbedThumbnail` + `writethumbnail: true`
- `embed_subs: true` → `FFmpegEmbedSubtitle`
- `sponsorblock: true` → `sponsorblock_remove: ["sponsor","intro","outro","selfpromo"]`

### Audio

Format string is `bestaudio/best`. The `FFmpegExtractAudio` postprocessor converts to the chosen codec at the chosen bitrate. ffmpeg runs after the raw download completes, which is why the post-processing tape deck screen appears.

### Playlist

Two strategies:
1. **Range-based** — uses `playliststart` / `playlistend` (default)
2. **Selected items** — uses `playlist_items` comma string when `selected_items` is provided

Each item's progress is tracked via `playlist_progress_hook` which watches `info_dict.playlist_index`. Per-item state is stored in `job["pl_items"]` and returned in every `/status` response.

### Subtitles

Uses `writesubtitles: true` + `writeautomaticsub: true`. Setting `subs_only: true` skips the video download entirely (`skip_download: true`).

---

## 5. Job Lifecycle

```
POST /download
      │
      ▼
job status = "queued"
      │
      ▼ (executor thread starts)
run_download_with_retry()
      │
      ├── for attempt in range(max_retries + 1):
      │         │
      │         ▼
      │   job status = "running"
      │         │
      │         ▼
      │   _run_download_core()
      │         │
      │         ├── progress_hook() fires every ~700ms
      │         │     → updates job["progress"], job["speed"], job["eta"]
      │         │     → on "finished": progress=100, post_proc phase begins
      │         │
      │         ├── postprocessor_hook() fires per ffmpeg step
      │         │     → sets job["post_proc"]=True, job["pp_step"]
      │         │     → on step "finished": post_proc=False
      │         │
      │         ├── SUCCESS → job status = "done", history recorded
      │         │
      │         └── FAILURE → check permanent error list
      │                 ├── permanent → no retry
      │                 └── retryable → wait (exponential backoff) → retry
      │
      └── ALL ATTEMPTS EXHAUSTED → job status = "error"
```

The entire retry loop is wrapped in a top-level `try/except`. Any unhandled crash sets `status = "error"` with the traceback in `prism.log`, so jobs never get stuck in `"queued"`.

---

## 6. UI Architecture

The popup is a **single HTML page** with tab panels. All logic lives in `popup.js` (~2100 lines).

### Boot sequence

```javascript
document.addEventListener("DOMContentLoaded", async () => {
  initTabs();          // ws-btn nav tab switching
  initModes();         // wm-btn weapon mode switching + syncModePanels()
  initModeButtons();   // videoFormatSel custom row, concurrentSlider readout
  initOverlays();      // ctrl-bar overlay open/close system
  initTFC();           // Tactical Flight Controls G1–G5
  initAccentPicker();  // accent swatches + scanline toggle + UA select
  checkServer();       // GET /ping
  grabTabUrl();        // browser.tabs.query for YouTube URL
  loadQueueFromStorage();
  await loadSettings(); // GET /settings → populate all config fields
  bindEvents();        // button click handlers
  await restoreActiveJob(); // resume polling if popup was closed mid-download
});
```

### Key state variables

```javascript
let currentMode          = "video";     // active weapon mode
let currentJobId         = null;        // job being polled
let pollInterval         = null;        // setInterval handle
let downloadQueue        = [];          // [{id, title, url, mode, status, options}]
let settings             = {};          // last-loaded settings object
let speedHistory         = [];          // [[timestamp, kbps], ...] for waveform
let peakSpeed            = 0;
let lastLogLine          = "";          // dedup tactical log

// Tactical Flight Controls
let tfcExtractionMode    = "standard";
let tfcFireMode          = "sequential";
let tfcParallelThreads   = 2;
let tfcRetryPressure     = 3;
let tfcAutoQueue         = false;
let abortGuardState      = "idle";

// Playlist
let plEntries            = [];          // all fetched entries
let plSelectedItems      = [];          // selected subset

// Post-processing phase
let _inPostProc          = false;
let _reelAngle           = 0;
let _reelRafId           = null;
let _reelActive          = false;
```

### Polling

`startPolling(jobId)` sets a 700ms interval that calls `GET /status/{jobId}` and passes the response to `updateJobStatus(d)`.

`updateJobStatus` is the central function — it updates the runway gauge, stat fields, tactical log, playlist progress, phase switching (dl ↔ tape deck), and handles terminal states (done/error/cancelled).

---

## 7. Overlay Panel System

Four overlays live inside `#tab-download` as `position: absolute` elements. They are `display: none` by default and slide up on open.

### Opening

```javascript
function openOverlay(panelId) {
  // 1. Instantly hide all others (display:none, no transition needed)
  // 2. Sync mode panels if opening format/postproc overlay
  // 3. Set display:block on target
  // 4. Double rAF trick: display:block → one frame → add .open class → CSS transition fires
}
```

The double `requestAnimationFrame` is required because browsers batch style changes — without it, `display:block` and the class change happen in the same paint frame, so the browser never sees the initial `opacity:0 transform:translateY(8px)` state and the transition doesn't play.

### Mode panel sync

Each overlay contains mode-specific `<div class="mode-panel">` sections. When the weapon mode changes, `syncModePanels(mode)` is called:

```javascript
function syncModePanels(mode) {
  // FORMAT overlay
  document.querySelectorAll("#overlay-format .mode-panel")
    .forEach(p => p.classList.remove("active"));
  document.querySelector(`#overlay-format #panel-${mode}`)
    ?.classList.add("active");

  // POST-PROC overlay
  document.querySelectorAll("#overlay-postproc .mode-panel")
    .forEach(p => p.classList.remove("active"));
  document.querySelector(`#overlay-postproc #pp-panel-${mode}`)
    ?.classList.add("active");
}
```

This is also called inside `openOverlay()` when FORMAT or POST-PROC opens, so the panel is always correct even if you switch mode while the overlay was closed.

**Critical bug history:** The old code used `$$(".ctrl-overlay #overlay-format .mode-panel")` which is invalid CSS — `.ctrl-overlay` is a class on `#overlay-format` itself, not an ancestor. This caused all four mode panels to stay visible simultaneously. Fixed by querying directly from `#overlay-format`.

---

## 8. Tactical Flight Controls

All 5 controls are initialised by `initTFC()` → calls `initExtractionMode()`, `initFireMode()`, `initRetryKnob()`, `initAutoQueueToggle()`, `initAbortGuard()`.

### G1 — Extraction Mode

Modifies the download payload via `applyExtractionMode(payload)`:

| Mode | `frag_threads` | `sleep_interval` | `no_merge` |
|------|----------------|-----------------|------------|
| FAST | 8 | 0 | true (forces `format=best`) |
| STANDARD | 4 | 0 | false |
| STEALTH | 1 | 3 | false |

### G2 — Queue Fire Mode

On change: calls `pushConcurrentToServer()` → `POST /settings { concurrent: N }`. This rebuilds the executor immediately with no server restart.

### G3 — Retry Pressure

Canvas-drawn knob (64×64px). Supports scroll wheel. On change: calls `pushRetryToServer()` → `POST /settings { max_retries: N }`.

### G4 — Auto-Queue Detect

When ON, `checkAutoQueue(url)` is called at the start of `executeDownload()`. It checks `url.includes("list=")` — if true, calls `addToQueue()` instead of starting a direct download and returns `true` to abort the execute flow.

### G5 — Abort Guard

State machine: `idle` → `armed` → back to `idle` (auto after 3s) or `fire`.

On fire: `POST /cancel/all` → stops polling → resets UI → clears active job from storage.

The 3-second drain timer is a CSS animation (`ag-drain`) on the timer bar div, not a JS timer — the JS `setTimeout(disarmAbortGuard, 3000)` runs independently.

---

## 9. Playlist System

### Preview flow

1. User clicks **LOAD TARGETS**
2. `loadPlaylistPreview()` → `POST /playlist/info`
3. Server extracts entries using `extract_flat: "in_playlist"` (fast, no full video metadata)
4. Entries rendered by `renderPlList()` as clickable rows with thumbnails
5. Click a row → toggle selection → `plSelectedItems` array updated

### Download with selection

`buildPayload()` adds `selected_items` to the payload if `plSelectedItems.length > 0`:

```javascript
if (plSelectedItems.length > 0) {
  payload.selected_items = plSelectedItems.map(i => ({
    index: i.index, title: i.title, url: i.url
  }));
}
```

Server converts this to `opts["playlist_items"] = "1,3,5,9"` for yt-dlp.

### Per-video progress

The server's `playlist_progress_hook` watches `info_dict.playlist_index` on every progress tick. It updates `job["pl_items"][idx]["pct"]` and `job["pl_items"][idx]["status"]`.

The client reads `d.pl_items` in `updateJobStatus` and calls `updatePlProgress()` which updates each `#plpv-{index}` row's bar and status label.

---

## 10. Post-Processing Screen

### Phase switching

Two divs inside `#activeJob`:
- `#dlPhase` — runway gauge, stats, waveform, tactical log
- `#ppPhase` — tape deck

`updateJobStatus(d)` checks `d.post_proc`:
```javascript
if (d.post_proc) {
  showPpPhase(d.pp_step, d.pp_tool, d.filename);
} else if (_inPostProc && !d.post_proc && d.status !== "done") {
  showDlPhase(); // multi-step postprocessor finished, back to dl view
}
```

### Tape deck reel animation

Two canvas elements (`#reelL`, `#reelR`). `startReelAnimation()` uses `requestAnimationFrame` to rotate 3 spokes:

```javascript
function drawReel(canvasId, angle, isLeft, stopped) {
  for (let i = 0; i < 3; i++) {
    const a = rad + (i / 3) * Math.PI * 2;
    // line from hub to rim + dot at tip
  }
}
```

Left reel rotates at `angle += 2.5°/frame`. Right reel at `angle * 0.7` (slower, like output spool filling up).

### Progress fix (99% → 100%)

The `finished` status in `progress_hook` now sets `progress = 100` immediately. This is correct — the raw download is done at that point. The `postprocessor_hook` only sets `post_proc = True` and does not touch `progress`.

---

## 11. Settings System

### Server side

`DEFAULT_SETTINGS` defines all keys and their defaults. `load_settings()` merges from `settings.json`:

```python
return {**DEFAULT_SETTINGS, **s}
```

This means new keys added to `DEFAULT_SETTINGS` always have values even if the user's `settings.json` is from an older version.

### Client side

`loadSettings()` fetches `GET /settings` and populates every input field. Fields added in recent versions (archive file, socket timeout, etc.) use `if (d.key !== undefined)` guards so loading an old settings object doesn't clear fields.

`saveSettings()` builds a complete settings object from every config input and posts it. Fields like filesize are combined: `minFsVal + minFsUnit` → `"500M"`.

### Output directory routing

`_run_download_core` picks the directory based on mode:

```python
out_dir = settings.get("output_dir", DEFAULT_SETTINGS["output_dir"])
if mode == "video":
    out_dir = settings.get("output_dir_video") or out_dir
elif mode == "audio":
    out_dir = settings.get("output_dir_audio") or out_dir
os.makedirs(out_dir, exist_ok=True)
```

If a mode-specific path is blank (empty string), it falls back to the general `output_dir`.

---

## 12. Log System

Uses Python's `logging.handlers.TimedRotatingFileHandler`:

```python
_log_handler = logging.handlers.TimedRotatingFileHandler(
    LOG_FILE,
    when="h",        # hourly rotation
    interval=1,
    backupCount=24,  # keep 24 hours
    encoding="utf-8",
)
```

Log format: `2025-01-15 14:32:07  INFO     Queued job A1B2C3 | mode=video | https://...`

All significant events are logged:
- Job queued (with URL and mode)
- Job started
- Retry with attempt number and wait time
- Permanent error (no retry)
- Job completed (with elapsed time and filename)
- Job cancelled
- Job crashed (full Python traceback)
- Settings saved

---

## 13. Extension Manifest Differences

### Firefox (MV2) — `prism-firefox/manifest.json`

```json
{
  "manifest_version": 2,
  "background": { "scripts": ["background.js"], "persistent": false },
  "browser_action": { "default_popup": "popup/popup.html" },
  "permissions": ["activeTab", "storage", "clipboardRead"],
  "content_security_policy": "script-src 'self'; object-src 'self'"
}
```

### Brave/Chrome (MV3) — `prism-brave/manifest.json`

```json
{
  "manifest_version": 3,
  "background": { "service_worker": "background.js" },
  "action": { "default_popup": "popup/popup.html" },
  "permissions": ["activeTab", "storage", "clipboardRead"],
  "host_permissions": ["http://localhost/*", "http://127.0.0.1/*"]
}
```

### CSP and the shim

The inline `<script>` that was originally used to shim `browser.*` → `chrome.*` violates MV3 CSP. It's now an external file:

```html
<script src="shim.js"></script>
```

```javascript
// shim.js
if (typeof browser === "undefined" && typeof chrome !== "undefined") {
  window.browser = chrome;
}
```

This makes the popup code identical between builds — the only JS difference is the brave build has all `browser.storage`, `browser.tabs`, `browser.runtime` calls replaced with `chrome.*` via `sed`.

---

## Contributing

The codebase is intentionally minimal:

- **No build tools** — edit HTML/CSS/JS directly, reload extension
- **No TypeScript** — plain JS throughout
- **No npm dependencies** — frontend has zero build dependencies
- **Single-file backend** — all server logic in `server.py`

To add a new download option:
1. Add the HTML input to the relevant mode panel in `popup.html`
2. Read its value in `buildPayload()` in `popup.js`
3. Handle the value in `_run_download_core()` in `server.py`

To add a new settings field:
1. Add the HTML input to the PATHS/DOWNLOAD/etc. section in `popup.html`
2. Add the key to `DEFAULT_SETTINGS` in `server.py`
3. Add load/save lines in `loadSettings()` and `saveSettings()` in `popup.js`
