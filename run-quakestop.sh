#!/usr/bin/env bash
# The console's first-run step: ./run-quakestop.sh from app/. See scripts/run-quakestop.sh.
exec bash "$(cd "$(dirname "$0")" && pwd)/scripts/run-quakestop.sh" "$@"
