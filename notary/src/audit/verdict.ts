// Turns the individual checks into one decision about a claimed winner.
//
// The rules are fixed and simple on purpose, so anyone can predict the outcome
// from the checks:
//   blocked      - a check failed for the experiment as a whole, a check the
//                  decision depends on did not run, or every variant Flagsmith
//                  calls a winner is ruled out
//   no_winner    - nothing blocks, but Flagsmith is not calling any variant a winner
//   certifiable  - Flagsmith calls a winner that no check rules out
// A failure that concerns particular variants (a breached guardrail) rules out
// those variants only. Warnings never block by themselves; they must be
// accepted by name at approval.

import type { CheckResult, VariantKey } from '../types.ts';

/** Checks that must actually have run before a result can be certified. */
export const REQUIRED_CHECKS = ['assignment', 'certified', 'srm'] as const;

export type Decision = 'certifiable' | 'blocked' | 'no_winner';

export interface Verdict {
  decision: Decision;
  /** Variants Flagsmith reports as winning on the primary metric and that no check rules out. */
  winners: VariantKey[];
  /** Variants a failed check rules out, whatever Flagsmith reports for them. */
  disqualified: { variant: VariantKey; reason: string }[];
  /** Why the result is blocked, one short line each; the checks carry the detail. Empty otherwise. */
  blockers: string[];
  /** Ids of checks that warned; an approval has to accept them. */
  warnings: string[];
}

/** `reportedWinners` are the variants Flagsmith calls winning on the primary metric. */
export function decideVerdict(reportedWinners: VariantKey[], checks: CheckResult[]): Verdict {
  const blockers: string[] = [];
  const disqualified: Verdict['disqualified'] = [];
  for (const check of checks) {
    if (check.status !== 'fail') continue;
    if (check.affects && check.affects.length > 0) {
      for (const variant of check.affects) disqualified.push({ variant, reason: check.title });
    } else {
      blockers.push(`Failed: ${check.title}.`);
    }
  }
  for (const id of REQUIRED_CHECKS) {
    const check = checks.find((c) => c.id === id);
    if (!check) blockers.push(`The "${id}" check did not run.`);
    else if (check.status === 'skipped') blockers.push(`Could not be checked: ${check.title}.`);
  }
  const warnings = checks.filter((c) => c.status === 'warn').map((c) => c.id);
  const ruledOut = new Set(disqualified.map((d) => d.variant));
  const winners = reportedWinners.filter((variant) => !ruledOut.has(variant));
  if (blockers.length === 0 && reportedWinners.length > 0 && winners.length === 0) {
    blockers.push(`Every variant Flagsmith calls a winner is ruled out: ${reportedWinners.join(', ')}.`);
  }

  let decision: Decision = 'certifiable';
  if (blockers.length > 0) decision = 'blocked';
  else if (winners.length === 0) decision = 'no_winner';
  return { decision, winners, disqualified, blockers, warnings };
}
