// The approval gate: a person's recorded sign-off on one audit report.
//
// What this is: a record of who approved shipping which variant, tied by a
// hash to the exact report they approved. `ship` refuses to act without one,
// and refuses if the report or the experiment's results have changed since.
//
// What this is not: a cryptographic signature. Anyone who can edit the files
// can forge one, and anyone with a Flagsmith API key can still complete the
// experiment directly. It makes the reviewed path the easy one and leaves a
// record; it does not make other paths impossible.

import { createHash } from 'node:crypto';
import type { AuditReport } from '../audit/run.ts';
import type { VariantKey } from '../types.ts';

export interface Certificate {
  schema: 'notary-certificate/1';
  experimentId: number;
  environmentKey: string;
  flag: string;
  /** The variant approved for rollout and its multivariate option id. */
  variant: VariantKey;
  optionId: number;
  /** SHA-256 of the report this approval covers. */
  reportDigest: string;
  /** The results snapshot that was audited; shipping requires it to be unchanged. */
  resultsAsOf: string;
  approvedBy: string;
  approvedAt: string;
  /** Check ids whose warnings the approver accepted. */
  acceptedWarnings: string[];
}

/** Checks that a parsed file is an audit report before anything is done with it. */
export function parseReport(raw: unknown): AuditReport {
  const report = raw as Partial<AuditReport> | null;
  if (report?.schema !== 'notary-audit/1' || !report.experiment || !report.verdict || !Array.isArray(report.checks)) {
    throw new Error('That file is not a Notary audit report.');
  }
  return report as AuditReport;
}

/** Checks that a parsed file is a complete certificate before anything is done with it. */
export function parseCertificate(raw: unknown): Certificate {
  const certificate = raw as Partial<Certificate> | null;
  const complete =
    certificate?.schema === 'notary-certificate/1' &&
    Number.isInteger(certificate.experimentId) &&
    Number.isInteger(certificate.optionId) &&
    [
      certificate.environmentKey,
      certificate.variant,
      certificate.reportDigest,
      certificate.resultsAsOf,
      certificate.approvedBy,
      certificate.approvedAt,
    ].every((field) => typeof field === 'string' && field !== '');
  if (!complete) throw new Error('That file is not a complete Notary certificate.');
  return certificate as Certificate;
}

/** JSON with object keys in sorted order, so equal data always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, v]) => `${JSON.stringify(key)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function reportDigest(report: AuditReport): string {
  return createHash('sha256').update(canonicalJson(report)).digest('hex');
}

export interface Approval {
  approvedBy: string;
  variant: VariantKey;
  /** Check ids of the warnings the approver has read and accepts. */
  acceptWarnings: string[];
  now?: Date;
}

/** Issues a certificate, or throws with the reason an approval is not possible. */
export function approve(report: AuditReport, approval: Approval): Certificate {
  const { verdict, experiment } = report;
  if (verdict.decision !== 'certifiable') {
    throw new Error(
      `This audit is "${verdict.decision}", so there is nothing to approve.` +
        (verdict.blockers.length > 0 ? ` Blockers: ${verdict.blockers.join(' | ')}` : ''),
    );
  }
  if (!approval.approvedBy.trim()) throw new Error('An approval needs the name of the person approving.');
  const ruledOut = (verdict.disqualified ?? []).find((d) => d.variant === approval.variant);
  if (ruledOut) {
    throw new Error(
      `"${approval.variant}" is ruled out in this audit (failed: ${ruledOut.reason}), whatever Flagsmith reports for it.`,
    );
  }
  if (!verdict.winners.includes(approval.variant)) {
    throw new Error(
      `"${approval.variant}" is not a winner in this audit. Winners: ${verdict.winners.join(', ') || 'none'}.`,
    );
  }
  const unaccepted = verdict.warnings.filter((id) => !approval.acceptWarnings.includes(id));
  if (unaccepted.length > 0) {
    throw new Error(`These warnings have not been accepted: ${unaccepted.join(', ')}.`);
  }
  const optionId = experiment.optionIds[approval.variant];
  if (optionId === undefined || !report.reported?.asOf) {
    throw new Error('The report is missing the variant id or the results timestamp.');
  }
  return {
    schema: 'notary-certificate/1',
    experimentId: experiment.id,
    environmentKey: experiment.environmentKey,
    flag: experiment.flag,
    variant: approval.variant,
    optionId,
    reportDigest: reportDigest(report),
    resultsAsOf: report.reported.asOf,
    approvedBy: approval.approvedBy.trim(),
    approvedAt: (approval.now ?? new Date()).toISOString(),
    acceptedWarnings: verdict.warnings,
  };
}
