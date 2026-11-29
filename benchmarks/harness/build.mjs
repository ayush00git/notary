// Inlines CSS, helpers and data into the two pages.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const read = (p) => readFileSync(join(HERE, p), 'utf8');
const css = read('common.css'), common = read('common.js'), data = read('data.json');
const fw = read('falsewin-new.json');

// Reproducibility of the baseline: original reports vs the old version re-audited now.
const key = (r) => JSON.stringify([
  r.verdict.decision,
  r.checks.map((c) => [c.id, c.status]),
  r.checks.find((c) => c.id === 'certified')?.evidence?.comparisons?.[0]?.asAssigned?.chanceToWin ?? null,
]);
let identical = 0, total = 0;
for (const f of readdirSync(join(HERE, 'reaudit/stats/runs')).filter((n) => n.endsWith('.report.json'))) {
  const orig = JSON.parse(read(`reaudit/stats/runs/${f}`));
  const now = JSON.parse(read(`reaudit/out/${orig.experiment.id}.old.json`));
  total += 1; if (key(orig) === key(now)) identical += 1;
}
const repro = JSON.stringify({ identical, total });

mkdirSync(join(HERE, 'out'), { recursive: true });
const fillIn = (page) => read(page).replace('/*CSS*/', () => css).replace('/*COMMON*/', () => common)
  .replace('/*DATA*/', () => data).replace('/*FW*/', () => fw).replace('/*REPRO*/', () => repro);
writeFileSync(join(HERE, 'out/notary-v2-benchmark.html'), fillIn('page-new.html'));
writeFileSync(join(HERE, 'out/notary-old-vs-new.html'), fillIn('page-compare.html'));
console.log(`built; baseline reproduced ${identical}/${total}`);
