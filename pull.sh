#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[ -f venice-accounts.json ] && cp venice-accounts.json .venice-accounts.bak
git fetch --all --prune
git reset --hard "origin/$(git rev-parse --abbrev-ref HEAD)"
[ -f .venice-accounts.bak ] && mv .venice-accounts.bak venice-accounts.json
[ -d node_modules/playwright ] || npm i playwright ethers --no-audit --no-fund
npx playwright install chromium >/dev/null 2>&1 || true
kill -9 $(lsof -i:8787 -sTCP:LISTEN -t) 2>/dev/null || true
pkill -f "server.mjs" || true
sleep 1
nohup node server.mjs >> server.log 2>&1 &
sleep 2
curl -s --max-time 5 localhost:8787/api/venice/version || echo "NO ANSWER"
