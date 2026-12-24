#!/usr/bin/env bash
# Usage: review-queue.sh <repo dir> <repo name> "<iid>[|--with DIR!N]" ...
# Runs Ardhan reviews of one repo one after another, following each until it ends.
# Launch one per repo with terminal(background=true, heartbeat=180, notify=true); repos may run in parallel.
set -u
DIR="$1"; NAME="$2"; shift 2
for spec in "$@"; do
  iid="${spec%%|*}"; extra=""
  [[ "$spec" == *"|"* ]] && extra="${spec#*|}"
  echo "=== start review $NAME !$iid $extra"
  out=$(cd "$DIR" && ardhan review "!$iid" --repo "$DIR" $extra --host hermes 2>&1)
  echo "$out" | tail -5
  id=$(echo "$out" | grep -oE "A-$NAME-review-$iid[-0-9]*" | head -1)
  if [ -z "$id" ]; then echo "!! no run id for !$iid, skipping"; continue; fi
  echo "=== follow $id"
  ardhan follow "$id" --host hermes --every 600
  echo "=== $id follow ended (exit $?)"
done
echo "=== queue $NAME finished"
