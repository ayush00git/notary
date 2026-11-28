#!/usr/bin/env node
// Notary as an MCP server over stdio, for AI agents such as Claude Code or Cursor.
//
//   node --env-file=../infra/flagsmith.env src/mcp/server.ts
//
// Settings come from the environment, as for the command line (see config.ts).
// NOTARY_REPORTS_DIR says where audit reports are saved; the default is
// reports/mcp in this package.

import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { auditExperiment } from '../audit/live.ts';
import { loadConfig } from '../config.ts';
import { FlagsmithAdmin } from '../flagsmith/admin.ts';
import { INSTRUCTIONS, plainMessage, registerTools } from './tools.ts';

// stdout carries the protocol and nothing else. The Flagsmith SDK logs with
// pino, which writes straight to stdout unless process.stdout.write has been
// replaced. So the transport keeps the real writer and everything else that
// writes to stdout lands on stderr.
const writeProtocol = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
const protocolOut = new Writable({
  write(chunk, _encoding, done) {
    writeProtocol(chunk, done);
  },
});

const log = (message: string) => console.error(`[notary-mcp] ${message}`);

let config;
try {
  config = loadConfig();
} catch (error) {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const admin = new FlagsmithAdmin(config);
const reportsDir = process.env.NOTARY_REPORTS_DIR
  ? path.resolve(process.env.NOTARY_REPORTS_DIR)
  : fileURLToPath(new URL('../../reports/mcp', import.meta.url));

const secrets = [config.adminKey, config.serverKey, config.environmentKey];

const server = new McpServer({ name: 'notary', version: '0.1.0' }, { instructions: INSTRUCTIONS });
registerTools(server, {
  admin,
  audit: (options) => auditExperiment(admin, options),
  environmentKey: config.environmentKey,
  reportsDir,
  secrets,
});

// A rejection nothing awaited (a background refresh in the Flagsmith SDK, say)
// must not take the server down with it.
process.on('unhandledRejection', (reason) => {
  log(`unhandled rejection: ${plainMessage(reason, secrets)}`);
});

await server.connect(new StdioServerTransport(process.stdin, protocolOut));
log(`serving ${config.apiUrl} over stdio; reports go to ${reportsDir}`);
