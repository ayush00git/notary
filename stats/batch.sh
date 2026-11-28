#!/usr/bin/env bash
# Runs the whole sample, two experiments at a time.
#   A  correct instrumentation, equal true rates (10% / 10%)       seeds 1-16
#   B  correct instrumentation, real winner     (10% / 18%)       seeds 101-116
#   C1 wrong-event bug (stats/bugs/wrong-event.patch), 10% / 10%   seeds 201-210
#   C2 fallback bug    (stats/bugs/fallback.patch),    10% / 10%   seeds 301-310
# Usage: BUG_APPS=<dir holding conduit-wrong-event and conduit-fallback builds> stats/batch.sh
set -uo pipefail
cd "$(dirname "$0")/.."
set -a; source infra/flagsmith.env; set +a
EQ=control=0.1,write_prompt=0.1
WIN=control=0.1,write_prompt=0.18
jobs=()
for s in $(seq 1 16);    do jobs+=("A $s conduit $EQ"); done
for s in $(seq 101 116); do jobs+=("B $s conduit $WIN"); done
for s in $(seq 201 210); do jobs+=("C1 $s $BUG_APPS/conduit-wrong-event $EQ"); done
for s in $(seq 301 310); do jobs+=("C2 $s $BUG_APPS/conduit-fallback $EQ"); done

run_one() {
  set -- $1
  [ -f "stats/runs/$1-seed$2.row.json" ] && return 0
  node stats/run.mjs --tag "$1" --seed "$2" --app "$3" --rates "$4" 2>>stats/runs/batch.stderr.log | tail -1
}
export -f run_one
printf '%s\n' "${jobs[@]}" | xargs -P 2 -I{} bash -c 'run_one "{}"'
echo BATCH DONE
