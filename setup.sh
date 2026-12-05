#!/usr/bin/env bash
# One command to set up the lead session: ./setup.sh  (./setup.sh --help for the options)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v python3 >/dev/null 2>&1; then
  echo "✗ python3 not found: install Python 3 (it runs the setup, the credential store and the Copilot bridge), then run ./setup.sh again." >&2
  exit 1
fi
exec python3 "$here/tools/setup.py" "$@"
