#!/usr/bin/env bash
# Runs Notary's end-to-end demo, one stage at a time.
#
#   ./demo.sh prepare     check everything is in place and start the store
#   ./demo.sh act1        the store: false win, audit, containment, diagnosis, fix tried out
#   ./demo.sh apply-fix   put the agent's fixes into the working tree (rehearsal only)
#   ./demo.sh act2        fixed store, a button that really is better: certifiable
#   ./demo.sh act3        the offers service: a different bug, found and fixed the same way
#   ./demo.sh act3b       fixed offers service: two winners, one of them breaks payments
#   ./demo.sh reset       take the fixes back out and stop the store
#   ./demo.sh all         prepare, act1, apply-fix, act2, act3, apply-fix, act3b
#
# The planted truth:
#   act1   both buttons convert the same. The store reports some shoppers under
#          the wrong button, so Flagsmith shows a winner that is not real.
#   act2   "Buy now" really converts three times as well. Three times, because at
#          600 shoppers Flagsmith's test certifies a doubling in only about 6 runs
#          out of 7.
#   act3   free shipping triples purchases and 10% off changes nothing. The
#          service counts control shoppers only once they reach checkout, so
#          Flagsmith shows no winner and 10% off as a loser.
#   act3b  10% off now doubles purchases too, but 7% of its shoppers hit a
#          payment error that nobody else hits.
#
# Before a fix is offered, Notary type-checks it and runs a fresh experiment
# through a patched copy of the application. Two steps are a person's and are
# never run by this script: merging a fix, and approving and shipping a winner.
# The script prints the commands.
#
# The store's traffic drives real Chrome windows, about three minutes for 600
# shoppers. The offers service takes seconds. Outputs are kept in
# notary/reports/demo/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STORE="$ROOT/demo-app"
OFFERS="$ROOT/demo-offers"
NOTARY="$ROOT/notary"
OUT="$NOTARY/reports/demo"
STATE="$OUT/state.env"
STORE_URL="http://localhost:5173"
export SHOPPERS="${SHOPPERS:-600}"
export SEED="${SEED:-7}"
OFFER_SHOPPERS="${OFFER_SHOPPERS:-900}"
CONTAIN_TO="${CONTAIN_TO:-10}"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf 'demo: %s\n' "$*" >&2; exit 1; }
notary() { (cd "$NOTARY" && node src/cli.ts "$@"); }
# The diagnosis is the one step that calls a model, so only it is given the API key.
diagnose() { (cd "$NOTARY" && node --env-file="$ROOT/.env" src/cli.ts diagnose "$@"); }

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
  [[ -d "$STORE/node_modules" && -d "$NOTARY/node_modules" && -d "$OFFERS/node_modules" ]] \
    || fail "run npm install in demo-app/, demo-offers/ and notary/"
  [[ -f "$STORE/.env.local" ]] || fail "demo-app/.env.local is missing; see demo-app/README.md"
  [[ -f "$ROOT/.env" ]] || fail ".env with ANTHROPIC_API_KEY is missing; the diagnosis step needs it"
  git -C "$ROOT" diff --quiet -- demo-app/src demo-offers/src \
    || fail "demo-app/src or demo-offers/src has uncommitted changes; the demo starts from the committed code (./demo.sh reset)"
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
  # Fixes left by an earlier run must not be applied to this one.
  rm -f "$OUT"/fix.* "$OUT"/offers-fix.*
  echo "Flagsmith and the store are up. Outputs go to notary/reports/demo/."
}

# Runs one experiment through the offers service as it stands in the working tree.
# Arguments go to its traffic. Sets EXPERIMENT.
run_offers() {
  local stage="$1"; shift
  echo "Sending $OFFER_SHOPPERS shoppers through the offers service..."
  EXPERIMENT="$( (cd "$OFFERS" && node scripts/run.mjs --users "$OFFER_SHOPPERS" --seed "$SEED" \
      --out "$OUT/$stage-ledger.json" "$@") 2> "$OUT/$stage-run.log" | tail -n 1)"
  [[ "$EXPERIMENT" =~ ^[0-9]+$ ]] || fail "the offers run failed; see notary/reports/demo/$stage-run.log"
}

review_fix() {
  say "Your step: review the fix"
  echo "  git show $1"
  echo "To accept it:    git merge --ff-only $1"
  echo "For a rehearsal: ./demo.sh apply-fix   (changes the working tree only)"
}

