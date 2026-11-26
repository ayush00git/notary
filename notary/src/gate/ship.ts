// Ships an approved winner: completes the experiment in Flagsmith so the flag
// serves the winning variant to everyone. This is the only place Notary makes
// an irreversible change, and it only does so with a valid certificate.

import type { AuditReport } from '../audit/run.ts';
import type { FlagsmithAdmin } from '../flagsmith/admin.ts';
import { reportDigest } from './certificate.ts';
import type { Certificate } from './certificate.ts';

/** An approval older than this has to be renewed; the experiment kept collecting data meanwhile. */
export const CERTIFICATE_MAX_AGE_MS = 60 * 60 * 1000;

export interface ShipOutcome {
  experimentId: number;
  variant: string;
  status: string;
  rolloutDecision: string | null;
  rolloutVariant: number | null;
}

/** Every reason the certificate cannot be used right now. Empty means it is valid. */
export async function shipBlockers(
  admin: Pick<FlagsmithAdmin, 'getExperimentState' | 'getReportedResults'>,
  certificate: Certificate,
  report: AuditReport,
  now: Date = new Date(),
): Promise<string[]> {
  const blockers: string[] = [];
  if (reportDigest(report) !== certificate.reportDigest) {
    blockers.push('The report does not match the one that was approved.');
  }
  if (report.experiment.id !== certificate.experimentId) {
    blockers.push('The certificate is for a different experiment.');
  }
  if (now.getTime() - new Date(certificate.approvedAt).getTime() > CERTIFICATE_MAX_AGE_MS) {
    blockers.push('The approval is more than an hour old; audit and approve again.');
  }

  const state = await admin.getExperimentState(certificate.environmentKey, certificate.experimentId);
  if (state.status !== 'running' && state.status !== 'paused') {
    blockers.push(`The experiment is ${state.status}; only a running or paused experiment can be shipped.`);
  }
  const current = await admin.getReportedResults(certificate.environmentKey, certificate.experimentId);
  if (current?.asOf?.toISOString() !== certificate.resultsAsOf) {
    blockers.push('Flagsmith has recomputed the results since the audit; audit and approve again.');
  }
  return blockers;
}

export async function ship(
  admin: Pick<FlagsmithAdmin, 'getExperimentState' | 'getReportedResults' | 'completeExperiment'>,
  certificate: Certificate,
  report: AuditReport,
  now: Date = new Date(),
): Promise<ShipOutcome> {
  const blockers = await shipBlockers(admin, certificate, report, now);
  if (blockers.length > 0) throw new Error(`Not shipped. ${blockers.join(' ')}`);

  await admin.completeExperiment(certificate.environmentKey, certificate.experimentId, {
    decision: 'variant',
    optionId: certificate.optionId,
  });

  // Read the state back instead of assuming the call did what was asked.
  const after = await admin.getExperimentState(certificate.environmentKey, certificate.experimentId);
  if (after.status !== 'completed' || after.rolloutDecision !== 'variant' || after.rolloutVariant !== certificate.optionId) {
    throw new Error(`Flagsmith accepted the request but the experiment is now ${JSON.stringify(after)}.`);
  }
  return {
    experimentId: certificate.experimentId,
    variant: certificate.variant,
    status: after.status,
    rolloutDecision: after.rolloutDecision,
    rolloutVariant: after.rolloutVariant,
  };
}
