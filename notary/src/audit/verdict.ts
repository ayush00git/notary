// Turns the individual checks into one decision about a claimed winner.
//
// The rules are fixed and simple on purpose, so anyone can predict the outcome
// from the checks:
//   blocked      - a check failed, or a check the decision depends on did not run
//   no_winner    - nothing failed, but Flagsmith is not calling any variant a winner
//   certifiable  - Flagsmith calls a winner and every check passed or only warned
// Warnings never block by themselves; they must be accepted by name at approval.

import type { CheckResult, VariantKey } from '../types.ts';

/** Checks that must actually have run before a result can be certified. */
export const REQUIRED_CHECKS = ['assignment', 'certified', 'srm'] as const;

export type Decision = 'certifiable' | 'blocked' | 'no_winner';

export interface Verdict {
  decision: Decision;
  /** Variants Flagsmith reports as winning on the primary metric. */
  winners: VariantKey[];
  /** Why the result is blocked, one short line each; the checks carry the detail. Empty otherwise. */
  blockers: string[];
  /** Ids of checks that warned; an approval has to accept them. */
  warnings: string[];
}

export function decideVerdict(winners: VariantKey[], checks: CheckResult[]): Verdict {
  const blockers: string[] = [];
  for (const check of checks) {
    if (check.status === 'fail') blockers.push(`Failed: ${check.title}.`);
  }
  for (const id of REQUIRED_CHECKS) {
    const check = checks.find((c) => c.id === id);
    if (!check) blockers.push(`The "${id}" check did not run.`);
    else if (check.status === 'skipped') blockers.push(`Could not be checked: ${check.title}.`);
  }
  const warnings = checks.filter((c) => c.status === 'warn').map((c) => c.id);

  let decision: Decision = 'certifiable';
  if (blockers.length > 0) decision = 'blocked';
  else if (winners.length === 0) decision = 'no_winner';
  return { decision, winners, blockers, warnings };
}
