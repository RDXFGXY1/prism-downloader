"""
downloader.py — yt-dlp download logic.
Contains: progress_hook, postprocessor_hook, run_download_with_retry,
          _run_download_core, _record_history, _delete_partial_file,
          _apply_ffmpeg, _parse_speed_kbps.
"""

import os
import re
import time
import glob
import traceback

import yt_dlp

from config import DEFAULT_SETTINGS, log
from state  import jobs, history, settings, save_history

# ─── HELPERS ─────────────────────────────────────────────

def _apply_ffmpeg(opts):
    """Inject ffmpeg_location into yt-dlp opts if set in config."""
    path = settings.get("ffmpeg_path", "").strip()
    if path and os.path.exists(path):
        opts["ffmpeg_location"] = path


def _parse_speed_kbps(speed_str):
    """Convert yt-dlp speed string (e.g. '3.57MiB/s') to kbps float."""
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


def _record_history(job_id, data, success, elapsed=0):
    """Append a completed job to the history list and persist it."""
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


# ─── RETRY WRAPPER ───────────────────────────────────────

def run_download_with_retry(job_id, data):
    """Top-level worker. Runs in a ThreadPoolExecutor thread."""
    job = jobs.get(job_id)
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
                job["log_line"] = "NOT RETRYING — permanent error"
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
        tb = traceback.format_exc()
        job["status"]   = "error"
        job["error"]    = f"INTERNAL ERROR: {str(e)}"
        job["log_line"] = f"ERROR: {str(e)[:120]}"
        log.error(f"Job {job_id} INTERNAL CRASH:\n{tb}")


# ─── CORE DOWNLOAD ───────────────────────────────────────

