// The tools Notary offers to an AI agent over the Model Context Protocol.
//
// An agent can ask whether an experiment's result can be trusted, read what
// the failed checks measured, and lower a rollout to a limit a person chose.
// It cannot approve, ship, complete, raise a rollout or delete anything: those
// stay with a person at a terminal, so no tool for them exists here.
//
// The handlers are plain functions of their dependencies, so they can be
// tested without a Flagsmith instance or a transport.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { buildEvidenceMessage } from '../agent/diagnose.ts';
import { contain } from '../agent/guard.ts';
import type { LiveAuditOptions } from '../audit/live.ts';
import { renderReport } from '../audit/render.ts';
import type { AuditReport } from '../audit/run.ts';
import { FlagsmithApiError } from '../flagsmith/admin.ts';
import type { FlagsmithAdmin } from '../flagsmith/admin.ts';
import { parseReport } from '../gate/certificate.ts';

export interface ToolDeps {
  admin: Pick<FlagsmithAdmin, 'listExperiments' | 'getExperiment' | 'setRolloutPercentage'>;
  /** Runs one audit against the live instance. */
  audit: (options: LiveAuditOptions) => Promise<AuditReport>;
  environmentKey: string;
  /** Where audit reports are saved, one file per experiment. */
  reportsDir: string;
  /** Values that must never appear in an error message, such as API keys. */
  secrets?: string[];
}

/** What a tool returns: text for the agent to read and the same facts as data. */
export interface ToolOutput {
  text: string;
  structured: Record<string, unknown>;
}

export const INSTRUCTIONS = [
  'Notary audits Flagsmith A/B experiments: it recomputes who was assigned what, rebuilds the results from raw events and checks them against what Flagsmith reports.',
  'Use audit_experiment before trusting or acting on an experiment result. If it is blocked, failure_evidence gives what the failed checks measured, to look for the cause in the application source.',
  'contain_experiment can lower a rollout to a limit a person has chosen; it is the only change this server can make.',
  'This server cannot approve, ship, complete, raise a rollout or delete anything. Approving and shipping are done by a person at a terminal.',
].join(' ');

// --- Inputs ---

const experimentId = z.number().int().positive().describe('Id of the Flagsmith experiment, as list_experiments shows it.');
const looks = z
  .number()
  .int()
  .min(1)
  .default(1)
  .describe(
    'How many times the results have been read with a view to stopping the experiment, this time included. Flagsmith does not record it; every extra look raises the chance of a false win.',
  );
const refresh = z
  .boolean()
  .default(true)
  .describe(
    'Ask Flagsmith to recompute its results first. Flagsmith allows this once per experiment every 5 minutes; when it refuses, the audit uses the earlier results and says so.',
  );

export const AuditInput = z.object({ experiment_id: experimentId, looks, refresh });
export const ContainInput = z.object({
  experiment_id: experimentId,
  contain_to_percent: z
    .number()
    .min(0)
    .max(100)
    .describe('The lowest rollout percentage (0 to 100) this call may set. A person has to choose it; ask if you were not given one.'),
  looks,
  refresh,
});
export const EvidenceInput = z.object({ experiment_id: experimentId });

// --- Outputs ---

const experimentShape = z.object({
  id: z.number(),
  name: z.string(),
  flag: z.string(),
  status: z.string().describe('created, running, paused or completed'),
  rollout_percentage: z.number().nullable().describe('Share of identities that enter the experiment; null once it is completed.'),
});

const checkShape = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['pass', 'warn', 'fail', 'skipped']),
  summary: z.string(),
});

// Loose, because the verdict is passed through whole and may carry more fields than these.
const auditShape = {
  decision: z.string().describe('certifiable, blocked or no_winner'),
  winners: z.array(z.string()).describe('Variants Flagsmith reports as winning on the primary metric and that no check rules out.'),
  disqualified: z
    .array(z.object({ variant: z.string(), reason: z.string() }))
    .optional()
    .describe('Variants a failed check rules out, whatever Flagsmith reports for them.'),
  blockers: z.array(z.string()).describe('Why the result is blocked; empty otherwise.'),
  warnings: z.array(z.string()).describe('Ids of checks that warned; an approval has to accept them by name.'),
  experiment: experimentShape,
  checks: z.array(checkShape),
  notes: z.array(z.string()),
  report_path: z.string().describe('Where the full audit report was saved.'),
};

