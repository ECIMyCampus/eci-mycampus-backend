import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

export const MAILPIT_IMAGE = 'axllent/mailpit:v1';
export const MAILPIT_SMTP_PORT = 1025;
export const MAILPIT_HTTP_PORT = 8025;

export interface MailpitMessageSummary {
  ID: string;
  MessageID: string;
  From: { Name: string; Address: string };
  To: Array<{ Name: string; Address: string }>;
  Cc: Array<{ Name: string; Address: string }>;
  Bcc: Array<{ Name: string; Address: string }>;
  Subject: string;
  Snippet: string;
}

export interface MailpitMessageDetail extends MailpitMessageSummary {
  Text: string;
  HTML: string;
}

export interface ResendBridgeRequestContext {
  to: string;
  from: string;
  subject: string;
  html: string;
  idempotencyKey?: string;
  attemptNumber: number;
}

export type ResendBridgeFaultAction =
  | { type: 'deliver' }
  | { type: 'delay_deliver'; delayMs: number }
  | { type: 'hang_after_smtp'; delayMs: number }
  | { type: 'http_error'; statusCode: number; name: string; message: string; headers?: Record<string, string> };

export interface ResendMailpitBridgeOptions {
  expectedApiKey?: string;
  idempotencyTtlMs?: number;
  clock?: () => number;
  onRequest?: (ctx: ResendBridgeRequestContext) => ResendBridgeFaultAction | Promise<ResendBridgeFaultAction>;
}

export interface MailpitHarness {
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly httpBaseUrl: string;
  readonly resendBridgeBaseUrl: string;
  readonly recordedHttpCalls: Array<{
    to: string;
    subject: string;
    idempotencyKey?: string;
    statusCode: number;
    deduplicated: boolean;
  }>;
  setFaultHandler(
    handler:
      | ((ctx: ResendBridgeRequestContext) => ResendBridgeFaultAction | Promise<ResendBridgeFaultAction>)
      | undefined,
  ): void;
  resetBridgeState(): void;
  listMessages(): Promise<MailpitMessageSummary[]>;
  getMessage(id: string): Promise<MailpitMessageDetail>;
  clearMessages(): Promise<void>;
  stop(): Promise<void>;
}

function extractAddress(raw: string): string {
  const bracketed = /<([^<>]+)>/.exec(raw);
  return (bracketed ? bracketed[1] : raw).trim();
}

