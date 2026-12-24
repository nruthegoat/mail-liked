#!/usr/bin/env bash
export GIT_PAGER=cat
cd "$(dirname "$0")"
git add -A
git commit -m "update index.html" || true
git pull --rebase
git push
