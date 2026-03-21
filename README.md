# Prism — Video Downloader Extension

> **Blood Red Spec-Ops fighter cockpit UI. Local Python backend. Full yt-dlp power.**
- **NOTE** : Im a bit lazy to write the full README file so this was made by Ai ( u may find mistakes in explanation)

A browser extension for Firefox and Brave/Chrome that downloads YouTube videos and audio through a local Flask server running yt-dlp. No cloud. No tracking. Everything runs on your machine.

---

## Screenshots

| ACQUIRE Tab | OPS Center | CONFIG |
|---|---|---|
| Compact cockpit UI with overlay panels | Live job tracking with speed graph | Full settings with per-mode paths |

---

## Features

- **4 download modes** — Video (MP4/MKV/WEBM), Audio (MP3/FLAC/AAC/OPUS), Multi (Playlist), Subtitles
- **Playlist recon** — Preview all videos before downloading, select individual tracks, per-video progress
- **Cockpit HUD** — Live clock, server status, active job counter, Blood Red theme
- **Overlay panel system** — FORMAT / POST-PROC / NETWORK / FLIGHT CTL panels slide up on demand
- **Tactical Flight Controls** — 5 wired cockpit controls: Extraction Mode, Queue Fire Mode, Retry Pressure knob, Auto-Queue Detect, Abort Guard
- **Tape deck post-processing screen** — Animated reels replace the download panel during ffmpeg conversion
- **Runway Lights gauge** — Thick bar + dot row progress display
- **Bandwidth waveform** — Live speed graph during download
- **Hourly log rotation** — Server writes `prism.log` with 24h of history
- **Per-mode output paths** — Separate folders for video and audio downloads
- **Auto-retry with backoff** — Up to 10 retries with exponential wait
- **Concurrent downloads** — Up to 5 parallel jobs
- **Partial file cleanup** — Cancel deletes incomplete files automatically
- **Playlist URL stripping** — Downloading in VIDEO mode auto-removes `&list=` params so only the current video downloads

---

## Requirements

### Backend
- Python 3.8+
- `pip install yt-dlp flask flask-cors`
- ffmpeg (for audio conversion and video merging) — must be in system PATH or set in CONFIG

### Browser
- Firefox 109+ (Manifest V2)
- Brave / Chrome 88+ (Manifest V3)

---

## Installation

### 1. Start the server

```bash
cd prism-firefox/   # or prism-brave/
pip install yt-dlp flask flask-cors
python server.py
```

Server runs at `http://localhost:9191` by default. You should see:

```
======================================================
  Prism — LOCAL SERVER
  http://localhost:9191
  Output     → ~/Downloads/Prism
  Concurrent → 2 parallel downloads
  Log        → prism.log
======================================================
```

### 2. Load the extension

**Firefox:**
1. Go to `about:debugging`
2. Click **This Firefox** → **Load Temporary Add-on**
3. Select `prism-firefox/manifest.json`

**Brave / Chrome:**
1. Go to `brave://extensions` (or `chrome://extensions`)
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the `prism-brave/` folder

### 3. Verify connection

Click the extension icon. The canopy bar should show `SRV:ON` with a green dot. If it shows `OFFLINE`, make sure `server.py` is running.

---

## Folder Structure

```
YTDL-OPS-FINAL/
├── server.py               ← single server shared by both builds
├── prism-firefox/
│   ├── manifest.json       ← MV2
│   ├── background.js
│   ├── shim.js             ← browser API compatibility shim
│   ├── popup/
│   │   ├── popup.html
│   │   ├── popup.css
│   │   └── popup.js
│   └── icons/
└── prism-brave/
    ├── manifest.json       ← MV3
    ├── background.js
    ├── shim.js
    ├── popup/
    │   ├── popup.html
    │   ├── popup.css
    │   └── popup.js
    └── icons/
```

---

## Usage

### Downloading a video

1. Open the extension popup
2. Paste a YouTube URL (or click **⌖ TAB** to grab the current tab)
3. Click **SCAN** to preview video info (optional)
4. Select weapon mode: **VIDEO / AUDIO / MULTI / SUBS**
5. Click **FORMAT** in the control bar to set resolution, codec, container
6. Click **EXECUTE**

### Downloading a playlist

