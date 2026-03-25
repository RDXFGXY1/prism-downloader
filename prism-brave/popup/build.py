#!/usr/bin/env python3
"""
build.py — Assembles popup/parts/*.html into popup/popup.html

Usage:
    python build.py

To add a new tab:
    1. Create  popup/parts/tab-yourname.html
    2. Add     "tab-yourname.html"  to PARTS below (between tab-intel and tab-config)
    3. Add a   <button data-tab="yourname"> in parts/nav.html
    4. Run     python build.py
    5. Reload  the extension in the browser
"""

import os

BASE   = os.path.dirname(os.path.abspath(__file__))
PARTS  = os.path.join(BASE, "parts")
OUTPUT = os.path.join(BASE, "popup.html")

# ── Assembly order ────────────────────────────────────────
# Each filename maps to popup/parts/<file>
PARTS_ORDER = [
    "head.html",          # DOCTYPE, <head>, canopy HUD, master-warning
    "nav.html",           # Tab navigation bar
    "tab-acquire.html",   # ACQUIRE tab + drawer + overlays close tag
    "overlays.html",      # FORMAT / POST-PROC / NETWORK / FLIGHT CTL overlays
    "tab-ops.html",       # OPS tab — active extractions + completed
    "tab-queue.html",     # QUEUE tab — mission queue + batch import
    "tab-intel.html",     # INTEL tab — download history
    "tab-config.html",    # CONFIG tab — all settings sections
    "foot.html",          # <script src="popup.js">, </body>, </html>
]

def build():
    lines = [
        "<!-- ╔══════════════════════════════════════════════════════════╗ -->\n",
        "<!-- ║  GENERATED FILE — DO NOT EDIT DIRECTLY                  ║ -->\n",
        "<!-- ║  Edit the files in popup/parts/ then run:               ║ -->\n",
        "<!-- ║      python build.py                                     ║ -->\n",
        "<!-- ╚══════════════════════════════════════════════════════════╝ -->\n",
        "\n",
    ]

    for filename in PARTS_ORDER:
        filepath = os.path.join(PARTS, filename)
        if not os.path.exists(filepath):
            print(f"  MISSING  {filename}")
            continue
        lines.append(f"\n<!-- ══ {filename} ══ -->\n")
        with open(filepath, encoding="utf-8") as f:
            lines.append(f.read())
        print(f"  OK       {filename}")

    with open(OUTPUT, "w", encoding="utf-8") as f:
        f.writelines(lines)

    total = sum(1 for l in open(OUTPUT, encoding="utf-8"))
    print(f"\n  Built → popup/popup.html  ({total} lines)")

if __name__ == "__main__":
    build()
