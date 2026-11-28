#!/usr/bin/env bash
# Fresh sample for the improved Notary (seeds disjoint from the first benchmark).
#   A  correct, 10% / 10%   seeds 17-32      B  correct, 10% / 18%   seeds 117-132
#   C1 wrong-event bug      seeds 221-230    C2 fallback bug         seeds 321-330
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
set -a; source /home/user/notary/infra/flagsmith.env; set +a
EQ=control=0.1,write_prompt=0.1
WIN=control=0.1,write_prompt=0.18
jobs=()
for s in $(seq 17 32);   do jobs+=("A $s $APPS/conduit-wt/conduit $EQ"); done
for s in $(seq 117 132); do jobs+=("B $s $APPS/conduit-wt/conduit $WIN"); done
for s in $(seq 221 230); do jobs+=("C1 $s $APPS/conduit-wrong-event $EQ"); done
for s in $(seq 321 330); do jobs+=("C2 $s $APPS/conduit-fallback $EQ"); done
run_one() {
  set -- $1
  [ -f "$HERE/runs/$1-seed$2.row.json" ] && return 0
  node "$HERE/run.mjs" --tag "$1" --seed "$2" --app "$3" --rates "$4" --out-dir "$HERE/runs" 2>>"$HERE/runs/batch.stderr.log" | tail -1
}
export -f run_one; export HERE
mkdir -p "$HERE/runs"
printf '%s\n' "${jobs[@]}" | xargs -P 2 -I{} bash -c 'run_one "{}"'
echo BATCH DONE