1. Paste a playlist URL
2. Switch to **MULTI** mode
3. Open **FORMAT** overlay
4. Click **LOAD TARGETS** — all videos appear with thumbnails
5. Click individual videos to deselect them (all selected by default)
6. Click **EXECUTE** — per-video progress shows during download

### Downloading audio from a playlist video

If you're on a YouTube page where the URL contains `&list=...`, switch to **AUDIO** mode and click **EXECUTE**. Prism automatically strips the `&list=` parameter so only the current video downloads, not the whole playlist.

---

## Control Bar Overlays

Click any button in the control bar (between weapon mode and launch console) to open its overlay panel.

| Button | Contains |
|--------|----------|
| **▦ FORMAT** | Resolution, container, codec — switches per weapon mode |
| **⚙ POST-PROC** | Embed thumbnail/subs/chapters, sponsorblock, output flags |
| **◎ NETWORK** | Proxy, user-agent, geo bypass, fragment threads, sleep interval |
| **✦ FLIGHT CTL** | 5 tactical controls (see below) |

---

## Tactical Flight Controls (G Panel)

| Control | Type | Effect |
|---------|------|--------|
| **G1 Extraction Mode** | 3-segment selector | FAST = single stream no merge · STANDARD = best+ffmpeg · STEALTH = 1 thread + sleep between requests |
| **G2 Queue Fire Mode** | SEQ/PAR toggle | SEQUENTIAL = one job at a time · PARALLEL = 2/3/4 concurrent jobs, pushed to server live |
| **G3 Retry Pressure** | Rotary knob (0–5) | Sets max retry count, pushed to server on every change, scroll wheel supported |
| **G4 Auto-Queue Detect** | Flip toggle | When ON, playlist URLs are automatically routed to the queue instead of single download |
| **G5 Abort Guard** | 2-step armed button | Press once to arm (3s timer), press again to kill all running jobs via `/cancel/all` |

---

## Config Settings

Open the **CONFIG** tab for full settings. Organised into sections:

### Paths
| Setting | Description |
|---------|-------------|
| Video output directory | Where `.mp4` / `.mkv` files are saved |
| Audio output directory | Where `.mp3` / `.flac` files are saved |
| Fallback directory | Used for playlists, subtitles, and any mode without a specific path |
| ffmpeg location | Full path to ffmpeg binary, blank = auto-detect from system PATH |
| Archive file | Text file tracking downloaded URLs (for skip-if-downloaded) |

### Server
- **Port** — default 9191
- **Socket timeout** — default 30s

### Download
- **Rate limit** — KB/s cap, 0 = unlimited
- **Concurrent threads** — 1–5 parallel downloads
- **Min/Max filesize** — Filter downloads by file size
- **Filename template** — yt-dlp template string for output filenames

### Retry Policy
- **Max retries** — 0–10, exponential backoff between attempts
- **Retry delay** — base wait in seconds
- **Fragment retries** — retries per fragment (for HLS/DASH)
- **Retry on HTTP errors** — comma-separated codes e.g. `403,429,500`

### Network
- **Proxy** — `socks5://...` or `http://...`
- **User-Agent** — preset browser UA strings or custom
- **Source IP** — bind to a specific network interface
- **Geo-bypass country** — 2-letter country code

### Post-Processing
- Write info JSON, keep video after audio extract, add chapters, split by chapters, remux video, thumbnail format, subtitle encoding

### History
- Max entries, duplicate check mode, clear on server start

### Interface
- **Accent color** — 5 swatches: red / amber / green / blue / purple
- **Scanline overlay** — CRT scanline effect on/off
- Desktop notifications, auto-open folder after download

---

## Server API

