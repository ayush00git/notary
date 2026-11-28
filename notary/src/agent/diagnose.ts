// The diagnosing agent: given a failed audit and an application's source, find
// the code that produced the failure and propose a minimal fix.
//
// This is the only place Notary uses a language model. The model decides which
// files to read and what the cause is. It does not decide whether the result is
// trustworthy (the checks do), it cannot change any file (its tools are
// read-only), and its proposal is applied by ordinary code that rejects
// anything ambiguous.

import Anthropic from '@anthropic-ai/sdk';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { AuditReport } from '../audit/run.ts';
import type { CheckResult } from '../types.ts';
import { RepoAccessError } from './repo.ts';
import type { Repo } from './repo.ts';

export const DIAGNOSIS_MODEL = 'claude-sonnet-5-5';
/** Upper bound on model turns, so a confused run ends instead of looping. */
const MAX_ITERATIONS = 20;

const DiagnosisSchema = z.object({
  found: z.boolean().describe('True only if you found code that explains the failed checks.'),
  title: z
    .string()
    .describe('What the fix does, as a short commit subject in the imperative, under 60 characters, with no prefix or full stop. Empty if nothing was found.'),
  summary: z.string().describe('Two or three plain sentences a developer can read before approving the fix.'),
  mechanism: z
    .string()
    .describe('Step by step, how the code produces the evidence. Empty if nothing was found.'),
  location: z.string().describe('The main file and line, as "path:line". Empty if nothing was found.'),
  edits: z
    .array(
      z.object({
        file: z.string().describe('Repository-relative path.'),
        find: z.string().describe('Exact text currently in the file. It must occur exactly once.'),
        replace: z.string().describe('The text to put in its place.'),
      }),
    )
    .describe('The smallest change that fixes the cause. Empty if nothing was found.'),
  confidence: z.enum(['high', 'medium', 'low']),
  verification: z.string().describe('How to confirm the fix worked, in one or two sentences.'),
});

export type Diagnosis = z.infer<typeof DiagnosisSchema>;

export interface DiagnosisRun {
  diagnosis: Diagnosis;
  /** Files the model opened, in order. */
  filesRead: string[];
  searches: string[];
  modelTurns: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
  model: string;
}

const SYSTEM_PROMPT = `You investigate why an A/B test's data went wrong.

Notary, an auditing tool for Flagsmith experiments, has run its checks on an experiment and some failed. You are given what the checks measured. Your job is to find, in the application's source code, what caused those measurements, and to propose the smallest code change that fixes it.

Background you need:
- Flagsmith assigns each identity a variant by hashing its identifier. "control" is the flag's own value.
- The application reports an "exposure" when an identity is shown a variant, and conversion events when the identity does what the metric counts. Flagsmith trusts the reported exposure: it does not check it against the assignment.
- Notary recomputed each identity's assignment and compared it with what the application reported.
- An experiment has a rollout percentage. An identity outside the rollout is not in the experiment: it is served the control value, and it must not be reported as exposed.
- The Flagsmith SDKs document two ways to record an exposure. getExperimentFlag (useExperiment in React) evaluates the flag and records the exposure in one call; it records nothing until flags have arrived from the server, and nothing for an identity that is not enrolled. trackExposureEvent records whatever value the caller passes, so the documented pattern calls it only when the flag's experiment.inExperiment is true.

How to work:
- Use the tools to explore the repository. Start by finding where the experiment flag is read, where exposures are recorded, and where the user is identified, then read that code closely.
- Reason from the evidence: its direction and size are clues. An explanation has to account for the numbers you were given, not just be a plausible bug.
- Propose a fix only for a cause you can point to in code you have read. If you cannot find one, say so with found: false. A wrong fix is worse than none.
- Keep the fix minimal. Do not refactor, rename, or change behaviour the evidence does not implicate.
- Leave the code tidy. When you remove a statement, remove its whole line and leave no blank or whitespace-only line behind. Remove or reword a comment that your change makes untrue.
- Before a fix relies on an SDK method or field, confirm it in the package's type declarations. Write code that type-checks without casts.
- The fix has to be right at any rollout percentage, not only when every identity is enrolled.

When you are done, call submit_diagnosis exactly once. That call is your whole answer.`;

/** Counts and directions only: identifiers can be personal data, and the model does not need them. */
function evidenceForModel(check: CheckResult): Record<string, unknown> {
  const { sample: _identifiers, ...rest } = check.evidence;
  return rest;
}

export function buildEvidenceMessage(report: AuditReport): string {
  const failed = report.checks.filter((check) => check.status === 'fail' || check.status === 'warn');
  const reported = report.reported?.metrics.find((metric) => metric.metricId === report.primaryMetric?.id);
  return [
    `Experiment: "${report.experiment.name}"`,
    `Feature flag: ${report.experiment.flag}`,
    `Configured split: ${JSON.stringify(report.experiment.split)} at ${report.experiment.rolloutPercentage}% rollout`,
    `Conversion event: ${report.primaryMetric?.event ?? 'unknown'}`,
    '',
    'What Flagsmith reports per variant (n = identities, sum = conversions):',
    JSON.stringify(reported?.arms ?? {}, null, 2),
    '',
    'Checks that failed or warned:',
    ...failed.map(
      (check) =>
        `\n[${check.status.toUpperCase()}] ${check.title}\n${check.summary}\nMeasurements: ${JSON.stringify(evidenceForModel(check), null, 2)}`,
    ),
    '',
    'Find the cause in the application source and propose a fix.',
  ].join('\n');
}

