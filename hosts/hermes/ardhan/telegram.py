"""Ardhan's Telegram messages with buttons, inside the Hermes gateway (the process that owns the Telegram bot).

The run writes each message to `<ARDHAN_HOME>/outbox/*.json` (`notify.outbox` in ~/.ardhan/config.json); this module sends
them to the gateway's Telegram home channel with their buttons and answers the taps by running the ardhan CLI.

A tap counts only from the home channel's own user. Shipping and posting a review stay two taps: the first shows the
preview, and only that preview carries the yes button, bound to the preview id (or draft sha) it showed. The CLI checks
that binding again, so a newer preview or a changed draft is refused, never pushed.
"""
import asyncio
import json
import logging
import os
import re
from pathlib import Path

from . import PLAN_TIMEOUT, RUN_ID, _run, _runs, _text

log = logging.getLogger(__name__)
PREFIX = "ardhan"
POLL_SECONDS = 2
MAX_TRIES = 5
CHUNK = 3800  # Telegram's limit is 4096 characters per message
# what an outbox button may run; `ship` and `review-post` exist only on the preview this module sends
OUTBOX_VERBS = {"status", "stop", "resume", "ship-preview", "review-preview"}
YES_VERBS = {"ship", "review-post"}
HEX12 = re.compile(r"^[0-9a-f]{12}$")
_busy = set()
_state: dict = {"task": None}


def outbox_dir():
    return Path(os.environ.get("ARDHAN_HOME") or Path.home() / ".ardhan") / "outbox"


def data(verb, run_id, arg=""):
    """The button's callback data, at most 64 bytes: `ardhan:<verb>:<run>[:<12 hex>]`."""
    return ":".join([PREFIX, verb, run_id] + ([arg] if arg else []))


def parse(raw):
    """(verb, run id, arg) of a tap this module made, or None for anything else."""
    parts = str(raw or "").split(":")
    if len(parts) not in (3, 4) or parts[0] != PREFIX or not RUN_ID.match(parts[2]):
        return None
    verb, run_id, arg = parts[1], parts[2], (parts[3] if len(parts) == 4 else "")
    if verb in OUTBOX_VERBS and not arg:
        return verb, run_id, ""
    if verb in YES_VERBS and HEX12.match(arg):
        return verb, run_id, arg
    return None


def chunks(text):
    text = text.strip() or "(no output)"
    return [text[i:i + CHUNK] for i in range(0, len(text), CHUNK)]


def _record(run_id):
    return next((r for r in _runs() if r.get("id") == run_id), {})


def _preview_text(out):
    """The CLI's preview without its lines for an agent (`Next: ...`, `Show this to the user ...`)."""
    return "\n".join(l for l in out.strip().split("\n") if not l.startswith(("Next:", "Show this to the user"))).strip()


def chunks_plain(text):
    return [(p, []) for p in chunks(text)]


def tap(verb, run_id, arg=""):
    """Run one tap. → [(text, [(label, callback data)])]: the messages to send back, the buttons on the last one."""
    if verb == "ship-preview":
        code, out, err = _run(["ship-preview", run_id], timeout=PLAN_TIMEOUT)
        stored = _record(run_id).get("shipPreview") or {}
        head, pid = stored.get("head") or "", stored.get("id") or ""
        if code != 0 or not head or not pid:
            return [(_text(code, out, err), [])]
        if not stored.get("reviewer") and not stored.get("noReviewer"):  # a yes could only fail: no button until a reviewer is named or none chosen
            return chunks_plain(_preview_text(out) + "\n\nNo reviewer was found. Run in the repo: ardhan ship-preview " + run_id + " --reviewer <login> or --no-reviewer (or set mr.reviewer), then tap again.")
        parts = chunks(_preview_text(out) + f"\n\nMark this MR ready (preview {pid[:12]})?")
        return [(p, []) for p in parts[:-1]] + [(parts[-1], [("✅ Mark MR ready", data("ship", run_id, pid[:12]))])]
    if verb == "ship":
        # the tap carries the preview id; the head is the stored preview's, and the CLI refuses an id that is not the stored one
        head = (_record(run_id).get("shipPreview") or {}).get("head") or ""
        return [(_text(*_run(["ship", run_id, "--head", head[:12], "--preview", arg, "--quote", "Telegram: tapped Mark MR ready"], timeout=PLAN_TIMEOUT)), [])]
    if verb == "review-preview":
        code, out, err = _run(["review-preview", run_id])
        sha = _record(run_id).get("reviewShownSha256") or ""
        if code != 0 or not sha:
            return [(_text(code, out, err), [])]
        parts = chunks(out + f"\n\nPost this review (draft {sha[:12]})?")
        return [(p, []) for p in parts[:-1]] + [(parts[-1], [("📤 Post review", data("review-post", run_id, sha[:12]))])]
    if verb == "review-post":
        return [(_text(*_run(["review-post", run_id, "--sha", arg, "--quote", "Telegram: tapped Post review"], timeout=PLAN_TIMEOUT)), [])]
    code, out, err = _run([verb, run_id])  # status, stop, resume
    if code == 0 and verb == "resume":
        return [(f"▶ Resumed {run_id}. Its updates follow here.", [])]
    if code == 0 and verb == "stop":
        return [(f"⏹ Stopping {run_id}. Its worktree is kept; Resume goes on from there.", [])]
    return [(_text(code, out, err), [])]


