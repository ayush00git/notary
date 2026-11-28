// Builds data.json for the two pages from real audit reports only.
//   reaudit: the first benchmark's experiments (exp 3-60), audited by both versions with --no-refresh
//   fresh:   new experiments from batch.sh, audited by the new version (refresh) then the old (--no-refresh)
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const load = (p) => JSON.parse(readFileSync(p, 'utf8'));

function summarize(report) {
  const check = (id) => report.checks.find((c) => c.id === id);
  const cmp = check('certified')?.evidence?.comparisons?.[0];
  const q = check('quarantine')?.evidence;
  const f = check('fragility')?.evidence?.arms?.[0];
  return {
    decision: report.verdict.decision,
    warnings: report.verdict.warnings,
    checks: Object.fromEntries(report.checks.map((c) => [c.id, c.status])),
    reportedChance: cmp?.reported?.chanceToWin ?? null,
    reportedVerdict: cmp?.reported?.verdict ?? null,
    asAssignedChance: cmp?.asAssigned?.chanceToWin ?? null,
    asAssignedVerdict: cmp?.asAssigned?.verdict ?? null,
    mismatch: check('assignment')?.evidence?.counts?.mismatch ?? null,
    multiValue: check('assignment')?.evidence?.counts?.multi_value ?? null,
    quarantineP: q?.pValue ?? null,
    quarantined: q?.quarantined ?? null,
    quarantinedConverted: q?.quarantinedConverted ?? null,
    quarantinedRate: q?.quarantinedRate ?? null,
    othersRate: q?.othersRate ?? null,
    fragilityIndex: f?.fragilityIndex ?? null,
  };
}

const rows = [];
// Re-audit of the first benchmark
const R = join(HERE, 'reaudit');
for (const { id, tag, seed } of load(join(R, 'ids.json'))) {
  rows.push({ set: 'original', id, tag, seed, old: summarize(load(join(R, 'out', `${id}.old.json`))), new: summarize(load(join(R, 'out', `${id}.new.json`))) });
}
// Fresh batch
const F = join(HERE, 'runs');
if (existsSync(F)) {
  for (const f of readdirSync(F).filter((n) => n.endsWith('.row.json'))) {
    const row = load(join(F, f));
    const base = f.replace('.row.json', '');
    rows.push({
      set: 'fresh', id: row.experiment_id, tag: row.tag, seed: row.seed, truth: row.truth_by_arm, userErrors: row.user_errors,
      old: summarize(load(join(F, `${base}.old.report.json`))), new: summarize(load(join(F, `${base}.new.report.json`))),
    });
  }
}
rows.sort((a, b) => a.id - b.id);

const SCEN = ['A', 'B', 'C1', 'C2'];
function stats(set, version) {
  const out = {};
  for (const tag of SCEN) {
    const rs = rows.filter((r) => r.set === set && r.tag === tag).map((r) => r[version]);
    if (!rs.length) continue;
    const n = (f) => rs.filter(f).length;
    out[tag] = {
      runs: rs.length,
      certifiable: n((r) => r.decision === 'certifiable'),
      certifiableClean: n((r) => r.decision === 'certifiable' && r.warnings.length === 0),
      certifiableWarned: n((r) => r.decision === 'certifiable' && r.warnings.length > 0),
      noWinner: n((r) => r.decision === 'no_winner'),
      blocked: n((r) => r.decision === 'blocked'),
      flagsmithWinning: n((r) => r.reportedVerdict === 'winning'),
      correctedWinning: n((r) => r.asAssignedVerdict === 'winning'),
      quarantineFail: n((r) => r.checks.quarantine === 'fail'),
      fragilityWarn: n((r) => r.checks.fragility === 'warn'),
      assignmentFail: n((r) => r.checks.assignment === 'fail'),
      srmFail: n((r) => r.checks.srm === 'fail'),
      certifiedFail: n((r) => r.checks.certified === 'fail'),
    };
  }
  return out;
}

const data = {
  generatedAt: new Date().toISOString(),
  rows,
  stats: Object.fromEntries(['original', 'fresh'].map((set) => [set, { old: stats(set, 'old'), new: stats(set, 'new') }])),
};
writeFileSync(join(HERE, 'data.json'), JSON.stringify(data));
console.log(JSON.stringify(data.stats, null, 1));
