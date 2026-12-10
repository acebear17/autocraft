#!/bin/bash
# Container entrypoint: the first argument picks the process. The commands match the systemd units.
#   dashboard   autocraft-server dash serve
#   runner      autocraft-server runner serve (also serves the worker API)
#   sync        autocraft-server sync [args]             one-shot
#   backup      deploy/backup.sh [PREFIX [KEEP]]  one-shot, default "daily"
#   periodic    autocraft-server periodic          sync every minute and the daily backup, while this copy leads them
#   anything else is passed to the autocraft-server CLI.
set -euo pipefail
cd /app
mkdir -p "${HOME:?}"
cli=(node --no-warnings src/cli.ts)
cmd="${1:-dashboard}"
[ "$#" -gt 0 ] && shift
case "$cmd" in
dashboard) exec "${cli[@]}" dash serve "$@" ;;
runner)
  # The watchdog (src/runner/watchdog.ts) sends SIGUSR2 once per blocked event loop: Node writes a diagnostic report, without
  # the environment (it holds tokens), to a directory that outlives a container restart. More libuv threads, so file system
  # calls stuck on a network volume do not starve DNS lookups and the other thread-pool work.
  # Reports older than 14 days go at each start; a failed removal does not keep the runner from starting.
  mkdir -p "$HOME/node-reports"
  find "$HOME/node-reports" -maxdepth 1 -type f -name 'report.*.json' -mtime +14 -delete || true
  export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-64}"
  exec node --no-warnings --report-on-signal --report-exclude-env --report-directory="$HOME/node-reports" src/cli.ts runner serve "$@" ;;
sync) exec "${cli[@]}" sync "$@" ;;
backup) exec bash deploy/backup.sh "${@:-daily}" ;;
periodic) exec "${cli[@]}" periodic "$@" ;;
*) exec "${cli[@]}" "$cmd" "$@" ;;
esac