The extension communicates with the local server over HTTP. All endpoints are on `localhost:9191` by default.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/ping` | Server health check, returns active job count |
| `POST` | `/info` | Fetch video metadata (title, thumbnail, duration) |
| `POST` | `/playlist/info` | Fetch all playlist entries (flat, no full extraction) |
| `POST` | `/formats` | List available formats for a URL |
| `POST` | `/download` | Start a download job, returns `job_id` |
| `GET` | `/status/<id>` | Poll job status (progress, speed, ETA, post_proc state) |
| `GET` | `/jobs` | All jobs for the OPS tab |
| `POST` | `/jobs/clear_completed` | Remove done/error/cancelled jobs |
| `GET` | `/status/all` | Lightweight all-jobs status |
| `POST` | `/cancel/<id>` | Cancel job + delete partial file |
| `POST` | `/cancel/all` | Cancel all running jobs |
| `POST` | `/open/<id>` | Open output folder in OS file manager |
| `POST` | `/rerun/<id>` | Re-queue a job from its stored payload |
| `GET` | `/history` | Download history |
| `POST` | `/history/clear` | Wipe history |
| `GET` | `/settings` | Read current config |
| `POST` | `/settings` | Save config (rebuilds executor if concurrent changed) |

### Job status object

```json
{
  "status": "running",
  "progress": 65.3,
  "speed": "3.57MiB/s",
  "eta": "00:12",
  "size": "12.4MiB",
  "log_line": "65.3% @ 3.57MiB/s  ETA 00:12",
  "filename": "video.mp4",
  "attempt": 1,
  "max_retries": 3,
  "post_proc": false,
  "pp_step": "",
  "pp_tool": "",
  "speed_history": [[1700000000.0, 3654.2], ...],
  "pl_items": [],
  "pl_current": 0,
  "pl_total": 0
}
```

---

## Log Files

The server writes `prism.log` in the same folder as `server.py`.

- Rotates **every hour** automatically
- Keeps the **last 24 rotated files** (24 hours of history)
- Files named `prism.log.2025-01-15_14`, `prism.log.2025-01-15_15`, etc.
- Every job queued, started, completed, retried, or crashed is logged with timestamp

---

## Troubleshooting

### Server shows OFFLINE

- Make sure `python server.py` is running in a terminal
- Check the port in CONFIG matches what the server prints on startup (default 9191)
- Check your firewall isn't blocking localhost connections

### Download stuck at 0% / LAUNCHING forever

- This was a known bug (pre-fetch blocking). Update to the latest version.
- Check `prism.log` for `INTERNAL CRASH` — it will show the exact Python traceback

### Job ends immediately as QUEUED

- An internal server error crashed the download thread silently
- Open `prism.log` and search for `INTERNAL CRASH` near the job ID
- Common cause: invalid value in a settings field (e.g. proxy URL with wrong format)

### Audio downloads whole playlist instead of single track

- Switch to **AUDIO** mode before clicking EXECUTE
- Prism strips `&list=` params automatically in all non-MULTI modes

### ffmpeg not found

- Install ffmpeg: `brew install ffmpeg` (macOS) / `sudo apt install ffmpeg` (Linux) / download from [ffmpeg.org](https://ffmpeg.org) (Windows)
- Or set the full path in CONFIG → PATHS → ffmpeg location

### Playlist shows too many videos (100+)

- YouTube Mix playlists (`list=RD...`) are infinite auto-generated radio queues
- Prism caps them at 50 and shows a warning in the tactical log
- For normal playlists (`list=PL...`) the default cap is 500

---

## Architecture

```
Browser Extension (popup.js)
        │
        │  HTTP  (localhost only)
        ▼
Flask Server (server.py)
        │
        ├── ThreadPoolExecutor  (concurrent downloads)
        │         │
        │         └── yt-dlp + ffmpeg
        │
        ├── settings.json       (persisted config)
        ├── history.json        (download log)
        └── prism.log           (hourly-rotated server log)
```

The extension never touches the internet directly — all network requests go through `server.py` which calls yt-dlp. The extension only talks to `localhost`.

---

## Building from Source

No build step required. The extension is plain HTML/CSS/JS. Just load the folder directly in your browser.

If you modify `popup.js` and need the Brave version, the only difference is `browser.*` → `chrome.*` API calls:

```bash
sed 's/browser\.storage/chrome.storage/g; s/browser\.tabs/chrome.tabs/g; s/browser\.runtime/chrome.runtime/g' \
    prism-firefox/popup/popup.js > prism-brave/popup/popup.js
```

---

## Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| yt-dlp | latest | Video/audio extraction engine |
| Flask | ≥2.0 | Local HTTP server |
| flask-cors | ≥3.0 | CORS headers for extension requests |
| ffmpeg | system | Audio conversion, video merging, thumbnail embedding |

---

## License

MIT — do whatever you want with it.

---

## Credits

Built with [yt-dlp](https://github.com/yt-dlp/yt-dlp), [Flask](https://flask.palletsprojects.com/), and a lot of Blood Red CSS.
