"""Ardhan inside Hermes: `/ardhan ...` and the three hooks. Thin by design: build a payload, run
`node <repo>/bin/ardhan.mjs ...`, return its text. All logic lives in the CLI, so every host behaves the same.

The `/ardhan` command is typed by the human, so `ship yes`, `review yes`, `resolve` and `resolve yes` are their approval, and so is
`run`: a spec with no open question starts with no further yes. (`go` still approves a spec that waits, but it is not listed.)
An agent's tool call that runs `ardhan approve`, `ship`, `review-post`, `resolve` or `resolve-push` still goes through the
`pre_tool_call` hook, which fails closed.
"""
import json
import os
import re
import shlex
import signal
import subprocess
from pathlib import Path

NODE = "node"
CLI = str(Path(__file__).resolve().parents[3] / "bin" / "ardhan.mjs")  # hosts/hermes/ardhan/__init__.py -> repo root
HOST = "hermes"
HOOK_TIMEOUT = 30  # seconds: the prompt and tool hooks run on every turn / tool call
STOP_TIMEOUT = 600  # the Stop check runs the project's tests (install.js gives it 600 s too); a kill would silently end the check
COMMAND_TIMEOUT = 120
PLAN_TIMEOUT = 1800  # planning runs a model

SHELL_TOOLS = {"terminal", "bash", "shell"}
# An `ardhan ... approve|ship|review-post|resolve-push|audit` call (also `node .../ardhan.mjs approve`), and a `resume` that may
# be an audit's (an `A-audit-` id or an unread one); the previews are not matched.
# shortcut: looser than the CLI's own parser; only used when the CLI itself failed, so it may over-block then.
GUARDED = re.compile(r"(?<![\w.-])ardhan(?:\.mjs)?(?=[\s'\"]|$)[^\n]*?(?<![\w-])(approve|ship|review-post|resolve-push|resolve|audit|resume(?=[^\n]*?(?:A-audit-|[$`])))(?![\w-])")
YES_FOR = {"approve": "go", "ship": "ship yes", "review-post": "review yes", "resolve-push": "resolve yes", "resolve": "resolve", "audit": "audit", "resume": "resume"}
# `ardhan ui --until-stdin-ends`: whoever starts that board decides for the user on it. Only the Orca plugin does.
DECIDING_UI = re.compile(r"(?<![\w.-])ardhan(?:\.mjs)?(?=[\s'\"]|$)[^\n]*?(?<![\w-])--until-stdin-ends(?![\w-])")
FED_RESUME = re.compile(r"(?<![\w-])xargs(?![\w-])[^\n]*?ardhan(?:\.mjs)?[^\n]*?(?<![\w-])(resume)(?![\w-])")  # the id comes from stdin
RUN_ID = re.compile(r"^A-[\w-]+$")
# `!20`, `20`, `#20` or a full MR / PR URL: one word that cannot be read as a flag
MR_REF = re.compile(r"^(?:[!#]?\d{1,9}|https?://\S+)$")
NEXT_APPROVE = "Next: /ardhan go to approve and start, or tell me what to change."
NEXT_SHIP = "Next: /ardhan ship yes to mark the MR ready, or tell me what to change."
NEXT_SHIP_NO_REVIEWER = "Next: no reviewer was found, so there is nothing to confirm yet. Tell me the reviewer's login: /ardhan ship --reviewer <login> shows the preview again with that reviewer. A repo with nobody to review (yours alone): /ardhan ship --no-reviewer."
SHIP_USAGE = "Usage: /ardhan ship [--reviewer <login> | --no-reviewer] | /ardhan ship yes"
LOGIN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
NEXT_REVIEW = "Next: /ardhan review yes to post this review, or tell me what to change."
NEXT_RESOLVE = "Next: /ardhan resolve yes to push this merge, or tell me what to change."
HELP = """/ardhan                  how the newest run stands
/ardhan status [RUN]    the same, for one run
/ardhan list            recent runs
/ardhan models          which model does which role
/ardhan lessons         what earlier runs taught this repo
/ardhan run <goal or ticket ref>   plan a change from your goal or a ticket (#12, issue URL, Trello card, Jira issue); a plain request is enough: with no open question it starts (assumptions come with their sources), else it asks
/ardhan run --continue RUN <goal>  plan a follow-up phase on that run's branch and MR (no new branch, no new MR)
/ardhan run --answer RUN <words>   your answer to the questions a run waits on; it plans again, then starts or asks what is still open
/ardhan stop [RUN]      stop a run (its worktree is kept)
/ardhan resume [RUN]    go on with a paused, blocked or stopped run
/ardhan ship            show the MR as it will be marked ready
/ardhan ship --reviewer <login>   the same, with that reviewer (the only way to name one)
/ardhan ship --no-reviewer        the same, with no reviewer (a repo with nobody to review); saved for the repo
/ardhan ship yes        mark the MR ready for the preview you just read
/ardhan review <ref>    review an MR or PR (!20, #20, 20 or its URL); the draft shows here when it is done
/ardhan review          show the newest finished review of this session again
/ardhan review yes      post the review draft you just read
/ardhan resolve         resolve the merge conflicts of every open MR you opened here; a merge whose checks pass is pushed
/ardhan resolve <ref>   the same for one MR (!20, #20, 20 or its URL)
/ardhan resolve show    show the merges that wait for a push (their checks failed)
/ardhan resolve yes     push the waiting merges you just read
/ardhan audit [DOC...]  on demand: audit the whole codebase (DOC: product documents, most important first); changes nothing"""


