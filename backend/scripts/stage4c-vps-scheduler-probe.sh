#!/usr/bin/env bash
# CHECK ONLY; informational probe. No service or crontab changes.
set -euo pipefail
printf 'BASUBASA_STAGE4C_SCHEDULER_PROBE=CHECK_ONLY\n'
if command -v systemctl >/dev/null 2>&1; then
  systemctl list-timers --all --no-pager || true
else
  printf 'systemctl unavailable\n'
fi
if command -v crontab >/dev/null 2>&1; then
  crontab -l || true
else
  printf 'crontab unavailable\n'
fi
