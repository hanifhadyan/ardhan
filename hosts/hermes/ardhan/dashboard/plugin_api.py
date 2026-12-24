"""Ardhan dashboard tab backend, mounted by Hermes at /api/plugins/ardhan/. Read-only: one route that runs
`node <repo>/bin/ardhan.mjs board --json` and returns its JSON. All logic stays in the CLI, like the CLI plugin.
"""
import asyncio
import json
import subprocess
from pathlib import Path

from fastapi import APIRouter

router = APIRouter()

NODE = "node"
CLI = str(Path(__file__).resolve().parents[4] / "bin" / "ardhan.mjs")  # hosts/hermes/ardhan/dashboard/plugin_api.py -> repo root
TIMEOUT = 30  # seconds


def _board():
    """Run the CLI; returns the board dict, or {"error": ...}. Never raises."""
    try:
        p = subprocess.run([NODE, CLI, "board", "--json"], capture_output=True, text=True, timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        return {"error": f"ardhan board timed out after {TIMEOUT}s"}
    except Exception as e:  # node missing, ...
        return {"error": str(e)}
    if p.returncode != 0:
        return {"error": (p.stderr or p.stdout).strip() or f"ardhan board exited {p.returncode}"}
    try:
        data = json.loads(p.stdout)
    except ValueError:
        return {"error": "ardhan board printed no JSON"}
    return data if isinstance(data, dict) else {"error": "ardhan board printed no JSON object"}


@router.get("/board")
async def board():
    return await asyncio.to_thread(_board)