# ------------------------------------------------------------------ the gateway side


def _home():
    """(chat id, thread id, the user allowed to tap) of the Telegram home channel, or None."""
    try:
        from gateway.config import Platform, load_gateway_config

        home = load_gateway_config().get_home_channel(Platform.TELEGRAM)
    except Exception as e:
        log.warning("ardhan: no Telegram home channel: %s", e)
        return None
    if not home or not home.chat_id:
        return None
    return str(home.chat_id), home.thread_id, str(getattr(home, "user_id", None) or home.chat_id)


def _markup(buttons):
    if not buttons:
        return None
    from telegram import InlineKeyboardButton, InlineKeyboardMarkup

    return InlineKeyboardMarkup([[InlineKeyboardButton(label, callback_data=d) for label, d in buttons]])


async def _send(bot, chat_id, thread_id, text, buttons, html=None):
    """Send `html` (Telegram HTML) when given; if Telegram refuses it, the plain `text` instead."""
    kw = {"message_thread_id": int(thread_id)} if thread_id else {}
    if html:
        try:
            return await bot.send_message(chat_id=chat_id, text=html, parse_mode="HTML", reply_markup=_markup(buttons), **kw)
        except Exception as e:
            log.warning("ardhan: Telegram refused the HTML, sending plain text: %s", e)
    await bot.send_message(chat_id=chat_id, text=text, reply_markup=_markup(buttons), **kw)


def outbox_message(entry):
    """(plain text, HTML or None, buttons) of one outbox entry; only the verbs a button may run."""
    run_id = str(entry.get("run") or "")
    buttons = [(str(a.get("label") or a.get("verb")), data(a["verb"], run_id)) for a in entry.get("actions") or []
               if isinstance(a, dict) and a.get("verb") in OUTBOX_VERBS and RUN_ID.match(run_id)]
    html = str(entry.get("html") or "")
    return str(entry.get("text") or "")[:CHUNK], (html if 0 < len(html) <= CHUNK else None), buttons


async def deliver_once(bot, home):
    """Send every waiting outbox file, oldest first. A failed send stays for the next round, up to MAX_TRIES."""
    box = outbox_dir()
    if not box.is_dir():
        return
    for f in sorted(p for p in box.glob("*.json") if not p.name.startswith(".")):
        try:
            entry = json.loads(f.read_text())
        except Exception:
            f.rename(f.with_suffix(".bad"))
            continue
        text, html, buttons = outbox_message(entry)
        try:
            await _send(bot, home[0], home[1], text, buttons, html)
            f.unlink()
        except Exception as e:
            entry["tries"] = int(entry.get("tries") or 0) + 1
            log.warning("ardhan: Telegram send failed (%s/%s): %s", entry["tries"], MAX_TRIES, e)
            if entry["tries"] >= MAX_TRIES:
                f.rename(f.with_suffix(".failed"))
            else:
                f.write_text(json.dumps(entry))
            return  # keep the order: try again next round


async def _outbox_loop(app):
    while True:
        home = _home()
        if home:
            try:
                await deliver_once(app.bot, home)
            except Exception as e:  # never let the loop die
                log.warning("ardhan: outbox: %s", e)
        await asyncio.sleep(POLL_SECONDS)


async def on_tap(update, context):
    q = update.callback_query
    parsed = parse(q.data if q else "")
    if not parsed:
        return
    home = _home()
    chat = getattr(q.message, "chat_id", None)
    if not home or str(chat) != home[0] or str(getattr(q.from_user, "id", "")) != home[2]:
        await q.answer("Only the owner of this chat can do that.", show_alert=True)
        return
    key = parsed[:2]
    if key in _busy:
        await q.answer("Already working on it.")
        return
    _busy.add(key)
    try:
        await q.answer("Working on it…")
        for text, buttons in await asyncio.to_thread(tap, *parsed):
            for part in chunks(text)[:-1]:
                await _send(context.bot, home[0], home[1], part, [])
            await _send(context.bot, home[0], home[1], chunks(text)[-1], buttons)
    except Exception as e:
        log.warning("ardhan: tap %s failed: %s", q.data, e)
        await _send(context.bot, home[0], home[1], f"ardhan failed: {e}", [])
    finally:
        _busy.discard(key)


def factory(ctx):
    """The `register_telegram_handler` factory: the tap handler, and one outbox sender per bot."""
    def wire(app, adapter=None):
        from telegram.ext import CallbackQueryHandler

        app.add_handler(CallbackQueryHandler(on_tap, pattern=rf"^{PREFIX}:"))
        old = _state["task"]
        if old and not old.done():
            old.cancel()  # a rebuilt bot replaces the old sender
        spawn = getattr(ctx, "spawn_task", None) or (lambda coro, name=None: asyncio.get_running_loop().create_task(coro, name=name))
        loop = _outbox_loop(app)
        try:
            _state["task"] = spawn(loop, name="ardhan:outbox")
        except RuntimeError as e:
            loop.close()  # no running loop: the taps still work, the outbox waits for the next connect
            log.warning("ardhan: outbox sender not started: %s", e)
    return wire
