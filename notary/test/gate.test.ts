import { describe, expect, it } from 'vitest';
import type { AuditReport } from '../src/audit/run.ts';
import type { FlagsmithAdmin, RolloutDecision } from '../src/flagsmith/admin.ts';
import { approve, canonicalJson, parseCertificate, parseReport, reportDigest } from '../src/gate/certificate.ts';
import { CERTIFICATE_MAX_AGE_MS, ship, shipBlockers } from '../src/gate/ship.ts';
import type { ReportedResults } from '../src/types.ts';

const asOf = '2026-11-27T06:00:00.000Z';
const approvedAt = new Date('2026-11-27T06:10:00Z');

function reportWith(verdict: Partial<AuditReport['verdict']> = {}): AuditReport {
  return {
    schema: 'notary-audit/1',
    generatedAt: '2026-11-27T06:05:00.000Z',
    experiment: {
      id: 7,
      name: 'checkout',
      flag: 'checkout_button',
      status: 'running',
      environmentKey: 'env',
      startedAt: '2026-11-27T00:00:00.000Z',
      rolloutPercentage: 100,
      maxRolloutPercentage: 100,
      split: { control: 0.5, buy_now: 0.5 },
      optionIds: { buy_now: 11 },
    },
    primaryMetric: { id: 5, name: 'Purchase', event: 'purchase' },
    reported: { asOf, isFinal: false, metrics: [] },
    checks: [],
    verdict: { decision: 'certifiable', winners: ['buy_now'], disqualified: [], blockers: [], warnings: [], ...verdict },
    notes: [],
  };
}

const approval = { approvedBy: 'Asha', variant: 'buy_now', acceptWarnings: [] as string[], now: approvedAt };

