#!/usr/bin/env bash
# Shared local/CI entry point. A failed sync must never publish unvalidated data.
set -euo pipefail
cd "$(dirname "$0")/.."

run_tests() {
  npm run format:check
  python -m unittest discover -s tests -v
  node --test tests/*.mjs
  ruff format --check tools tests
  ruff check tools tests
  for file in web/*.js tools/*.mjs dist/site.js dist/results-page.js; do
    node --check "$file"
  done
  node --check src/worker.mjs
}

case "${1:-}" in
  schedule) python tools/sync_schedule.py ;;
  competitions) python tools/sync_competitions.py ;;
  penalties) python tools/sync_penalties.py ;;
  china) python tools/sync_china.py ;;
  entries) python tools/sync_distance_entries.py ;;
  standings)
    python tools/sync_world_tour.py
    python tools/sync_junior_isu.py --standings-only
    python tools/quota_engine.py
    node tools/build_quota_roster.mjs --skip-backtest
    ;;
  build)
    python tools/build.py
    node tools/archive-forecasts.mjs
    ;;
  test) npm ci --ignore-scripts; run_tests ;;
  test-installed) run_tests ;;
  all)
    python -m pip install -r requirements.txt
    # An unexpected error aborts publication. Safe source refusals exit 0 and
    # keep the previous trusted version of the affected source.
    python tools/sync_schedule.py
    python tools/sync_competitions.py
    python tools/sync_penalties.py
    python tools/sync_china.py
    python tools/sync_distance_entries.py
    python tools/sync_world_tour.py
    python tools/sync_junior_isu.py --standings-only
    python tools/quota_engine.py
    node tools/build_quota_roster.mjs --skip-backtest
    python tools/build.py
    node tools/archive-forecasts.mjs
    npm ci --ignore-scripts
    run_tests
    ;;
  *)
    echo "Usage: bash tools/ci_run.sh {schedule|competitions|penalties|china|entries|standings|build|test|test-installed|all}" >&2
    exit 2
    ;;
esac
