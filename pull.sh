#!/usr/bin/env bash
# pull.sh — sync this codespace to origin/main and restart the server.
# Workflow: commit in the GitHub web editor, then run ./pull.sh from the repo.
set -uo pipefail

REPO=/workspaces/mail-liked
LOG="$REPO/server.log"

cd "$REPO" || { echo "FAIL no repo at $REPO"; exit 1; }

# --- branch: get onto main instead of refusing ---
BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" != "main" ]; then
  echo "on '$BRANCH' — switching to main"
  git switch main 2>/dev/null || git switch -c main --track origin/main
fi

# --- sync ---
if ! git fetch --all --prune; then
  echo "FAIL fetch failed (network or auth)"; exit 1
fi
if ! git reset --hard origin/main; then
  echo "FAIL could not reset to origin/main"; exit 1
fi
echo "synced to $(git rev-parse --short origin/main)"

# --- verification: warn only, never block ---
echo "== verifying =="
check() {
  if grep -q "$2" "$1" 2>/dev/null; then
    echo "  ok   $1 contains $3"
  else
    echo "  WARN $1 is missing $3"
  fi
}
check server.mjs "loli finder server v7" "the v7 header"
check index.html "LIKER_HOSTS"           "LIKER_HOSTS"
check index.html "ntabs"                 "the notes tab strip"
check index.html "duckduckgo.com/?q="    "search routing"
check server.mjs "AutomationControlled"  "the stealth flags"

# --- chrome for the browser pane ---
if [ -z "${CHROME_BIN:-}" ]; then
  for c in google-chrome-stable google-chrome chromium chromium-browser; do
    p=$(command -v "$c" 2>/dev/null || true)
    if [ -n "$p" ]; then CHROME_BIN="$p"; break; fi
  done
fi
if [ -z "${CHROME_BIN:-}" ]; then
  CHROME_BIN=$(ls -d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux/chrome 2>/dev/null | tail -1 || true)
fi
if [ -z "${CHROME_BIN:-}" ]; then
  echo "installing chromium…"
  npm i playwright --no-audit --no-fund >/dev/null 2>&1 || true
  npx playwright install chromium >/dev/null 2>&1 || true
  CHROME_BIN=$(ls -d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux/chrome 2>/dev/null | tail -1 || true)
fi
if [ -n "${CHROME_BIN:-}" ]; then
  export CHROME_BIN
  echo "chrome: $CHROME_BIN"
else
  echo "WARN no chrome binary — the browser pane will not boot"
fi
command -v Xvfb >/dev/null 2>&1 || echo "WARN Xvfb missing — run the apt line"

# --- stop everything ---
pkill -f "chrome-profile" 2>/dev/null || true
pkill -f "Xvfb :99" 2>/dev/null || true
pkill -f "node server.mjs" 2>/dev/null || true
for pid in $(lsof -ti:8787 -sTCP:LISTEN 2>/dev/null || true); do
  kill -9 "$pid" 2>/dev/null || true
done
sleep 1
if lsof -ti:8787 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "FAIL port 8787 still held"; lsof -i:8787 -sTCP:LISTEN; exit 1
fi

# --- start ---
: > "$LOG"
nohup node server.mjs >> "$LOG" 2>&1 &
NODE_PID=$!
sleep 1

# --- health ---
up=0
for _ in $(seq 1 15); do
  if curl -sf --max-time 2 http://localhost:8787/ >/dev/null 2>&1; then up=1; break; fi
  kill -0 "$NODE_PID" 2>/dev/null || break
  sleep 1
done

if [ "$up" = 1 ]; then
  echo "up — pid $NODE_PID, build $(curl -s --max-time 3 http://localhost:8787/ | grep -o 'v[0-9][0-9.]*-[a-z-]*' | head -1)"
  echo "log: $LOG"
else
  echo "FAIL server did not answer"; echo "--- log ---"; tail -30 "$LOG"
  exit 1
fi