export const ListOutput = z.object({ experiments: z.array(experimentShape) });
export const AuditOutput = z.looseObject(auditShape);
export const ContainOutput = z.looseObject({
  ...auditShape,
  containment: z.object({
    changed: z.boolean(),
    rollout_before: z.number(),
    rollout_after: z.number().describe('Read back from Flagsmith when the rollout was lowered.'),
    limit: z.number(),
    reason: z.string(),
  }),
});
export const EvidenceOutput = z.object({
  decision: z.string().describe('certifiable, blocked or no_winner'),
  has_failure: z.boolean().describe('True when the audit is blocked and a check failed; false means there is nothing to diagnose.'),
  failed_checks: z.array(checkShape).describe('The checks that failed or warned.'),
  evidence: z.string().nullable().describe('What those checks measured, without user identifiers.'),
  report_path: z.string(),
  report_generated_at: z.string(),
  report_source: z.enum(['saved', 'new_audit']),
});

// --- Reports on disk ---

function reportPathFor(deps: ToolDeps, id: number): string {
  return path.join(deps.reportsDir, `audit-${id}.json`);
}

/** The saved report for this experiment, or null if there is none that can be used. */
function savedReport(deps: ToolDeps, id: number): AuditReport | null {
  let report: AuditReport;
  try {
    report = parseReport(JSON.parse(readFileSync(reportPathFor(deps, id), 'utf8')));
  } catch {
    return null;
  }
  // A reports directory can outlive the environment it was written for.
  const sameExperiment = report.experiment.id === id && report.experiment.environmentKey === deps.environmentKey;
  return sameExperiment ? report : null;
}

async function auditAndSave(deps: ToolDeps, options: LiveAuditOptions): Promise<{ report: AuditReport; reportPath: string }> {
  let report: AuditReport;
  try {
    report = await deps.audit(options);
  } catch (error) {
    if (error instanceof FlagsmithApiError && error.status === 404) {
      throw new Error(
        `Experiment ${options.experimentId} was not found in this environment. list_experiments shows the ones that exist.`,
      );
    }
    throw error;
  }
  const reportPath = reportPathFor(deps, options.experimentId);
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return { report, reportPath };
}

// --- Text and data built from a report ---

const checkSummaries = (report: AuditReport, statuses: string[] = ['pass', 'warn', 'fail', 'skipped']) =>
  report.checks
    .filter((check) => statuses.includes(check.status))
    .map(({ id, title, status, summary }) => ({ id, title, status, summary }));

function auditData(report: AuditReport, reportPath: string): Record<string, unknown> {
  const { experiment } = report;
  return {
    // Spread first: a field the verdict gains later is passed on, and cannot replace the ones below.
    ...report.verdict,
    experiment: {
      id: experiment.id,
      name: experiment.name,
      flag: experiment.flag,
      status: experiment.status,
      rollout_percentage: experiment.rolloutPercentage,
    },
    checks: checkSummaries(report),
    notes: report.notes,
    report_path: reportPath,
  };
}

/** What the agent, or the person it works for, can do after this audit. */
function nextSteps(report: AuditReport, reportPath: string): string {
  const { verdict } = report;
  const lines = ['What can happen next:'];
  if (verdict.decision === 'certifiable') {
    lines.push(
      '  Only a person can approve this result, and only by typing it at a terminal. This server cannot approve or ship.',
      '  From the notary directory, the person runs:',
      `    node src/cli.ts approve ${reportPath} --variant <key> --by <name>`,
      '  where <key> is a winner the verdict above says can be approved, and then, with the certificate that writes:',
      `    node src/cli.ts ship ${reportPath.replace(/\.json$/, '')}.certificate.json --report ${reportPath}`,
      '  Shipping completes the experiment and serves the variant to everyone; it cannot be undone.',
    );
    if ((verdict.warnings ?? []).length > 0) {
      lines.push('  The approval also has to accept each warning by id, with --accept <id,id>, once the person has read them.');
    }
  } else if (verdict.decision === 'blocked') {
    const failed = report.checks.some((check) => check.status === 'fail');
    lines.push(
      '  This result must not be shipped as it stands, and it cannot be approved.',
      failed
        ? '  failure_evidence returns what the failed checks measured, to look for the cause in the application source.'
        : '  No check failed: the audit could not run a check the decision depends on. The notes and blockers above say why.',
    );
    if (failed) {
      lines.push(
        '  contain_experiment can lower the rollout to a limit a person has chosen, so fewer users get an unproven variant meanwhile.',
      );
    }
  } else {
    lines.push(
      '  Nothing to approve or contain: there is no winner that can be approved.',
      '  Audit again when there is more data, and count each further reading of the results in `looks`.',
    );
  }
  return lines.join('\n');
}

// --- Handlers ---

