#!/usr/bin/env bash
# Runs Notary's end-to-end demo on the demo store, one stage at a time.
#
#   ./demo.sh prepare     check everything is in place and start the store
#   ./demo.sh act1        buggy store: false win, audit, containment, diagnosis
#   ./demo.sh apply-fix   put the agent's fix into the working tree (rehearsal only)
#   ./demo.sh act1b       fixed store, same truth: there should be no winner
#   ./demo.sh act2        fixed store, a button that really is better: certifiable
#   ./demo.sh reset       take the fix back out and stop the store
#   ./demo.sh all         prepare, act1, apply-fix, act1b, act2
#
# The planted truth: in act1 and act1b both buttons convert the same; in act2
# "Buy now" really converts three times as well. Three times, because at 600
# shoppers Flagsmith's test certifies a doubling in only about 6 runs out of 7.
#
# Two steps are a person's and are never run by this script: merging the fix,
# and approving and shipping the winner. The script prints the commands.
#
# Each traffic stage drives 600 shoppers through real Chrome windows and takes
# about three minutes. Outputs are kept in notary/reports/demo/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STORE="$ROOT/demo-app"
NOTARY="$ROOT/notary"
OUT="$NOTARY/reports/demo"
STATE="$OUT/state.env"
STORE_URL="http://localhost:5173"
SHOPPERS="${SHOPPERS:-600}"
SEED="${SEED:-7}"
CONTAIN_TO="${CONTAIN_TO:-10}"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf 'demo: %s\n' "$*" >&2; exit 1; }
notary() { (cd "$NOTARY" && node src/cli.ts "$@"); }

load_env() {
  [[ -f "$ROOT/infra/flagsmith.env" ]] || fail "infra/flagsmith.env is missing; run infra/bootstrap.sh"
  set -a; source "$ROOT/infra/flagsmith.env"; set +a
  mkdir -p "$OUT" "$STORE/runs"
  [[ -f "$STATE" ]] && source "$STATE"
  return 0
}

remember() { echo "$1=$2" >> "$STATE"; }

# Creates a fresh experiment and sends shoppers through the store.
# $1 = stage name, remaining arguments go to the traffic script.
run_experiment() {
  local stage="$1"; shift
  (cd "$STORE" && npm run -s setup) > "$OUT/$stage-setup.json"
  local flag experiment
  flag="$(jq -r .flag "$OUT/$stage-setup.json")"
  experiment="$(jq -r .experiment_id "$OUT/$stage-setup.json")"
  echo "Experiment $experiment on flag $flag. Sending $SHOPPERS shoppers (about 3 minutes)..."
  (cd "$STORE" && npm run -s traffic -- --flag "$flag" --users "$SHOPPERS" --seed "$SEED" \
      --out "$OUT/$stage-ledger.json" "$@") | jq -c '.totals'
  EXPERIMENT="$experiment"
}

prepare() {
  load_env
  say "Checking the setup"
  [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$FLAGSMITH_API_URL/health/liveness/")" == 200 ]] \
    || fail "Flagsmith is not answering at $FLAGSMITH_API_URL; start it with: (cd infra && docker compose -p flagsmith up -d)"
  [[ -d "$STORE/node_modules" && -d "$NOTARY/node_modules" ]] || fail "run npm install in demo-app/ and notary/"
  [[ -f "$STORE/.env.local" ]] || fail "demo-app/.env.local is missing; see demo-app/README.md"
  [[ -f "$ROOT/.env" ]] || fail ".env with ANTHROPIC_API_KEY is missing; the diagnosis step needs it"
  git -C "$ROOT" diff --quiet -- demo-app/src \
    || fail "demo-app/src has uncommitted changes; the demo starts from the committed store (./demo.sh reset)"
  if [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$STORE_URL/")" != 200 ]]; then
    echo "Starting the store..."
    (cd "$STORE" && nohup npm run dev > runs/dev.log 2>&1 &)
    for _ in $(seq 1 30); do
      [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$STORE_URL/")" == 200 ]] && break
      sleep 1
    done
  fi
  [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$STORE_URL/")" == 200 ]] || fail "the store did not start; see demo-app/runs/dev.log"
  : > "$STATE"
  echo "Flagsmith and the store are up. Outputs go to notary/reports/demo/."
}