describe('canonicalJson and reportDigest', () => {
  it('ignores key order and undefined fields', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: undefined }] })).toBe('{"a":[2,{"d":3}],"b":1}');
    expect(canonicalJson({ a: [2, { d: 3 }], b: 1 })).toBe('{"a":[2,{"d":3}],"b":1}');
  });

  it('gives the same digest after a JSON round trip', () => {
    const report = reportWith();
    expect(reportDigest(JSON.parse(JSON.stringify(report)) as AuditReport)).toBe(reportDigest(report));
  });

  it('changes when anything in the report changes', () => {
    const report = reportWith();
    const edited = reportWith();
    edited.verdict.winners = ['other'];
    expect(reportDigest(edited)).not.toBe(reportDigest(report));
    expect(reportDigest(report)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('approve', () => {
  it('issues a certificate tied to the report', () => {
    const report = reportWith();
    expect(approve(report, approval)).toEqual({
      schema: 'notary-certificate/1',
      experimentId: 7,
      environmentKey: 'env',
      flag: 'checkout_button',
      variant: 'buy_now',
      optionId: 11,
      reportDigest: reportDigest(report),
      resultsAsOf: asOf,
      approvedBy: 'Asha',
      approvedAt: approvedAt.toISOString(),
      acceptedWarnings: [],
    });
  });

  it('refuses a blocked audit and says why', () => {
    const blocked = reportWith({ decision: 'blocked', blockers: ['Failed: Sample ratio.'] });
    expect(() => approve(blocked, approval)).toThrow(/"blocked".*Failed: Sample ratio\./);
  });

  it('refuses when there is no winner', () => {
    expect(() => approve(reportWith({ decision: 'no_winner', winners: [] }), approval)).toThrow(/nothing to approve/);
  });

  it('refuses a variant that did not win', () => {
    expect(() => approve(reportWith(), { ...approval, variant: 'control' })).toThrow(/not a winner/);
  });

  it('refuses a variant the audit ruled out, even if it is listed as a winner', () => {
    const report = reportWith({
      winners: ['buy_now', 'one_click'],
      disqualified: [{ variant: 'one_click', reason: 'Guardrails' }],
    });
    expect(() => approve(report, { ...approval, variant: 'one_click' })).toThrow(/ruled out in this audit \(failed: Guardrails\)/);
    expect(approve(report, approval).variant).toBe('buy_now');
  });

  it('accepts a report written before variants could be ruled out', () => {
    const old = reportWith();
    delete (old.verdict as Partial<AuditReport['verdict']>).disqualified;
    expect(approve(old, approval).variant).toBe('buy_now');
  });

  it('refuses an approval with no name', () => {
    expect(() => approve(reportWith(), { ...approval, approvedBy: '  ' })).toThrow(/name of the person/);
  });

  it('requires every warning to be accepted by id', () => {
    const warned = reportWith({ warnings: ['falsewin', 'multiplicity'] });
    expect(() => approve(warned, { ...approval, acceptWarnings: ['falsewin'] })).toThrow(/not been accepted: multiplicity/);
    expect(approve(warned, { ...approval, acceptWarnings: ['multiplicity', 'falsewin'] }).acceptedWarnings).toEqual([
      'falsewin',
      'multiplicity',
    ]);
  });
});

describe('parseReport and parseCertificate', () => {
  it('accept what audit and approve produce, after a JSON round trip', () => {
    const report = reportWith();
    const certificate = approve(report, approval);
    expect(parseReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(parseCertificate(JSON.parse(JSON.stringify(certificate)))).toEqual(certificate);
  });

  it('reject files that are something else', () => {
    expect(() => parseReport({})).toThrow(/not a Notary audit report/);
    expect(() => parseReport(null)).toThrow(/not a Notary audit report/);
    expect(() => parseCertificate({})).toThrow(/not a complete Notary certificate/);
    expect(() => parseCertificate(reportWith())).toThrow(/not a complete Notary certificate/);
  });

  it('reject a certificate with a missing field', () => {
    const { optionId: _omitted, ...withoutOption } = approve(reportWith(), approval);
    expect(() => parseCertificate(withoutOption)).toThrow(/not a complete Notary certificate/);
    expect(() => parseCertificate({ ...approve(reportWith(), approval), approvedBy: '' })).toThrow(/not a complete/);
  });
});

describe('ship', () => {
  /** A stand-in for Flagsmith that records what was asked of it. */
  function fakeAdmin(state: { status: string; resultsAsOf?: string | null }) {
    const calls: { experimentId: number; decision: RolloutDecision }[] = [];
    let current = { status: state.status, rolloutDecision: null as string | null, rolloutVariant: null as number | null };
    const admin = {
      getExperimentState: async () => current,
      getReportedResults: async (): Promise<ReportedResults | null> => {
        const value = state.resultsAsOf === undefined ? asOf : state.resultsAsOf;
        return value ? { asOf: new Date(value), isFinal: false, srmPValue: null, metrics: [] } : null;
      },
      completeExperiment: async (_env: string, experimentId: number, decision: RolloutDecision) => {
        calls.push({ experimentId, decision });
        current = {
          status: 'completed',
          rolloutDecision: decision.decision,
          rolloutVariant: decision.decision === 'variant' ? decision.optionId : null,
        };
      },
    } as unknown as FlagsmithAdmin;
    return { admin, calls };
  }
  const soon = new Date(approvedAt.getTime() + 60_000);

  it('completes the experiment with the approved variant and reads the state back', async () => {
    const report = reportWith();
    const { admin, calls } = fakeAdmin({ status: 'running' });
    const outcome = await ship(admin, approve(report, approval), report, soon);
    expect(calls).toEqual([{ experimentId: 7, decision: { decision: 'variant', optionId: 11 } }]);
    expect(outcome).toEqual({ experimentId: 7, variant: 'buy_now', status: 'completed', rolloutDecision: 'variant', rolloutVariant: 11 });
  });

  it('ships a paused experiment too', async () => {
    const report = reportWith();
    const { admin, calls } = fakeAdmin({ status: 'paused' });
    await ship(admin, approve(report, approval), report, soon);
    expect(calls).toHaveLength(1);
  });

  it('does nothing when the report was edited after approval', async () => {
    const report = reportWith();
    const certificate = approve(report, approval);
    const edited = reportWith();
    edited.checks = [{ id: 'srm', title: 'Sample ratio', status: 'pass', summary: 'edited', evidence: {} }];
    const { admin, calls } = fakeAdmin({ status: 'running' });
    await expect(ship(admin, certificate, edited, soon)).rejects.toThrow(/does not match the one that was approved/);
    expect(calls).toEqual([]);
  });

  it('does nothing when Flagsmith has recomputed the results since the audit', async () => {
    const report = reportWith();
    const { admin, calls } = fakeAdmin({ status: 'running', resultsAsOf: '2026-11-27T06:20:00.000Z' });
    await expect(ship(admin, approve(report, approval), report, soon)).rejects.toThrow(/recomputed the results/);
    expect(calls).toEqual([]);
  });

  it('does nothing when the experiment is already completed', async () => {
    const report = reportWith();
    const { admin, calls } = fakeAdmin({ status: 'completed' });
    await expect(ship(admin, approve(report, approval), report, soon)).rejects.toThrow(/experiment is completed/);
    expect(calls).toEqual([]);
  });

  it('does nothing when the approval is more than an hour old', async () => {
    const report = reportWith();
    const { admin, calls } = fakeAdmin({ status: 'running' });
    const late = new Date(approvedAt.getTime() + CERTIFICATE_MAX_AGE_MS + 1);
    await expect(ship(admin, approve(report, approval), report, late)).rejects.toThrow(/more than an hour old/);
    expect(calls).toEqual([]);
  });

  it('reports every blocker at once', async () => {
    const report = reportWith();
    const certificate = { ...approve(report, approval), experimentId: 8 };
    const { admin } = fakeAdmin({ status: 'completed', resultsAsOf: null });
    expect(await shipBlockers(admin, certificate, report, soon)).toEqual([
      'The certificate is for a different experiment.',
      'The experiment is completed; only a running or paused experiment can be shipped.',
      'Flagsmith has recomputed the results since the audit; audit and approve again.',
    ]);
  });

  it('fails loudly if Flagsmith accepts the call but the state is not what was asked', async () => {
    const report = reportWith();
    const { admin } = fakeAdmin({ status: 'running' });
    (admin as unknown as { completeExperiment: () => Promise<void> }).completeExperiment = async () => {};
    await expect(ship(admin, approve(report, approval), report, soon)).rejects.toThrow(/accepted the request but/);
  });
});
