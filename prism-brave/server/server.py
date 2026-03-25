#!/usr/bin/env python3
"""
Prism — Local Backend Server
New: Auto-retry with backoff, concurrent download pool, speed history per job
Requires: pip install yt-dlp flask flask-cors
"""

import os
import uuid
import threading
import re
import json
import time
import glob
import logging
import logging.handlers
from concurrent.futures import ThreadPoolExecutor
from flask import Flask, request, jsonify
from flask_cors import CORS
import yt_dlp

app = Flask(__name__)
CORS(app)

# ─── PERSISTENT STATE ────────────────────────────────────
BASE_DIR      = os.path.dirname(os.path.abspath(__file__))
SETTINGS_FILE = os.path.join(BASE_DIR, "settings.json")
HISTORY_FILE  = os.path.join(BASE_DIR, "history.json")
LOG_FILE      = os.path.join(BASE_DIR, "prism.log")

# ─── LOGGING SETUP (hourly rotation, keep 24h) ───────────
_log_handler = logging.handlers.TimedRotatingFileHandler(
    LOG_FILE,
    when="h",          # rotate every hour
    interval=1,
    backupCount=24,    # keep last 24 rotated files (1 day)
    encoding="utf-8",
)
_log_handler.setFormatter(logging.Formatter(
    "%(asctime)s  %(levelname)-7s  %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
))
_log_handler.suffix = "%Y-%m-%d_%H"  # filename: prism.log.2025-01-15_14

_console_handler = logging.StreamHandler()
_console_handler.setFormatter(logging.Formatter(
    "[PRISM] %(levelname)-7s %(message)s"
))

log = logging.getLogger("prism")
log.setLevel(logging.DEBUG)
log.addHandler(_log_handler)
log.addHandler(_console_handler)

DEFAULT_SETTINGS = {
    "output_dir":          os.path.join(os.path.expanduser("~"), "Downloads", "Prism"),
    "output_dir_video":    os.path.join(os.path.expanduser("~"), "Downloads", "Prism", "Video"),
    "output_dir_audio":    os.path.join(os.path.expanduser("~"), "Downloads", "Prism", "Audio"),
    "port":                9191,
    "filename_tpl":        "%(title)s.%(ext)s",
    "concurrent":          2,
    "rate_limit":          0,
    "notify":              True,
    "auto_open":           False,
    "use_cookies":         False,
    "ffmpeg_path":         "",
    "max_retries":         3,
    "retry_wait":          5,
    # Notifications
    "discord_webhook":        "",
    "webhook_on_complete":    True,
    "webhook_on_error":       False,
    "webhook_include_thumb":  True,
    # Cookie file
    "cookie_file_path":    "",
    "use_cookie_file":     False,
    # New settings
    "archive_file":        "",
    "socket_timeout":      30,
    "min_filesize":        "",
    "max_filesize":        "",
    "frag_retries":        10,
    "retry_http_codes":    "",
    "proxy":               "",
    "user_agent":          "",
    "source_address":      "",
    "geo_bypass_country":  "",
    "thumb_format":        "",
    "sub_encoding":        "",
    "write_info_json":     False,
    "keep_video":          False,
    "add_chapters":        True,
    "split_chapters":      False,
    "remux_video":         False,
    "max_history":         200,
    "dup_check":           "url",
    "clear_hist_on_start": False,
    "skip_if_in_archive":  True,
    "accent":              "red",
    "scanline":            True,
}

jobs             = {}
history          = []
job_pause_events = {}

_executor      = None
_executor_lock = threading.Lock()

def get_executor():
    global _executor
    with _executor_lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=settings.get("concurrent", 2))
    return _executor

def rebuild_executor():
    global _executor
    with _executor_lock:
        if _executor:
            _executor.shutdown(wait=False)
        _executor = ThreadPoolExecutor(max_workers=settings.get("concurrent", 2))

def load_settings():
    if os.path.exists(SETTINGS_FILE):
        with open(SETTINGS_FILE) as f:
            s = json.load(f)
        return {**DEFAULT_SETTINGS, **s}
    return dict(DEFAULT_SETTINGS)

def save_settings_file(s):
    with open(SETTINGS_FILE, "w") as f:
        json.dump(s, f, indent=2)

def load_history():
    global history
    if os.path.exists(HISTORY_FILE):
        with open(HISTORY_FILE) as f:
            history = json.load(f)

def save_history():
    with open(HISTORY_FILE, "w") as f:
        json.dump(history[-200:], f, indent=2)

settings = load_settings()
load_history()
os.makedirs(settings["output_dir"], exist_ok=True)
os.makedirs(settings.get("output_dir_video", DEFAULT_SETTINGS["output_dir_video"]), exist_ok=True)
os.makedirs(settings.get("output_dir_audio", DEFAULT_SETTINGS["output_dir_audio"]), exist_ok=True)

# ─────────────────────────────────────────────────────────
# ROUTES
# ─────────────────────────────────────────────────────────

@app.route("/ping")
def ping():
    active = sum(1 for j in jobs.values() if j["status"] == "running")
    return jsonify({
        "status": "online", "server": "Prism", "version": "3.0",
        "active_jobs": active, "concurrent": settings.get("concurrent", 2),
    })


