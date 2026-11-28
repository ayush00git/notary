# Notary

**Your Flagsmith A/B test says a variant won. Notary checks whether you can believe it, before you ship.**

Built for [Toggle Wars](https://wemakedevs.org), the Flagsmith Experimentation Hackathon — Track 02, AI Agents and Feature Flags.

---

## The problem

Flagsmith runs your experiment and reports a winner. But it trusts whatever your app tells it about who saw which variant. One instrumentation bug — a flag read before it loaded, an exposure logged at the wrong moment — and Flagsmith will confidently crown a winner that isn't real. Ship it, and you've rolled a worse experience out to everyone on the strength of a number nobody checked.

Notary is the check between **"Flagsmith says B won"** and **"ship B to everyone."**

## What it does

Given a running experiment, Notary:

1. **Recomputes the truth.** It asks Flagsmith's own bucketing which variant each identity was really assigned, rebuilds the results from the raw event rows, and compares them with what Flagsmith reported.
2. **Runs a battery of checks** — reported-vs-assigned variants, the result recomputed on corrected data, sample ratio, multiple-comparisons correction, guardrail metrics Flagsmith is blind to, and a false-win-rate simulation.
3. **Gives one verdict:** `CERTIFIABLE`, `DON'T SHIP`, or `NO WINNER`.
4. **Contains the damage.** If the result can't be trusted, it lowers the experiment's rollout (never raises it, never pauses) so fewer users get an unproven variant while someone looks.
5. **Finds the cause.** An AI agent reads the application's source, locates the bug from the audit evidence, and proposes the smallest fix — on a branch, for a human to review. Before offering a fix it tries it: it type-checks the patched app and runs a fresh experiment through a throwaway copy, and only keeps a fix that makes the audit pass.
6. **Leaves the decision to a person.** Approving and shipping a winner happen only when a human types the approval at a terminal. Notary cannot ship anything by itself.

## How Flagsmith is used

Flagsmith is the heart of this, not a backdrop:

- **Experiments (beta)** are the subject. Notary reads them through the **admin API** — the experiment, its split, its metrics, and the on-demand results.
- **Bucketing** is recomputed with the **Flagsmith Node SDK's** own local evaluation engine, so Notary's idea of who-got-what is Flagsmith's, not a reimplementation.
- **Raw events** (`$flag_exposure` and conversions) are read from Flagsmith's Postgres to rebuild the results from scratch.
- **Containment** lowers an experiment's rollout through the admin API; **shipping** completes the experiment with the approved variant.
- **The MCP server** exposes all of this to any AI agent (see below).

Everything points back at Flagsmith; Notary adds the layer of doubt that experimentation needs before a human acts on a result.

## Quickstart

You need Docker, Node 24+, and `jq`.

```bash
# 1. Bring up a local Flagsmith and seed it
cd infra
docker compose -p flagsmith up -d
./bootstrap.sh          # creates the org, project, environments, keys → infra/flagsmith.env

# 2. Install
cd ../notary     && npm install
cd ../demo-app   && npm install
cd ../demo-offers && npm install

# 3. Audit an experiment
cd ../notary
source ../infra/flagsmith.env
node src/cli.ts audit <experiment id>
```

The audit prints what Flagsmith reports, every check, and the verdict. Its exit code is `0` certifiable, `1` don't ship, `2` no winner.

```
notary audit <id>                         check an experiment
notary guard <id> --contain-to <pct>      audit, and lower the rollout if it fails
notary diagnose <report> --repo <dir>     find the cause and draft a fix
notary approve <report> --variant <key> --by <name>   a person signs off (terminal only)
notary ship <certificate> --report <report>           complete the experiment
```

## See it end to end

```bash
./demo.sh all
```

This runs the whole story on two demo apps in about 13 minutes:

- **A storefront** (`demo-app/`, React) with a planted tracking bug. Flagsmith calls a tied button a 99% winner; Notary blocks it, cuts the rollout, and the agent fixes the one bad line. A re-run on the fixed store comes back inconclusive — correctly. Then a genuinely better button is certified.
- **An offers service** (`demo-offers/`, Node) with a *different* bug and a three-way test with a guardrail. Here the reported variants are all correct, so a different check catches it. One offer really wins; another sells more but quietly breaks payments, and Notary rules just that one out while certifying the other.

Two steps are always a person's and the script never does them: merging a fix and approving a winner. Run `./demo.sh` with no argument to see the stages, and [`exp.md`](exp.md) for a hands-on walkthrough.

## Tested on a real app

Beyond the demo apps, Notary was tested against the open-source RealWorld "Conduit" app across 56 experiments. It caught every planted instrumentation bug, including 10 runs where Flagsmith reported a 97–99.9% false winner, and never blocked a correctly instrumented experiment. The weaknesses found are written up too. See [`REAL_APP_TEST.md`](REAL_APP_TEST.md).

## Use it from an AI agent (MCP)

Notary is also an MCP server, so an agent like Claude Code or Cursor can ask whether an experiment can be trusted:

```json
{
  "mcpServers": {
    "notary": {
      "command": "node",
      "args": ["--env-file=infra/flagsmith.env", "notary/src/mcp/server.ts"]
    }
  }
}
```

Four tools: `list_experiments`, `audit_experiment`, `contain_experiment`, `failure_evidence`. There is deliberately **no** tool to approve, ship, or raise a rollout — those stay with a person.

## Layout

```
notary/       the tool: checks, audit, verdict, containment, the agent, the gate, the MCP server
demo-app/     a React storefront with a planted exposure bug
demo-offers/  a Node offers service with a different bug, three arms, and a guardrail
infra/        docker-compose + a bootstrap script for a local Flagsmith
demo.sh       the end-to-end demo
exp.md        a step-by-step walkthrough
```

Written in TypeScript, run directly on Node 24. `cd notary && npm test` runs the suite.

## What it doesn't do

- It reads raw event rows, so it needs a **self-hosted** Flagsmith; Flagsmith Cloud exposes only totals.
- A **completed** experiment can't be audited — Flagsmith removes its rollout, so assignments can't be recomputed.
- The agent is a drafting aid, checked against reality but not infallible; a human reviews every fix.
- The approval is a recorded sign-off, not a cryptographic signature.

Known rough edges are tracked honestly as the project grows.

## License

[Apache License 2.0](LICENSE).

---

Built with Flagsmith, the Flagsmith Node SDK, the Anthropic API, and the Model Context Protocol.
