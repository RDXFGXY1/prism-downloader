"""
config.py — DEFAULT_SETTINGS, file paths, and logging setup.
Import this first; every other module imports `log` and `DEFAULT_SETTINGS` from here.
"""

import os
import logging
import logging.handlers

# ─── FILE PATHS ──────────────────────────────────────────
BASE_DIR      = os.path.dirname(os.path.abspath(__file__))
SETTINGS_FILE = os.path.join(BASE_DIR, "settings.json")
HISTORY_FILE  = os.path.join(BASE_DIR, "history.json")
LOG_FILE      = os.path.join(BASE_DIR, "prism.log")

# ─── LOGGING (hourly rotation, keep 24h) ─────────────────
_file_handler = logging.handlers.TimedRotatingFileHandler(
    LOG_FILE, when="h", interval=1, backupCount=24, encoding="utf-8"
)
_file_handler.setFormatter(logging.Formatter(
    "%(asctime)s  %(levelname)-7s  %(message)s", datefmt="%Y-%m-%d %H:%M:%S"
))
_file_handler.suffix = "%Y-%m-%d_%H"

_console_handler = logging.StreamHandler()
_console_handler.setFormatter(logging.Formatter("[PRISM] %(levelname)-7s %(message)s"))

log = logging.getLogger("prism")
log.setLevel(logging.DEBUG)
log.addHandler(_file_handler)
log.addHandler(_console_handler)

# ─── DEFAULT SETTINGS ────────────────────────────────────
DEFAULT_SETTINGS = {
    # Paths
    "output_dir":          os.path.join(os.path.expanduser("~"), "Downloads", "Prism"),
    "output_dir_video":    os.path.join(os.path.expanduser("~"), "Downloads", "Prism", "Video"),
    "output_dir_audio":    os.path.join(os.path.expanduser("~"), "Downloads", "Prism", "Audio"),
    "ffmpeg_path":         "",
    "archive_file":        "",
    # Server
    "port":                9191,
    "socket_timeout":      30,
    # Download
    "filename_tpl":        "%(title)s.%(ext)s",
    "concurrent":          2,
    "rate_limit":          0,
    "min_filesize":        "",
    "max_filesize":        "",
    # Retry
    "max_retries":         3,
    "retry_wait":          5,
    "frag_retries":        10,
    "retry_http_codes":    "",
    # Network
    "proxy":               "",
    "user_agent":          "",
    "source_address":      "",
    "geo_bypass_country":  "",
    # Auth / cookies
    "use_cookies":         False,
    "cookie_file_path":    "",
    "use_cookie_file":     False,
    # Post-processing
    "write_info_json":     False,
    "keep_video":          False,
    "add_chapters":        True,
    "split_chapters":      False,
    "remux_video":         False,
    "thumb_format":        "",
    "sub_encoding":        "",
    # Notifications
    "notify":              True,
    "auto_open":           False,
    "discord_webhook":     "",
    "webhook_on_complete": True,
    "webhook_on_error":    False,
    "webhook_include_thumb": True,
    # History
    "max_history":         200,
    "dup_check":           "url",
    "clear_hist_on_start": False,
    "skip_if_in_archive":  True,
    # Interface
    "accent":              "red",
    "scanline":            True,
}
