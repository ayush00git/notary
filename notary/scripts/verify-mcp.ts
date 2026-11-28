// Live check of the MCP server: launches it over stdio the way an MCP client
// would, with the SDK's own client, and calls every tool against the local
// Flagsmith.
//
// Usage:  node scripts/verify-mcp.ts [env file]     (default ../infra/flagsmith.env)
//
// The server gets its credentials from the env file through `node --env-file`;
// nothing has to be sourced first. The checks change nothing in Flagsmith: no
// results refresh, and containment is only asked for at a limit the rollout is
// already at or below.
//
// Experiments it expects: 27 running with no winner, 26 running and blocked
// with its rollout already at 10% or less, 28 completed.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const NO_WINNER = 27;
const BLOCKED = 26;
const COMPLETED = 28;
const UNKNOWN = 999_999;
const LIMIT = 10;

const notaryDir = fileURLToPath(new URL('..', import.meta.url));
const envFile = path.resolve(process.argv[2] ?? path.join(notaryDir, '..', 'infra', 'flagsmith.env'));
const serverFile = path.join(notaryDir, 'src', 'mcp', 'server.ts');

// Every value in the env file that could be a credential. Used only to prove none of them is ever returned.
const secrets = Object.values(parseEnv(readFileSync(envFile, 'utf8'))).filter(
  (value): value is string => typeof value === 'string' && value.length >= 16,
);

