// Turns stats/runs/*.row.json into the markdown tables in STATS.md.
//   node stats/summarize.mjs > stats/tables.md

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('runs', import.meta.url));
const rows = readdirSync(DIR).filter((f) => f.endsWith('.row.json')).map((f) => JSON.parse(readFileSync(join(DIR, f), 'utf8')));
const byTag = (t) => rows.filter((r) => r.tag === t).sort((a, b) => a.seed - b.seed);

const pct = (x) => (x === null || x === undefined ? '–' : `${(100 * x).toFixed(1)}%`);
const rate = (sum, n) => (n ? `${sum}/${n} (${pct(sum / n)})` : '–');
const short = { pass: 'P', fail: '**F**', warn: 'W', skipped: 's' };
const decision = { certifiable: 'CERTIFIABLE', blocked: "DON'T SHIP", no_winner: 'NO WINNER' };

function cmp(r) { return r.certified?.comparisons?.[0] ?? null; }
function truth(r, arm) { const a = r.truth_by_arm?.[arm]; return a ? rate(a.published, a.users) : '–'; }
function reported(r, arm) { const a = r.reported?.arms?.[arm]; return a ? rate(a.sum, a.n) : '–'; }
function checks(r) { return ['assignment', 'certified', 'srm'].map((k) => short[r.checks[k]] ?? '?').join(' / '); }
function fsVerdict(c) { return c ? `${pct(c.reported.chanceToWin)} ${c.reported.verdict}` : '–'; }
function asAssigned(c) { return c ? `${pct(c.asAssigned.chanceToWin)} ${c.asAssigned.verdict}` : '–'; }
function removed(c) { return c ? `${pct(c.untrustedRemoved.chanceToWin)} ${c.untrustedRemoved.verdict}` : '–'; }
function matches(r) {
  const c = cmp(r);
  if (!c) return '?';
  const same = c.reported.n === c.asAssigned.n && Math.abs((c.reported.chanceToWin ?? 0) - (c.asAssigned.chanceToWin ?? 0)) < 1e-9;
  return same ? 'yes' : `**no** (n ${c.reported.n} vs ${c.asAssigned.n})`;
}
function srmP(r) { const p = r.srm?.pValue ?? r.srm?.p ?? null; return p === null ? '–' : p < 1e-4 ? p.toExponential(1) : p.toFixed(3); }
function exposedSplit(r) { const o = r.srm?.observed; return o ? `${o.control ?? 0} / ${o.write_prompt ?? 0}` : '–'; }

function table(tag, cols) {
  const head = `| ${cols.map((c) => c[0]).join(' | ')} |\n|${cols.map(() => '---').join('|')}|`;
  return [head, ...byTag(tag).map((r) => `| ${cols.map((c) => c[1](r)).join(' | ')} |`)].join('\n');
}

const base = [
  ['seed', (r) => r.seed],
  ['exp id', (r) => r.experiment_id],
  ['truth control', (r) => truth(r, 'control')],
  ['truth write_prompt', (r) => truth(r, 'write_prompt')],
  ['Flagsmith control', (r) => reported(r, 'control')],
  ['Flagsmith write_prompt', (r) => reported(r, 'write_prompt')],
  ['Flagsmith chance-to-win', (r) => fsVerdict(cmp(r))],
];

const out = [];
for (const [tag, extra] of [
  ['A', [['Notary rebuild = Flagsmith?', matches], ['exposed C / V', exposedSplit], ['SRM p', srmP], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['B', [['Notary as-assigned', (r) => asAssigned(cmp(r))], ['Notary rebuild = Flagsmith?', matches], ['SRM p', srmP], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['C1', [['Notary as-assigned', (r) => asAssigned(cmp(r))], ['exposed C / V', exposedSplit], ['SRM p', srmP], ['mismatch / multi-value', (r) => `${r.assignment?.counts?.mismatch ?? '?'} / ${r.assignment?.counts?.multi_value ?? '?'}`], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['C2', [['Notary as-assigned', (r) => asAssigned(cmp(r))], ['Notary untrusted-removed', (r) => removed(cmp(r))], ['exposed C / V', exposedSplit], ['SRM p', srmP], ['mismatch / multi-value', (r) => `${r.assignment?.counts?.mismatch ?? '?'} / ${r.assignment?.counts?.multi_value ?? '?'}`], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['C1fix', [['Notary rebuild = Flagsmith?', matches], ['exposed C / V', exposedSplit], ['SRM p', srmP], ['mismatch / multi-value', (r) => `${r.assignment?.counts?.mismatch ?? '?'} / ${r.assignment?.counts?.multi_value ?? '?'}`], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['C2fix', [['Notary rebuild = Flagsmith?', matches], ['exposed C / V', exposedSplit], ['SRM p', srmP], ['mismatch / multi-value', (r) => `${r.assignment?.counts?.mismatch ?? '?'} / ${r.assignment?.counts?.multi_value ?? '?'}`], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['T1', [['exposed C / V', exposedSplit], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
  ['T2', [['exposed C / V', exposedSplit], ['mismatch / multi-value', (r) => `${r.assignment?.counts?.mismatch ?? '?'} / ${r.assignment?.counts?.multi_value ?? '?'}`], ['assign / corrected / SRM', checks], ['verdict', (r) => decision[r.decision]]]],
]) {
  if (!byTag(tag).length) continue;
  out.push(`### ${tag}\n\n${table(tag, [...base, ...extra])}\n`);
  const rs = byTag(tag);
  const count = (f) => rs.filter(f).length;
  const v = (r) => cmp(r)?.reported.verdict;
  out.push(
    `${tag} totals: ${rs.length} runs; verdicts ` +
      Object.entries(decision).map(([k, label]) => `${label} ${count((r) => r.decision === k)}`).join(', ') +
      `; Flagsmith said winning ${count((r) => v(r) === 'winning')}, losing ${count((r) => v(r) === 'losing')}, inconclusive ${count((r) => v(r) === 'inconclusive')}` +
      `; check fails: assignment ${count((r) => r.checks.assignment === 'fail')}, corrected ${count((r) => r.checks.certified === 'fail')}, SRM ${count((r) => r.checks.srm === 'fail')}` +
      `; user errors ${rs.reduce((s, r) => s + r.user_errors, 0)}; non-zero Conduit exits ${count((r) => r.conduit_exit !== 0)}.\n`,
  );
}
console.log(out.join('\n'));
