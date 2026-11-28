// Containment: what Notary may do by itself when an audit fails.
//
// The one action it takes alone is lowering an experiment's rollout, down to a
// limit a person chose in advance. That reduces how many identities are served
// an unproven variant while someone investigates, and it is reversible. It
// never raises a rollout, and it never pauses: a paused Flagsmith experiment
// keeps serving its variants and only stops recording them.
//
// This is a fixed rule, not a model's judgement.

import type { AuditReport } from '../audit/run.ts';
import type { FlagsmithAdmin } from '../flagsmith/admin.ts';

export interface ContainmentPolicy {
  /** Lowest rollout percentage Notary may set by itself, 0..100. */
  containTo: number;
}

export type ContainmentDecision =
  | { action: 'none'; reason: string }
  | { action: 'lower_rollout'; from: number; to: number; reason: string };

export function decideContainment(report: AuditReport, policy: ContainmentPolicy): ContainmentDecision {
  const { experiment, verdict, checks } = report;
  if (!(policy.containTo >= 0 && policy.containTo <= 100)) {
    throw new Error('The containment limit has to be a percentage between 0 and 100.');
  }
  if (verdict.decision !== 'blocked') {
    return { action: 'none', reason: 'No check blocks this experiment.' };
  }
  const failed = checks.filter((check) => check.status === 'fail');
  // Blocked without a failed check means the audit could not run, which says
  // nothing about the experiment itself.
  if (failed.length === 0) {
    return { action: 'none', reason: 'The audit could not run its checks, so there is no finding to act on.' };
  }
  if (experiment.status !== 'running' && experiment.status !== 'paused') {
    return { action: 'none', reason: `The experiment is ${experiment.status}, so it is not serving variants.` };
  }
  if (experiment.rolloutPercentage <= policy.containTo) {
    return {
      action: 'none',
      reason: `The rollout is already ${experiment.rolloutPercentage}%, at or below the limit of ${policy.containTo}%.`,
    };
  }
  return {
    action: 'lower_rollout',
    from: experiment.rolloutPercentage,
    to: policy.containTo,
    reason: `Failed: ${failed.map((check) => check.title).join('; ')}.`,
  };
}

export interface ContainmentOutcome {
  decision: ContainmentDecision;
  /** The rollout read back from Flagsmith after acting; null when nothing was done. */
  rolloutAfter: number | null;
}

export async function contain(
  admin: Pick<FlagsmithAdmin, 'setRolloutPercentage' | 'getExperiment'>,
  report: AuditReport,
  policy: ContainmentPolicy,
): Promise<ContainmentOutcome> {
  const decision = decideContainment(report, policy);
  if (decision.action === 'none') return { decision, rolloutAfter: null };

  const { environmentKey, id } = report.experiment;
  await admin.setRolloutPercentage(environmentKey, id, decision.to);
  // Read the value back instead of assuming the call did what was asked.
  const after = await admin.getExperiment(environmentKey, id);
  if (after.rolloutPercentage !== decision.to) {
    throw new Error(
      `Flagsmith accepted the change but the rollout is ${after.rolloutPercentage}%, not ${decision.to}%.`,
    );
  }
  return { decision, rolloutAfter: after.rolloutPercentage };
}
