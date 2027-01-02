"""Tests for the Hermes plugin. Stdlib only: `python3 -m unittest discover -s hosts/hermes -p test_plugin.py`.
The CLI is replaced by a fake script (run with this Python): it logs its argv and stdin and prints a canned reply."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ardhan as plugin  # noqa: E402

FAKE = """import json, os, sys, time
r = json.loads(os.environ.get("FAKE_REPLIES", "{}"))
verb = sys.argv[2] if sys.argv[1] == "hook" else sys.argv[1]
r = r.get(verb) or r.get("*") or {}
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(json.dumps({"argv": sys.argv[1:], "stdin": sys.stdin.read()}) + "\\n")
if r.get("child"):  # a grandchild, like the test run the CLI starts
    import subprocess
    c = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    open(r["child"], "w").write(str(c.pid))
time.sleep(r.get("sleep", 0))
sys.stdout.write(r.get("stdout", ""))
sys.stderr.write(r.get("stderr", ""))
sys.exit(r.get("code", 0))
"""


class FakeCtx:
    def __init__(self):
        self.commands, self.hooks = [], []

    def register_command(self, *a, **kw):
        self.commands.append((a, kw))

    def register_hook(self, name, fn, **kw):
        self.hooks.append((name, fn))


class PluginTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="ardhan-plugin-")).resolve()
        (self.tmp / "fake.py").write_text(FAKE)
        self.repo = self.tmp / "repo"
        (self.repo / "sub").mkdir(parents=True)
        self.home = self.tmp / "home"
        (self.home / "runs").mkdir(parents=True)
        self.log = self.tmp / "log.jsonl"
        self.saved_cli = plugin.CLI
        self.saved = (plugin.NODE, plugin.CLI, plugin.HOOK_TIMEOUT, os.environ.get("ARDHAN_HOME"), dict(sys.modules), plugin.STOP_TIMEOUT)
        plugin.NODE, plugin.CLI = sys.executable, str(self.tmp / "fake.py")
        os.environ.update(FAKE_LOG=str(self.log), ARDHAN_HOME=str(self.home), FAKE_REPLIES="{}")
        self.cwd(self.repo / "sub")  # the session's directory, from Hermes' own resolver

    def tearDown(self):
        plugin.NODE, plugin.CLI, plugin.HOOK_TIMEOUT = self.saved[:3]
        plugin.STOP_TIMEOUT = self.saved[5]
        plugin._PREVIEWS.clear()
        os.environ.pop("ARDHAN_HOME", None) if self.saved[3] is None else os.environ.update(ARDHAN_HOME=self.saved[3])
        for k in set(sys.modules) - set(self.saved[4]):
            del sys.modules[k]
        shutil.rmtree(self.tmp, ignore_errors=True)

    def cwd(self, path):
        agent, mod = types.ModuleType("agent"), types.ModuleType("agent.runtime_cwd")
        mod.resolve_agent_cwd = lambda: Path(path)
        agent.runtime_cwd = mod
        sys.modules.update({"agent": agent, "agent.runtime_cwd": mod})

    def replies(self, **r):
        os.environ["FAKE_REPLIES"] = json.dumps(r)

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()] if self.log.exists() else []

    def run_file(self, id, **kw):
        run = {"id": id, "repo": str(self.repo), "createdAt": 1, **kw}
        (self.home / "runs" / f"{id}.json").write_text(json.dumps(run))

    # ---------------------------------------------------------------- AC1: registration, CLI call
    def test_registers_command_and_three_hooks(self):
        ctx = FakeCtx()
        plugin.register(ctx)
        (args, _), = ctx.commands
        self.assertEqual(args[0], "ardhan")
        self.assertIs(args[1], plugin.handle_command)
        self.assertTrue(args[2] and args[3])  # description, args_hint
        self.assertEqual([n for n, _ in ctx.hooks], ["pre_llm_call", "pre_tool_call", "pre_verify"])

    def test_manifest_lists_the_hooks(self):
        text = (Path(plugin.__file__).parent / "plugin.yaml").read_text()
        self.assertIn("name: ardhan", text)
        for h in ("pre_llm_call", "pre_tool_call", "pre_verify"):
            self.assertIn(f"- {h}", text)

    def test_cli_is_found_from_the_plugin_file_and_runs_with_host_hermes(self):
        real = Path(__file__).resolve().parents[2] / "bin" / "ardhan.mjs"
        self.assertEqual(self.saved_cli, str(real))
        self.assertTrue(real.exists())
        plugin.pre_llm_call(session_id="s", user_message="hi")
        self.assertEqual(self.calls()[0]["argv"], ["hook", "prompt", "--host", "hermes"])

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_real_cli_blocks_an_agent_approve_without_a_yes(self):
        plugin.NODE, plugin.CLI = "node", self.saved_cli
        out = plugin.pre_tool_call("terminal", {"command": "ardhan approve A-1 --sha abcdef123456"}, "s")
        self.assertEqual(out["action"], "block")
        self.assertIn("[ardhan] Not approved", out["message"])

    def test_cwd_falls_back_to_the_payload_cwd(self):
        for k in ("agent", "agent.runtime_cwd"):
            sys.modules[k] = None  # not importable
        plugin.pre_llm_call(session_id="s", user_message="hi", cwd="/from/payload")
        self.assertEqual(json.loads(self.calls()[0]["stdin"])["cwd"], "/from/payload")

    def test_a_failing_cli_never_raises(self):
        plugin.CLI = str(self.tmp / "missing.py")  # python exits 2
        self.assertIsNone(plugin.pre_llm_call(session_id="s", user_message="hi"))
        self.assertIsNone(plugin.pre_tool_call("terminal", {"command": "ls"}, "s"))
        self.assertIsNone(plugin.pre_verify("s", 1, [], True))
        plugin.NODE = "/no/such/node"
        self.assertIsNone(plugin.pre_tool_call("read_file", {"path": "x"}, "s"))
        self.assertTrue(plugin.handle_command("status").startswith("ardhan failed"))

    # ---------------------------------------------------------------- AC2: hook translation
    def test_prompt_payload(self):
        parts = [{"type": "text", "text": "yes"}, {"type": "image_url", "image_url": {}}]
        self.assertIsNone(plugin.pre_llm_call(session_id="s1", user_message=parts, platform="cli"))
        (c,) = self.calls()
        self.assertEqual(c["argv"][:2], ["hook", "prompt"])
        self.assertEqual(json.loads(c["stdin"]), {"session_id": "s1", "cwd": str(self.repo / "sub"), "extra": {"user_message": parts}})

    def test_prompt_context_reaches_hermes(self):
        self.replies(prompt={"stdout": json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "load the skill"}})})
        self.assertEqual(plugin.pre_llm_call(session_id="s", user_message="hey ardhan"), {"context": "load the skill"})

    def test_subagent_and_cron_prompts_are_never_recorded_as_the_human(self):
        self.assertIsNone(plugin.pre_llm_call(session_id="child", user_message="yes", parent_session_id="parent"))
        self.assertIsNone(plugin.pre_llm_call(session_id="c", user_message="yes", platform="cron"))
        self.assertEqual(self.calls(), [])

    def test_tool_payload_and_block(self):
        self.replies(tool={"stdout": json.dumps({"decision": "block", "reason": "[ardhan] Not approved: nope"})})
        args = {"command": "ardhan approve A-1 --sha abc"}
        out = plugin.pre_tool_call(tool_name="terminal", args=args, session_id="s2", task_id="t")
        self.assertEqual(out, {"action": "block", "message": "[ardhan] Not approved: nope"})
        self.assertEqual(json.loads(self.calls()[0]["stdin"]), {"tool_name": "terminal", "tool_input": args, "session_id": "s2", "cwd": str(self.repo / "sub")})

    def test_tool_without_block_returns_none(self):
        self.assertIsNone(plugin.pre_tool_call("terminal", {"command": "ls"}, "s"))  # CLI prints nothing
        self.replies(tool={"stdout": json.dumps({"something": "else"})})
        self.assertIsNone(plugin.pre_tool_call("terminal", {"command": "ls"}, "s"))

    def test_verify_payload_and_continue(self):
        self.replies(stop={"stdout": json.dumps({"decision": "block", "reason": "tests fail: fix them"})})
        out = plugin.pre_verify(session_id="s3", attempt=2, changed_paths=["a.py"], coding=True, platform="cli")
        self.assertEqual(out, {"action": "continue", "message": "tests fail: fix them"})
        c = self.calls()[0]
        self.assertEqual(c["argv"][:2], ["hook", "stop"])
        self.assertEqual(json.loads(c["stdin"]), {"session_id": "s3", "cwd": str(self.repo / "sub"), "extra": {"attempt": 2, "changed_paths": ["a.py"], "coding": True}})

    def test_verify_does_nothing_when_not_coding(self):
        self.replies(stop={"stdout": json.dumps({"decision": "block", "reason": "x"})})
        self.assertIsNone(plugin.pre_verify("s", 1, ["a.py"], False))
        self.assertEqual(self.calls(), [])

    # ---------------------------------------------------------------- AC3: fail closed
    def test_fail_closed_on_approve_and_ship_only(self):
        self.replies(tool={"code": 2, "stderr": "ardhan: hook failed (boom)"})
        for cmd, word in [
            ("ardhan approve A-1 --sha abcdef123456", "approve"),
            ("cd x && node /r/bin/ardhan.mjs ship A-1 --head abc", "ship"),
            ("echo hi; ardhan --host hermes approve", "approve"),
            ("ardhan \\\n  ship A-1 --head abc", "ship"),  # line continuation
            ("node /r/bin/ardhan.mjs \\\r\n  --host hermes \\\n  approve A-1", "approve"),
        ]:
            out = plugin.pre_tool_call("terminal", {"command": cmd}, "s")
            self.assertEqual(out["action"], "block", cmd)
            self.assertIn(f"ardhan {word}", out["message"])
        for cmd in ("ls -la", "ardhan ship-preview A-1", "ardhan status"):
            self.assertIsNone(plugin.pre_tool_call("terminal", {"command": cmd}, "s"), cmd)
        self.assertIsNone(plugin.pre_tool_call("write_file", {"command": "ardhan approve"}, "s"))

    def test_fail_closed_on_the_deciding_board(self):
        self.replies(tool={"code": 2, "stderr": "ardhan: hook failed (boom)"})
        for cmd in ("ardhan ui --until-stdin-ends", "(echo s; sleep 600) | node /r/bin/ardhan.mjs ui --port 7399 --until-stdin-ends &",
                    'bash -c "ardhan ui --until-stdin-ends=1"'):
            out = plugin.pre_tool_call("terminal", {"command": cmd}, "s")
            self.assertEqual(out["action"], "block", cmd)
            self.assertIn("Only the Orca plugin starts that board.", out["message"])
        for cmd in ("ardhan ui", "ardhan ui --port 7399", "grep -n until-stdin-ends bin/ardhan.mjs"):
            self.assertIsNone(plugin.pre_tool_call("terminal", {"command": cmd}, "s"), cmd)

    def test_fail_closed_on_audit(self):
        self.replies(tool={"code": 2, "stderr": "ardhan: hook failed (boom)"})
        for cmd, word in [("timeout 60 ardhan audit", "audit"), ('bash -c "ardhan audit"', "audit"),
                          ("ardhan --host hermes resume A-audit-shop", "resume"),
                          ("echo A-audit-shop | xargs ardhan resume", "resume"), ("xargs ardhan resume < ids", "resume")]:
            out = plugin.pre_tool_call("terminal", {"command": cmd}, "s")
            self.assertEqual(out["action"], "block", cmd)
            self.assertIn(f"/ardhan {word}", out["message"])
        for cmd in ("ardhan resume A-1", "ardhan status A-audit-shop", "npm audit"):
            self.assertIsNone(plugin.pre_tool_call("terminal", {"command": cmd}, "s"), cmd)

    def test_fail_closed_on_timeout(self):
        plugin.HOOK_TIMEOUT = 1
        self.replies(tool={"sleep": 5})
        t = time.time()
        out = plugin.pre_tool_call("terminal", {"command": "ardhan ship A-1"}, "s")
        self.assertLess(time.time() - t, 4)
        self.assertEqual(out["action"], "block")
        self.assertIn("timed out", out["message"])
        self.assertIsNone(plugin.pre_tool_call("terminal", {"command": "ls"}, "s"))

    def test_stop_hook_gets_the_long_timeout_and_the_others_30s(self):
        seen = []
        saved = plugin._run
        plugin._run = lambda args, stdin=None, timeout=None, cwd=None: seen.append((args[1], timeout)) or (0, "", "")
        try:
            plugin.pre_llm_call(session_id="s", user_message="hi")
            plugin.pre_tool_call("terminal", {"command": "ls"}, "s")
            plugin.pre_verify("s", 1, [], True)
        finally:
            plugin._run = saved
        self.assertEqual(seen, [("prompt", 30), ("tool", 30), ("stop", 600)])

    def test_a_timeout_kills_the_whole_process_group(self):
        pidfile = self.tmp / "child.pid"
        plugin.STOP_TIMEOUT = 1
        self.replies(stop={"sleep": 20, "child": str(pidfile)})
        self.assertIsNone(plugin.pre_verify("s", 1, [], True))
        pid = int(pidfile.read_text())
        for _ in range(40):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)
        os.kill(pid, 9)
        self.fail("the CLI's child process survived the timeout")

    # ---------------------------------------------------------------- AC3: /ardhan verbs
    def test_status_list_models_lessons_pass_through(self):
        self.replies(**{"*": {"stdout": "OUT\n"}})
        for raw, argv in [
            ("", ["status"]),
            ("status", ["status"]),
            ("status A-1-ab", ["status", "A-1-ab"]),
            ("list", ["list"]),
            ("models", ["models"]),
            ("lessons", ["lessons", "--repo", str(self.repo / "sub")]),
            ("stop A-1", ["stop", "A-1"]),
            ("resume A-1", ["resume", "A-1"]),
        ]:
            self.log.unlink(missing_ok=True)
            self.assertEqual(plugin.handle_command(raw), "OUT", raw)
            self.assertEqual(self.calls()[0]["argv"], argv + ["--host", "hermes"], raw)

    def test_run_argument_must_be_a_run_id(self):
        self.assertIn("not a run id", plugin.handle_command("stop --json"))
        self.assertEqual(self.calls(), [])

    def test_plan_runs_the_cli_for_the_session_repo_and_ends_with_next(self):
        self.replies(plan={"stdout": "Next: say yes to start, or tell me what to change.\n\nRun A-1 — spec ready (sha abcdef123456).\n\n# Spec\n"})
        out = plugin.handle_command("plan add a --dry-run flag")
        self.assertEqual(self.calls()[0]["argv"], ["plan", "--repo", str(self.repo / "sub"), "add a --dry-run flag", "--host", "hermes"])
        self.assertTrue(out.endswith("Next: /ardhan go to approve and start, or tell me what to change."))
        self.assertNotIn("say yes", out)
        self.assertIn("Run A-1", out)
        self.assertEqual(plugin.handle_command("plan"), "Usage: /ardhan run <goal or ticket ref>")  # the hidden alias names run

    def test_plan_continue_passes_the_run_as_separate_argv_and_ends_with_next(self):
        self.replies(plan={"stdout": "Next: say yes to start, or tell me what to change.\n\nRun A-2 — spec ready (sha abcdef123456).\n\n# Spec\n"})
        out = plugin.handle_command("plan --continue A-20261120-1a2b fix the review comments\nand the design")
        self.assertEqual(self.calls()[0]["argv"], ["plan", "--repo", str(self.repo / "sub"), "--continue", "A-20261120-1a2b", "fix the review comments\nand the design", "--host", "hermes"])
        self.assertTrue(out.endswith("Next: /ardhan go to approve and start, or tell me what to change."))
        self.assertIn("Run A-2", out)
        for bad in ("plan --continue", "plan --continue A-1", "plan --continue  ", "plan --continue --repo /x do it", "plan --continue not-a-run do it"):
            self.assertTrue(plugin.handle_command(bad).startswith("Usage: /ardhan run --continue RUN <goal>"), bad)
        self.assertEqual(len(self.calls()), 1)  # a bad form never reaches the CLI

    def test_run_runs_the_cli_for_the_session_repo_and_shows_what_it_printed(self):
        self.replies(run={"stdout": "Run A-1 — no open question: started without a yes. Stop it with /ardhan stop A-1.\n\nSpec (sha abcdef123456):\n"})
        out = plugin.handle_command("run add a --dry-run flag")
        self.assertEqual(self.calls()[0]["argv"], ["run", "--repo", str(self.repo / "sub"), "add a --dry-run flag", "--host", "hermes"])
        self.assertTrue(out.startswith("Run A-1 — no open question: started without a yes."))
        self.assertNotIn("/ardhan go", out)  # nothing waits for a yes
        self.assertEqual(plugin.handle_command("run"), "Usage: /ardhan run <goal or ticket ref>")
        self.assertEqual(len(self.calls()), 1)  # the usage line ran nothing

    def test_run_with_open_questions_shows_them_and_the_run_id_to_answer(self):
        self.replies(run={"stdout": "1. Which orders get the discount?\n2. Is the 10% on the net or the gross?\n",
                          "stderr": "Run A-9 waits for the answers: ardhan run --answer A-9 \"<the user's words>\"\n"})
        out = plugin.handle_command("run add the discount rule the client agreed on")
        self.assertIn("1. Which orders get the discount?", out)
        self.assertIn("2. Is the 10% on the net or the gross?", out)
        self.assertIn("Run A-9 waits for the answers", out)  # the agent needs the id for --answer
        self.assertNotIn("/ardhan go", out)

    def test_run_continue_passes_the_run_as_separate_argv(self):
        self.replies(run={"stdout": "Run A-2 — no open question: started without a yes.\n"})
        plugin.handle_command("run --continue A-20261120-1a2b fix the review comments\nand the design")
        self.assertEqual(self.calls()[0]["argv"], ["run", "--repo", str(self.repo / "sub"), "--continue", "A-20261120-1a2b", "fix the review comments\nand the design", "--host", "hermes"])
        for bad in ("run --continue", "run --continue A-1", "run --continue  ", "run --continue --repo /x do it", "run --continue not-a-run do it"):
            self.assertTrue(plugin.handle_command(bad).startswith("Usage: /ardhan run --continue RUN <goal>"), bad)
        self.assertEqual(len(self.calls()), 1)  # a bad form never reaches the CLI

    def test_run_answer_passes_the_words_exactly_as_one_argv_word(self):
        self.replies(run={"stdout": "Run A-9 — no open question: started without a yes.\n"})
        out = plugin.handle_command("run --answer A-9 10% off orders over 100,\nnet of tax")
        self.assertEqual(self.calls()[0]["argv"], ["run", "--answer", "A-9", "--host", "hermes", "--", "10% off orders over 100,\nnet of tax"])
        self.assertIn("started without a yes", out)
        # a flag-like answer, and trailing space, reach the CLI as typed: after `--` the CLI reads every word as text
        self.log.unlink()
        plugin.handle_command("run --answer A-9 --rate=10% is the default \n")
        self.assertEqual(self.calls()[0]["argv"], ["run", "--answer", "A-9", "--host", "hermes", "--", "--rate=10% is the default \n"])
        self.log.unlink()
        for bad in ("run --answer", "run --answer A-9", "run --answer A-9   ", "run --answer not-a-run yes", "run --answer --repo /x yes"):
            self.assertTrue(plugin.handle_command(bad).startswith("Usage: /ardhan run --answer RUN <your words>"), bad)
        self.assertEqual(self.calls(), [])  # a bad form never reaches the CLI

    def test_run_answer_argv_parses_in_the_real_cli_with_host_and_exact_words(self):
        self.replies(run={"stdout": "ok\n"})
        words = "use --host x and --rate=10% too"
        plugin.handle_command("run --answer A-9 " + words)
        argv = self.calls()[0]["argv"]
        cli = Path(__file__).resolve().parents[2] / "bin" / "ardhan.mjs"
        js = "import(process.argv[1]).then(m=>console.log(JSON.stringify(m.parseArgs(JSON.parse(process.argv[2])))))"
        out = subprocess.run(["node", "-e", js, cli.as_uri(), json.dumps(argv)], capture_output=True, text=True, check=True).stdout
        parsed = json.loads(out)
        self.assertEqual(parsed["flags"]["host"], "hermes")
        self.assertEqual(parsed["flags"]["answer"], "A-9")
        self.assertEqual(parsed["_"], ["run", words])

    def test_run_failure_is_shown_as_a_failure(self):
        self.replies(run={"stdout": "Trello: HTTP 401. log in to Trello in the Orca browser", "code": 1})
        self.assertEqual(plugin.handle_command("run https://trello.com/c/AbC12345"), "ardhan failed: Trello: HTTP 401. log in to Trello in the Orca browser")
        self.replies(run={"stderr": "run A-9 is already approved: there is nothing to answer", "code": 1})
        self.assertEqual(plugin.handle_command("run --answer A-9 yes"), "ardhan failed: run A-9 is already approved: there is nothing to answer")

    def test_ticket_is_a_hidden_alias_of_run(self):
        self.replies(ticket={"stdout": "Run A-1 — no open question: started without a yes.\n"})
        out = plugin.handle_command("ticket #12")
        # forced ticket parsing: `ticket` stays `ticket` for the CLI, so a word that is no ticket is an error, never a goal
        self.assertEqual(self.calls()[0]["argv"], ["ticket", "--repo", str(self.repo / "sub"), "#12", "--host", "hermes"])
        self.assertTrue(out.startswith("Run A-1"))
        self.assertEqual(plugin.handle_command("ticket"), "Usage: /ardhan run <goal or ticket ref>")
        self.assertEqual(len(self.calls()), 1)

    def test_help_and_the_command_hint_list_run_not_plan_ticket_or_go(self):
        ctx = FakeCtx()
        plugin.register(ctx)
        hint = ctx.commands[0][0][3]
        for text in (plugin.HELP, hint):
            self.assertIn("run --answer RUN", text)
            self.assertIn("run [--continue RUN] <goal or ticket ref>" if text is hint else "/ardhan run <goal or ticket ref>", text)
            self.assertNotRegex(text, r"/ardhan (plan|ticket|go)\b")
        self.assertNotRegex(hint, r"(^|[\[|])(plan|ticket|go)([\]| ]|$)")

    def test_audit_runs_the_cli_and_is_listed_last_as_on_demand(self):
        self.replies(audit={"stdout": "Cost: x\nAudit A-audit-repo started in the background (pid 1)."})
        out = plugin.handle_command('audit docs/prd.md "my notes.md" --x')
        self.assertEqual(self.calls()[0]["argv"], ["audit", "--repo", str(self.repo / "sub"), "--session", "hermes:cli", "--host", "hermes", "--", "docs/prd.md", "my notes.md", "--x"])
        self.assertIn("ardhan follow A-audit-repo --host hermes", out)
        ctx = FakeCtx()
        plugin.register(ctx)
        self.assertRegex(plugin.HELP.splitlines()[-1], r"^/ardhan audit \[DOC\.\.\.\]\s+on demand:")
        self.assertTrue(ctx.commands[0][0][3].endswith("audit [DOC...] (on demand)]"))

    def test_go_approves_the_newest_run_in_approve_with_its_own_sha_then_starts(self):
        sha = "ab" * 32
        self.run_file("A-old", stage="approve", createdAt=1, shownAt=1, spec={"sha256": "cd" * 32})
        self.run_file("A-new", stage="approve", createdAt=5, shownAt=5, spec={"sha256": sha})
        self.run_file("A-ready", stage="ready", createdAt=9, spec={"sha256": "ef" * 32})
        other = self.tmp / "other"
        other.mkdir()
        self.run_file("A-else", stage="approve", createdAt=99, repo=str(other), spec={"sha256": "01" * 32})
        self.replies(start={"stdout": "Run A-new started in the background (pid 1)."})
        out = plugin.handle_command("go")
        self.assertEqual([c["argv"] for c in self.calls()], [
            ["approve", "A-new", "--sha", sha, "--quote", "/ardhan go", "--host", "hermes"],
            ["start", "A-new", "--host", "hermes"],
        ])
        self.assertIn("started in the background", out)

    def test_go_stops_when_approve_fails_or_nothing_waits(self):
        self.assertIn("No run waiting for approval", plugin.handle_command("go"))
        self.assertEqual(self.calls(), [])
        self.run_file("A-1", stage="approve", shownAt=1, spec={"sha256": "ab" * 32})
        self.replies(approve={"code": 2, "stderr": "ardhan: --sha must be the first 12+ characters"})
        out = plugin.handle_command("go")
        self.assertTrue(out.startswith("ardhan failed: ardhan: --sha"))
        self.assertEqual([c["argv"][0] for c in self.calls()], ["approve"])  # no start

    def test_go_refuses_a_spec_the_user_was_not_shown_and_runs_with_open_questions(self):
        # `run` printed only the questions: the spec has no shownAt, so the retained /ardhan go has no sha the human read
        self.run_file("A-q", stage="approve", createdAt=5, questionsShownAt=5, questions=["Which orders?"], spec={"sha256": "ab" * 32})
        out = plugin.handle_command("go")
        self.assertIn("waits for your answers", out)
        self.assertIn("/ardhan run --answer A-q", out)
        self.run_file("A-q", stage="approve", createdAt=5, spec={"sha256": "ab" * 32})
        self.assertIn("was not shown to you yet", plugin.handle_command("go"))
        self.assertEqual(self.calls(), [])  # nothing reached the CLI

    def test_ship_shows_the_preview_and_ship_yes_uses_its_head(self):
        head = "9" * 40
        self.run_file("A-1", stage="ship", createdAt=1, shipPreview={"head": head, "id": "1" * 64, "reviewer": "rev"})  # what ship-preview stores
        self.replies(**{"ship-preview": {"stdout": "Next: say yes to mark the MR ready.\n\nBranch: x → origin\n"}})
        out = plugin.handle_command("ship", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"], ["ship-preview", "A-1", "--host", "hermes"])
        self.assertTrue(out.endswith("Next: /ardhan ship yes to mark the MR ready, or tell me what to change."))
        # a newer run and a newer stored head appear: ship yes still ships the pair that was shown
        self.log.unlink()
        self.run_file("A-1", stage="ship", createdAt=1, shipPreview={"head": "8" * 40, "id": "8" * 64, "reviewer": "rev"})
        self.run_file("A-2", stage="ship", createdAt=7, shipPreview={"head": "7" * 40, "id": "7" * 64, "reviewer": "rev"})
        self.replies(ship={"stdout": "Shipped: https://example.test/pr/1"})
        self.assertEqual(plugin.handle_command("ship yes", session_id="s1"), "Shipped: https://example.test/pr/1")
        self.assertEqual(self.calls()[0]["argv"], ["ship", "A-1", "--head", head, "--preview", "1" * 64, "--quote", "/ardhan ship yes", "--host", "hermes"])
        self.assertIn("No push preview shown", plugin.handle_command("ship yes", session_id="s1"))  # one preview, one ship

    def test_ship_yes_in_interleaved_sessions_ships_each_sessions_own_preview(self):
        other = self.tmp / "other"
        other.mkdir()
        self.run_file("A-old", stage="ship", createdAt=1, shipPreview={"head": "a" * 40, "id": "a" * 64, "reviewer": "rev"})
        self.run_file("A-new", stage="ship", createdAt=9, repo=str(other), shipPreview={"head": "b" * 40, "id": "b" * 64, "reviewer": "rev"})
        self.replies(**{"ship-preview": {"stdout": "preview"}, "ship": {"stdout": "Shipped"}})
        plugin.handle_command("ship", session_id="s1")  # s1 works in self.repo
        self.cwd(other)
        plugin.handle_command("ship", session_id="s2")  # s2 in the other repo, later
        self.assertIn("No push preview shown", plugin.handle_command("ship yes", session_id="s3"))
        self.log.unlink()
        self.cwd(self.repo / "sub")
        plugin.handle_command("ship yes", session_id="s1")
        self.cwd(other)
        plugin.handle_command("ship yes", session_id="s2")
        self.assertEqual([c["argv"][:6] for c in self.calls()], [["ship", "A-old", "--head", "a" * 40, "--preview", "a" * 64], ["ship", "A-new", "--head", "b" * 40, "--preview", "b" * 64]])

    def test_a_preview_with_no_reviewer_offers_no_yes_and_an_explicit_reviewer_flag_shows_it_again(self):
        self.run_file("A-1", stage="ship", createdAt=1, shipPreview={"head": "a" * 40, "id": "a" * 64})
        self.replies(**{"ship-preview": {"stdout": "Next: x\n\nReviewer: none found, ship needs --reviewer <login>\n"}})
        out = plugin.handle_command("ship", session_id="s1")
        self.assertIn("no reviewer was found", out)
        self.assertIn("/ardhan ship --reviewer <login>", out)
        self.assertIn("/ardhan ship --no-reviewer", out)  # a solo repo has no one to ask
        self.assertNotIn("/ardhan ship <login>", out)
        self.assertNotIn("/ardhan ship yes to mark", out)
        self.assertIn("No push preview shown", plugin.handle_command("ship yes", session_id="s1"))  # nothing to confirm
        self.log.unlink()
        self.run_file("A-1", stage="ship", createdAt=1, shipPreview={"head": "a" * 40, "id": "c" * 64, "reviewer": "carol"})
        self.replies(**{"ship-preview": {"stdout": "preview"}, "ship": {"stdout": "MR ready"}})
        plugin.handle_command("ship --reviewer carol", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"], ["ship-preview", "A-1", "--reviewer", "carol", "--host", "hermes"])
        plugin.handle_command("ship yes", session_id="s1")
        self.assertEqual(self.calls()[1]["argv"][:6], ["ship", "A-1", "--head", "a" * 40, "--preview", "c" * 64])
        self.log.unlink()
        plugin.handle_command("ship reviewer=carol", session_id="s1")  # the same, written as key=value
        self.assertEqual(self.calls()[0]["argv"], ["ship-preview", "A-1", "--reviewer", "carol", "--host", "hermes"])

    def test_ship_no_reviewer_passes_the_flag_and_a_preview_with_no_reviewer_by_choice_can_be_confirmed(self):
        self.run_file("A-1", stage="ship", createdAt=1, shipPreview={"head": "a" * 40, "id": "d" * 64, "noReviewer": True})
        self.replies(**{"ship-preview": {"stdout": "Reviewer: none (--no-reviewer)"}, "ship": {"stdout": "MR ready"}})
        out = plugin.handle_command("ship --no-reviewer", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"], ["ship-preview", "A-1", "--no-reviewer", "--host", "hermes"])
        self.assertNotIn("no reviewer was found", out)
        self.assertIn("/ardhan ship yes", out)
        plugin.handle_command("ship yes", session_id="s1")
        self.assertEqual(self.calls()[1]["argv"][:6], ["ship", "A-1", "--head", "a" * 40, "--preview", "d" * 64])
        self.assertNotIn("--no-reviewer", self.calls()[1]["argv"])  # the preview id carries the choice

    def test_any_other_word_after_ship_is_a_usage_hint_and_no_cli_call(self):
        self.run_file("A-1", stage="ship", createdAt=1, shipPreview={"head": "a" * 40, "id": "c" * 64, "reviewer": "carol"})
        self.replies(**{"ship-preview": {"stdout": "preview"}, "ship": {"stdout": "MR ready"}})
        usage = "Usage: /ardhan ship [--reviewer <login> | --no-reviewer] | /ardhan ship yes"
        for bad in ("alice", "yes alice", "alice yes", "carol", "--x", "a b", "--reviewer", "--reviewer a b", "--reviewer --x", "--reviewer -x", "--reviewer a;b",
                    "--reviewer=carol", "reviewer=", "reviewer=a;b", "reviewer=--x", "reviewer=carol extra", "--reviewer carol yes", "reviewer carol",
                    "--no-reviewer carol", "--no-reviewer yes", "--no-reviewer --no-reviewer", "no-reviewer", "--no-reviewer=1",
                    "--reviewer carol --no-reviewer", "--no-reviewer --reviewer carol", "reviewer=carol --no-reviewer"):
            self.assertEqual(plugin.handle_command(f"ship {bad}", session_id="s1"), usage, bad)
        self.assertEqual(self.calls(), [])  # no CLI call at all

    def test_a_failed_preview_leaves_nothing_to_ship_yes(self):
        self.run_file("A-1", stage="ship", shipPreview={"head": "a" * 40})
        self.replies(**{"ship-preview": {"code": 2, "stderr": "boom"}})
        self.assertTrue(plugin.handle_command("ship", session_id="s1").startswith("ardhan failed"))
        self.assertIn("No push preview shown", plugin.handle_command("ship yes", session_id="s1"))

    def test_ship_yes_needs_a_shown_preview(self):
        self.run_file("A-1", stage="ready")
        self.assertIn("Run /ardhan ship first", plugin.handle_command("ship yes"))
        self.assertEqual(self.calls(), [])

    # ---------------------------------------------------------------- AC11: /ardhan review
    def review_run(self, id, shown=True, **kw):
        """A finished review with its saved draft, as the CLI leaves them."""
        (self.home / "reviews").mkdir(exist_ok=True)
        (self.home / "reviews" / f"{id}.md").write_text("DRAFT of " + id)
        import hashlib
        extra = {"reviewShownAt": 5, "reviewShownSha256": hashlib.sha256(("DRAFT of " + id).encode()).hexdigest()} if shown else {}
        self.run_file(id, **{"kind": "review", "stage": "ready", "sessionId": "s1", **extra, **kw})

    def test_review_starts_for_the_session_folder_and_tells_the_agent_to_follow(self):
        self.replies(review={"stdout": "Review A-9 started in the background (pid 1). Follow it: ardhan follow A-9, log /l\n"})
        out = plugin.handle_command("review !20", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"], ["review", "!20", "--session", "s1", "--host", "hermes"])
        self.assertIn("Review A-9 started in the background", out)
        self.assertIn("attach `ardhan follow A-9 --host hermes`", out)
        self.assertIn("without summarising it", out)
        self.log.unlink()
        plugin.handle_command("review https://gitlab.example.com/g/p/-/merge_requests/20", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"][:2], ["review", "https://gitlab.example.com/g/p/-/merge_requests/20"])

    def test_review_refuses_a_ref_that_is_not_one_mr_ref_and_shows_a_failure_as_is(self):
        for raw in ("review --foreground", "review !20 --with x!3", "review hello"):
            self.assertTrue(plugin.handle_command(raw).startswith("Usage: /ardhan review"), raw)
        self.assertEqual(self.calls(), [])
        self.replies(review={"stdout": "MR !20 is merged: only an open MR is reviewed", "code": 1})
        self.assertEqual(plugin.handle_command("review 20", session_id="s1"), "ardhan failed: MR !20 is merged: only an open MR is reviewed")

    def test_review_without_an_argument_shows_the_newest_finished_review_of_this_session(self):
        self.review_run("A-old", createdAt=1)
        self.review_run("A-new", createdAt=5)
        self.review_run("A-other", createdAt=9, sessionId="s2")
        self.run_file("A-impl", stage="ready", createdAt=20, sessionId="s1")  # not a review
        self.replies(**{"review-preview": {"stdout": "Next: read the draft, then say yes to post it.\n\nDRAFT of A-new\n"}})
        out = plugin.handle_command("review", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"], ["review-preview", "A-new", "--host", "hermes"])
        self.assertTrue(out.endswith("Next: /ardhan review yes to post this review, or tell me what to change."))
        self.assertIn("DRAFT of A-new", out)
        self.assertNotIn("read the draft, then say yes", out)
        self.log.unlink()
        self.assertIn("No finished review in this session", plugin.handle_command("review", session_id="s3"))
        self.assertEqual(self.calls(), [])

    def test_review_yes_posts_the_shown_draft_with_its_sha(self):
        import hashlib
        self.review_run("A-1")
        self.replies(**{"review-post": {"stdout": "Review posted on https://x/mr/20: 1 thread(s), 1 inline."}})
        out = plugin.handle_command("review yes", session_id="s1")
        sha = hashlib.sha256(b"DRAFT of A-1").hexdigest()
        self.assertEqual(self.calls()[0]["argv"], ["review-post", "A-1", "--sha", sha, "--quote", "/ardhan review yes", "--host", "hermes"])
        self.assertTrue(out.startswith("Review posted on"))

    def test_review_yes_posts_the_draft_this_session_read_last_not_the_newest_created(self):
        import hashlib
        sha = lambda id: hashlib.sha256(("DRAFT of " + id).encode()).hexdigest()
        self.review_run("A-old", createdAt=1, reviewShownAt=30)  # read last (for example printed by follow)
        self.review_run("A-new", createdAt=9, reviewShownAt=20)  # created later, read earlier
        self.review_run("A-other", createdAt=11, sessionId="s2", reviewShownAt=99)  # another session's
        self.replies(**{"review-post": {"stdout": "Review posted"}})
        plugin.handle_command("review yes", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"][:4], ["review-post", "A-old", "--sha", sha("A-old")])

    def test_review_yes_uses_the_sha_that_was_shown_even_when_the_draft_file_changed_since(self):
        self.review_run("A-1", reviewShownSha256="a" * 64)
        self.replies(**{"review-post": {"code": 1, "stderr": "--sha must be the first 12+ characters of the draft the user saw"}})
        out = plugin.handle_command("review yes", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"][:4], ["review-post", "A-1", "--sha", "a" * 64])  # the shown sha, not a hash of the file now
        self.assertTrue(out.startswith("ardhan failed:"))

    def test_resolve_without_a_ref_runs_for_the_session_folder_and_follows_each_run(self):
        self.replies(resolve={"stdout": "Your open MRs in /r:\n  !7 a — conflicts in app.js\nResolve A-7 (!7) started in the background (pid 1). Follow it: ardhan follow A-7, log /l\nResolve A-9 (!9) started in the background (pid 2). Follow it: ardhan follow A-9, log /l\n"})
        out = plugin.handle_command("resolve", session_id="s1")
        argv = self.calls()[0]["argv"]
        self.assertEqual(argv[0], "resolve")
        self.assertEqual(argv[1], "--repo")
        self.assertEqual(argv[3:], ["--session", "s1", "--host", "hermes"])
        self.assertIn("`ardhan follow A-7 --host hermes`, `ardhan follow A-9 --host hermes`", out)
        self.log.unlink()
        plugin.handle_command("resolve !20", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"][:4], ["resolve", "!20", "--session", "s1"])
        self.log.unlink()
        self.replies(resolve={"stdout": "You have no open MRs in /r.\n"})
        self.assertEqual(plugin.handle_command("resolve", session_id="s1"), "You have no open MRs in /r.")
        for raw in ("resolve --foreground", "resolve !1 !2", "resolve hello"):
            self.assertTrue(plugin.handle_command(raw).startswith("Usage: /ardhan resolve"), raw)

    def test_resolve_yes_pushes_only_this_sessions_shown_waiting_merges_at_their_heads(self):
        self.run_file("A-shown", kind="resolve", stage="ready", sessionId="s1", resolveShownAt=5, ready={"head": "a" * 40})
        self.run_file("A-unshown", kind="resolve", stage="ready", sessionId="s1", ready={"head": "b" * 40})
        self.run_file("A-other", kind="resolve", stage="ready", sessionId="s2", resolveShownAt=5, ready={"head": "c" * 40})
        self.replies(**{"resolve-push": {"stdout": "Pushed the merge to feat: https://x/mr/7"}})
        out = plugin.handle_command("resolve yes", session_id="s1")
        self.assertEqual([c["argv"] for c in self.calls()], [["resolve-push", "A-shown", "--head", "a" * 40, "--quote", "/ardhan resolve yes", "--host", "hermes"]])
        self.assertEqual(out, "Pushed the merge to feat: https://x/mr/7")
        self.log.unlink()
        self.assertIn("No waiting merge shown", plugin.handle_command("resolve yes", session_id="s3"))
        self.replies(**{"resolve-preview": {"stdout": "Next: read this, then say yes.\n\nMERGE of A\n"}})
        out = plugin.handle_command("resolve show", session_id="s2")
        self.assertEqual(self.calls()[0]["argv"][:2], ["resolve-preview", "A-other"])
        self.assertTrue(out.endswith("Next: /ardhan resolve yes to push this merge, or tell me what to change."))

    def test_a_ready_review_is_never_the_run_to_ship_or_to_approve(self):
        self.run_file("A-build", stage="ready", createdAt=1)
        self.review_run("A-review", createdAt=9)  # newer, also ready, and it stays ready until it is posted
        self.replies(**{"ship-preview": {"stdout": "preview"}})
        plugin.handle_command("ship", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"][:2], ["ship-preview", "A-build"])
        self.log.unlink()
        self.run_file("A-spec", stage="approve", createdAt=3, shownAt=3, spec={"sha256": "c" * 64})
        self.run_file("A-rev2", kind="review", stage="approve", createdAt=12, spec={"sha256": "d" * 64})
        plugin.handle_command("go", session_id="s1")
        self.assertEqual(self.calls()[0]["argv"][:2], ["approve", "A-spec"])

    def test_review_yes_with_no_shown_draft_refuses_and_runs_nothing(self):
        self.assertIn("No review draft shown", plugin.handle_command("review yes", session_id="s1"))  # no review at all
        self.review_run("A-1", shown=False)  # finished, but nobody showed it
        self.assertIn("No review draft shown", plugin.handle_command("review yes", session_id="s1"))
        self.review_run("A-2", sessionId="s2")  # shown, but to another session
        self.assertIn("No review draft shown", plugin.handle_command("review yes", session_id="s3"))
        self.assertEqual(self.calls(), [])

    def test_a_failed_approval_check_also_blocks_an_agents_post_of_a_review(self):
        self.replies(tool={"code": 2, "stderr": "ardhan: hook failed (boom)"})
        out = plugin.pre_tool_call("terminal", {"command": "ardhan review-post A-1 --sha abcdef123456"}, "s")
        self.assertEqual(out["action"], "block")
        self.assertIn("ardhan review-post is refused", out["message"])
        self.assertIn("/ardhan review yes", out["message"])
        self.assertIsNone(plugin.pre_tool_call("terminal", {"command": "ardhan review-preview A-1"}, "s"))
        self.assertIsNone(plugin.pre_tool_call("terminal", {"command": "ardhan review !20"}, "s"))

    def test_help_and_unknown_verb_run_nothing(self):
        self.assertNotIn("/ardhan go", plugin.handle_command("help"))
        self.assertIn("/ardhan run <goal or ticket ref>", plugin.handle_command("help"))
        self.assertIn("/ardhan review yes", plugin.handle_command("help"))
        self.assertIn("Unknown verb 'frobnicate'", plugin.handle_command("frobnicate"))
        self.assertEqual(self.calls(), [])


class Btn:
    def __init__(self, text, callback_data):
        self.text, self.callback_data = text, callback_data


class Markup:
    def __init__(self, rows):
        self.rows = rows


class FakeBot:
    def __init__(self, fail=0, refuse_html=False):
        self.sent, self.fail, self.refuse_html, self.modes = [], fail, refuse_html, []

    async def send_message(self, chat_id, text, reply_markup=None, parse_mode=None, **kw):
        if self.fail:
            self.fail -= 1
            raise RuntimeError("network down")
        if parse_mode and self.refuse_html:
            raise RuntimeError("can't parse entities")
        self.modes.append(parse_mode)
        self.sent.append((chat_id, text, [(b.text, b.callback_data) for row in reply_markup.rows for b in row] if reply_markup else []))


class FakeQuery:
    def __init__(self, data, chat_id="42", user_id="42"):
        self.data, self.answers = data, []
        self.message = types.SimpleNamespace(chat_id=chat_id)
        self.from_user = types.SimpleNamespace(id=user_id)

    async def answer(self, text=None, show_alert=False):
        self.answers.append(text)


class TelegramTest(unittest.TestCase):
    """The gateway side: outbox messages go out with their buttons; taps run the CLI; only the home user may tap."""
    cwd, replies, calls, run_file = PluginTest.cwd, PluginTest.replies, PluginTest.calls, PluginTest.run_file

    def setUp(self):
        PluginTest.setUp(self)
        import importlib
        self.tg = importlib.import_module("ardhan.telegram")
        ptb = types.ModuleType("telegram")
        ptb.InlineKeyboardButton, ptb.InlineKeyboardMarkup = Btn, Markup
        sys.modules["telegram"] = ptb
        self.saved_home = self.tg._home
        self.tg._home = lambda: ("42", None, "42")
        self.box = self.home / "outbox"
        self.box.mkdir()

    def tearDown(self):
        self.tg._home = self.saved_home
        self.tg._busy.clear()
        PluginTest.tearDown(self)

    def run_async(self, coro):
        import asyncio
        return asyncio.run(coro)

    def test_outbox_messages_go_out_oldest_first_with_their_buttons_and_are_removed(self):
        (self.box / "2-b.json").write_text(json.dumps({"run": "A-1", "text": "second", "actions": [{"label": "▶ Resume", "verb": "resume"}]}))
        (self.box / "1-a.json").write_text(json.dumps({"run": "A-1", "text": "first", "actions": [
            {"label": "🚀 Ship preview", "verb": "ship-preview"}, {"label": "evil", "verb": "ship"}]}))
        (self.box / ".3-c.json").write_text("{half")  # still being written: never read
        bot = FakeBot()
        self.run_async(self.tg.deliver_once(bot, ("42", None, "42")))
        self.assertEqual(bot.sent, [("42", "first", [("🚀 Ship preview", "ardhan:ship-preview:A-1")]),
                                    ("42", "second", [("▶ Resume", "ardhan:resume:A-1")])])  # a ship button from the outbox is dropped
        self.assertEqual(sorted(p.name for p in self.box.iterdir()), [".3-c.json"])

    def test_html_goes_out_as_html_and_falls_back_to_plain_text_when_refused(self):
        entry = {"run": "A-1", "html": "⛔ <b>Needs you</b>", "text": "⛔ Needs you", "actions": []}
        for refuse, want in ((False, ("⛔ <b>Needs you</b>", "HTML")), (True, ("⛔ Needs you", None))):
            (self.box / "1-a.json").write_text(json.dumps(entry))
            bot = FakeBot(refuse_html=refuse)
            self.run_async(self.tg.deliver_once(bot, ("42", None, "42")))
            self.assertEqual((bot.sent[0][1], bot.modes[0]), want)
            self.assertEqual(list(self.box.iterdir()), [])

    def test_resume_and_stop_answer_in_one_short_line(self):
        self.replies(resume={"stdout": "Run A-1 resumed in the background (pid 9). Follow it: ..."})
        self.assertEqual(self.tg.tap("resume", "A-1"), [("▶ Resumed A-1. Its updates follow here.", [])])
        self.replies(resume={"code": 2, "stderr": "ardhan: run A-1 is ready"})
        self.assertEqual(self.tg.tap("resume", "A-1"), [("ardhan failed: ardhan: run A-1 is ready", [])])

    def test_a_failed_send_is_kept_and_retried_then_set_aside(self):
        (self.box / "1-a.json").write_text(json.dumps({"run": "A-1", "text": "hi", "actions": []}))
        bot = FakeBot(fail=self.tg.MAX_TRIES)
        for _ in range(self.tg.MAX_TRIES - 1):
            self.run_async(self.tg.deliver_once(bot, ("42", None, "42")))
        self.assertTrue((self.box / "1-a.json").exists())
        self.run_async(self.tg.deliver_once(bot, ("42", None, "42")))
        self.assertTrue((self.box / "1-a.failed").exists())

    def test_ship_is_two_taps_and_the_yes_is_bound_to_the_previewed_head(self):
        head = "ab" * 20
        pid = "cd" * 32
        self.run_file("A-1", stage="ready", shipPreview={"head": head, "id": pid, "reviewer": "rev"})
        self.replies(**{"ship-preview": {"stdout": "Next: say yes.\n\nShow this to the user and ask x:\n\nMR: u\nTitle: t\n"}})
        (text, buttons), = self.tg.tap("ship-preview", "A-1")
        self.assertEqual(text, f"MR: u\nTitle: t\n\nMark this MR ready (preview {pid[:12]})?")
        self.assertEqual(buttons, [("✅ Mark MR ready", f"ardhan:ship:A-1:{pid[:12]}")])
        self.assertLessEqual(len(buttons[0][1].encode()), 64)
        self.log.unlink()
        self.replies(ship={"stdout": "MR ready: https://x/mr/1"})
        self.assertEqual(self.tg.tap(*self.tg.parse(buttons[0][1])), [("MR ready: https://x/mr/1", [])])
        self.assertEqual(self.calls()[0]["argv"], ["ship", "A-1", "--head", head[:12], "--preview", pid[:12], "--quote", "Telegram: tapped Mark MR ready", "--host", "hermes"])
        # a tap on a preview that a newer one replaced carries the old id: the CLI refuses it (see cli.test.mjs), the plugin adds no yes of its own

    def test_telegram_preview_with_no_reviewer_has_no_button(self):
        self.run_file("A-1", stage="ready", shipPreview={"head": "ab" * 20, "id": "cd" * 32})
        self.replies(**{"ship-preview": {"stdout": "Next: x\n\nMR: u\nReviewer: none found, ship needs --reviewer <login>\n"}})
        (text, buttons), = self.tg.tap("ship-preview", "A-1")
        self.assertEqual(buttons, [])
        self.assertIn("ardhan ship-preview A-1 --reviewer <login> or --no-reviewer", text)

    def test_telegram_preview_with_no_reviewer_by_choice_has_the_button(self):
        self.run_file("A-1", stage="ready", shipPreview={"head": "ab" * 20, "id": "cd" * 32, "noReviewer": True})
        self.replies(**{"ship-preview": {"stdout": "Next: x\n\nMR: u\nReviewer: none (--no-reviewer)\n"}})
        (text, buttons), = self.tg.tap("ship-preview", "A-1")
        self.assertEqual(len(buttons), 1)

    def test_review_post_is_two_taps_bound_to_the_draft_sha(self):
        sha = "cd" * 32
        self.run_file("A-2", kind="review", stage="ready", reviewShownSha256=sha)
        self.replies(**{"review-preview": {"stdout": "Ardhan review · round 1"}})
        (_, buttons), = self.tg.tap("review-preview", "A-2")
        self.assertEqual(buttons, [("📤 Post review", f"ardhan:review-post:A-2:{sha[:12]}")])
        self.tg.tap(*self.tg.parse(buttons[0][1]))
        self.assertEqual(self.calls()[-1]["argv"][:4], ["review-post", "A-2", "--sha", sha[:12]])

    def test_parse_accepts_only_its_own_verbs_and_shapes(self):
        p = self.tg.parse
        self.assertEqual(p("ardhan:status:A-1"), ("status", "A-1", ""))
        for bad in ("ardhan:ship:A-1", "ardhan:ship:A-1:xyz", "ardhan:review-post:A-1", "ardhan:approve:A-1", "ardhan:status:A-1;rm",
                    "ardhan:status:A-1:abcdefabcdef", "ea:once:1", "", None):
            self.assertIsNone(p(bad), bad)

    def test_a_tap_from_anyone_but_the_home_user_runs_nothing(self):
        bot = FakeBot()
        for q in (FakeQuery("ardhan:stop:A-1", user_id="99"), FakeQuery("ardhan:stop:A-1", chat_id="-100")):
            self.run_async(self.tg.on_tap(types.SimpleNamespace(callback_query=q), types.SimpleNamespace(bot=bot)))
            self.assertIn("Only the owner", q.answers[0])
        self.assertEqual(self.calls(), [])
        self.assertEqual(bot.sent, [])

    def test_a_tap_runs_the_cli_and_answers_in_the_chat(self):
        self.replies(status={"stdout": "▶ NOW  Implement"})
        bot, q = FakeBot(), FakeQuery("ardhan:status:A-1")
        self.run_async(self.tg.on_tap(types.SimpleNamespace(callback_query=q), types.SimpleNamespace(bot=bot)))
        self.assertEqual(self.calls()[0]["argv"], ["status", "A-1", "--host", "hermes"])
        self.assertEqual(bot.sent, [("42", "▶ NOW  Implement", [])])

    def test_registers_the_telegram_handler_when_the_host_offers_it(self):
        ctx = FakeCtx()
        ctx.telegram = []
        ctx.register_telegram_handler = ctx.telegram.append
        plugin.register(ctx)
        self.assertEqual(len(ctx.telegram), 1)


if __name__ == "__main__":
    unittest.main()