@app.route("/info", methods=["POST"])
def get_info():
    data = request.get_json()
    url  = data.get("url", "").strip()
    if not url:
        return jsonify({"error": "No URL"}), 400
    try:
        opts = {"quiet": True, "no_warnings": True, "skip_download": True}
        _apply_ffmpeg(opts)
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        return jsonify({
            "title":       info.get("title"),
            "uploader":    info.get("uploader") or info.get("channel"),
            "duration":    info.get("duration"),
            "view_count":  info.get("view_count"),
            "like_count":  info.get("like_count"),
            "upload_date": info.get("upload_date"),
            "thumbnail":   info.get("thumbnail"),
            "is_live":     info.get("is_live", False),
            "description": (info.get("description") or "")[:200],
        })
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/playlist/info", methods=["POST"])
def get_playlist_info():
    """Fetch all entries from a playlist without downloading."""
    data = request.get_json()
    url  = data.get("url", "").strip()
    if not url:
        return jsonify({"error": "No URL"}), 400

    # Detect YouTube Mix/Radio playlists (RD prefix) — cap them hard
    is_mix = "list=RD" in url or "list=RL" in url or "list=PL" not in url and "list=" in url and \
             any(x in url for x in ["list=RD", "list=RL", "list=FL", "list=WL"])
    limit = data.get("limit", 50 if is_mix else 500)

    try:
        opts = {
            "quiet":         True,
            "no_warnings":   True,
            "skip_download": True,
            "extract_flat":  "in_playlist",  # only extract flat for playlist items, not recursively
            "playlistend":   limit,
        }
        _apply_ffmpeg(opts)
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)

        # If yt-dlp returned a single video instead of a playlist, wrap it
        if info.get("_type") != "playlist" and info.get("id"):
            entries_raw = [info]
        else:
            entries_raw = info.get("entries") or []

        # Deduplicate by video ID — mixes often repeat
        seen_ids = set()
        result   = []
        for e in entries_raw:
            if not e:
                continue
            vid_id = e.get("id", "")
            if vid_id and vid_id in seen_ids:
                continue
            if vid_id:
                seen_ids.add(vid_id)
            thumb = None
            if e.get("thumbnail"):
                thumb = e["thumbnail"]
            elif e.get("thumbnails"):
                thumb = e["thumbnails"][-1].get("url")
            result.append({
                "index":     len(result) + 1,
                "id":        vid_id,
                "title":     e.get("title") or vid_id or f"Video {len(result)+1}",
                "duration":  e.get("duration"),
                "thumbnail": thumb,
                "url":       e.get("url") or e.get("webpage_url") or
                             (f"https://youtube.com/watch?v={vid_id}" if vid_id else ""),
                "uploader":  e.get("uploader") or e.get("channel") or "",
            })

        log.info(f"Playlist info: {len(result)} entries from {url[:60]}")
        return jsonify({
            "title":   info.get("title", "Playlist"),
            "count":   len(result),
            "is_mix":  is_mix,
            "entries": result,
        })
    except Exception as e:
        log.error(f"Playlist info error: {e}")
        return jsonify({"error": str(e)}), 500


@app.route("/formats", methods=["POST"])
def get_formats():
    data = request.get_json()
    url  = data.get("url", "").strip()
    mode = data.get("mode", "video")
    if not url:
        return jsonify({"error": "No URL"}), 400
    try:
        opts = {"quiet": True, "no_warnings": True}
        _apply_ffmpeg(opts)
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        all_fmts = info.get("formats", [])
        if mode == "audio":
            fmts = [f for f in all_fmts if f.get("vcodec") == "none" and f.get("acodec") != "none"]
        else:
            fmts = [f for f in all_fmts if f.get("vcodec") != "none"]
        result = [{
            "format_id":   f.get("format_id", ""),
            "ext":         f.get("ext", ""),
            "resolution":  f.get("resolution") or (f"{f['height']}p" if f.get("height") else ""),
            "abr":         f.get("abr", ""),
            "format_note": f.get("format_note", ""),
            "filesize":    f.get("filesize") or f.get("filesize_approx"),
            "fps":         f.get("fps"),
            "vcodec":      f.get("vcodec"),
            "acodec":      f.get("acodec"),
        } for f in fmts]
        return jsonify({"title": info.get("title"), "formats": result})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/download", methods=["POST"])
def start_download():
    data = request.get_json()
    url  = data.get("url", "").strip()
    if not url:
        return jsonify({"error": "No URL"}), 400

    job_id = str(uuid.uuid4())[:8].upper()
    jobs[job_id] = {
        "status":        "queued",
        "progress":      0,
        "speed":         "",
        "eta":           "",
        "size":          "",
        "log_line":      "Queued — waiting for slot...",
        "filename":      "",
        "error":         "",
        "attempt":       0,
        "max_retries":   settings.get("max_retries", 3),
        "speed_history": [],
        "cancelled":     False,
        "paused":        False,
        "url":           data.get("url", ""),
        "mode":          data.get("mode", "video"),
        "title":         "",       # filled in by worker once info is fetched
        "timestamp":     int(time.time()),
        "elapsed":       0,
        "filesize_str":  "",
        "payload":       data,     # stored for re-run
        "post_proc":     False,
        "pp_step":       "",
        "pp_tool":       "",
    }
    # Create job pause event (set == running, cleared == paused)
    ev = threading.Event()
    ev.set()
    job_pause_events[job_id] = ev
    get_executor().submit(run_download_with_retry, job_id, data)
    log.info(f"Queued job {job_id} | mode={data.get('mode','video')} | {url[:80]}")
    return jsonify({"job_id": job_id, "status": "queued"})


@app.route("/status/<job_id>")
def get_status(job_id):
    j = jobs.get(job_id)
    if not j:
        return jsonify({"error": "Not found"}), 404
    out = dict(j)
    out["speed_history"] = j["speed_history"][-60:]
    out.pop("payload", None)   # don't send payload in status
    return jsonify(out)