def _cwd(fallback=None):
    """The session's directory: Hermes' own resolver when importable, else the payload's cwd, else the process cwd."""
    try:
        from agent.runtime_cwd import resolve_agent_cwd

        return str(resolve_agent_cwd())
    except Exception:
        return str(fallback or os.getcwd())


def _run(args, stdin=None, timeout=COMMAND_TIMEOUT, cwd=None):
    """Run the CLI; returns (exit code, stdout, stderr). Never raises: a timeout or a missing node is code -1."""
    try:
        # the host flag goes before any `--`: the CLI reads every word after it as text
        i = args.index("--") if "--" in args else len(args)
        # own process group: on a timeout the CLI's children (the test run) are killed with it, not left running
        p = subprocess.Popen(
            [NODE, CLI, *args[:i], "--host", HOST, *args[i:]],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            cwd=cwd if cwd and os.path.isdir(cwd) else None, start_new_session=True,
        )
        try:
            out, err = p.communicate(stdin, timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except Exception:
                p.kill()
            p.communicate()
            return -1, "", f"timed out after {timeout}s"
        return p.returncode, out, err
    except Exception as e:  # node missing, bad cwd, ...
        return -1, "", str(e)


# ------------------------------------------------------------------ hooks

def _hook(event, payload, timeout=None):
    """`ardhan hook <event>`: returns (ok, parsed stdout dict or None, error text). Never raises."""
    try:
        code, out, err = _run(["hook", event], json.dumps(payload, default=str), timeout or HOOK_TIMEOUT)
        if code != 0:
            return False, None, (err or out).strip() or f"exit {code}"
        out = out.strip()
        if not out:
            return True, None, ""
        data = json.loads(out)
        return True, data if isinstance(data, dict) else None, ""
    except Exception as e:
        return False, None, str(e)


def _blocked(data):
    """The reason when the CLI printed a block, else None."""
    if data and data.get("decision") == "block":
        return str(data.get("reason") or "blocked by ardhan")
    return None


def pre_llm_call(session_id="", user_message="", **kw):
    # A delegated subagent's "user message" is text its parent agent wrote, and a cron job's is a stored prompt:
    # neither is the human answering now, so neither may count as a yes.
    if kw.get("parent_session_id") or str(kw.get("platform") or "").lower() == "cron":
        return None
    _, data, _ = _hook("prompt", {"session_id": session_id, "cwd": _cwd(kw.get("cwd")), "extra": {"user_message": user_message}})
    out = (data or {}).get("hookSpecificOutput")
    text = out.get("additionalContext") if isinstance(out, dict) else None
    return {"context": str(text)} if text else None  # Hermes adds it to this turn's user message


def _guarded(tool_name, args):
    """The guarded subcommand (a key of YES_FOR, or the deciding board) this tool call looks like it runs, else None."""
    if str(tool_name or "").lower() not in SHELL_TOOLS or not isinstance(args, dict):
        return None
    c = args.get("command", args.get("cmd"))
    text = " ".join(map(str, c)) if isinstance(c, (list, tuple)) else str(c or "")
    text = re.sub(r"\\\r?\n", "", text)  # a backslash-newline continues the line: `ardhan \<nl> ship` is one command
    if DECIDING_UI.search(text):
        return "ui --until-stdin-ends"
    m = GUARDED.search(text) or FED_RESUME.search(text)
    return m.group(1) if m else None


def pre_tool_call(tool_name="", args=None, session_id="", **kw):
    args = args if isinstance(args, dict) else {}
    ok, data, err = _hook("tool", {"tool_name": tool_name, "tool_input": args, "session_id": session_id, "cwd": _cwd(kw.get("cwd"))})
    if not ok:
        sub = _guarded(tool_name, args)
        if sub:  # fail closed: no approval check, no guarded command
            todo = f"Ask the user to run /ardhan {YES_FOR[sub]} themselves." if sub in YES_FOR else "Only the Orca plugin starts that board."
            return {"action": "block", "message": f"[ardhan] ardhan {sub} is refused: the approval check failed ({err[:200]}). {todo}"}
        return None
    reason = _blocked(data)
    return {"action": "block", "message": reason} if reason else None


def pre_verify(session_id="", attempt=0, changed_paths=None, coding=False, **kw):
    if not coding:
        return None
    payload = {"session_id": session_id, "cwd": _cwd(kw.get("cwd")), "extra": {"attempt": attempt, "changed_paths": list(changed_paths or []), "coding": coding}}
    _, data, _ = _hook("stop", payload, STOP_TIMEOUT)
    reason = _blocked(data)
    return {"action": "continue", "message": reason} if reason else None


# ------------------------------------------------------------------ /ardhan

def _runs():
    """Run records from the store (`<ARDHAN_HOME or ~/.ardhan>/runs/*.json`), newest first. The CLI's JSON hides the spec, which `go` needs."""
    home = os.environ.get("ARDHAN_HOME") or os.path.join(os.path.expanduser("~"), ".ardhan")
    runs = []
    for f in Path(home, "runs").glob("A-*.json"):
        try:
            runs.append(json.loads(f.read_text()))
        except Exception:
            pass
    return sorted(runs, key=lambda r: r.get("createdAt") or 0, reverse=True)


def _newest(cwd, stages):
    """The newest run in one of `stages` whose repo holds the session's directory. A review of somebody's MR or a resolve of an
    MR is no change of ours (both can wait in `ready`), so it is never the run to approve or ship."""
    here = os.path.realpath(cwd)
    for r in _runs():
        repo = os.path.realpath(r.get("repo") or "/nonexistent")
        if not r.get("kind") and r.get("stage") in stages and (here == repo or here.startswith(repo + os.sep)):
            return r
    return None


def _text(code, out, err):
    out = out.strip()
    return out if code == 0 else f"ardhan failed: {(err or out).strip() or f'exit {code}'}"


def _with_next(code, out, err, nxt):
    """The CLI's own `Next:` first line says "say yes"; here the human's yes is the command, so swap it."""
    text = _text(code, out, err)
    if code != 0:
        return text
    return "\n".join(l for l in text.split("\n") if not l.startswith("Next:")).strip() + f"\n\n{nxt}"


def _go(cwd):
    r = _newest(cwd, {"approve"})
    sha = ((r or {}).get("spec") or {}).get("sha256")
    if not r or not sha:
        return f"No run waiting for approval in {cwd}. Start with: /ardhan run <goal>"
    if r.get("questions"):  # the questions were printed, not the spec: nobody has read this sha, and the answers come first
        return f"Run {r['id']} waits for your answers, not a go: /ardhan run --answer {r['id']} <your words>"
    if not r.get("shownAt"):  # a spec the human was never shown (planned by a run that started itself, or by an agent): not theirs to approve
        return f"Run {r['id']} was not shown to you yet, so there is nothing to approve: /ardhan status {r['id']}"
    code, out, err = _run(["approve", r["id"], "--sha", sha, "--quote", "/ardhan go"], cwd=cwd)
    if code != 0:
        return _text(code, out, err)
    return f"Approved {r['id']} (spec sha {sha[:12]}).\n" + _text(*_run(["start", r["id"]], cwd=cwd))


# The preview each session was shown: session -> (run id, head, preview id). `ship yes` ships that triple only, so another
# session's newer run (or a newer preview of the same run: other proof or reviewer, even at the same head) can never be what
# this human's yes pushes: the CLI refuses a yes whose preview id is not the stored one.
_PREVIEWS = {}


def _ship(cwd, session, reviewer=None, no_reviewer=False):
    r = _newest(cwd, {"ready", "ship"})
    if not r:
        return f"No run ready to ship in {cwd}."
    code, out, err = _run(["ship-preview", r["id"], *(["--reviewer", reviewer] if reviewer else []), *(["--no-reviewer"] if no_reviewer else [])], timeout=PLAN_TIMEOUT, cwd=cwd)
    _PREVIEWS.pop(session, None)  # a new preview replaces the old one, even when it fails
    if code != 0:
        return _with_next(code, out, err, NEXT_SHIP)
    stored = next((x.get("shipPreview") or {} for x in _runs() if x.get("id") == r["id"]), {})  # the CLI stored it
    if not (stored.get("head") and stored.get("id")):
        return _with_next(code, out, err, NEXT_SHIP)
    if not stored.get("reviewer") and not stored.get("noReviewer"):  # a yes could only fail: none is offered until a login or --no-reviewer
        return _with_next(code, out, err, NEXT_SHIP_NO_REVIEWER)
    _PREVIEWS[session] = (r["id"], stored["head"], stored["id"])
    return _with_next(code, out, err, NEXT_SHIP)


def _ship_yes(cwd, session):
    run_id, head, preview = _PREVIEWS.get(session, (None, None, None))
    if not run_id:
        return "No push preview shown in this session. Run /ardhan ship first, read it, then /ardhan ship yes."
    code, out, err = _run(["ship", run_id, "--head", head, "--preview", preview, "--quote", "/ardhan ship yes"], timeout=PLAN_TIMEOUT, cwd=cwd)
    if code == 0:
        _PREVIEWS.pop(session, None)
    return _text(code, out, err)


def _session_reviews(cwd, session):
    """The finished reviews (stage ready) of this session, newest created first; without a session id, of the session's repo."""
    here = os.path.realpath(cwd)
    for r in _runs():
        repo = os.path.realpath(r.get("repo") or "/nonexistent")
        mine = r.get("sessionId") == session if session else (here == repo or here.startswith(repo + os.sep))
        if r.get("kind") == "review" and r.get("stage") == "ready" and mine:
            yield r


def _newest_review(cwd, session):
    return next(_session_reviews(cwd, session), None)


def _shown_review(cwd, session):
    """The review this session read last: the one with the newest `reviewShownAt` (set when `ardhan follow` or `review-preview`
    printed its draft), and only when the draft's sha was stored with it. Not the newest created: an older draft that was read
    last is the one the human's yes is about."""
    best = None
    for r in _session_reviews(cwd, session):
        if r.get("reviewShownAt") and r.get("reviewShownSha256") and (best is None or r["reviewShownAt"] > best["reviewShownAt"]):
            best = r
    return best


def _review(cwd, session, ref):
    """`/ardhan review <ref>` starts a review in the background; the agent then attaches `ardhan follow`."""
    code, out, err = _run(["review", ref, "--session", session or f"{HOST}:cli"], timeout=PLAN_TIMEOUT, cwd=cwd)  # a read-only clone can take a while
    m = re.search(r"^Review (A-[\w-]+) started", out, re.M)
    if code != 0 or not m:
        return _text(code, out, err)
    return (f"{out.strip()}\n\nNext: attach `ardhan follow {m.group(1)} --host {HOST}` as a background process that notifies when it ends. "
            "When it prints the draft, show it exactly as printed, without summarising it, then wait: the user's `/ardhan review yes` posts it.")


def _review_show(cwd, session):
    r = _newest_review(cwd, session)
    if not r:
        return f"No finished review in this session ({cwd}). Start one with: /ardhan review <ref or URL>"
    return _with_next(*_run(["review-preview", r["id"]], cwd=cwd), NEXT_REVIEW)  # the CLI marks the draft as shown


def _review_yes(cwd, session):
    r = _shown_review(cwd, session)
    if not r:
        return "No review draft shown in this session. Run /ardhan review first, read the draft, then /ardhan review yes."
    # the run and the draft sha the human last read (stored when `follow` or `review-preview` printed it); the CLI checks the sha
    # against the saved draft again, so a draft that changed since is refused, never posted
    return _text(*_run(["review-post", r["id"], "--sha", r["reviewShownSha256"], "--quote", "/ardhan review yes"], timeout=PLAN_TIMEOUT, cwd=cwd))


def _resolve(cwd, session, ref):
    """`/ardhan resolve [ref]`: one background run per conflicted MR of the user (the CLI lists them); the agent follows each."""
    code, out, err = _run(["resolve", *([ref] if ref else ["--repo", cwd]), "--session", session or f"{HOST}:cli"], timeout=PLAN_TIMEOUT, cwd=cwd)
    ids = re.findall(r"^Resolve (A-[\w-]+) \(", out, re.M)
    if code != 0 or not ids:
        return _text(code, out, err)
    follows = ", ".join(f"`ardhan follow {i} --host {HOST}`" for i in ids)
    return (f"{out.strip()}\n\nNext: attach {follows} as background processes that notify when they end. A merge whose checks pass is "
            "pushed by itself; when one prints a waiting merge, show it exactly as printed, then wait: the user's `/ardhan resolve yes` pushes it.")


def _waiting_merges(session):
    """This session's resolve runs that wait for a push (their checks failed after the merge)."""
    return [r for r in _runs() if r.get("kind") == "resolve" and r.get("stage") == "ready" and r.get("sessionId") == session]


def _resolve_show(cwd, session):
    runs = _waiting_merges(session)
    if not runs:
        return "No merge waits for a push in this session. Start with: /ardhan resolve [MR]"
    return "\n\n---\n\n".join(_with_next(*_run(["resolve-preview", r["id"]], cwd=cwd), NEXT_RESOLVE) for r in runs)  # the CLI marks each as shown


def _resolve_yes(cwd, session):
    runs = [r for r in _waiting_merges(session) if r.get("resolveShownAt") and (r.get("ready") or {}).get("head")]
    if not runs:
        return "No waiting merge shown in this session. Run /ardhan resolve show first, read it, then /ardhan resolve yes."
    # the head each merge was checked at; the CLI checks it against the worktree again, so a merge that changed is refused
    return "\n".join(_text(*_run(["resolve-push", r["id"], "--head", r["ready"]["head"], "--quote", "/ardhan resolve yes"], timeout=PLAN_TIMEOUT, cwd=cwd)) for r in runs)


def _audit(cwd, session, docs):
    """`/ardhan audit [DOC...]` starts one audit in the background; the agent then attaches `ardhan follow`."""
    code, out, err = _run(["audit", "--repo", cwd, "--session", session or f"{HOST}:cli", "--", *docs], cwd=cwd)  # after `--`, a DOC is never a flag
    m = re.search(r"^Audit (A-[\w-]+) started", out, re.M)
    if code != 0 or not m:
        return _text(code, out, err)
    return f"{out.strip()}\n\nNext: attach `ardhan follow {m.group(1)} --host {HOST}` as a background process that notifies when it ends, and show what it prints."


def handle_command(raw_args="", session_id=None, session_key=None, **_):
    """`/ardhan <verb> ...`: returns the text to show. Never raises. Hermes passes the session keywords a handler names."""
    try:
        session = session_id or session_key or ""
        words = (raw_args or "").split()
        verb, rest = (words[0].lower() if words else "status"), words[1:]
        cwd = _cwd()
        if verb in ("status", "stop", "resume"):
            if rest and not (len(rest) == 1 and RUN_ID.match(rest[0])):
                return f"{rest[0]!r} is not a run id (/ardhan list)."
            return _text(*_run([verb, *rest], cwd=cwd))
        if verb in ("list", "models"):
            return _text(*_run([verb], cwd=cwd))
        if verb == "lessons":
            return _text(*_run(["lessons", "--repo", cwd], cwd=cwd))
        if verb == "plan":
            goal = raw_args.strip()[len("plan"):].strip()
            earlier = []  # `--continue RUN`: a follow-up phase on that run's branch and MR, passed to the CLI as two separate words
            m = re.match(r"--continue\s+(\S+)\s*(.*)$", goal, re.S)
            if goal.startswith("--continue"):
                if not m or not RUN_ID.match(m.group(1)):
                    return "Usage: /ardhan run --continue RUN <goal>  (RUN: /ardhan list)"
                earlier, goal = ["--continue", m.group(1)], m.group(2).strip()
                if not goal:
                    return "Usage: /ardhan run --continue RUN <goal>  (RUN: /ardhan list)"
            if not goal:
                return "Usage: /ardhan run <goal or ticket ref>"
            return _with_next(*_run(["plan", "--repo", cwd, *earlier, goal], timeout=PLAN_TIMEOUT, cwd=cwd), NEXT_APPROVE)
        if verb in ("run", "ticket"):  # `ticket REF` is a hidden alias of `run REF`; `plan` (below) of `run --no-auto`
            args = raw_args.strip()[len(verb):].strip()
            if args.startswith("--answer"):  # the user's words go to the CLI as one word, exactly as typed (trailing space too), after `--`
                m = re.match(r"--answer\s+(\S+)\s+(\S.*)$", raw_args.lstrip()[len(verb):].lstrip(), re.S)
                if not m or not RUN_ID.match(m.group(1)):
                    return "Usage: /ardhan run --answer RUN <your words>  (RUN: /ardhan list)"
                argv = ["run", "--answer", m.group(1), "--", m.group(2)]
            else:
                earlier = []  # `--continue RUN`: a follow-up phase on that run's branch and MR, passed as two separate words
                if args.startswith("--continue"):
                    m = re.match(r"--continue\s+(\S+)\s+(\S.*)$", args, re.S)
                    if not m or not RUN_ID.match(m.group(1)):
                        return "Usage: /ardhan run --continue RUN <goal>  (RUN: /ardhan list)"
                    earlier, args = ["--continue", m.group(1)], m.group(2)
                if not args:
                    return "Usage: /ardhan run <goal or ticket ref>"
                argv = [verb, "--repo", cwd, *earlier, args]  # `ticket` stays `ticket`: its word is read as a ticket, never taken for a goal
            # no open question: the run is already started (nothing to say yes to); else it printed the numbered questions, and its
            # stderr line names the run to answer with `run --answer`
            code, out, err = _run(argv, timeout=PLAN_TIMEOUT, cwd=cwd)
            text = _text(code, out, err)
            return f"{text}\n\n{err.strip()}" if code == 0 and err.strip() else text
        if verb == "go":
            return _go(cwd)
        if verb == "ship":
            if [w.lower() for w in rest] == ["yes"]:
                return _ship_yes(cwd, session)
            # the reviewer comes only from an explicit `--reviewer <login>` or `reviewer=<login>`: a bare word is never taken for one;
            # `--no-reviewer` alone means none, and it never goes with a login
            if not rest:
                return _ship(cwd, session)
            if [w.lower() for w in rest] == ["--no-reviewer"]:
                return _ship(cwd, session, no_reviewer=True)
            if len(rest) == 2 and rest[0].lower() == "--reviewer":
                login = rest[1]
            elif len(rest) == 1 and rest[0].lower().startswith("reviewer="):
                login = rest[0][len("reviewer="):]
            else:
                login = ""
            if not LOGIN.match(login):
                return SHIP_USAGE
            return _ship(cwd, session, login)
        if verb == "review":
            if not rest:
                return _review_show(cwd, session)
            if [w.lower() for w in rest] == ["yes"]:
                return _review_yes(cwd, session)
            if len(rest) != 1 or not MR_REF.match(rest[0]):
                return "Usage: /ardhan review <!20 | #20 | 20 | MR or PR URL>"
            return _review(cwd, session, rest[0])
        if verb == "resolve":
            words_l = [w.lower() for w in rest]
            if words_l == ["yes"]:
                return _resolve_yes(cwd, session)
            if words_l == ["show"]:
                return _resolve_show(cwd, session)
            if len(rest) > 1 or (rest and not MR_REF.match(rest[0])):
                return "Usage: /ardhan resolve [!20 | #20 | 20 | MR or PR URL]"
            return _resolve(cwd, session, rest[0] if rest else None)
        if verb == "audit":
            return _audit(cwd, session, shlex.split(raw_args.strip()[len(verb):]))  # a quoted path may hold spaces
        if verb == "help":
            return HELP
        return f"Unknown verb {verb!r}.\n{HELP}"
    except Exception as e:
        return f"ardhan failed: {e}"


def register(ctx):
    ctx.register_command(
        "ardhan", handle_command,
        "Ardhan: plan, build, check and ship a change (try /ardhan help)",
        "[status|list|models|lessons|run [--continue RUN] <goal or ticket ref>|run --answer RUN <words>|stop|resume|ship [--reviewer <login>|--no-reviewer|yes]|review [<ref>|yes]|resolve [<ref>|show|yes]|help|audit [DOC...] (on demand)]",
    )
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("pre_tool_call", pre_tool_call)
    if hasattr(ctx, "register_telegram_handler"):  # the gateway sends `notify.outbox` messages with buttons and answers the taps
        from . import telegram

        ctx.register_telegram_handler(telegram.factory(ctx))
    ctx.register_hook("pre_verify", pre_verify)
