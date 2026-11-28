#!/usr/bin/env bash
# Fails if any source line is longer than MAX characters (default 100).
# Checks every tracked or new, non-ignored source file. Lockfiles, generated
# files and saved speed-test results are skipped: no one writes them by hand.
set -euo pipefail

MAX="${MAX:-100}"
cd "$(git rev-parse --show-toplevel)"

files=$(git ls-files --cached --others --exclude-standard -- \
  '*.rs' '*.ts' '*.tsx' '*.js' '*.mjs' '*.css' '*.html' '*.toml' '*.json' '*.yml' '*.yaml' '*.sh' \
  ':!:*.lock' ':!:**/package-lock.json' ':!:benchmarks/results/**')

status=0
for f in $files; do
  [ -f "$f" ] || continue
  # awk's length() counts characters, not bytes, under a UTF-8 locale.
  if ! LC_ALL=C.UTF-8 awk -v max="$MAX" -v file="$f" '
      length($0) > max { printf "%s:%d: %d characters\n", file, NR, length($0); bad = 1 }
      END { exit bad }' "$f"; then
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "Lines above must be at most $MAX characters." >&2
fi
exit "$status"