export async function listExperiments(deps: ToolDeps): Promise<ToolOutput> {
  const experiments = (await deps.admin.listExperiments(deps.environmentKey)).map((experiment) => ({
    id: experiment.id,
    name: experiment.name,
    flag: experiment.featureName,
    status: experiment.status,
    rollout_percentage: experiment.rolloutPercentage,
  }));
  const rows = experiments.map((experiment) => {
    const rollout = experiment.rollout_percentage === null ? 'no rollout' : `rollout ${experiment.rollout_percentage}%`;
    return `  ${String(experiment.id).padStart(4)}  ${experiment.status.padEnd(9)}  ${rollout.padEnd(12)}  ${experiment.flag}  "${experiment.name}"`;
  });
  const text =
    experiments.length === 0
      ? 'This environment has no experiments.'
      : [`${experiments.length} experiment(s) in this environment (id, status, rollout, flag, name):`, ...rows].join('\n');
  return { text, structured: { experiments } };
}

export async function auditExperiment(deps: ToolDeps, input: z.infer<typeof AuditInput>): Promise<ToolOutput> {
  const { report, reportPath } = await auditAndSave(deps, {
    experimentId: input.experiment_id,
    looks: input.looks,
    refresh: input.refresh,
  });
  return {
    text: [renderReport(report), '', `Report saved to ${reportPath}`, '', nextSteps(report, reportPath)].join('\n'),
    structured: auditData(report, reportPath),
  };
}

/** Audits, and only if a check failed lowers the rollout to the limit. Nothing else is ever changed. */
export async function containExperiment(deps: ToolDeps, input: z.infer<typeof ContainInput>): Promise<ToolOutput> {
  const { report, reportPath } = await auditAndSave(deps, {
    experimentId: input.experiment_id,
    looks: input.looks,
    refresh: input.refresh,
  });
  const { decision, rolloutAfter } = await contain(deps.admin, report, { containTo: input.contain_to_percent });
  const before = report.experiment.rolloutPercentage;
  const changed = decision.action === 'lower_rollout';
  const outcome = changed
    ? `Containment: rollout lowered from ${decision.from}% to ${rolloutAfter}%. ${decision.reason} ` +
      'Nothing else was changed: the experiment was not paused or completed. Raising the rollout again is a person\'s decision, made in Flagsmith.'
    : `Containment: nothing changed. ${decision.reason}`;
  return {
    text: [renderReport(report), '', outcome, `Report saved to ${reportPath}`].join('\n'),
    structured: {
      ...auditData(report, reportPath),
      containment: {
        changed,
        rollout_before: before,
        rollout_after: rolloutAfter ?? before,
        limit: input.contain_to_percent,
        reason: decision.reason,
      },
    },
  };
}

export async function failureEvidence(deps: ToolDeps, input: z.infer<typeof EvidenceInput>): Promise<ToolOutput> {
  const id = input.experiment_id;
  const saved = savedReport(deps, id);
  // No refresh: this reads what an audit found, it is not a new look at the results.
  const report = saved ?? (await auditAndSave(deps, { experimentId: id, looks: 1, refresh: false })).report;
  const reportPath = reportPathFor(deps, id);
  const source = saved
    ? `the audit report saved at ${reportPath}, generated ${report.generatedAt}. Run audit_experiment for a current one.`
    : `an audit run just now without refreshing Flagsmith's results, saved at ${reportPath}.`;
  const data = {
    decision: report.verdict.decision,
    report_path: reportPath,
    report_generated_at: report.generatedAt,
    report_source: saved ? 'saved' : 'new_audit',
  };

  const failed = report.checks.filter((check) => check.status === 'fail');
  if (report.verdict.decision !== 'blocked' || failed.length === 0) {
    const why =
      report.verdict.decision === 'blocked'
        ? `The audit of experiment ${id} is blocked, but not by a failed check: ${(report.verdict.blockers ?? []).join(' ')} There is nothing to diagnose in the application.`
        : `The audit of experiment ${id} is "${report.verdict.decision}", not blocked, so there is nothing to diagnose.`;
    return {
      text: `${why}\nThis is from ${source}`,
      structured: { ...data, has_failure: false, failed_checks: [], evidence: null },
    };
  }

  // buildEvidenceMessage leaves out the sample of identifiers: they can be personal data.
  const evidence = buildEvidenceMessage(report);
  return {
    text: [
      evidence,
      '',
      'User identifiers have been left out. The cause is usually where the application reads the flag, records the exposure or identifies the user.',
      'A fix is a change to the application that a person reviews and merges; it does not make this result trustworthy, a new audit of new data does.',
      `This is from ${source}`,
    ].join('\n'),
    structured: { ...data, has_failure: true, failed_checks: checkSummaries(report, ['fail', 'warn']), evidence },
  };
}

