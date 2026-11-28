// Camp Store offers service.
//
//   GET  /health
//   GET  /api/offer?user=<id>            which checkout offer the shopper gets
//   POST /api/checkout  { user }         opens checkout, returns the total with the offer applied
//   POST /api/pay       { user, card }   pays for the open checkout

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Checkouts, pay, startCheckout } from './checkout.ts';
import { loadConfig } from './config.ts';
import { OfferFlags } from './flags.ts';
import { showOffer } from './offers.ts';

const MAX_BODY_BYTES = 16 * 1024;
const SHUTDOWN_GRACE_MS = 10_000;

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  response.end(payload);
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new HttpError(400, `"${name}" is required`);
  return value.trim();
}

const config = loadConfig();
const flags = new OfferFlags(config);
const checkouts = new Checkouts();

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const endpoint = `${request.method} ${url.pathname}`;

  switch (endpoint) {
    case 'GET /health':
      sendJson(response, 200, { status: 'ok', flag: config.flagName });
      return;
    case 'GET /api/offer': {
      const user = requireText(url.searchParams.get('user'), 'user');
      sendJson(response, 200, await showOffer(flags, user));
      return;
    }
    case 'POST /api/checkout': {
      const body = await readJsonBody(request);
      const user = requireText(body.user, 'user');
      sendJson(response, 200, await startCheckout(flags, checkouts, user));
      return;
    }
    case 'POST /api/pay': {
      const body = await readJsonBody(request);
      const user = requireText(body.user, 'user');
      const card = requireText(body.card, 'card');
      const payment = pay(flags, checkouts, user, card);
      sendJson(response, payment.httpStatus, payment.body);
      return;
    }
    default:
      throw new HttpError(404, 'not found');
  }
}

const server = createServer((request, response) => {
  route(request, response).catch((error: unknown) => {
    if (error instanceof HttpError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    console.error(`${request.method} ${request.url} failed:`, error);
    if (!response.headersSent) sendJson(response, 500, { error: 'internal error' });
    else response.end();
  });
});

server.listen(config.port, () => {
  console.log(`offers service listening on :${config.port} (flag ${config.flagName})`);
});

let stopping = false;

/** Stops taking requests, lets the ones in flight finish, then sends the buffered events. */
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);

  const cutOff = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
  clearTimeout(cutOff);

  await flags.close();
  console.log('events flushed, bye');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