@app.route("/jobs")
def get_all_jobs():
    """Full jobs dict for the Jobs tab — includes title, mode, timestamp, etc."""
    result = {}
    for jid, j in jobs.items():
        result[jid] = {
            "status":       j["status"],
            "paused":       j.get("paused", False),
            "progress":     j["progress"],
            "speed":        j["speed"],
            "eta":          j["eta"],
            "size":         j["size"],
            "filename":     j["filename"],
            "attempt":      j["attempt"],
            "max_retries":  j["max_retries"],
            "error":        j["error"],
            "url":          j.get("url", ""),
            "mode":         j.get("mode", "video"),
            "title":        j.get("title", ""),
            "timestamp":    j.get("timestamp", 0),
            "elapsed":      j.get("elapsed", 0),
            "filesize_str": j.get("filesize_str", ""),
            "speed_history":j["speed_history"][-30:],
        }
    return jsonify(result)


@app.route("/jobs/clear_completed", methods=["POST"])
def clear_completed_jobs():
    to_del = [jid for jid, j in jobs.items() if j["status"] in ("done", "error", "cancelled")]
    for jid in to_del:
        del jobs[jid]
    return jsonify({"cleared": len(to_del)})


@app.route("/status/all")
def get_all_status():
    result = {}
    for jid, j in jobs.items():
        result[jid] = {
            "status":   j["status"],
            "paused":   j.get("paused", False),
            "progress": j["progress"],
            "speed":    j["speed"],
            "eta":      j["eta"],
            "filename": j["filename"],
            "attempt":  j["attempt"],
            "error":    j["error"],
        }
    return jsonify(result)


@app.route("/cancel/<job_id>", methods=["POST"])
def cancel_job(job_id):
    if job_id == "all":
        for j in jobs.values():
            if j["status"] in ("running", "queued", "retrying"):
                j["cancelled"] = True
                j["status"]    = "cancelled"
                j["log_line"]  = "Cancelled by user"
                _delete_partial_file(j)
        return jsonify({"cancelled": "all"})
    j = jobs.get(job_id)
    if j:
        j["cancelled"] = True
        j["status"]    = "cancelled"
        j["log_line"]  = "Cancelled by user"
        ev = job_pause_events.get(job_id)
        if ev:
            ev.set()  # wake up any paused worker to cancel cleanly
        _delete_partial_file(j)
    return jsonify({"cancelled": True})


def _delete_partial_file(job):
    """
    Delete ALL partial/incomplete files left by yt-dlp after a cancelled download.

    Strategy (most-to-least precise):
    1. Use job["_dl_filepath"] — the exact path yt-dlp was writing to (set in progress_hook)
    2. Glob <stem>*.part / <stem>*.ytdl in the job's known out_dir
    3. Fall back to scanning ALL *.part / *.ytdl across all settings dirs
    """
    deleted = []

    # ── Strategy 1: exact filepath captured during download ──
    dl_path = job.get("_dl_filepath", "")
    if dl_path:
        for candidate in [dl_path, dl_path + ".part", dl_path + ".ytdl"]:
            if os.path.exists(candidate):
                try:
                    os.remove(candidate)
                    deleted.append(os.path.basename(candidate))
                    log.info(f"Deleted partial file: {candidate}")
                except Exception as e:
                    log.warning(f"Could not delete {candidate}: {e}")
        # Also glob siblings (e.g. the other stream's .part file)
        base_stem = os.path.splitext(os.path.basename(job.get("filename", dl_path)))[0]
        parent_dir = os.path.dirname(dl_path)
        if parent_dir and os.path.isdir(parent_dir):
            for pattern in [
                os.path.join(parent_dir, glob.escape(base_stem) + "*.part"),
                os.path.join(parent_dir, glob.escape(base_stem) + "*.ytdl"),
            ]:
                for fpath in glob.glob(pattern):
                    bname = os.path.basename(fpath)
                    if bname not in deleted and os.path.exists(fpath):
                        try:
                            os.remove(fpath)
                            deleted.append(bname)
                            log.info(f"Deleted partial file: {fpath}")
                        except Exception as e:
                            log.warning(f"Could not delete {fpath}: {e}")

    # ── Strategy 2 & 3: glob across all known output dirs ────
    filename = job.get("filename", "")
    dirs_to_check = set()
    if job.get("out_dir"):
        dirs_to_check.add(job["out_dir"])
    dirs_to_check.add(settings.get("output_dir",       DEFAULT_SETTINGS["output_dir"]))
    dirs_to_check.add(settings.get("output_dir_video", DEFAULT_SETTINGS["output_dir_video"]))
    dirs_to_check.add(settings.get("output_dir_audio", DEFAULT_SETTINGS["output_dir_audio"]))

    for out_dir in dirs_to_check:
        if not out_dir or not os.path.isdir(out_dir):
            continue
        if filename:
            stem = os.path.splitext(filename)[0]
            patterns = [
                os.path.join(out_dir, glob.escape(stem) + "*.part"),
                os.path.join(out_dir, glob.escape(stem) + "*.ytdl"),
            ]
        else:
            patterns = [
                os.path.join(out_dir, "*.part"),
                os.path.join(out_dir, "*.ytdl"),
            ]
        for pattern in patterns:
            for fpath in glob.glob(pattern):
                bname = os.path.basename(fpath)
                if bname not in deleted:
                    try:
                        os.remove(fpath)
                        deleted.append(bname)
                        log.info(f"Deleted partial file: {fpath}")
                    except Exception as e:
                        log.warning(f"Could not delete {fpath}: {e}")

    if deleted:
        job["log_line"] = f"Cancelled — removed {len(deleted)} file(s): {', '.join(deleted[:3])}"
    else:
        job["log_line"] = "Cancelled by user"