let failures = 0;
function expect(what: string, ok: boolean, detail = ''): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`);
}

interface Called {
  isError: boolean;
  text: string;
  data: Record<string, unknown>;
}

interface Session {
  call(name: string, args?: Record<string, unknown>): Promise<Called>;
  client: Client;
  /** Lines on the server's stdout that were not protocol messages. */
  protocolErrors: string[];
  stderr: () => string;
}

/** Starts the server as a child process, runs the checks, and stops it. */
async function withServer(
  env: Record<string, string>,
  run: (session: Session) => Promise<void>,
  nodeArgs: string[] = [],
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [`--env-file=${envFile}`, ...nodeArgs, serverFile],
    // Only the SDK's safe defaults plus what a check sets: the credentials come from the env file.
    env: { ...getDefaultEnvironment(), ...env },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: 'notary-verify', version: '0' });
  const protocolErrors: string[] = [];
  client.onerror = (error) => protocolErrors.push(error.message);

  await client.connect(transport);
  try {
    await run({
      client,
      protocolErrors,
      stderr: () => stderr,
      async call(name, args = {}) {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
        const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? '').join('\n');
        const data = (result.structuredContent ?? {}) as Record<string, unknown>;
        const leaked = secrets.some((secret) => text.includes(secret) || JSON.stringify(data).includes(secret));
        expect(`${name} returns no credential`, !leaked);
        return { isError: result.isError === true, text, data };
      },
    });
    expect('nothing but protocol messages on stdout', protocolErrors.length === 0, protocolErrors.join(' | ').slice(0, 200));
  } finally {
    await client.close();
  }
}

const indent = (text: string, maxLines = 60): string => {
  const lines = text.split('\n');
  const shown = lines.slice(0, maxLines).map((line) => `      ${line}`);
  if (lines.length > maxLines) shown.push(`      ... (${lines.length - maxLines} more lines)`);
  return shown.join('\n');
};

/** A local port nothing is listening on: taken from the system, then released. */
function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

type Row = { id: number; name: string; flag: string; status: string; rollout_percentage: number | null };
const rowsOf = (called: Called): Row[] => (called.data.experiments ?? []) as Row[];

/** Every string stored under an "identifier" key anywhere in a saved report. */
function identifiersIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) identifiersIn(item, found);
  else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'identifier' && typeof inner === 'string') found.add(inner);
      else identifiersIn(inner, found);
    }
  }
  return found;
}

console.log(`Server: node --env-file=${path.relative(notaryDir, envFile)} src/mcp/server.ts\n`);

await withServer({}, async (session) => {
  console.log('1. tools/list');
  const { tools } = await session.client.listTools();
  for (const tool of tools) console.log(`      ${tool.name}  ${JSON.stringify(tool.annotations)}`);
  expect(
    'exactly the four tools',
    tools.map((tool) => tool.name).sort().join(',') === 'audit_experiment,contain_experiment,failure_evidence,list_experiments',
  );

  console.log('\n2. list_experiments');
  const listed = await session.call('list_experiments');
  const rows = rowsOf(listed);
  const row = (id: number) => rows.find((experiment) => experiment.id === id);
  console.log(indent(listed.text.split('\n').filter((line, index) => index === 0 || [NO_WINNER, BLOCKED, COMPLETED].some((id) => line.trimStart().startsWith(`${id} `))).join('\n')));
  expect('not an error', !listed.isError);
  expect(`${NO_WINNER} and ${BLOCKED} are running, ${COMPLETED} is completed`, row(NO_WINNER)?.status === 'running' && row(BLOCKED)?.status === 'running' && row(COMPLETED)?.status === 'completed');
  expect('a completed experiment has no rollout', row(COMPLETED)?.rollout_percentage === null);
  const rolloutBefore = row(BLOCKED)?.rollout_percentage ?? null;

  console.log(`\n3. audit_experiment ${NO_WINNER} (refresh false)`);
  const noWinner = await session.call('audit_experiment', { experiment_id: NO_WINNER, refresh: false });
  console.log(indent(noWinner.text));
  expect('verdict is no_winner', noWinner.data.decision === 'no_winner', `decision: ${String(noWinner.data.decision)}`);
  expect('offers no approval', !noWinner.text.includes('cli.ts approve'));

  console.log(`\n4. audit_experiment ${BLOCKED} (refresh false)`);
  const blocked = await session.call('audit_experiment', { experiment_id: BLOCKED, refresh: false });
  console.log(indent(blocked.text));
  console.log(indent(`structured: ${JSON.stringify({ ...blocked.data, checks: '(as above)' })}`));
  expect('verdict is blocked', blocked.data.decision === 'blocked', `decision: ${String(blocked.data.decision)}`);
  expect('offers no approval', !blocked.text.includes('cli.ts approve'));
  const reportPath = String(blocked.data.report_path);
  const savedReport: unknown = JSON.parse(readFileSync(reportPath, 'utf8'));
  expect('the report was saved where it says', (savedReport as { experiment?: { id?: number } }).experiment?.id === BLOCKED, reportPath);

  console.log(`\n5. failure_evidence ${BLOCKED}`);
  const evidence = await session.call('failure_evidence', { experiment_id: BLOCKED });
  console.log(indent(evidence.text, 45));
  const identifiers = identifiersIn(savedReport);
  const leakedIdentifiers = [...identifiers].filter((identifier) => evidence.text.includes(identifier) || JSON.stringify(evidence.data).includes(identifier));
  expect('there is a failure to diagnose, read from the saved report', evidence.data.has_failure === true && evidence.data.report_source === 'saved');
  expect(`the saved report holds user identifiers to compare against`, identifiers.size > 0, `${identifiers.size} identifiers`);
  expect('none of them appears in the evidence', leakedIdentifiers.length === 0, `${leakedIdentifiers.length} found`);
  expect('the audit tool did not return them either', ![...identifiers].some((identifier) => blocked.text.includes(identifier) || JSON.stringify(blocked.data).includes(identifier)));

  console.log(`\n6. contain_experiment ${BLOCKED} to ${LIMIT}% (refresh false)`);
  if (rolloutBefore === null || rolloutBefore > LIMIT) {
    // This check must never lower a rollout, so it is not run unless it can only be a no-op.
    expect(`rollout is already ${LIMIT}% or less`, false, `it is ${String(rolloutBefore)}%; not calling the tool`);
  } else {
    const contained = await session.call('contain_experiment', { experiment_id: BLOCKED, contain_to_percent: LIMIT, refresh: false });
    console.log(indent(contained.text.split('\n').filter((line) => line.startsWith('Containment') || line.startsWith('Verdict')).join('\n')));
    console.log(indent(`containment: ${JSON.stringify(contained.data.containment)}`));
    const containment = contained.data.containment as { changed?: boolean } | undefined;
    expect('nothing changed', containment?.changed === false);
    const rolloutAfter = rowsOf(await session.call('list_experiments')).find((experiment) => experiment.id === BLOCKED)?.rollout_percentage;
    expect('Flagsmith still has the same rollout', rolloutAfter === rolloutBefore, `before ${rolloutBefore}%, after ${String(rolloutAfter)}%`);
  }

  console.log(`\n7. errors`);
  for (const name of ['audit_experiment', 'failure_evidence']) {
    const unknown = await session.call(name, { experiment_id: UNKNOWN, refresh: false });
    console.log(indent(`${name} ${UNKNOWN}: ${unknown.text}`));
    expect('a tool error with a plain message', unknown.isError && unknown.text.startsWith(`Experiment ${UNKNOWN} was not found`));
  }
  const invalid = await session.call('contain_experiment', { experiment_id: BLOCKED, contain_to_percent: 150 });
  console.log(indent(`contain to 150%: ${invalid.text}`));
  expect('an out-of-range limit is refused', invalid.isError);
  const fractional = await session.call('audit_experiment', { experiment_id: 26.5 });
  console.log(indent(`experiment 26.5: ${fractional.text}`));
  expect('a fractional id is refused', fractional.isError);
  expect('the server is still answering', (await session.client.listTools()).tools.length === 4);
});

const scratch = mkdtempSync(path.join(tmpdir(), 'notary-verify-mcp-'));
try {
  console.log(`\n8. failure_evidence ${BLOCKED} with an empty reports directory (NOTARY_REPORTS_DIR)`);
  await withServer({ NOTARY_REPORTS_DIR: path.join(scratch, 'fresh') }, async (session) => {
    const evidence = await session.call('failure_evidence', { experiment_id: BLOCKED });
    console.log(indent(evidence.text.split('\n').slice(-1).join('\n')));
    expect('it audited first and saved the report there', evidence.data.report_source === 'new_audit' && String(evidence.data.report_path).startsWith(scratch));
  });

  console.log('\n9. Flagsmith unreachable (FLAGSMITH_API_URL points at a port nothing listens on)');
  await withServer({ FLAGSMITH_API_URL: `http://127.0.0.1:${await unusedPort()}`, NOTARY_REPORTS_DIR: path.join(scratch, 'down') }, async (session) => {
    for (const [name, args] of [['list_experiments', {}], ['audit_experiment', { experiment_id: NO_WINNER, refresh: false }]] as const) {
      const down = await session.call(name, args);
      console.log(indent(`${name}: ${down.text}`));
      expect('a tool error with a plain message', down.isError && down.text.startsWith('Could not reach Flagsmith'));
    }
    expect('the server is still answering', (await session.client.listTools()).tools.length === 4);
  });

  console.log('\n10. a server-side key Flagsmith does not know');
  await withServer({ FLAGSMITH_SERVER_KEY: 'ser.notARealKey', NOTARY_REPORTS_DIR: path.join(scratch, 'key') }, async (session) => {
    const refused = await session.call('audit_experiment', { experiment_id: NO_WINNER, refresh: false });
    console.log(indent(`audit_experiment: ${refused.text}`));
    expect('a tool error', refused.isError);
    expect('the server is still answering', (await session.client.listTools()).tools.length === 4);
  });

  // The Flagsmith SDK logs with pino, which writes to stdout by default. A module
  // loaded ahead of the server stands in for it here: once the server is up it
  // logs through pino and console.log, and neither may reach the protocol.
  console.log('\n11. a library that logs to stdout while the server runs');
  const pinoUrl = pathToFileURL(createRequire(import.meta.resolve('@flagsmith/nodejs')).resolve('pino')).href;
  const noisy = path.join(scratch, 'noisy.mjs');
  writeFileSync(
    noisy,
    `import pino from ${JSON.stringify(pinoUrl)};\n` +
      `setInterval(() => { pino().warn('stray pino line'); console.log('stray console line'); }, 100).unref();\n`,
  );
  await withServer({ NOTARY_REPORTS_DIR: path.join(scratch, 'noisy') }, async (session) => {
    for (let call = 0; call < 3; call++) {
      await session.call('list_experiments');
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const stderr = session.stderr();
    expect('the stray lines were written, to stderr', stderr.includes('stray pino line') && stderr.includes('stray console line'));
  }, [`--import=${pathToFileURL(noisy).href}`]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
