"""Tests for the Ardhan dashboard backend. Stdlib + FastAPI: `python3 -m unittest discover -s hosts/hermes -p test_dashboard.py`.
The CLI is replaced by a fake script (run with this Python): it logs its argv and prints a canned reply.
"""
import asyncio
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

try:
    import fastapi  # noqa: F401
except ImportError:  # Hermes ships FastAPI; a bare machine may not
    fastapi = None

API = Path(__file__).resolve().parent / "ardhan" / "dashboard" / "plugin_api.py"

FAKE = """import json, os, sys, time
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
time.sleep(float(os.environ.get("FAKE_SLEEP", "0")))
sys.stdout.write(os.environ.get("FAKE_STDOUT", ""))
sys.stderr.write(os.environ.get("FAKE_STDERR", ""))
sys.exit(int(os.environ.get("FAKE_CODE", "0")))
"""


@unittest.skipIf(fastapi is None, "fastapi is not installed: the dashboard API tests were not run")
class DashboardApi(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("ardhan_dashboard_api", API)
        self.api = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.api)
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        fake = Path(self.dir) / "fake_cli.py"
        fake.write_text(FAKE)
        self.log = Path(self.dir) / "log"
        self.api.NODE, self.api.CLI = sys.executable, str(fake)
        for k, v in {"FAKE_LOG": str(self.log), "FAKE_STDOUT": "", "FAKE_STDERR": "", "FAKE_CODE": "0", "FAKE_SLEEP": "0"}.items():
            os.environ[k] = v
            self.addCleanup(os.environ.pop, k, None)

    def get(self):
        return asyncio.run(self.api.board())

    def test_default_cli_is_the_repo_bin(self):
        spec = importlib.util.spec_from_file_location("ardhan_dashboard_api2", API)
        fresh = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(fresh)
        self.assertTrue(Path(fresh.CLI).is_file(), fresh.CLI)
        self.assertEqual(Path(fresh.CLI).name, "ardhan.mjs")
        self.assertEqual(fresh.TIMEOUT, 30)

    def test_one_get_route_board(self):
        routes = [(r.path, sorted(r.methods)) for r in self.api.router.routes]
        self.assertEqual(routes, [("/board", ["GET"])])

    def test_success_returns_the_cli_json(self):
        board = {"at": 1, "needsYou": [], "running": [], "recent": []}
        os.environ["FAKE_STDOUT"] = json.dumps(board)
        self.assertEqual(self.get(), board)
        self.assertEqual(json.loads(self.log.read_text().strip()), ["board", "--json"])

    def test_failing_cli_returns_error(self):
        os.environ.update(FAKE_CODE="2", FAKE_STDERR="boom: no store\n")
        self.assertEqual(self.get(), {"error": "boom: no store"})

    def test_failing_cli_without_text_names_the_exit_code(self):
        os.environ["FAKE_CODE"] = "3"
        self.assertEqual(self.get(), {"error": "ardhan board exited 3"})

    def test_not_json_returns_error(self):
        os.environ["FAKE_STDOUT"] = "not json"
        self.assertIn("error", self.get())
        os.environ["FAKE_STDOUT"] = "[1]"
        self.assertIn("error", self.get())

    def test_timeout_returns_error(self):
        self.api.TIMEOUT = 0.5
        os.environ["FAKE_SLEEP"] = "5"
        self.assertEqual(self.get(), {"error": "ardhan board timed out after 0.5s"})

    def test_missing_node_returns_error(self):
        self.api.NODE = str(Path(self.dir) / "no-such-node")
        self.assertIn("error", self.get())


if __name__ == "__main__":
    unittest.main()
