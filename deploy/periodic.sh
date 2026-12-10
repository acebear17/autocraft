#!/bin/bash
# The periodic process of a container install: `autocraft-server periodic` runs the sync lanes in one long-lived process
# (src/periodic.ts, src/sync/lanes.ts) while its copy leads the periodic role, so of two replicas only one runs them. Kept so
# an image or a unit that still starts this script runs the same process; arguments (--no-backup) are passed on.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node --no-warnings src/cli.ts periodic "$@"