// --- Errors ---

function describeError(error: unknown): string {
  if (error instanceof FlagsmithApiError) {
    // Not error.message: it holds the request path, which contains the environment key.
    const body = error.body;
    const detail = typeof body === 'object' && body !== null && 'detail' in body ? `: ${String(body.detail)}` : '';
    const hint = error.status === 401 || error.status === 403 ? ' Check the admin API key this server was started with.' : '';
    return `Flagsmith answered HTTP ${error.status}${detail}.${hint}`;
  }
  if (!(error instanceof Error)) return String(error);
  const code = (value: unknown): string =>
    typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : '';
  if (error.message === 'fetch failed') {
    const cause = code(error.cause) || (error.cause instanceof Error ? error.cause.message : '');
    return `Could not reach Flagsmith${cause ? ` (${cause})` : ''}. Is it running?`;
  }
  if (code(error) === 'ECONNREFUSED') {
    return `Could not connect to Flagsmith's events database${error.message ? ` (${error.message})` : ''}. Is it running?`;
  }
  // A wrapped error often says what happened only in its cause (the Flagsmith SDK's do).
  const cause = error.cause instanceof Error && error.cause.message ? `: ${error.cause.message}` : '';
  return `${error.message || code(error) || error.name}${cause}`;
}

/** A message an agent can act on, with nothing in it that should stay private. */
export function plainMessage(error: unknown, secrets: string[] = []): string {
  let message = describeError(error);
  for (const secret of secrets) {
    if (secret) message = message.replaceAll(secret, '[redacted]');
  }
  return message;
}

// --- Registration ---

/** Runs a handler; whatever it throws becomes a tool error, so one bad call cannot end the server. */
async function respond(deps: ToolDeps, handler: () => Promise<ToolOutput>): Promise<CallToolResult> {
  try {
    const { text, structured } = await handler();
    return { content: [{ type: 'text', text }], structuredContent: structured };
  } catch (error) {
    return { content: [{ type: 'text', text: plainMessage(error, deps.secrets) }], isError: true };
  }
}

export function registerTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    'list_experiments',
    {
      title: 'List experiments',
      description:
        "Lists the experiments of the Flagsmith environment this server is connected to: id, name, feature flag, status and rollout percentage. Use it to find an experiment's id.",
      outputSchema: ListOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => respond(deps, () => listExperiments(deps)),
  );

  server.registerTool(
    'audit_experiment',
    {
      title: 'Audit an experiment',
      description:
        "Checks whether an experiment's result can be trusted before anyone ships it. Recomputes each user's assignment, rebuilds the results from raw events and compares them with what Flagsmith reports. " +
        'The verdict is certifiable (Flagsmith calls a winner and no check failed), blocked (do not ship) or no_winner. ' +
        'It changes nothing in the experiment; it may ask Flagsmith to recompute its results, and it saves the full report to a file. ' +
        'A certifiable result still has to be approved and shipped by a person at a terminal: this server cannot do either.',
      inputSchema: AuditInput,
      outputSchema: AuditOutput,
      // Not read-only: it writes the report file and can trigger a recomputation in Flagsmith.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (input) => respond(deps, () => auditExperiment(deps, input)),
  );

  server.registerTool(
    'contain_experiment',
    {
      title: 'Contain a failing experiment',
      description:
        'Audits an experiment and, only if a check failed, lowers its rollout to contain_to_percent, so fewer users are served an unproven variant while someone investigates. ' +
        'This changes live traffic. It never raises a rollout (if the rollout is already at or below the limit nothing changes), and it never pauses, completes or ships. ' +
        'A person can undo it by raising the rollout in Flagsmith; this server cannot. The limit has to come from a person: ask for it rather than choosing one.',
      inputSchema: ContainInput,
      outputSchema: ContainOutput,
      // Destructive in the protocol's sense: it is not an additive change, and a client should confirm it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (input) => respond(deps, () => containExperiment(deps, input)),
  );

  server.registerTool(
    'failure_evidence',
    {
      title: 'Evidence from a failed audit',
      description:
        'For a blocked experiment, returns what the failed checks measured (counts, directions and sizes, with user identifiers removed) so you can look for the cause in the application source: ' +
        'where the flag is read, where exposures are recorded, where the user is identified. ' +
        'Uses the report audit_experiment saved for the experiment; if there is none it runs an audit first, without asking Flagsmith to recompute. If the audit is not blocked it says there is nothing to diagnose.',
      inputSchema: EvidenceInput,
      outputSchema: EvidenceOutput,
      // Not read-only: without a saved report it writes one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (input) => respond(deps, () => failureEvidence(deps, input)),
  );
}