function readSmtpLine(socket: ReturnType<typeof createConnection>, expectedPrefixes: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      for (const line of lines) {
        if (!line) continue;
        // Multi-line SMTP greeting/EHLO lines have '-' at index 3; final line has ' '.
        if (line.length >= 4 && line[3] === ' ') {
          cleanup();
          if (expectedPrefixes.some((p) => line.startsWith(p))) {
            resolve(line);
          } else {
            reject(new Error(`Unexpected SMTP response: ${line}`));
          }
          return;
        }
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

async function sendSmtpToMailpit(params: {
  host: string;
  port: number;
  from: string;
  to: string;
  subject: string;
  html: string;
}): Promise<string> {
  const socket = createConnection({ host: params.host, port: params.port });
  const messageId = `<${randomUUID()}@ecimycampus.test>`;
  try {
    await readSmtpLine(socket, ['220']);
    socket.write('EHLO localhost\r\n');
    await readSmtpLine(socket, ['250']);

    socket.write(`MAIL FROM:<${extractAddress(params.from)}>\r\n`);
    await readSmtpLine(socket, ['250']);

    socket.write(`RCPT TO:<${extractAddress(params.to)}>\r\n`);
    await readSmtpLine(socket, ['250']);

    socket.write('DATA\r\n');
    await readSmtpLine(socket, ['354']);

    const encodedSubject = /[^\x20-\x7E]/.test(params.subject)
      ? `=?UTF-8?B?${Buffer.from(params.subject, 'utf8').toString('base64')}?=`
      : params.subject;
    const base64Body = Buffer.from(params.html, 'utf8')
      .toString('base64')
      .replace(/(.{76})/g, '$1\r\n');
    const rawMime = [
      `From: ${params.from}`,
      `To: ${params.to}`,
      `Subject: ${encodedSubject}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body,
      '',
      '.',
      '',
    ].join('\r\n');
    socket.write(rawMime);
    await readSmtpLine(socket, ['250']);

    socket.write('QUIT\r\n');
    await readSmtpLine(socket, ['221']).catch(() => undefined);
    return messageId;
  } finally {
    socket.destroy();
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export async function startMailpitHarness(
  options: ResendMailpitBridgeOptions = {},
): Promise<MailpitHarness> {
  const container: StartedTestContainer = await new GenericContainer(MAILPIT_IMAGE)
    .withExposedPorts(MAILPIT_SMTP_PORT, MAILPIT_HTTP_PORT)
    .withWaitStrategy(Wait.forHttp('/api/v1/messages', MAILPIT_HTTP_PORT).forStatusCode(200))
    .start();

  const smtpHost = container.getHost();
  const smtpPort = container.getMappedPort(MAILPIT_SMTP_PORT);
  const httpBaseUrl = `http://${container.getHost()}:${container.getMappedPort(MAILPIT_HTTP_PORT)}`;

  const expectedApiKey = options.expectedApiKey ?? 're_mailpit_test_key';
  const ttlMs = options.idempotencyTtlMs ?? 24 * 60 * 60 * 1_000;
  const clock = options.clock ?? (() => Date.now());
  let faultHandler = options.onRequest;
  let attempts = 0;

  const dedupeCache = new Map<string, { emailId: string; payloadHash: string; expiresAt: number }>();
  const recordedHttpCalls: MailpitHarness['recordedHttpCalls'] = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/emails') {
        writeJson(res, 404, { name: 'not_found', statusCode: 404, message: 'Not found' });
        return;
      }

      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${expectedApiKey}`) {
        writeJson(res, 401, { name: 'invalid_api_key', statusCode: 401, message: 'Invalid API key' });
        return;
      }

      const body = await readJsonBody(req);
      const from = String(body.from ?? '');
      const to = Array.isArray(body.to) ? String(body.to[0] ?? '') : String(body.to ?? '');
      const subject = String(body.subject ?? '');
      const html = String(body.html ?? '');
      const rawKey = req.headers['idempotency-key'];
      const idempotencyKey = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim() : undefined;
      if (idempotencyKey && idempotencyKey.length > 256) {
        writeJson(res, 400, {
          name: 'invalid_idempotent_request',
          statusCode: 400,
          message: 'Idempotency-Key exceeds 256 characters',
        });
        return;
      }

      const now = clock();
      const payloadHash = JSON.stringify({ from, to, subject, html });
      if (idempotencyKey) {
        const cached = dedupeCache.get(idempotencyKey);
        if (cached && cached.expiresAt > now) {
          if (cached.payloadHash !== payloadHash) {
            recordedHttpCalls.push({ to, subject, idempotencyKey, statusCode: 409, deduplicated: false });
            writeJson(res, 409, {
              name: 'idempotent_request_conflict',
              statusCode: 409,
              message: 'Idempotency-Key reused with different payload',
            });
            return;
          }
          recordedHttpCalls.push({ to, subject, idempotencyKey, statusCode: 200, deduplicated: true });
          writeJson(res, 200, { id: cached.emailId });
          return;
        }
      }

      attempts += 1;
      const action: ResendBridgeFaultAction = faultHandler
        ? await faultHandler({ to, from, subject, html, idempotencyKey, attemptNumber: attempts })
        : { type: 'deliver' };

      if (action.type === 'http_error') {
        recordedHttpCalls.push({ to, subject, idempotencyKey, statusCode: action.statusCode, deduplicated: false });
        writeJson(
          res,
          action.statusCode,
          { name: action.name, statusCode: action.statusCode, message: action.message },
          action.headers,
        );
        return;
      }

      if (action.type === 'delay_deliver') {
        await new Promise((resolve) => setTimeout(resolve, action.delayMs));
        if (res.destroyed || req.destroyed) {
          return;
        }
      }

      const deliveredId = randomUUID();
      await sendSmtpToMailpit({ host: smtpHost, port: smtpPort, from, to, subject, html });
      if (idempotencyKey) {
        dedupeCache.set(idempotencyKey, { emailId: deliveredId, payloadHash, expiresAt: now + ttlMs });
      }

      if (action.type === 'hang_after_smtp') {
        // Simulate external timeout/drop AFTER provider accepted the email so retry tests prove Idempotency-Key dedupe.
        await new Promise((resolve) => setTimeout(resolve, action.delayMs));
        if (res.destroyed || req.destroyed) {
          return;
        }
      }

      recordedHttpCalls.push({ to, subject, idempotencyKey, statusCode: 200, deduplicated: false });
      writeJson(res, 200, { id: deliveredId });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        writeJson(res, 500, {
          name: 'internal_server_error',
          statusCode: 500,
          message: err instanceof Error ? err.message : 'Mailpit bridge error',
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    smtpHost,
    smtpPort,
    httpBaseUrl,
    resendBridgeBaseUrl: `http://127.0.0.1:${port}`,
    recordedHttpCalls,
    setFaultHandler(handler) {
      faultHandler = handler;
    },
    resetBridgeState() {
      dedupeCache.clear();
      recordedHttpCalls.length = 0;
      attempts = 0;
    },
    async listMessages() {
      const response = await fetch(`${httpBaseUrl}/api/v1/messages?limit=200`);
      if (!response.ok) throw new Error(`Mailpit listMessages failed: ${response.status}`);
      const json = (await response.json()) as { messages: MailpitMessageSummary[] };
      return json.messages ?? [];
    },
    async getMessage(id: string) {
      const response = await fetch(`${httpBaseUrl}/api/v1/message/${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error(`Mailpit getMessage failed: ${response.status}`);
      return (await response.json()) as MailpitMessageDetail;
    },
    async clearMessages() {
      const response = await fetch(`${httpBaseUrl}/api/v1/messages`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`Mailpit clearMessages failed: ${response.status}`);
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await container.stop();
    },
  };
}