@app.route("/pause/<job_id>", methods=["POST"])
def pause_job(job_id):
    j = jobs.get(job_id)
    if not j:
        return jsonify({"error": "Not found"}), 404
    if j.get("status") in ("running", "retrying"):
        ev = job_pause_events.get(job_id)
        if ev:
            ev.clear()
        j["paused"] = True
        j["status"] = "paused"
        j["log_line"] = "PAUSED by user"
        return jsonify({"paused": True})
    return jsonify({"paused": False, "reason": "Not running"})


@app.route("/resume/<job_id>", methods=["POST"])
def resume_job(job_id):
    j = jobs.get(job_id)
    if not j:
        return jsonify({"error": "Not found"}), 404
    if j.get("status") == "paused":
        ev = job_pause_events.get(job_id)
        if ev:
            ev.set()
        j["paused"] = False
        j["status"] = "running"
        j["log_line"] = "RESUMED"
        return jsonify({"resumed": True})
    return jsonify({"resumed": False, "reason": "Not paused"})


@app.route("/open/<job_id>", methods=["POST"])
def open_folder(job_id):
    """Open the output folder in the OS file manager."""
    import subprocess, platform
    out_dir = settings.get("output_dir", DEFAULT_SETTINGS["output_dir"])
    j = jobs.get(job_id)
    # Try to find the actual file location
    if j and j.get("filename"):
        target = out_dir
    else:
        target = out_dir

    system = platform.system()
    try:
        if system == "Windows":
            os.startfile(target)
        elif system == "Darwin":
            subprocess.Popen(["open", target])
        else:
            subprocess.Popen(["xdg-open", target])
        return jsonify({"opened": True})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/rerun/<job_id>", methods=["POST"])
def rerun_job(job_id):
    """Re-queue a completed or failed job using its original payload."""
    original = jobs.get(job_id)
    if not original or not original.get("payload"):
        return jsonify({"error": "Job not found or no payload stored"}), 404

    payload = original["payload"]
    new_id = str(uuid.uuid4())[:8].upper()
    jobs[new_id] = {
        "status":        "queued",
        "progress":      0,
        "speed":         "",
        "eta":           "",
        "size":          "",
        "log_line":      "Re-queued",
        "filename":      "",
        "error":         "",
        "attempt":       0,
        "max_retries":   settings.get("max_retries", 3),
        "speed_history": [],
        "cancelled":     False,
        "url":           payload.get("url", ""),
        "mode":          payload.get("mode", "video"),
        "title":         original.get("title", ""),
        "timestamp":     int(time.time()),
        "elapsed":       0,
        "filesize_str":  "",
        "payload":       payload,
    }
    get_executor().submit(run_download_with_retry, new_id, payload)
    return jsonify({"job_id": new_id, "status": "queued"})




@app.route("/history")
def get_history():
    return jsonify({"history": history})


@app.route("/history/clear", methods=["POST"])
def clear_history():
    global history
    history = []
    save_history()
    return jsonify({"cleared": True})


@app.route("/export_cookies", methods=["POST"])
def export_cookies():
    """Export cookies from Firefox to a Netscape-format cookies.txt file."""
    data        = request.get_json()
    output_path = data.get("output_path", "~/Downloads/Prism/cookies.txt")
    output_path = os.path.expanduser(output_path)
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    try:
        opts = {
            "quiet":         True,
            "no_warnings":   True,
            "skip_download": True,
            "cookiesfrombrowser": ("firefox",),
            "cookiefile":    output_path,
        }
        # yt-dlp will write the cookies file when given both cookiesfrombrowser and cookiefile
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.extract_info("https://www.youtube.com", download=False)
        # Count lines in the file
        count = 0
        if os.path.exists(output_path):
            with open(output_path) as f:
                count = sum(1 for l in f if l.strip() and not l.startswith("#"))
        log.info(f"Cookies exported: {count} entries → {output_path}")
        return jsonify({"path": output_path, "count": count})
    except Exception as e:
        log.error(f"Cookie export failed: {e}")
        return jsonify({"error": str(e)}), 500


@app.route("/settings", methods=["GET"])
def get_settings():
    return jsonify(settings)


@app.route("/settings", methods=["POST"])
def post_settings():
    global settings
    old_c = settings.get("concurrent", 2)
    settings.update(request.get_json())
    save_settings_file(settings)
    os.makedirs(settings.get("output_dir", DEFAULT_SETTINGS["output_dir"]), exist_ok=True)
    if settings.get("concurrent", 2) != old_c:
        rebuild_executor()
    return jsonify({"saved": True})


# ─────────────────────────────────────────────────────────
# HELPERS
# ─────────────────────────────────────────────────────────

def _apply_ffmpeg(opts):
    path = settings.get("ffmpeg_path", "").strip()
    if path and os.path.exists(path):
        opts["ffmpeg_location"] = path


def _parse_speed_kbps(speed_str):
    if not speed_str:
        return 0.0
    s = speed_str.strip().lower()
    try:
        if "mib/s" in s:
            return float(re.sub(r"[^\d.]", "", s.split("mib")[0])) * 1024
        if "kib/s" in s:
            return float(re.sub(r"[^\d.]", "", s.split("kib")[0]))
        if "mb/s" in s:
            return float(re.sub(r"[^\d.]", "", s.split("mb")[0])) * 1000
        if "kb/s" in s:
            return float(re.sub(r"[^\d.]", "", s.split("kb")[0]))
    except Exception:
        pass
    return 0.0


# ─────────────────────────────────────────────────────────
# AUTO-RETRY WRAPPER
# ─────────────────────────────────────────────────────────