act1() {
  load_env
  say "Act 1: the store as it is. Truth: both buttons convert the same."
  run_experiment act1
  remember ACT1_EXPERIMENT "$EXPERIMENT"

  say "Notary audits the result and contains the experiment"
  # Exit code 1 means "don't ship", which is the expected outcome here.
  notary guard "$EXPERIMENT" --contain-to "$CONTAIN_TO" --out reports/demo/act1-audit.json || [[ $? -eq 1 ]]

  say "The agent looks for the cause, then its fix is tried on a patched copy of the store"
  local branch="notary/fix-experiment-$EXPERIMENT"
  # The rerun sends the same shoppers through the patched copy. With no real
  # difference Flagsmith still names a winner by chance in about 1 run in 80.
  diagnose reports/demo/act1-audit.json --repo "$STORE/src" --app "$STORE" \
      --check "npx tsc --noEmit" --rerun "node scripts/rerun.mjs" \
      --attempts 3 --out reports/demo/fix --branch "$branch"
  remember FIX_BRANCH "$branch"
  review_fix "$branch"
}

# Applies a patch unless the working tree already has it.
apply_patch() {
  [[ -f "$1" ]] || return 0
  if git -C "$ROOT" apply --reverse --check "$1" 2>/dev/null; then return 0; fi
  git -C "$ROOT" apply "$1"
}

apply_fix() {
  load_env
  [[ -f "$OUT/fix.patch" || -f "$OUT/offers-fix.patch" ]] || fail "there is no fix yet; run ./demo.sh act1 or act3 first"
  apply_patch "$OUT/fix.patch"
  apply_patch "$OUT/offers-fix.patch"
  say "The agent's fixes are in the working tree (not committed)"
  git -C "$ROOT" --no-pager diff --stat -- demo-app/src demo-offers/src
  sleep 3 # give the store's dev server a moment to reload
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

act3() {
  load_env
  say "Act 3: the offers service, three offers. Truth: free shipping triples purchases, 10% off does nothing."
  run_offers act3
  remember ACT3_EXPERIMENT "$EXPERIMENT"

  say "Notary audits the result and contains the experiment"
  notary guard "$EXPERIMENT" --contain-to "$CONTAIN_TO" --out reports/demo/act3-audit.json || [[ $? -eq 1 ]]

  say "The agent looks for the cause, then its fix is tried on a patched copy of the service"
  local branch="notary/fix-experiment-$EXPERIMENT"
  diagnose reports/demo/act3-audit.json --repo "$OFFERS/src" --app "$OFFERS" \
      --check "npx tsc --noEmit" --rerun "node scripts/run.mjs --users $OFFER_SHOPPERS --seed $SEED" \
      --attempts 3 --out reports/demo/offers-fix --branch "$branch"
  remember OFFERS_FIX_BRANCH "$branch"
  review_fix "$branch"
}

act3b() {
  load_env
  say "Act 3, on the fixed service. Truth: both offers sell more, but 10% off breaks payments for 7% of its shoppers."
  run_offers act3b --buy ten_off=0.2 --error ten_off=0.07
  remember ACT3B_EXPERIMENT "$EXPERIMENT"
  say "Notary audits it"
  notary audit "$EXPERIMENT" --out reports/demo/act3b-audit.json \
    || fail "the audit was not certifiable; read the report above"

  say "Your step: approve and ship the offer that was not ruled out"
  echo "  cd notary && source ../infra/flagsmith.env"
  echo "  node src/cli.ts approve reports/demo/act3b-audit.json --variant free_shipping --by \"\$USER\""
  echo "  node src/cli.ts ship reports/demo/act3b-audit.certificate.json --report reports/demo/act3b-audit.json"
}

reset() {
  load_env
  git -C "$ROOT" checkout -- demo-app/src demo-offers/src
  local pid
  pid="$(ss -ltnp 2>/dev/null | grep ':5173 ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)"
  [[ -n "$pid" ]] && kill "$pid" && echo "Store stopped."
  echo "demo-app/src and demo-offers/src are back to the committed versions."
  local branch
  for branch in "${FIX_BRANCH:-}" "${OFFERS_FIX_BRANCH:-}"; do
    [[ -n "$branch" ]] && echo "A fix branch is still there: git branch -D $branch"
  done
  return 0
}

case "${1:-}" in
  prepare) prepare ;;
  act1) act1 ;;
  apply-fix) apply_fix ;;
  act2) act2 ;;
  act3) act3 ;;
  act3b) act3b ;;
  reset) reset ;;
  all) prepare; act1; apply_fix; act2; act3; apply_fix; act3b ;;
  *) sed -n '2,33p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 64 ;;
esac
