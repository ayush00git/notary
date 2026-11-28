// Expected power of arm B (10% vs 18%, 300/arm) under Flagsmith inference as Notary reimplements it.
//   node stats/power-b.ts
import { inferTreatment } from '../notary/src/stats/flagsmith.ts';
import { createRng } from '../notary/src/stats/random.ts';
const rng = createRng(1); let wins = 0; const N = 10000;
for (let i = 0; i < N; i++) {
  const c = rng.binomial(300, 0.10), t = rng.binomial(300, 0.18);
  const inf = inferTreatment({ aggregation: 'occurrence', lowerIsBetter: false } as any, { n: 300, sum: c, sumSquares: c }, { n: 300, sum: t, sumSquares: t });
  if (inf && inf.chanceToWin > 0.95) wins++;
}
console.log(JSON.stringify({ power: wins / N, wins, N }));