def run_download_with_retry(job_id, data):
    job         = jobs.get(job_id)
    if not job:
        log.warning(f"Job {job_id} not found in jobs dict")
        return
    max_retries = job["max_retries"]
    retry_wait  = settings.get("retry_wait", 5)

    try:
        for attempt in range(max_retries + 1):
            if job.get("cancelled"):
                job["status"]   = "cancelled"
                job["log_line"] = "Cancelled before attempt"
                return

            job["attempt"]  = attempt + 1
            job["status"]   = "running"
            job["progress"] = 0
            job["error"]    = ""
            # Reset stream byte tracking for clean progress on each attempt
            job["_stream_totals"] = {}
            job["_stream_done"]   = {}

            if attempt > 0:
                wait = retry_wait * (2 ** (attempt - 1))
                job["status"]   = "retrying"
                job["log_line"] = f"RETRY {attempt}/{max_retries} — waiting {wait}s..."
                log.info(f"Job {job_id} retry {attempt}/{max_retries} in {wait}s")
                time.sleep(wait)
                if job.get("cancelled"):
                    job["status"] = "cancelled"
                    return
                job["status"]   = "running"
                job["log_line"] = f"RETRY ATTEMPT {attempt}/{max_retries} STARTING..."

            success = _run_download_core(job_id, data)

            if success:
                _record_history(job_id, data, success=True)
                return

            if job.get("cancelled"):
                return

            err = job.get("error", "").lower()
            no_retry = ["private video", "not available", "removed", "sign in",
                        "copyright", "cancelled", "403", "404", "login required"]
            if any(p in err for p in no_retry):
                job["log_line"] = f"NOT RETRYING — permanent error"
                log.warning(f"Job {job_id} permanent error: {err[:80]}")
                _record_history(job_id, data, success=False)
                return

            if attempt < max_retries:
                job["log_line"] = f"ATTEMPT {attempt+1} FAILED — scheduling retry..."
            else:
                job["status"]   = "error"
                job["log_line"] = f"ALL {max_retries + 1} ATTEMPTS EXHAUSTED"
                log.error(f"Job {job_id} all {max_retries+1} attempts exhausted")
                _record_history(job_id, data, success=False)

    except Exception as e:
        import traceback
        tb = traceback.format_exc()
        job["status"]   = "error"
        job["error"]    = f"INTERNAL ERROR: {str(e)}"
        job["log_line"] = f"ERROR: {str(e)[:120]}"
        log.error(f"Job {job_id} INTERNAL CRASH:\n{tb}")
    finally:
        job_pause_events.pop(job_id, None)


# ─────────────────────────────────────────────────────────
# CORE DOWNLOAD
# ─────────────────────────────────────────────────────────

