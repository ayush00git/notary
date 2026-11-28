import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveAuditOptions } from '../src/audit/live.ts';
import { renderReport } from '../src/audit/render.ts';
import type { AuditReport } from '../src/audit/run.ts';
import { FlagsmithAdmin, FlagsmithApiError } from '../src/flagsmith/admin.ts';
import type { ExperimentSummary } from '../src/flagsmith/admin.ts';
import {
  auditExperiment,
  containExperiment,
  failureEvidence,
  INSTRUCTIONS,
  listExperiments,
  plainMessage,
  registerTools,
} from '../src/mcp/tools.ts';
import type { ToolDeps } from '../src/mcp/tools.ts';
import type { CheckResult, ExperimentInfo } from '../src/types.ts';

const ENV = 'ENVKEY123';

const check = (id: string, status: CheckResult['status'], evidence: Record<string, unknown> = {}): CheckResult => ({
  id,
  title: `Title of ${id}`,
  status,
  summary: `Summary of ${id}`,
  evidence,
});

function reportWith(overrides: {
  id?: number;
  decision?: AuditReport['verdict']['decision'];
  status?: ExperimentInfo['status'];
  rollout?: number;
  checks?: CheckResult[];
  warnings?: string[];
  blockers?: string[];
  environmentKey?: string;
}): AuditReport {
  const decision = overrides.decision ?? 'blocked';
  return {
    schema: 'notary-audit/1',
    generatedAt: '2026-11-27T06:05:00.000Z',
    experiment: {
      id: overrides.id ?? 7,
      name: 'checkout',
      flag: 'checkout_button',
      status: overrides.status ?? 'running',
      environmentKey: overrides.environmentKey ?? ENV,
      startedAt: '2026-11-27T00:00:00.000Z',
      rolloutPercentage: overrides.rollout ?? 100,
      maxRolloutPercentage: 100,
      split: { control: 0.5, buy_now: 0.5 },
      optionIds: { buy_now: 11 },
    },
    primaryMetric: { id: 5, name: 'Purchase', event: 'purchase' },
    reported: {
      asOf: '2026-11-27T06:00:00.000Z',
      isFinal: false,
      metrics: [
        {
          metricId: 5,
          arms: { control: { n: 254, sum: 26, sumSquares: 26 }, buy_now: { n: 346, sum: 86, sumSquares: 86 } },
          inference: { buy_now: { lift: 1.4, ciLow: 0.5, ciHigh: 2.3, chanceToWin: 0.998 } },
        },
      ],
    },
    checks:
      overrides.checks ??
      (decision === 'blocked'
        ? [
            check('assignment', 'fail', {
              counts: { ok: 537, mismatch: 63 },
              mismatchFlow: { buy_now: { gained: 63, lost: 0 } },
              sample: [{ identifier: 'alice@example.com', reported: ['buy_now'] }],
            }),
            check('srm', 'pass'),
          ]
        : [check('assignment', 'pass'), check('certified', 'pass'), check('srm', 'pass')]),
    // The cast lets these tests keep working when the verdict gains a field.
    verdict: {
      decision,
      winners: decision === 'no_winner' ? [] : ['buy_now'],
      blockers: overrides.blockers ?? (decision === 'blocked' ? ['Failed: Title of assignment.'] : []),
      warnings: overrides.warnings ?? [],
    } as AuditReport['verdict'],
    notes: [],
  };
}

