// Prints an audit report as plain text for a terminal.

import { verdictOf } from '../checks/certified.ts';
import { CONTROL } from '../types.ts';
import type { CheckStatus } from '../types.ts';
import type { AuditReport } from './run.ts';

const STATUS_LABEL: Record<CheckStatus, string> = {
  pass: 'PASS',
  warn: 'WARN',
  fail: 'FAIL',
  skipped: 'SKIP',
};

function headline(verdict: AuditReport['verdict'], ruledOut: number): string {
  switch (verdict.decision) {
    case 'blocked':
      return "DON'T SHIP: the result cannot be trusted as it stands.";
    case 'no_winner':
      return ruledOut > 0
        ? 'NO WINNER: Flagsmith is not calling any variant a winner.'
        : 'NO WINNER: nothing failed, but Flagsmith is not calling any variant a winner.';
    case 'certifiable':
      return ruledOut > 0
        ? `CERTIFIABLE for ${verdict.winners.join(', ')}: no check failed for ${verdict.winners.length === 1 ? 'it' : 'them'}. A person can now approve shipping.`
        : 'CERTIFIABLE: no check failed. A person can now approve shipping the winner.';
  }
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

function reportedLines(report: AuditReport): string[] {
  const primary = report.primaryMetric;
  const result = report.reported?.metrics.find((metric) => metric.metricId === primary?.id);
  if (!primary || !result) return ['  (no results from Flagsmith)'];
  const lines: string[] = [];
  for (const [variant, arm] of Object.entries(result.arms)) {
    const inference = result.inference[variant];
    const rate = arm.n > 0 ? percent(arm.sum / arm.n) : 'n/a';
    const verdict =
      variant === CONTROL
        ? ''
        : inference
          ? `  chance to win ${percent(inference.chanceToWin)} (${verdictOf(inference)})`
          : '  (collecting data)';
    lines.push(`  ${variant.padEnd(16)} ${String(arm.n).padStart(6)} users  ${rate.padStart(6)}${verdict}`);
  }
  return lines;
}

export function renderReport(report: AuditReport): string {
  const { experiment, verdict } = report;
  const lines: string[] = [
    `Notary audit of experiment ${experiment.id} "${experiment.name}" (${experiment.status})`,
    `Flag ${experiment.flag}, rollout ${experiment.rolloutPercentage}%`,
    '',
    `What Flagsmith reports${report.primaryMetric ? ` for "${report.primaryMetric.event}"` : ''}${report.reported?.asOf ? `, as of ${report.reported.asOf}` : ''}:`,
    ...reportedLines(report),
    '',
    'Checks:',
  ];
  for (const check of report.checks) {
    lines.push(`  [${STATUS_LABEL[check.status]}] ${check.title}`);
    lines.push(`         ${check.summary}`);
  }
  if (report.checks.length === 0) lines.push('  (none could run)');

  if (report.notes.length > 0) {
    lines.push('', 'Notes:');
    for (const note of report.notes) lines.push(`  - ${note}`);
  }

  // Reports written before variants could be ruled out one by one have no such list.
  const disqualified = verdict.disqualified ?? [];
  lines.push('', `Verdict: ${headline(verdict, disqualified.length)}`);
  for (const blocker of verdict.blockers) lines.push(`  - ${blocker}`);
  for (const { variant, reason } of disqualified) lines.push(`  - Ruled out: ${variant} (failed: ${reason}).`);
  if (verdict.decision === 'certifiable') {
    lines.push(`  Winner${verdict.winners.length === 1 ? '' : 's'} that can be approved: ${verdict.winners.join(', ')}`);
    if (verdict.warnings.length > 0) {
      lines.push(`  Warnings that an approval must accept: ${verdict.warnings.join(', ')}`);
    }
  }
  return lines.join('\n');
}