/** A proposal that was tried and did not hold up, with what went wrong. */
export interface FailedAttempt {
  diagnosis: Diagnosis;
  failure: string;
}

/** Tells the model what was already tried, so a second attempt does not repeat it. */
export function buildRetryMessage(earlier: FailedAttempt[]): string {
  if (earlier.length === 0) return '';
  return [
    'An earlier proposal was tried and did not hold up. The repository is unchanged: that proposal was never applied.',
    ...earlier.map(
      ({ diagnosis, failure }, index) =>
        `\nEarlier proposal ${index + 1} ("${diagnosis.title}"):\n${JSON.stringify(diagnosis.edits, null, 2)}\nWhat happened when it was tried:\n${failure}`,
    ),
    '',
    'Work out what that proposal got wrong, then submit a corrected diagnosis.',
  ].join('\n');
}

/** Tool results for a path the model may not read are errors it can recover from, not crashes. */
function guarded(action: () => string): string {
  try {
    return action();
  } catch (error) {
    if (error instanceof RepoAccessError) return `Error: ${error.message}`;
    throw error;
  }
}

export async function diagnose(
  report: AuditReport,
  repo: Repo,
  client: Anthropic = new Anthropic(),
  earlier: FailedAttempt[] = [],
): Promise<DiagnosisRun> {
  const filesRead: string[] = [];
  const searches: string[] = [];
  let submitted: Diagnosis | null = null;

  const tools = [
    betaZodTool({
      name: 'list_files',
      description: 'List every source file in the repository, as paths relative to its root.',
      inputSchema: z.object({}),
      run: () => guarded(() => repo.list().join('\n') || '(no files)'),
    }),
    betaZodTool({
      name: 'search_code',
      description:
        'Find lines containing some text (case-insensitive, not a regular expression) across the repository. Returns "path:line: text". Use it to locate where a flag, an SDK call or an event name appears.',
      inputSchema: z.object({ text: z.string().describe('The text to look for, e.g. "trackExposureEvent".') }),
      run: ({ text }) => {
        searches.push(text);
        return guarded(() => repo.search(text).join('\n') || 'No matches.');
      },
    }),
    betaZodTool({
      name: 'read_file',
      description:
        'Read one file. Each line is shown as "<line number>|<text>": the text, including its indentation, starts right after the bar. Read the whole file before drawing conclusions about it.',
      inputSchema: z.object({ path: z.string().describe('Path relative to the repository root.') }),
      run: ({ path }) =>
        guarded(() => {
          const content = repo.readNumbered(path);
          filesRead.push(path);
          return content;
        }),
    }),
    betaZodTool({
      name: 'list_package_types',
      description:
        "List the type declaration files (.d.ts) of one of the application's installed packages, for example the Flagsmith SDK it imports.",
      inputSchema: z.object({ package: z.string().describe('Package name as imported, e.g. "@flagsmith/flagsmith".') }),
      run: (input) => guarded(() => repo.listPackageTypes(input.package).join('\n') || '(no type declarations)'),
    }),
    betaZodTool({
      name: 'read_package_types',
      description:
        'Read one type declaration file of an installed package. Use it to confirm what an SDK method does and returns before relying on it in a fix.',
      inputSchema: z.object({
        package: z.string().describe('Package name as imported.'),
        path: z.string().describe('A path returned by list_package_types.'),
      }),
      run: (input) =>
        guarded(() => {
          const content = repo.readPackageTypes(input.package, input.path);
          filesRead.push(`${input.package}/${input.path}`);
          return content;
        }),
    }),
    betaZodTool({
      name: 'submit_diagnosis',
      description: 'Submit your final diagnosis and proposed fix. Call this exactly once, when you are done.',
      inputSchema: DiagnosisSchema,
      run: (diagnosis) => {
        submitted = diagnosis;
        return 'Recorded.';
      },
    }),
  ];

  const runner = client.beta.messages.toolRunner({
    model: DIAGNOSIS_MODEL,
    max_tokens: 16000,
    // "medium" is the recommended starting point for multistep tool use on this model.
    output_config: { effort: 'medium' },
    system: SYSTEM_PROMPT,
    tools,
    messages: [
      { role: 'user', content: [buildEvidenceMessage(report), buildRetryMessage(earlier)].filter(Boolean).join('\n\n') },
    ],
    max_iterations: MAX_ITERATIONS,
    // If a safety classifier declines the request, let the API retry it on its fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });

  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  let modelTurns = 0;
  let model = DIAGNOSIS_MODEL;
  let lastStopReason: string | null = null;
  for await (const message of runner) {
    modelTurns += 1;
    model = message.model;
    lastStopReason = message.stop_reason;
    usage.inputTokens += message.usage.input_tokens;
    usage.outputTokens += message.usage.output_tokens;
    usage.cacheReadTokens += message.usage.cache_read_input_tokens ?? 0;
  }

  if (lastStopReason === 'refusal') throw new Error('The model declined to analyse this audit.');
  if (!submitted) {
    throw new Error(`The model finished without submitting a diagnosis (stop reason: ${lastStopReason ?? 'none'}).`);
  }
  return { diagnosis: submitted, filesRead, searches, modelTurns, usage, model };
}