act1() {
  load_env
  say "Act 1: the store as it is. Truth: both buttons convert the same."
  run_experiment act1
  remember ACT1_EXPERIMENT "$EXPERIMENT"

  say "Notary audits the result and contains the experiment"
  # Exit code 1 means "don't ship", which is the expected outcome here.
  notary guard "$EXPERIMENT" --contain-to "$CONTAIN_TO" --out reports/demo/act1-audit.json || [[ $? -eq 1 ]]

  say "The agent looks for the cause in the store's source"
  local branch="notary/fix-experiment-$EXPERIMENT"
  (cd "$NOTARY" && node --env-file="$ROOT/.env" src/cli.ts diagnose reports/demo/act1-audit.json \
      --repo "$STORE/src" --out reports/demo/fix --branch "$branch")
  remember FIX_BRANCH "$branch"

  say "Your step: review the fix"
  echo "  git show $branch"
  echo "To accept it:    git merge --ff-only $branch"
  echo "For a rehearsal: ./demo.sh apply-fix   (changes the working tree only)"
}

apply_fix() {
  load_env
  [[ -f "$OUT/fix.patch" ]] || fail "there is no fix yet; run ./demo.sh act1 first"
  git -C "$ROOT" apply "$OUT/fix.patch"
  say "The agent's fix is in the working tree (not committed)"
  git -C "$ROOT" --no-pager diff --stat -- demo-app/src
  sleep 3 # give the store's dev server a moment to reload
}

act1b() {
  load_env
  say "Act 1, re-run on the fixed store. Truth unchanged: both buttons convert the same."
  run_experiment act1b
  remember ACT1B_EXPERIMENT "$EXPERIMENT"
  say "Notary audits the clean run"
  # Exit code 2 means "no winner", which is the truth here. With no real
  # difference Flagsmith still names a winner by chance in about 1 run in 80.
  local code=0
  notary audit "$EXPERIMENT" --out reports/demo/act1b-audit.json || code=$?
  [[ $code -eq 2 ]] || fail "the re-run did not come out as 'no winner' (exit code $code); read the report above"
}

act2() {
  load_env
  say "Act 2: a button that really is better. Truth: \"Buy now\" converts three times as well."
  run_experiment act2 --lift-buy-now 3
  remember ACT2_EXPERIMENT "$EXPERIMENT"
  say "Notary audits it"
  notary audit "$EXPERIMENT" --out reports/demo/act2-audit.json \
    || fail "the audit was not certifiable; read the report above"

  say "Your step: approve and ship"
  echo "  cd notary && source ../infra/flagsmith.env"
  echo "  node src/cli.ts approve reports/demo/act2-audit.json --variant buy_now --by \"\$USER\""
  echo "  node src/cli.ts ship reports/demo/act2-audit.certificate.json --report reports/demo/act2-audit.json"
}

reset() {
  load_env
  git -C "$ROOT" checkout -- demo-app/src
  local pid
  pid="$(ss -ltnp 2>/dev/null | grep ':5173 ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)"
  [[ -n "$pid" ]] && kill "$pid" && echo "Store stopped."
  echo "demo-app/src is back to the committed version."
  [[ -n "${FIX_BRANCH:-}" ]] && echo "The fix branch is still there: git branch -D $FIX_BRANCH"
  return 0
}

case "${1:-}" in
  prepare) prepare ;;
  act1) act1 ;;
  apply-fix) apply_fix ;;
  act1b) act1b ;;
  act2) act2 ;;
  reset) reset ;;
  all) prepare; act1; apply_fix; act1b; act2 ;;
  *) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 64 ;;
esac