let reportsDir: string;
beforeEach(() => {
  reportsDir = mkdtempSync(path.join(tmpdir(), 'notary-mcp-'));
});
afterEach(() => {
  rmSync(reportsDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

/** Fake dependencies: an audit that returns (or throws) what it is given, and an admin that records writes. */
function fakeDeps(audit: AuditReport | Error, experiments: ExperimentSummary[] = []) {
  const audits: LiveAuditOptions[] = [];
  const rolloutsSet: number[] = [];
  let rollout = audit instanceof Error ? 0 : audit.experiment.rolloutPercentage;
  const deps: ToolDeps = {
    admin: {
      listExperiments: async () => experiments,
      setRolloutPercentage: async (_environment, _id, percentage) => {
        rolloutsSet.push(percentage);
        rollout = percentage;
      },
      getExperiment: async () => ({ rolloutPercentage: rollout }) as ExperimentInfo,
    },
    audit: async (options) => {
      audits.push(options);
      if (audit instanceof Error) throw audit;
      return audit;
    },
    environmentKey: ENV,
    reportsDir,
    secrets: [ENV, 'ADMINKEY'],
  };
  return { deps, audits, rolloutsSet };
}

const savedPath = (id: number) => path.join(reportsDir, `audit-${id}.json`);
function save(report: AuditReport): void {
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(savedPath(report.experiment.id), JSON.stringify(report));
}

/** A client talking to the tools through the protocol, as an agent would. */
async function connect(deps: ToolDeps): Promise<Client> {
  const server = new McpServer({ name: 'notary', version: 'test' }, { instructions: INSTRUCTIONS });
  registerTools(server, deps);
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

const textOf = (result: Awaited<ReturnType<Client['callTool']>>): string =>
  (result.content as { type: string; text: string }[]).map((part) => part.text).join('\n');

describe('the registered tools', () => {
  it('are exactly the four, with nothing that approves, ships, completes, raises or deletes', async () => {
    const client = await connect(fakeDeps(reportWith({})).deps);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'audit_experiment',
      'contain_experiment',
      'failure_evidence',
      'list_experiments',
    ]);
  });

  it('are annotated honestly', async () => {
    const client = await connect(fakeDeps(reportWith({})).deps);
    const { tools } = await client.listTools();
    const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(annotations.list_experiments).toMatchObject({ readOnlyHint: true });
    // It writes a report file and can ask Flagsmith to recompute.
    expect(annotations.audit_experiment).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(annotations.contain_experiment).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(annotations.failure_evidence).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it('describe their inputs as a schema an agent can follow', async () => {
    const client = await connect(fakeDeps(reportWith({})).deps);
    const { tools } = await client.listTools();
    const contain = tools.find((tool) => tool.name === 'contain_experiment');
    expect(contain?.inputSchema.required).toEqual(['experiment_id', 'contain_to_percent']);
    expect(contain?.inputSchema.properties?.contain_to_percent).toMatchObject({ type: 'number', minimum: 0, maximum: 100 });
    expect(contain?.inputSchema.properties?.experiment_id).toMatchObject({ type: 'integer' });
  });
});

describe('list_experiments', () => {
  it('returns id, name, flag, status and rollout', async () => {
    const { deps } = fakeDeps(reportWith({}), [
      { id: 27, name: 'Checkout button', featureName: 'checkout_button', status: 'running', rolloutPercentage: 100 },
      { id: 28, name: 'Old test', featureName: 'old_flag', status: 'completed', rolloutPercentage: null },
    ]);
    const { text, structured } = await listExperiments(deps);
    expect(structured).toEqual({
      experiments: [
        { id: 27, name: 'Checkout button', flag: 'checkout_button', status: 'running', rollout_percentage: 100 },
        { id: 28, name: 'Old test', flag: 'old_flag', status: 'completed', rollout_percentage: null },
      ],
    });
    expect(text).toContain('rollout 100%');
    expect(text).toContain('no rollout');
  });

  it('says so when there are none', async () => {
    expect((await listExperiments(fakeDeps(reportWith({})).deps)).text).toBe('This environment has no experiments.');
  });
});

describe('audit_experiment', () => {
  it('saves the report and returns the rendered audit, the path and the verdict as data', async () => {
    const report = reportWith({});
    const { deps, audits } = fakeDeps(report);
    const { text, structured } = await auditExperiment(deps, { experiment_id: 7, looks: 3, refresh: false });

    expect(audits).toEqual([{ experimentId: 7, looks: 3, refresh: false }]);
    expect(JSON.parse(readFileSync(savedPath(7), 'utf8'))).toEqual(report);
    expect(text).toContain(renderReport(report));
    expect(text).toContain(`Report saved to ${savedPath(7)}`);
    expect(structured).toMatchObject({
      decision: 'blocked',
      winners: ['buy_now'],
      blockers: ['Failed: Title of assignment.'],
      warnings: [],
      experiment: { id: 7, name: 'checkout', flag: 'checkout_button', status: 'running', rollout_percentage: 100 },
      checks: [
        { id: 'assignment', title: 'Title of assignment', status: 'fail', summary: 'Summary of assignment' },
        { id: 'srm', title: 'Title of srm', status: 'pass', summary: 'Summary of srm' },
      ],
      report_path: savedPath(7),
    });
    // Check evidence holds a sample of identifiers; only the summaries are returned.
    expect(JSON.stringify(structured)).not.toContain('alice@example.com');
  });

  it('tells a certifiable result that only a person can approve and ship, at a terminal', async () => {
    const { deps } = fakeDeps(reportWith({ decision: 'certifiable', warnings: ['falsewin'] }));
    const { text } = await auditExperiment(deps, { experiment_id: 7, looks: 1, refresh: true });
    expect(text).toContain('Only a person can approve this result, and only by typing it at a terminal.');
    expect(text).toContain('This server cannot approve or ship.');
    expect(text).toContain(`node src/cli.ts approve ${savedPath(7)} --variant <key> --by <name>`);
    expect(text).toContain(`node src/cli.ts ship ${path.join(reportsDir, 'audit-7.certificate.json')} --report ${savedPath(7)}`);
    expect(text).toContain('--accept');
  });

  it('offers no approval for a blocked result, and points at the evidence and containment', async () => {
    const { text } = await auditExperiment(fakeDeps(reportWith({})).deps, { experiment_id: 7, looks: 1, refresh: true });
    expect(text).not.toContain('cli.ts approve');
    expect(text).toContain('it cannot be approved');
    expect(text).toContain('failure_evidence');
    expect(text).toContain('contain_experiment');
  });

  it('offers neither approval nor containment when there is no winner', async () => {
    const { text } = await auditExperiment(fakeDeps(reportWith({ decision: 'no_winner' })).deps, {
      experiment_id: 7,
      looks: 1,
      refresh: true,
    });
    expect(text).not.toContain('cli.ts approve');
    expect(text).toContain('Nothing to approve or contain');
  });

  it('passes on a field the verdict gains later, through the protocol and its output schema', async () => {
    const report = reportWith({ decision: 'certifiable' });
    const verdict = { ...report.verdict, addedLater: [{ variant: 'buy_now', reason: 'x' }] };
    const { deps, audits } = fakeDeps({ ...report, verdict: verdict as AuditReport['verdict'] });
    const client = await connect(deps);
    await client.listTools(); // the client now validates results against each tool's output schema
    const result = await client.callTool({ name: 'audit_experiment', arguments: { experiment_id: 7 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ decision: 'certifiable', addedLater: [{ variant: 'buy_now', reason: 'x' }] });
    // The defaults: a first look, with a refresh, as the command line does.
    expect(audits).toEqual([{ experimentId: 7, looks: 1, refresh: true }]);
  });
});

describe('contain_experiment', () => {
  const input = { experiment_id: 7, contain_to_percent: 10, looks: 1, refresh: false };

  it('lowers the rollout to the limit when a check failed, and reports exactly what changed', async () => {
    const { deps, rolloutsSet } = fakeDeps(reportWith({ rollout: 100 }));
    const { text, structured } = await containExperiment(deps, input);
    expect(rolloutsSet).toEqual([10]);
    expect(text).toContain('Containment: rollout lowered from 100% to 10%.');
    expect(text).toContain('was not paused or completed');
    expect(structured).toMatchObject({
      decision: 'blocked',
      containment: { changed: true, rollout_before: 100, rollout_after: 10, limit: 10, reason: 'Failed: Title of assignment.' },
    });
    expect(existsSync(savedPath(7))).toBe(true);
  });

  it('never raises a rollout: at or below the limit nothing is changed', async () => {
    for (const rollout of [10, 5]) {
      const { deps, rolloutsSet } = fakeDeps(reportWith({ rollout }));
      const { text, structured } = await containExperiment(deps, input);
      expect(rolloutsSet).toEqual([]);
      expect(text).toContain('Containment: nothing changed.');
      expect(structured).toMatchObject({ containment: { changed: false, rollout_before: rollout, rollout_after: rollout } });
    }
  });

  it('changes nothing when no check failed', async () => {
    for (const decision of ['certifiable', 'no_winner'] as const) {
      const { deps, rolloutsSet } = fakeDeps(reportWith({ decision }));
      const { structured } = await containExperiment(deps, input);
      expect(rolloutsSet).toEqual([]);
      expect(structured).toMatchObject({ containment: { changed: false, rollout_after: 100 } });
    }
  });

  it('works through the protocol and satisfies its output schema', async () => {
    const { deps, rolloutsSet } = fakeDeps(reportWith({ rollout: 60 }));
    const client = await connect(deps);
    await client.listTools();
    const result = await client.callTool({ name: 'contain_experiment', arguments: { experiment_id: 7, contain_to_percent: 25 } });
    expect(result.isError).toBeFalsy();
    expect(rolloutsSet).toEqual([25]);
    expect(result.structuredContent).toMatchObject({ containment: { changed: true, rollout_before: 60, rollout_after: 25 } });
  });
});

describe('failure_evidence', () => {
  it('uses the saved report without auditing again, and leaves user identifiers out', async () => {
    const { deps, audits } = fakeDeps(new Error('should not audit'));
    save(reportWith({}));
    const { text, structured } = await failureEvidence(deps, { experiment_id: 7 });
    expect(audits).toEqual([]);
    expect(text).toContain('[FAIL] Title of assignment');
    expect(text).toContain('"gained": 63');
    expect(text).toContain('Feature flag: checkout_button');
    expect(text).not.toContain('alice@example.com');
    expect(JSON.stringify(structured)).not.toContain('alice@example.com');
    expect(structured).toMatchObject({
      decision: 'blocked',
      has_failure: true,
      failed_checks: [{ id: 'assignment', status: 'fail' }],
      report_path: savedPath(7),
      report_generated_at: '2026-11-27T06:05:00.000Z',
      report_source: 'saved',
    });
  });

  it('audits without a refresh when there is no saved report, and saves that one', async () => {
    const { deps, audits } = fakeDeps(reportWith({}));
    const { structured } = await failureEvidence(deps, { experiment_id: 7 });
    expect(audits).toEqual([{ experimentId: 7, looks: 1, refresh: false }]);
    expect(structured).toMatchObject({ has_failure: true, report_source: 'new_audit' });
    expect(existsSync(savedPath(7))).toBe(true);
  });

  it('does not trust a saved file that is not this experiment in this environment', async () => {
    const { deps, audits } = fakeDeps(reportWith({}));
    save(reportWith({ environmentKey: 'another-environment' }));
    await failureEvidence(deps, { experiment_id: 7 });
    writeFileSync(savedPath(7), '{"not":"a report"}');
    await failureEvidence(deps, { experiment_id: 7 });
    expect(audits).toHaveLength(2);
  });

  it('says there is nothing to diagnose when the audit is not blocked', async () => {
    const { deps } = fakeDeps(reportWith({ decision: 'no_winner' }));
    const { text, structured } = await failureEvidence(deps, { experiment_id: 7 });
    expect(text).toContain('is "no_winner", not blocked, so there is nothing to diagnose');
    expect(structured).toMatchObject({ decision: 'no_winner', has_failure: false, failed_checks: [], evidence: null });
  });

  it('says so when the audit is blocked only because it could not run', async () => {
    const report = reportWith({ checks: [], blockers: ['The "assignment" check did not run.'] });
    const { text, structured } = await failureEvidence(fakeDeps(report).deps, { experiment_id: 7 });
    expect(text).toContain('blocked, but not by a failed check: The "assignment" check did not run.');
    expect(structured).toMatchObject({ decision: 'blocked', has_failure: false });
  });

  it('satisfies its output schema through the protocol, with and without a failure', async () => {
    for (const decision of ['blocked', 'certifiable'] as const) {
      const client = await connect(fakeDeps(reportWith({ decision })).deps);
      await client.listTools();
      const result = await client.callTool({ name: 'failure_evidence', arguments: { experiment_id: 7 } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ has_failure: decision === 'blocked' });
      rmSync(savedPath(7));
    }
  });
});

describe('errors', () => {
  const notFound = new FlagsmithApiError('GET', `/environments/${ENV}/experiments/999/`, 404, { detail: 'Not found.' });

  it('reports an unknown experiment as a tool error, without the request path or the environment key', async () => {
    const client = await connect(fakeDeps(notFound).deps);
    for (const name of ['audit_experiment', 'failure_evidence']) {
      const result = await client.callTool({ name, arguments: { experiment_id: 999 } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        'Experiment 999 was not found in this environment. list_experiments shows the ones that exist.',
      );
    }
    const contained = await client.callTool({
      name: 'contain_experiment',
      arguments: { experiment_id: 999, contain_to_percent: 10 },
    });
    expect(contained.isError).toBe(true);
    expect(existsSync(savedPath(999))).toBe(false);
  });

  it('reports Flagsmith being down as a tool error, and keeps serving', async () => {
    const down = new TypeError('fetch failed', { cause: Object.assign(new Error(''), { code: 'ECONNREFUSED' }) });
    const { deps } = fakeDeps(down);
    deps.admin.listExperiments = async () => {
      throw down;
    };
    const client = await connect(deps);
    for (const call of [
      { name: 'list_experiments', arguments: {} },
      { name: 'audit_experiment', arguments: { experiment_id: 7 } },
    ]) {
      const result = await client.callTool(call);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe('Could not reach Flagsmith (ECONNREFUSED). Is it running?');
    }
    expect((await client.listTools()).tools).toHaveLength(4);
  });

  it('describes other failures plainly and keeps keys out of them', () => {
    const forbidden = new FlagsmithApiError('GET', `/environments/${ENV}/experiments/`, 403, { detail: 'No permission.' });
    expect(plainMessage(forbidden)).toBe(
      'Flagsmith answered HTTP 403: No permission.. Check the admin API key this server was started with.',
    );
    expect(plainMessage(new FlagsmithApiError('GET', '/x/', 500, '<html>'))).toBe('Flagsmith answered HTTP 500.');
    expect(plainMessage(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:54320'), { code: 'ECONNREFUSED' }))).toBe(
      "Could not connect to Flagsmith's events database (connect ECONNREFUSED 127.0.0.1:54320). Is it running?",
    );
    expect(plainMessage(new Error(`GET /environments/${ENV}/x with ADMINKEY`), [ENV, 'ADMINKEY'])).toBe(
      'GET /environments/[redacted]/x with [redacted]',
    );
    expect(plainMessage('text')).toBe('text');
  });

  it('rejects ids that are not positive integers and limits outside 0 to 100, before anything runs', async () => {
    const { deps, audits, rolloutsSet } = fakeDeps(reportWith({}));
    const client = await connect(deps);
    const bad = [
      { name: 'audit_experiment', arguments: { experiment_id: 1.5 } },
      { name: 'audit_experiment', arguments: { experiment_id: '7' } },
      { name: 'audit_experiment', arguments: { experiment_id: 0 } },
      { name: 'audit_experiment', arguments: {} },
      { name: 'audit_experiment', arguments: { experiment_id: 7, looks: 0 } },
      { name: 'failure_evidence', arguments: { experiment_id: -3 } },
      { name: 'contain_experiment', arguments: { experiment_id: 7 } },
      { name: 'contain_experiment', arguments: { experiment_id: 7, contain_to_percent: 150 } },
      { name: 'contain_experiment', arguments: { experiment_id: 7, contain_to_percent: -1 } },
      { name: 'contain_experiment', arguments: { experiment_id: 7, contain_to_percent: '10' } },
    ];
    for (const call of bad) {
      const result = await client.callTool(call);
      expect(result.isError, JSON.stringify(call)).toBe(true);
      expect(textOf(result)).toContain('Invalid arguments');
    }
    expect(audits).toEqual([]);
    expect(rolloutsSet).toEqual([]);
  });

  it('answers a call to a tool that does not exist with an error', async () => {
    const client = await connect(fakeDeps(reportWith({})).deps);
    for (const name of ['approve_experiment', 'ship_experiment', 'complete_experiment']) {
      const result = await client.callTool({ name, arguments: { experiment_id: 7 } });
      expect(result.isError).toBe(true);
    }
  });
});

describe('FlagsmithAdmin.listExperiments', () => {
  it('follows every page and reads each running rollout from the experiment itself', async () => {
    const pages: Record<string, unknown> = {
      '/experiments/?page=1': {
        next: 'http://flagsmith/api/v1/environments/E/experiments/?page=2',
        results: [
          { id: 3, name: 'C', status: 'running', feature: { name: 'flag_c' } },
          { id: 2, name: 'B', status: 'completed', feature: { name: 'flag_b' } },
        ],
      },
      '/experiments/?page=2': { next: null, results: [{ id: 1, name: 'A', status: 'paused', feature: { name: 'flag_a' } }] },
      '/experiments/3/': { experiment_rollout: { rollout_percentage: 40 } },
      '/experiments/1/': { experiment_rollout: { rollout_percentage: 10 } },
    };
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const key = url.replace('http://flagsmith/api/v1/environments/E', '');
      requested.push(key);
      const body = pages[key];
      return new Response(JSON.stringify(body ?? { detail: 'Not found.' }), { status: body ? 200 : 404 });
    });

    const admin = new FlagsmithAdmin({ apiUrl: 'http://flagsmith', adminKey: 'k' });
    expect(await admin.listExperiments('E')).toEqual([
      { id: 3, name: 'C', featureName: 'flag_c', status: 'running', rolloutPercentage: 40 },
      { id: 2, name: 'B', featureName: 'flag_b', status: 'completed', rolloutPercentage: null },
      { id: 1, name: 'A', featureName: 'flag_a', status: 'paused', rolloutPercentage: 10 },
    ]);
    // The completed experiment has no rollout to read, so it is not asked for.
    expect(requested.sort()).toEqual(['/experiments/1/', '/experiments/3/', '/experiments/?page=1', '/experiments/?page=2']);
  });
});