def _run_download_core(job_id, data):
    """Build yt-dlp opts for the requested mode and run the download."""
    job  = jobs[job_id]
    url  = data.get("url", "")
    mode = data.get("mode", "video")

    # Output directory (mode-specific)
    out_dir = settings.get("output_dir", DEFAULT_SETTINGS["output_dir"])
    if mode == "video":
        out_dir = settings.get("output_dir_video") or out_dir
    elif mode == "audio":
        out_dir = settings.get("output_dir_audio") or out_dir
    job["out_dir"] = out_dir  # store so cancel/cleanup knows where to look
    os.makedirs(out_dir, exist_ok=True)

    filename_tpl = settings.get("filename_tpl", "%(title)s.%(ext)s")
    rate_limit   = settings.get("rate_limit", 0)
    use_cookies  = settings.get("use_cookies", False)

    # Settings snapshot
    proxy            = settings.get("proxy", "").strip()
    user_agent       = settings.get("user_agent", "").strip()
    source_address   = settings.get("source_address", "").strip()
    geo_bypass       = settings.get("geo_bypass_country", "").strip()
    socket_timeout   = settings.get("socket_timeout", 30)
    min_filesize     = settings.get("min_filesize", "").strip()
    max_filesize     = settings.get("max_filesize", "").strip()
    frag_retries     = settings.get("frag_retries", 10)
    archive_file     = settings.get("archive_file", "").strip()
    write_info_json  = settings.get("write_info_json", False)
    keep_video       = settings.get("keep_video", False)
    add_chapters     = settings.get("add_chapters", True)
    split_chapters   = settings.get("split_chapters", False)
    remux_video      = settings.get("remux_video", False)
    thumb_format     = settings.get("thumb_format", "").strip()
    sub_encoding     = settings.get("sub_encoding", "").strip()

    # ── Progress hook ─────────────────────────────────────
    def progress_hook(d):
        if job.get("cancelled"):
            raise Exception("Cancelled by user")
        if not job.get("title"):
            info = d.get("info_dict", {})
            t = info.get("title") or info.get("id", "")
            if t:
                job["title"] = t
        if not job.get("thumbnail"):
            info = d.get("info_dict", {})
            job["thumbnail"] = info.get("thumbnail", "")

        if d["status"] == "downloading":
            # Capture the exact temp filepath yt-dlp is writing to
            dl_fname = d.get("filename", "")
            if dl_fname:
                job["_dl_filepath"] = dl_fname  # may be a .part path
            raw = d.get("_percent_str", "").strip()
            pct = 0.0
            if raw and raw not in ("N/A", "Unknown"):
                try:
                    pct = min(99.0, float(re.sub(r"[^\d.]", "", raw) or 0))
                except ValueError:
                    pct = 0.0
            if pct == 0.0:
                downloaded = d.get("downloaded_bytes") or 0
                total      = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                if total > 0:
                    pct = min(99.0, downloaded / total * 100)
                elif downloaded > 0:
                    pct = min(90.0, (downloaded / 1_048_576) * 3)

            spd  = d.get("_speed_str", "").strip()
            eta  = d.get("_eta_str", "").strip()
            size = d.get("_total_bytes_str", d.get("_total_bytes_estimate_str", "")).strip()
            if not size or size == "N/A":
                dl = d.get("downloaded_bytes", 0)
                if dl > 0:
                    size = f"~{dl/1_048_576:.1f}MiB"

            kbps = _parse_speed_kbps(spd)
            now  = time.time()
            hist = job["speed_history"]
            if not hist or now - hist[-1][0] >= 0.7:
                hist.append([round(now, 1), round(kbps, 1)])

            job.update({"progress": pct, "speed": spd, "eta": eta, "size": size,
                        "log_line": f"{pct:.1f}% @ {spd}  ETA {eta}"})

        elif d["status"] == "finished":
            job["progress"]  = 100
            job["post_proc"] = False
            job["filename"]  = os.path.basename(d.get("filename", ""))
            job["log_line"]  = "DOWNLOAD COMPLETE — awaiting post-processing..."

    # ── Postprocessor hook ────────────────────────────────
    def postprocessor_hook(d):
        if job.get("cancelled"):
            return
        status = d.get("status", "")
        name   = d.get("postprocessor", "")
        if status == "started":
            job["post_proc"] = True
            if "ExtractAudio" in name:
                job["pp_step"] = "EXTRACTING AUDIO";     job["pp_tool"] = "FFmpegExtractAudio"
            elif "EmbedThumbnail" in name:
                job["pp_step"] = "EMBEDDING THUMBNAIL";  job["pp_tool"] = "EmbedThumbnail"
            elif "Metadata" in name:
                job["pp_step"] = "WRITING METADATA";     job["pp_tool"] = "FFmpegMetadata"
            elif "Merge" in name or "FFmpeg" in name:
                job["pp_step"] = "MERGING STREAMS";      job["pp_tool"] = "FFmpegMerge"
            else:
                job["pp_step"] = name.upper();            job["pp_tool"] = name
            job["log_line"] = f"POST-PROCESSING — {job['pp_step'].lower()}..."
        elif status == "finished":
            job["post_proc"] = False
            job["pp_step"]   = "DONE"
            if d.get("info_dict", {}).get("filepath"):
                job["filename"] = os.path.basename(d["info_dict"]["filepath"])

    # ── Build opts per mode ───────────────────────────────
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
                                "preferredcodec": codec, "preferredquality": quality}],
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

        selected_items   = data.get("selected_items")
        job["pl_items"]  = []
        job["pl_current"] = 0
        job["pl_total"]   = 0

        if selected_items:
            job["pl_total"] = len(selected_items)
            job["pl_items"] = [
                {"index": it["index"], "title": it["title"], "status": "pending", "pct": 0}
                for it in selected_items
            ]

        def playlist_progress_hook(d):
            progress_hook(d)
            info   = d.get("info_dict", {})
            pl_idx = info.get("playlist_index") or info.get("playlist_autonumber") or 0
            title  = info.get("title", "")
            if not job["pl_items"] and pl_idx:
                while len(job["pl_items"]) < pl_idx:
                    job["pl_items"].append({"index": len(job["pl_items"])+1, "title": "",
                                            "status": "pending", "pct": 0})
                job["pl_total"] = max(job["pl_total"], pl_idx)
            if pl_idx and 0 < pl_idx <= len(job["pl_items"]):
                item = job["pl_items"][pl_idx - 1]
                if title: item["title"] = title
                if d["status"] == "downloading":
                    raw = d.get("_percent_str", "0%").strip()
                    pct = min(100.0, float(re.sub(r"[^\d.]", "", raw) or 0))
                    item["status"] = "running";  item["pct"] = pct
                    job["pl_current"] = pl_idx
                elif d["status"] == "finished":
                    item["status"] = "done";     item["pct"] = 100
                elif d["status"] == "error":
                    item["status"] = "error"

        opts = {
            "format":              data.get("format_id", "bestvideo+bestaudio/best"),
            "outtmpl":             tpl_dir,
            "progress_hooks":      [playlist_progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "quiet": True, "no_warnings": True,
            "playliststart":       data.get("playlist_start", 1),
            "playlistend":         data.get("playlist_end"),
            "playlistreverse":     data.get("playlist_reverse", False),
            "merge_output_format": "mp4",
        }
        if selected_items:
            indices = ",".join(str(it["index"]) for it in selected_items)
            opts["playlist_items"] = indices
            del opts["playliststart"], opts["playlistend"]

    elif mode == "subs":
        subs_only = data.get("subs_only", False)
        lang      = data.get("sub_lang", "en")
        opts = {
            "outtmpl":             os.path.join(out_dir, filename_tpl),
            "progress_hooks":      [progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "quiet": True, "no_warnings": True,
            "writesubtitles":      True,
            "writeautomaticsub":   data.get("auto_subs", True),
            "subtitleslangs":      [lang] if lang != "all" else None,
            "subtitlesformat":     data.get("sub_format", "srt"),
            "skip_download":       subs_only,
            "format":              "bestvideo+bestaudio/best" if not subs_only else None,
        }
        if not subs_only:
            opts["merge_output_format"] = "mp4"

    else:
        job["status"] = "error"
        job["error"]  = f"Unknown mode: {mode}"
        return False

    # ── Apply global settings ─────────────────────────────
    if rate_limit and rate_limit > 0:
        opts["ratelimit"] = rate_limit * 1024
    if use_cookies:
        opts["cookiesfrombrowser"] = ("firefox",)
    cookie_file = settings.get("cookie_file_path", "").strip()
    if settings.get("use_cookie_file") and cookie_file:
        fpath = os.path.expanduser(cookie_file)
        if os.path.exists(fpath):
            opts["cookiefile"] = fpath
            opts.pop("cookiesfrombrowser", None)

    if proxy:          opts["proxy"]          = proxy
    if user_agent:     opts["user_agent"]     = user_agent
    if source_address: opts["source_address"] = source_address
    if geo_bypass:     opts["geo_bypass_country"] = geo_bypass.upper()
    try:
        if socket_timeout: opts["socket_timeout"] = int(socket_timeout)
    except (ValueError, TypeError): pass
    if min_filesize:   opts["min_filesize"]   = min_filesize
    if max_filesize:   opts["max_filesize"]   = max_filesize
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
        opts.setdefault("postprocessors", [])
        if not any(p.get("key") == "FFmpegMetadata" for p in opts["postprocessors"]):
            opts["postprocessors"].append({"key": "FFmpegMetadata", "add_chapters": True})
    if split_chapters:  opts["split_chapters"] = True
    if remux_video and mode == "video":
        opts["remux_video"] = opts.get("merge_output_format", "mp4")
    if thumb_format:    opts["thumbnail_format"] = thumb_format
    if sub_encoding:    opts["encoding"]       = sub_encoding

    # Tactical Flight Controls
    frag_threads   = data.get("frag_threads",   4)
    sleep_interval = data.get("sleep_interval", 0)
    no_merge       = data.get("no_merge",       False)
    if frag_threads and frag_threads != 1:
        opts["concurrent_fragment_downloads"] = int(frag_threads)
    if sleep_interval and sleep_interval > 0:
        opts["sleep_interval"]     = int(sleep_interval)
        opts["max_sleep_interval"] = int(sleep_interval) * 2
    if no_merge and mode == "video":
        opts["format"]              = "best"
        opts["merge_output_format"] = None

    _apply_ffmpeg(opts)

    # ── Run ───────────────────────────────────────────────
    start_time = time.time()
    log.info(f"Job {job_id} | mode={mode} | url={url[:80]}")
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([url])
        elapsed = time.time() - start_time
        # Try to get final file size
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
        job["log_line"]     = f"Complete in {elapsed:.1f}s ({job.get('attempt',1)} attempt(s))"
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
