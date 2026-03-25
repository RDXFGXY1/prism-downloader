"""
routes.py — All Flask route handlers.
Import this after creating `app` in server.py — it registers all routes onto `app`.
"""

import os
import uuid
import time

import yt_dlp
from flask import request, jsonify

from config import DEFAULT_SETTINGS, log
from state import jobs, history, settings, save_history, save_settings_file, get_executor, rebuild_executor
from downloader import run_download_with_retry, _apply_ffmpeg, _delete_partial_file


# ─── INFO ROUTES ─────────────────────────────────────────

def register_routes(app):
    """Call this from server.py: register_routes(app)"""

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
        data  = request.get_json()
        url   = data.get("url", "").strip()
        if not url:
            return jsonify({"error": "No URL"}), 400
        is_mix = any(x in url for x in ["list=RD", "list=RL", "list=FL", "list=WL"])
        limit  = data.get("limit", 50 if is_mix else 500)
        try:
            opts = {"quiet": True, "no_warnings": True, "skip_download": True,
                    "extract_flat": "in_playlist", "playlistend": limit}
            _apply_ffmpeg(opts)
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False)
            entries_raw = [info] if (info.get("_type") != "playlist" and info.get("id")) \
                          else (info.get("entries") or [])
            seen, result = set(), []
            for e in entries_raw:
                if not e: continue
                vid_id = e.get("id", "")
                if vid_id and vid_id in seen: continue
                if vid_id: seen.add(vid_id)
                thumb = e.get("thumbnail") or (e.get("thumbnails") or [{}])[-1].get("url")
                result.append({
                    "index":    len(result) + 1,
                    "id":       vid_id,
                    "title":    e.get("title") or vid_id or f"Video {len(result)+1}",
                    "duration": e.get("duration"),
                    "thumbnail": thumb,
                    "url":      e.get("url") or e.get("webpage_url") or
                                (f"https://youtube.com/watch?v={vid_id}" if vid_id else ""),
                    "uploader": e.get("uploader") or e.get("channel") or "",
                })
            log.info(f"Playlist info: {len(result)} entries from {url[:60]}")
            return jsonify({"title": info.get("title", "Playlist"),
                            "count": len(result), "is_mix": is_mix, "entries": result})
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
            fmts = [f for f in all_fmts if f.get("vcodec") == "none" and f.get("acodec") != "none"] \
                   if mode == "audio" else [f for f in all_fmts if f.get("vcodec") != "none"]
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

    # ─── DOWNLOAD / JOB ROUTES ───────────────────────────

    @app.route("/download", methods=["POST"])
    def start_download():
        data = request.get_json()
        url  = data.get("url", "").strip()
        if not url:
            return jsonify({"error": "No URL"}), 400
        job_id = str(uuid.uuid4())[:8].upper()
        jobs[job_id] = {
            "status": "queued", "progress": 0, "speed": "", "eta": "", "size": "",
            "log_line": "Queued — waiting for slot...", "filename": "", "error": "",
            "attempt": 0, "max_retries": settings.get("max_retries", 3),
            "speed_history": [], "cancelled": False,
            "url": data.get("url", ""), "mode": data.get("mode", "video"),
            "title": "", "timestamp": int(time.time()), "elapsed": 0,
            "filesize_str": "", "payload": data,
            "post_proc": False, "pp_step": "", "pp_tool": "",
            "pl_items": [], "pl_current": 0, "pl_total": 0,
        }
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
        out.pop("payload", None)
        return jsonify(out)

    @app.route("/jobs")
    def get_all_jobs():
        result = {}
        for jid, j in jobs.items():
            result[jid] = {
                "status": j["status"], "progress": j["progress"],
                "speed": j["speed"], "eta": j["eta"], "size": j["size"],
                "filename": j["filename"], "attempt": j["attempt"],
                "max_retries": j["max_retries"], "error": j["error"],
                "url": j.get("url", ""), "mode": j.get("mode", "video"),
                "title": j.get("title", ""), "timestamp": j.get("timestamp", 0),
                "elapsed": j.get("elapsed", 0), "filesize_str": j.get("filesize_str", ""),
                "speed_history": j["speed_history"][-30:],
            }
        return jsonify(result)

    @app.route("/jobs/clear_completed", methods=["POST"])
    def clear_completed_jobs():
        to_del = [jid for jid, j in jobs.items()
                  if j["status"] in ("done", "error", "cancelled")]
        for jid in to_del:
            del jobs[jid]
        return jsonify({"cleared": len(to_del)})

    @app.route("/status/all")
    def get_all_status():
        return jsonify({jid: {"status": j["status"], "progress": j["progress"],
                               "speed": j["speed"], "eta": j["eta"],
                               "filename": j["filename"], "attempt": j["attempt"],
                               "error": j["error"]}
                        for jid, j in jobs.items()})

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
            _delete_partial_file(j)
        return jsonify({"cancelled": True})

    @app.route("/open/<job_id>", methods=["POST"])
    def open_folder(job_id):
        import subprocess, platform
        out_dir = settings.get("output_dir", DEFAULT_SETTINGS["output_dir"])
        system  = platform.system()
        try:
            if system == "Windows":   os.startfile(out_dir)
            elif system == "Darwin":  subprocess.Popen(["open", out_dir])
            else:                     subprocess.Popen(["xdg-open", out_dir])
            return jsonify({"opened": True})
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    @app.route("/rerun/<job_id>", methods=["POST"])
    def rerun_job(job_id):
        original = jobs.get(job_id)
        if not original or not original.get("payload"):
            return jsonify({"error": "Job not found or no payload stored"}), 404
        payload = original["payload"]
        new_id  = str(uuid.uuid4())[:8].upper()
        jobs[new_id] = {
            "status": "queued", "progress": 0, "speed": "", "eta": "", "size": "",
            "log_line": "Re-queued", "filename": "", "error": "",
            "attempt": 0, "max_retries": settings.get("max_retries", 3),
            "speed_history": [], "cancelled": False,
            "url": payload.get("url", ""), "mode": payload.get("mode", "video"),
            "title": original.get("title", ""), "timestamp": int(time.time()),
            "elapsed": 0, "filesize_str": "", "payload": payload,
            "post_proc": False, "pp_step": "", "pp_tool": "",
            "pl_items": [], "pl_current": 0, "pl_total": 0,
        }
        get_executor().submit(run_download_with_retry, new_id, payload)
        return jsonify({"job_id": new_id, "status": "queued"})

    # ─── HISTORY ROUTES ──────────────────────────────────

    @app.route("/history")
    def get_history():
        return jsonify({"history": history})

    @app.route("/history/clear", methods=["POST"])
    def clear_history_route():
        global history
        history.clear()
        save_history()
        return jsonify({"cleared": True})

    # ─── SETTINGS ROUTES ─────────────────────────────────

    @app.route("/settings", methods=["GET"])
    def get_settings():
        return jsonify(settings)

    @app.route("/settings", methods=["POST"])
    def post_settings():
        old_c = settings.get("concurrent", 2)
        settings.update(request.get_json())
        save_settings_file(settings)
        os.makedirs(settings.get("output_dir", DEFAULT_SETTINGS["output_dir"]), exist_ok=True)
        if settings.get("concurrent", 2) != old_c:
            rebuild_executor()
        return jsonify({"saved": True})

    # ─── COOKIES ROUTE ───────────────────────────────────

    @app.route("/export_cookies", methods=["POST"])
    def export_cookies():
        data        = request.get_json()
        output_path = os.path.expanduser(
            data.get("output_path", "~/Downloads/Prism/cookies.txt"))
        os.makedirs(os.path.dirname(output_path), exist_ok=True)
        try:
            opts = {"quiet": True, "no_warnings": True, "skip_download": True,
                    "cookiesfrombrowser": ("firefox",), "cookiefile": output_path}
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.extract_info("https://www.youtube.com", download=False)
            count = 0
            if os.path.exists(output_path):
                with open(output_path) as f:
                    count = sum(1 for l in f if l.strip() and not l.startswith("#"))
            log.info(f"Cookies exported: {count} entries → {output_path}")
            return jsonify({"path": output_path, "count": count})
        except Exception as e:
            log.error(f"Cookie export failed: {e}")
            return jsonify({"error": str(e)}), 500
