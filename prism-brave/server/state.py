"""
state.py — Global mutable state: jobs, history, settings, executor pool.
All other modules import `jobs`, `history`, `settings` from here.
"""

import os
import json
import threading
from concurrent.futures import ThreadPoolExecutor

from config import BASE_DIR, SETTINGS_FILE, HISTORY_FILE, DEFAULT_SETTINGS, log

# ─── IN-MEMORY STATE ─────────────────────────────────────
jobs    = {}   # {job_id: job_dict}
history = []   # list of completed job records

# ─── SETTINGS ────────────────────────────────────────────
def load_settings():
    if os.path.exists(SETTINGS_FILE):
        with open(SETTINGS_FILE) as f:
            saved = json.load(f)
        return {**DEFAULT_SETTINGS, **saved}
    return dict(DEFAULT_SETTINGS)

def save_settings_file(s):
    with open(SETTINGS_FILE, "w") as f:
        json.dump(s, f, indent=2)

settings = load_settings()

# ─── HISTORY ─────────────────────────────────────────────
def load_history():
    global history
    if os.path.exists(HISTORY_FILE):
        with open(HISTORY_FILE) as f:
            history = json.load(f)

def save_history():
    with open(HISTORY_FILE, "w") as f:
        json.dump(history[-settings.get("max_history", 200):], f, indent=2)

load_history()

# ─── OUTPUT DIRECTORIES ──────────────────────────────────
os.makedirs(settings["output_dir"], exist_ok=True)
os.makedirs(settings.get("output_dir_video", DEFAULT_SETTINGS["output_dir_video"]), exist_ok=True)
os.makedirs(settings.get("output_dir_audio", DEFAULT_SETTINGS["output_dir_audio"]), exist_ok=True)

if settings.get("clear_hist_on_start"):
    history = []

# ─── THREAD POOL ─────────────────────────────────────────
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
