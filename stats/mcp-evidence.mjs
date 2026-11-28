// Calls Notary's MCP server the way an agent would: list_experiments, then
// failure_evidence for each id given. No Anthropic key involved.
//   node stats/mcp-evidence.mjs <experiment id>... > out.json
// Reports land in stats/runs/mcp-reports (NOTARY_REPORTS_DIR).

import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const REPO = fileURLToPath(new URL('..', import.meta.url));
const sdk = join(REPO, 'notary/node_modules/@modelcontextprotocol/sdk/dist/esm/client');
const { Client } = await import(join(sdk, 'index.js'));
const { StdioClientTransport } = await import(join(sdk, 'stdio.js'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--env-file=infra/flagsmith.env', 'notary/src/mcp/server.ts'],
  cwd: REPO,
  env: { ...process.env, NOTARY_REPORTS_DIR: join(REPO, 'stats/runs/mcp-reports') },
  stderr: 'ignore',
});
const client = new Client({ name: 'stats-harness', version: '0.0.1' });
await client.connect(transport);
const tools = (await client.listTools()).tools.map((t) => t.name);
const results = { tools, evidence: {} };
for (const id of process.argv.slice(2).map(Number)) {
  const res = await client.callTool({ name: 'failure_evidence', arguments: { experiment_id: id } });
  results.evidence[id] = { isError: res.isError ?? false, text: res.content?.[0]?.text, structured: res.structuredContent };
}
await client.close();
console.log(JSON.stringify(results, null, 2));