def _run_download_core(job_id, data):
    job  = jobs[job_id]
    url  = data.get("url", "")
    mode = data.get("mode", "video")
    out_dir      = settings.get("output_dir", DEFAULT_SETTINGS["output_dir"])
    # Mode-specific output directories
    if mode == "video":
        out_dir = settings.get("output_dir_video") or out_dir
    elif mode == "audio":
        out_dir = settings.get("output_dir_audio") or out_dir
    job["out_dir"] = out_dir  # store so cancel/cleanup knows where to look
    os.makedirs(out_dir, exist_ok=True)
    filename_tpl = settings.get("filename_tpl", "%(title)s.%(ext)s")
    rate_limit   = settings.get("rate_limit", 0)
    use_cookies  = settings.get("use_cookies", False)

    # ── New settings ────────────────────────────────────────
    proxy            = settings.get("proxy", "").strip()
    user_agent       = settings.get("user_agent", "").strip()
    source_address   = settings.get("source_address", "").strip()
    geo_bypass       = settings.get("geo_bypass_country", "").strip()
    socket_timeout   = settings.get("socket_timeout", 30)
    min_filesize     = settings.get("min_filesize", "").strip()
    max_filesize     = settings.get("max_filesize", "").strip()
    frag_retries     = settings.get("frag_retries", 10)
    retry_http_codes = settings.get("retry_http_codes", "").strip()
    archive_file     = settings.get("archive_file", "").strip()
    write_info_json  = settings.get("write_info_json", False)
    keep_video       = settings.get("keep_video", False)
    add_chapters     = settings.get("add_chapters", True)
    split_chapters   = settings.get("split_chapters", False)
    remux_video      = settings.get("remux_video", False)
    thumb_format     = settings.get("thumb_format", "").strip()
    sub_encoding     = settings.get("sub_encoding", "").strip()

    def progress_hook(d):
        if job.get("cancelled"):
            raise Exception("Cancelled by user")

        ev = job_pause_events.get(job_id)
        if ev and not ev.is_set():
            job["status"]   = "paused"
            job["paused"]   = True
            job["log_line"] = "PAUSED — waiting for resume..."
            ev.wait()
            if job.get("cancelled"):
                raise Exception("Cancelled by user")
            job["status"] = "running"

        # Extract title and thumbnail from first progress tick
        if not job.get("title"):
            info = d.get("info_dict", {})
            t = info.get("title") or info.get("id", "")
            if t: job["title"] = t
        if not job.get("thumbnail"):
            info = d.get("info_dict", {})
            job["thumbnail"] = info.get("thumbnail", "")

        if d["status"] == "downloading":
            # Capture the exact temp filepath yt-dlp is writing to
            dl_fname = d.get("filename", "")
            if dl_fname:
                job["_dl_filepath"] = dl_fname  # may be a .part path
            downloaded = d.get("downloaded_bytes") or 0
            total      = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            try: downloaded = int(downloaded)
            except (TypeError, ValueError): downloaded = 0
            try: total = int(total)
            except (TypeError, ValueError): total = 0

            info_dict = d.get("info_dict", {})
            stream_id = str(info_dict.get("format_id") or info_dict.get("ext") or "stream")

            # Accumulate per-stream totals for true combined progress
            if "_stream_totals" not in job:
                job["_stream_totals"] = {}
                job["_stream_done"]   = {}

            if total > 0:
                prev = job["_stream_totals"].get(stream_id, 0)
                if total > prev:
                    job["_stream_totals"][stream_id] = total
            if downloaded > 0:
                job["_stream_done"][stream_id] = downloaded

            grand_total = sum(job["_stream_totals"].values())
            grand_done  = sum(job["_stream_done"].values())

            if grand_total > 0:
                pct = min(99.0, grand_done / grand_total * 100)
            elif grand_done > 0:
                raw = d.get("_percent_str", "").strip()
                try:
                    pct = min(99.0, float(re.sub(r"[^\d.]", "", raw) or 0)) \
                          if raw and raw not in ("N/A", "Unknown") else \
                          min(90.0, grand_done / 1_048_576 * 3)
                except ValueError:
                    pct = min(90.0, grand_done / 1_048_576 * 3)
            else:
                pct = 0.0

            spd  = d.get("_speed_str", "").strip()
            eta  = d.get("_eta_str", "").strip()
            size = d.get("_total_bytes_str", d.get("_total_bytes_estimate_str", "")).strip()
            if not size or size == "N/A":
                if grand_done > 0:
                    size = f"~{grand_done/1_048_576:.1f}MiB"

            kbps = _parse_speed_kbps(spd)
            now  = time.time()
            hist = job["speed_history"]
            if not hist or now - hist[-1][0] >= 0.5:
                hist.append([round(now, 1), round(kbps, 1)])

            job.update({
                "progress": pct, "speed": spd, "eta": eta, "size": size,
                "log_line": f"{pct:.1f}% @ {spd}  ETA {eta}",
            })

            spd  = d.get("_speed_str", "").strip()
            eta  = d.get("_eta_str", "").strip()
            size = d.get("_total_bytes_str",
                         d.get("_total_bytes_estimate_str", "")).strip()
            if not size or size == "N/A":
                dl = grand_done or downloaded
                if dl > 0:
                    size = f"~{dl/1_048_576:.1f}MiB"

            kbps = _parse_speed_kbps(spd)
            now  = time.time()
            hist = job["speed_history"]
            if not hist or now - hist[-1][0] >= 0.5:   # sample every 0.5s for smoother graph
                hist.append([round(now, 1), round(kbps, 1)])

            job.update({
                "progress": pct, "speed": spd,
                "eta": eta, "size": size,
                "log_line": f"{pct:.1f}% @ {spd}  ETA {eta}",
            })

        elif d["status"] == "finished":
            info_dict = d.get("info_dict", {})
            stream_id = str(info_dict.get("format_id") or info_dict.get("ext") or "stream")
            try: total = int(d.get("total_bytes") or d.get("downloaded_bytes") or 0)
            except (TypeError, ValueError): total = 0
            if stream_id and total > 0:
                if "_stream_totals" not in job:
                    job["_stream_totals"] = {}
                    job["_stream_done"]   = {}
                job["_stream_totals"][stream_id] = total
                job["_stream_done"][stream_id]   = total
                grand_total = sum(job["_stream_totals"].values())
                grand_done  = sum(job["_stream_done"].values())
                if grand_total > 0:
                    job["progress"] = min(99.0, grand_done / grand_total * 100)
            job["filename"]  = os.path.basename(d.get("filename", ""))
            job["log_line"]  = "STREAM COMPLETE — processing..."
            job["post_proc"] = False

    def postprocessor_hook(d):
        """Fires during ffmpeg post-processing steps."""
        if job.get("cancelled"):
            return
        status = d.get("status", "")
        name   = d.get("postprocessor", "")
        if status == "started":
            job["post_proc"] = True
            if "ExtractAudio" in name:
                job["pp_step"] = "EXTRACTING AUDIO"
                job["pp_tool"] = "FFmpegExtractAudio"
            elif "EmbedThumbnail" in name:
                job["pp_step"] = "EMBEDDING THUMBNAIL"
                job["pp_tool"] = "EmbedThumbnail"
            elif "Metadata" in name:
                job["pp_step"] = "WRITING METADATA"
                job["pp_tool"] = "FFmpegMetadata"
            elif "Merge" in name or "FFmpeg" in name:
                job["pp_step"] = "MERGING STREAMS"
                job["pp_tool"] = "FFmpegMerge"
            else:
                job["pp_step"] = name.upper()
                job["pp_tool"] = name
            job["log_line"] = f"POST-PROCESSING — {job['pp_step'].lower()}..."
        elif status == "finished":
            job["post_proc"] = False
            job["pp_step"]   = "DONE"
            if d.get("info_dict", {}).get("filepath"):
                job["filename"] = os.path.basename(d["info_dict"]["filepath"])

    # Build opts
    if mode == "video":
        fmt = data.get("format_id", "best")
        if fmt in ("", "best"):
            fmt = "bestvideo+bestaudio/best"
        opts = {
            "format": fmt,
            "outtmpl": os.path.join(out_dir, filename_tpl),
            "progress_hooks":      [progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "quiet": True, "no_warnings": True,
            "merge_output_format": data.get("container", "mp4"),
        }
        if data.get("embed_thumbnail"):
            opts.setdefault("postprocessors", []).append({"key": "EmbedThumbnail"})
            opts["writethumbnail"] = True
        if data.get("embed_subs"):
            opts["writesubtitles"] = True
            opts["subtitleslangs"] = ["en"]
            opts.setdefault("postprocessors", []).append({"key": "FFmpegEmbedSubtitle"})
        if data.get("sponsorblock"):
            opts["sponsorblock_remove"] = ["sponsor", "intro", "outro", "selfpromo"]

    elif mode == "audio":
        codec   = data.get("audio_codec", "mp3")
        quality = str(data.get("audio_quality", "192"))
        opts = {
            "format": "bestaudio/best",
            "outtmpl": os.path.join(out_dir, filename_tpl),
            "progress_hooks":      [progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "quiet": True, "no_warnings": True,
            "postprocessors": [{"key": "FFmpegExtractAudio",
                                "preferredcodec": codec,
                                "preferredquality": quality}],
        }
        if data.get("embed_thumbnail"):
            opts["writethumbnail"] = True
            opts["postprocessors"].append({"key": "EmbedThumbnail"})
        if data.get("write_metadata", True):
            opts["postprocessors"].append({"key": "FFmpegMetadata"})

    elif mode == "playlist":
        subfold = data.get("playlist_folder", True)
        tpl_dir = os.path.join(out_dir, "%(playlist_title)s", filename_tpl) if subfold \
                  else os.path.join(out_dir, filename_tpl)

        # Per-item progress tracking
        selected_items = data.get("selected_items")  # list of {index, title, url} or None
        job["pl_items"]   = []   # [{index, title, status, pct}]
        job["pl_current"] = 0
        job["pl_total"]   = 0

        # Pre-populate item list from selected_items if provided
        if selected_items:
            job["pl_total"] = len(selected_items)
            job["pl_items"] = [
                {"index": it["index"], "title": it["title"], "status": "pending", "pct": 0}
                for it in selected_items
            ]

        def playlist_progress_hook(d):
            # Call base hook for global progress
            progress_hook(d)

            # Ensure playlist hook also honors pause/cancel state
            if job.get("cancelled"):
                raise Exception("Cancelled by user")
            ev = job_pause_events.get(job_id)
            if ev and not ev.is_set():
                job["status"]   = "paused"
                job["paused"]   = True
                job["log_line"] = "PAUSED — waiting for resume..."
                ev.wait()
                if job.get("cancelled"):
                    raise Exception("Cancelled by user")
                job["status"] = "running"

            # Per-item tracking
            info = d.get("info_dict", {})
            pl_idx = info.get("playlist_index") or info.get("playlist_autonumber") or 0
            title  = info.get("title", "")
            if not job["pl_items"] and pl_idx:
                # Auto-discover if no preloaded list
                while len(job["pl_items"]) < pl_idx:
                    job["pl_items"].append({"index": len(job["pl_items"])+1, "title": "", "status": "pending", "pct": 0})
                job["pl_total"] = max(job["pl_total"], pl_idx)

            if pl_idx and 0 < pl_idx <= len(job["pl_items"]):
                item = job["pl_items"][pl_idx - 1]
                if title: item["title"] = title
                if d["status"] == "downloading":
                    raw = d.get("_percent_str", "0%").strip()
                    pct = min(100.0, float(re.sub(r"[^\d.]", "", raw) or 0))
                    item["status"] = "running"
                    item["pct"]    = pct
                    job["pl_current"] = pl_idx
                elif d["status"] == "finished":
                    item["status"] = "done"
                    item["pct"]    = 100
                elif d["status"] == "error":
                    item["status"] = "error"

        opts = {
            "format":              data.get("format_id", "bestvideo+bestaudio/best"),
            "outtmpl":             tpl_dir,
            "progress_hooks":      [playlist_progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "quiet": True, "no_warnings": True,
            "playliststart":   data.get("playlist_start", 1),
            "playlistend":     data.get("playlist_end"),
            "playlistreverse": data.get("playlist_reverse", False),
            "merge_output_format": "mp4",
        }

        # If user selected specific videos, build a filtered playlist
        if selected_items:
            # Build a comma-separated index list for yt-dlp playlist_items
            indices = ",".join(str(it["index"]) for it in selected_items)
            opts["playlist_items"] = indices
            del opts["playliststart"]
            del opts["playlistend"]

    elif mode == "subs":
        subs_only = data.get("subs_only", False)
        lang      = data.get("sub_lang", "en")
        opts = {
            "outtmpl":             os.path.join(out_dir, filename_tpl),
            "progress_hooks":      [progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "quiet": True, "no_warnings": True,
            "writesubtitles":    True,
            "writeautomaticsub": data.get("auto_subs", True),
            "subtitleslangs":    [lang] if lang != "all" else None,
            "subtitlesformat":   data.get("sub_format", "srt"),
            "skip_download":     subs_only,
            "format":            "bestvideo+bestaudio/best" if not subs_only else None,
        }
        if not subs_only:
            opts["merge_output_format"] = "mp4"

    else:
        job["status"] = "error"
        job["error"]  = f"Unknown mode: {mode}"
        return False

    if rate_limit and rate_limit > 0:
        opts["ratelimit"] = rate_limit * 1024
    if use_cookies:
        opts["cookiesfrombrowser"] = ("firefox",)
    # Cookie file takes priority over browser cookies
    cookie_file = settings.get("cookie_file_path", "").strip()
    if settings.get("use_cookie_file") and cookie_file:
        fpath = os.path.expanduser(cookie_file)
        if os.path.exists(fpath):
            opts["cookiefile"] = fpath
            opts.pop("cookiesfrombrowser", None)  # don't use both

    # ── Apply new settings (all guarded against bad values) ─
    if proxy:          opts["proxy"]          = proxy
    if user_agent:     opts["user_agent"]     = user_agent
    if source_address: opts["source_address"] = source_address
    if geo_bypass:     opts["geo_bypass_country"] = geo_bypass.upper()
    try:
        if socket_timeout: opts["socket_timeout"] = int(socket_timeout)
    except (ValueError, TypeError): pass
    if min_filesize and not min_filesize.startswith("0"): opts["min_filesize"] = min_filesize
    if max_filesize and not max_filesize.startswith("0"): opts["max_filesize"] = max_filesize
    try:
        fr = str(frag_retries).strip().lower()
        opts["fragment_retries"] = 0 if fr == "infinite" else int(fr)
    except (ValueError, TypeError): pass
    if archive_file:
        arc_dir = os.path.dirname(archive_file) or "."
        if os.path.exists(arc_dir):
            opts["download_archive"] = archive_file
    if write_info_json: opts["writeinfojson"] = True
    if keep_video:      opts["keepvideo"]     = True
    if add_chapters:
        if "postprocessors" not in opts:
            opts["postprocessors"] = []
        if not any(p.get("key") == "FFmpegMetadata" for p in opts["postprocessors"]):
            opts["postprocessors"].append({"key": "FFmpegMetadata", "add_chapters": True})
    if split_chapters:  opts["split_chapters"] = True
    if remux_video and mode == "video":
        opts["remux_video"] = opts.get("merge_output_format", "mp4")
    if thumb_format:    opts["thumbnail_format"] = thumb_format
    if sub_encoding:    opts["encoding"]       = sub_encoding

    # ── Tactical Flight Control params ──────────────────────
    frag_threads   = data.get("frag_threads",   4)
    sleep_interval = data.get("sleep_interval", 0)
    no_merge       = data.get("no_merge",       False)

    if frag_threads and frag_threads != 1:
        opts["concurrent_fragment_downloads"] = int(frag_threads)
    if sleep_interval and sleep_interval > 0:
        opts["sleep_interval"]     = int(sleep_interval)
        opts["max_sleep_interval"] = int(sleep_interval) * 2
    if no_merge and mode == "video":
        # Fast mode: download best single stream instead of merging
        opts["format"]              = "best"
        opts["merge_output_format"] = None

    _apply_ffmpeg(opts)

    start_time = time.time()
    log.info(f"Job {job_id} | mode={mode} | url={url[:80]}")
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([url])
        elapsed = time.time() - start_time
        filesize_str = ""
        try:
            fpath = os.path.join(
                settings.get("output_dir", DEFAULT_SETTINGS["output_dir"]),
                job.get("filename", "")
            )
            if job.get("filename") and os.path.exists(fpath):
                sz = os.path.getsize(fpath)
                if sz >= 1024**3:
                    filesize_str = f"{sz/1024**3:.2f} GB"
                elif sz >= 1024**2:
                    filesize_str = f"{sz/1024**2:.1f} MB"
                else:
                    filesize_str = f"{sz/1024:.0f} KB"
        except Exception:
            filesize_str = job.get("size", "")
        job["status"]       = "done"
        job["progress"]     = 100
        job["elapsed"]      = round(elapsed, 1)
        job["filesize_str"] = filesize_str
        job["log_line"]     = f"Complete in {elapsed:.1f}s  ({job.get('attempt',1)} attempt(s))"
        log.info(f"Job {job_id} DONE in {elapsed:.1f}s  file={job.get('filename','?')}")
        return True
    except Exception as e:
        err_msg = str(e)
        if "Cancelled" in err_msg:
            job["status"]   = "cancelled"
            job["log_line"] = "Cancelled"
            _delete_partial_file(job)
            log.info(f"Job {job_id} CANCELLED")
        else:
            job["status"]   = "error"
            job["error"]    = err_msg
            job["log_line"] = "ERROR: " + err_msg[:120]
            log.error(f"Job {job_id} FAILED: {err_msg[:200]}")
        return False


def _record_history(job_id, data, success, elapsed=0):
    job = jobs.get(job_id, {})
    history.append({
        "job_id":       job_id,
        "url":          data.get("url", ""),
        "mode":         data.get("mode", ""),
        "filename":     job.get("filename", ""),
        "title":        job.get("title", ""),
        "filesize_str": job.get("filesize_str", ""),
        "status":       "done" if success else "error",
        "timestamp":    int(time.time()),
        "elapsed":      round(job.get("elapsed", elapsed), 1),
        "attempts":     job.get("attempt", 1),
        "error":        job.get("error", ""),
    })
    save_history()


# ─────────────────────────────────────────────────────────
if __name__ == "__main__":
    port = settings.get("port", 9191)
    log.info("=" * 54)
    log.info("  Prism server starting")
    log.info(f"  http://localhost:{port}")
    log.info(f"  Output     → {settings['output_dir']}")
    log.info(f"  Concurrent → {settings.get('concurrent', 2)}")
    log.info(f"  Log file   → {LOG_FILE}  (rotates hourly, keeps 24h)")
    log.info("=" * 54)
    print("=" * 54)
    print("  Prism — LOCAL SERVER")
    print(f"  http://localhost:{port}")
    print(f"  Output     → {settings['output_dir']}")
    print(f"  Concurrent → {settings.get('concurrent', 2)} parallel downloads")
    print(f"  Retry      → up to {settings.get('max_retries', 3)} attempts")
    print(f"  ffmpeg     → {settings.get('ffmpeg_path','') or '(system PATH)'}")
    print(f"  Log        → {LOG_FILE}")
    print("=" * 54)
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
