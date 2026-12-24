#!/usr/bin/env bash
# Start approved Ardhan runs one after another: the next starts when the previous one ends (READY or not).
# Usage: queue_runs.sh <RUN> [<RUN> ...]      (each run must already be approved)
# Run it with terminal(background=true, notify=true, heartbeat=300); it prints one line per start and end.
# Env: ARDHAN_BIN (default ~/agent-ardhan/bin/ardhan.mjs), ARDHAN_HOST (default hermes).
BIN="${ARDHAN_BIN:-$HOME/agent-ardhan/bin/ardhan.mjs}"
HOST="${ARDHAN_HOST:-hermes}"
A="node $BIN"
stage() {
  $A status "$1" --json --host "$HOST" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log((j.stage||"?")+" "+(j.outcome||"-"))}catch{console.log("? -")}})'
}
for R in "$@"; do
  echo "$(date +%H:%M:%S) START $R"
  $A start "$R" --host "$HOST" 2>&1 | tail -2
  sleep 20
  while :; do
    read -r S O <<< "$(stage "$R")"
    case "$S" in
      # the executor holds the lock until its retro is done, so wait for both
      ready|ship|blocked|paused|done|cancelled) [ -e "$HOME/.ardhan/locks/$R.lock" ] || break ;;
    esac
    sleep 30
  done
  echo "$(date +%H:%M:%S) END $R stage=$S outcome=$O"
done
echo "ALL FINISHED"
