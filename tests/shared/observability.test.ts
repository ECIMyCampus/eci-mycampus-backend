import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { context as otelContext, propagation, trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app';
import { loadConfig } from '../../src/config/env';
import { createTelemetryBootstrap, isOpenTelemetryInitialized } from '../../src/instrumentation';
import type { INotificationRepository, OutboxMessage } from '../../src/modules/notifications/repositories/notification.repository';
import {
  OutboxProcessorService,
  type OutboxSendContext,
} from '../../src/modules/notifications/services/outbox-processor.service';
import { DEFAULT_ERROR_MESSAGES } from '../../src/shared/errors/error-handler';
import { getAuditCorrelationFields } from '../../src/shared/persistence/prisma-audit-correlation';
import {
  buildPinoLoggerOptions,
  isSensitiveLogKey,
  REDACTED_VALUE,
  sanitizeLogValue,
  scrubSensitiveText,
} from '../../src/shared/utils/logger';
import {
  extractTraceId,
  generateTraceparent,
  getCurrentRequestId,
  getCurrentTraceparent,
  isValidTraceparent,
  parseTraceparent,
  resolveTraceparent,
  runWithCorrelationContext,
} from '../../src/shared/utils/request-context';

function createTestConfig(overrides: Partial<NodeJS.ProcessEnv> = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/ecimycampus_test',
    JWT_SECRET: 'test_jwt_secret_key_for_pr61_observability_12345',
    QR_HMAC_SECRET: 'test_qr_hmac_secret_for_pr61_observability_12345',
    EMAIL_FROM: 'no-reply@ecimycampus.test',
    OUTBOX_WORKER_ENABLED: 'false',
    ...overrides,
  });
}

function createLogCaptureStream() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      callback();
    },
  });
  return {
    stream,
    raw(): string {
      return chunks.join('');
    },
    entries(): Array<Record<string, unknown>> {
      return chunks
        .join('')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

function createInMemoryOutboxRepository(initialRows: OutboxMessage[]) {
  const rows = initialRows.map((row) => ({ ...row }));
  const repo: INotificationRepository = {
    findUserNotifications: async () => [],
    countUnread: async () => 0,
    markAsRead: async () => false,
    markAllAsRead: async () => 0,
    createInAppNotification: async () => undefined,
    createOutboxMessage: async () => undefined,
    findPendingOutboxMessages: async () => {
      const pending = rows.filter((r) => r.status === 'PENDIENTE');
      for (const row of pending) {
        row.status = 'EN_PROCESO';
        row.claimToken = `claim-${row.id}`;
      }
      return pending.map((r) => ({ ...r }));
    },
    claimOutboxMessageForDelivery: async (id) => {
      const found = rows.find((r) => r.id === id && r.status === 'EN_PROCESO');
      return found ? { ...found } : null;
    },
    renewOutboxLeases: async () => [],
    recoverExpiredOutboxLeases: async () => [],
    markOutboxProcessed: async (id) => {
      const found = rows.find((r) => r.id === id);
      if (!found) return false;
      found.status = 'ENVIADO';
      return true;
    },
    markOutboxFailed: async (id) => {
      const found = rows.find((r) => r.id === id);
      if (!found) return false;
      found.status = 'FALLIDO';
      return true;
    },
  };
  return { repo, rows };
}

interface OtlpExportedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes?: Array<{ key: string; value: { stringValue?: string; intValue?: string | number } }>;
}

interface OtlpExportPayload {
  resourceSpans?: Array<{
    resource?: {
      attributes?: Array<{ key: string; value: { stringValue?: string } }>;
    };
    scopeSpans?: Array<{
      spans?: OtlpExportedSpan[];
    }>;
  }>;
}

async function startLocalOtlpCollector() {
  const receivedPayloads: OtlpExportPayload[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'POST' && req.url === '/v1/traces') {
      const bodyChunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => bodyChunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(bodyChunks).toString('utf8');
        try {
          receivedPayloads.push(JSON.parse(rawBody) as OtlpExportPayload);
        } catch {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_json' }));
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ partialSuccess: {} }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${address.port}/v1/traces`;

  return {
    endpoint,
    receivedPayloads,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

describe('PR-6.1: Pino PII redaction, W3C traceparent correlation, and OpenTelemetry', () => {
  describe('Pino redaction and recursive sanitization', () => {
    it('emits zero PII or secrets in real Pino stdout JSON across headers, nested objects, arrays, and Error instances', async () => {
      const capture = createLogCaptureStream();
      const secrets = {
        authHeader: 'Bearer super-secret-jwt-access-token',
        cookieHeader: 'refresh_token=secret-cookie-value; session=abc123',
        setCookieHeader: 'refresh_token=new-secret-cookie; HttpOnly; Secure',
        originVerify: 'origin-verify-shared-secret-999',
        azureFdid: 'azure-fdid-tenant-guid-888',
        password: 'PlainTextPassword!2026',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$secretHashMaterial',
        passwordResetToken: 'reset-tok-secret-555',
        email: 'student.sensitive@mail.escuelaing.edu.co',
        nestedEmail: 'organizer.nested@escuelaing.edu.co',
        apiKey: 're_live_secret_api_key_777',
        connectionString: 'InstrumentationKey=secret-ikey;IngestionEndpoint=https://eastus.in.applicationinsights.azure.com/',
        jwtRaw: [
          Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
          Buffer.from(JSON.stringify({ sub: 'user-123', email: 'abc@example.co' })).toString('base64url'),
          'signaturepart1234',
        ].join('.'),
        dbUrl: 'postgresql://appuser:ultraSecretDbPass@db.internal:6432/ecimycampus?pgbouncer=true',
      };

      const app = await buildApp(
        createTestConfig(),
        () => ({
          modules: [
            {
              prefix: '/api/v1/obs-test',
              errorMessages: DEFAULT_ERROR_MESSAGES,
              async routes(scope) {
                scope.get('/log-secrets', { config: { public: true } }, async (request) => {
                  const nestedErr = new Error(
                    `Failed sending to ${secrets.email} with ${secrets.authHeader} and ${secrets.dbUrl}`,
                  ) as Error & { config?: unknown; cause?: unknown };
                  nestedErr.config = {
                    headers: {
                      authorization: secrets.authHeader,
                      cookie: secrets.cookieHeader,
                      'x-origin-verify': secrets.originVerify,
                      'x-azure-fdid': secrets.azureFdid,
                    },
                  };
                  nestedErr.cause = new Error(`Downstream token=${secrets.passwordResetToken} jwt=${secrets.jwtRaw}`);

                  request.log.info(
                    {
                      password: secrets.password,
                      passwordHash: secrets.passwordHash,
                      passwordResetToken: secrets.passwordResetToken,
                      email: secrets.email,
                      authorization: secrets.authHeader,
                      cookie: secrets.cookieHeader,
                      'set-cookie': secrets.setCookieHeader,
                      'x-origin-verify': secrets.originVerify,
                      'x-azure-fdid': secrets.azureFdid,
                      apiKey: secrets.apiKey,
                      connectionString: secrets.connectionString,
                      deep: {
                        level1: {
                          level2: {
                            level3: {
                              email: secrets.nestedEmail,
                              passwordConfirmation: 'AnotherSecret!99',
                              items: [{ refreshToken: 'nested-refresh-secret-token' }],
                            },
                          },
                        },
                      },
                      err: nestedErr,
                    },
                    'Observability redaction probe',
                  );

                  return { ok: true };
                });
              },
            },
          ],
          dispose: async () => undefined,
        }),
        { loggerStream: capture.stream, loggerLevel: 'debug' },
      );

      try {
        await app.ready();
        const signedJwt = app.jwt.sign({
          id: 'pr61-user',
          email: secrets.email,
          role: 'ESTUDIANTE',
          permissions: [],
        });
        secrets.authHeader = `Bearer ${signedJwt}`;
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/obs-test/log-secrets?token=query-secret-token&email=query.user@escuelaing.edu.co',
          headers: {
            authorization: secrets.authHeader,
            cookie: secrets.cookieHeader,
            'x-origin-verify': secrets.originVerify,
            'x-azure-fdid': secrets.azureFdid,
            'x-request-id': 'req-pr61-pii-01',
          },
        });
        expect(res.statusCode).toBe(200);
      } finally {
        await app.close();
      }

      const stdout = capture.raw();
      expect(stdout.length).toBeGreaterThan(0);

      for (const secretValue of Object.values(secrets)) {
        expect(stdout).not.toContain(secretValue);
      }
      expect(stdout).not.toContain('query-secret-token');
      expect(stdout).not.toContain('query.user@escuelaing.edu.co');
      expect(stdout).not.toContain('AnotherSecret!99');
      expect(stdout).not.toContain('nested-refresh-secret-token');
      expect(stdout).not.toContain('ultraSecretDbPass');
      expect(stdout).not.toContain('secret-ikey');
      expect(stdout).toContain(REDACTED_VALUE);
      expect(stdout).toContain('[REDACTED_EMAIL]');
      expect(stdout).toContain('[REDACTED_JWT]');

      const entries = capture.entries();
      const probeLog = entries.find((e) => e.msg === 'Observability redaction probe');
      expect(probeLog).toBeDefined();
      expect(probeLog?.password).toBe(REDACTED_VALUE);
      expect(probeLog?.passwordHash).toBe(REDACTED_VALUE);
      expect(probeLog?.passwordResetToken).toBe(REDACTED_VALUE);
      expect(probeLog?.email).toBe(REDACTED_VALUE);
      expect(probeLog?.['set-cookie']).toBe(REDACTED_VALUE);
      expect(probeLog?.['x-origin-verify']).toBe(REDACTED_VALUE);
      expect(probeLog?.['x-azure-fdid']).toBe(REDACTED_VALUE);

      const deep = probeLog?.deep as {
        level1: {
          level2: {
            level3: { email: string; passwordConfirmation: string; items: Array<{ refreshToken: string }> };
          };
        };
      };
      expect(deep.level1.level2.level3.email).toBe(REDACTED_VALUE);
      expect(deep.level1.level2.level3.passwordConfirmation).toBe(REDACTED_VALUE);
      expect(deep.level1.level2.level3.items[0]?.refreshToken).toBe(REDACTED_VALUE);

      const reqLog = entries.find((e) => e.req !== undefined);
      const reqHeaders = (reqLog?.req as { headers?: Record<string, unknown> } | undefined)?.headers;
      expect(reqHeaders?.authorization).toBe(REDACTED_VALUE);
      expect(reqHeaders?.cookie).toBe(REDACTED_VALUE);
      expect(reqHeaders?.['x-origin-verify']).toBe(REDACTED_VALUE);
      expect(reqHeaders?.['x-azure-fdid']).toBe(REDACTED_VALUE);
    });

    it('handles circular references, max depth, and classifies sensitive keys accurately', () => {
      expect(isSensitiveLogKey('password')).toBe(true);
      expect(isSensitiveLogKey('passwordConfirm')).toBe(true);
      expect(isSensitiveLogKey('X-Origin-Verify')).toBe(true);
      expect(isSensitiveLogKey('x-azure-fdid')).toBe(true);
      expect(isSensitiveLogKey('set-cookie')).toBe(true);
      expect(isSensitiveLogKey('outboxId')).toBe(false);
      expect(isSensitiveLogKey('traceparent')).toBe(false);
      expect(isSensitiveLogKey('requestId')).toBe(false);

      const cyclic: Record<string, unknown> = { ok: true, email: 'leak@example.com' };
      cyclic.self = cyclic;
      const sanitized = sanitizeLogValue(cyclic) as Record<string, unknown>;
      expect(sanitized.email).toBe(REDACTED_VALUE);
      expect(sanitized.self).toBe('[CIRCULAR]');

      expect(scrubSensitiveText('AccountKey=abc123;Endpoint=https://example.com')).toBe(
        'AccountKey=[REDACTED];Endpoint=https://example.com',
      );
      const opts = buildPinoLoggerOptions({ level: 'info' });
      expect(opts.redact.censor).toBe(REDACTED_VALUE);
      expect(opts.serializers.res({ statusCode: 200, headers: { 'set-cookie': 'a=b', etag: '"v1"' } })).toEqual({
        statusCode: 200,
        headers: { 'set-cookie': REDACTED_VALUE, etag: '"v1"' },
      });
    });
  });

  describe('W3C traceparent and requestId correlation', () => {
    it('validates, parses, resolves, and rejects malformed/all-zero W3C traceparent headers', () => {
      const valid = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      expect(isValidTraceparent(valid)).toBe(true);
      expect(parseTraceparent(valid)).toEqual({
        version: '00',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        parentId: '00f067aa0ba902b7',
        traceFlags: '01',
      });
      expect(extractTraceId(valid)).toBe('4bf92f3577b34da6a3ce929d0e0e4736');

      expect(isValidTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBe(false);
      expect(isValidTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBe(false);
      expect(isValidTraceparent('not-a-traceparent')).toBe(false);

      expect(resolveTraceparent(valid.toUpperCase())).toBe(valid);
      expect(isValidTraceparent(resolveTraceparent('bad-header'))).toBe(true);
      expect(isValidTraceparent(generateTraceparent())).toBe(true);
    });

    it('propagates requestId and traceparent across HTTP, AuditLog helper, NotificationOutbox, and in-process Worker', async () => {
      const incomingRequestId = 'pr61-http-worker-01';
      const incomingTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      const expectedTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';

      const capture = createLogCaptureStream();
      let capturedAuditCorrelation: { requestId: string | null; traceparent: string | null } | null = null;
      const queuedOutbox: OutboxMessage[] = [];
      let deliveredContext: OutboxSendContext | undefined;

      const app = await buildApp(
        createTestConfig(),
        (logger) => ({
          modules: [
            {
              prefix: '/api/v1/obs-flow',
              errorMessages: DEFAULT_ERROR_MESSAGES,
              async routes(scope) {
                scope.post('/enqueue', { config: { public: true } }, async () => {
                  capturedAuditCorrelation = getAuditCorrelationFields();
                  queuedOutbox.push({
                    id: 'outbox-pr61-1',
                    recipientId: 'user-pr61-1',
                    eventType: 'GENERIC_NOTIFICATION',
                    idempotencyKey: 'mc:v1:GENERIC_NOTIFICATION:scope:user-pr61-1:1',
                    channel: 'EMAIL',
                    destination: 'recipient@mail.escuelaing.edu.co',
                    subject: 'Correlated notice',
                    content: 'Hello from correlated flow',
                    payload: {},
                    status: 'PENDIENTE',
                    retryCount: 0,
                    maxRetries: 5,
                    traceparent: getCurrentTraceparent(),
                    createdAt: new Date(),
                  });

                  const { repo } = createInMemoryOutboxRepository(queuedOutbox);
                  const worker = new OutboxProcessorService(
                    repo,
                    {
                      async send(_to, _subject, _body, context) {
                        deliveredContext = context;
                      },
                    },
                    { workerId: 'worker-pr61-test', logger },
                  );

                  // Execute worker cycle simulating asynchronous in-process pickup from persisted outbox traceparent
                  await runWithCorrelationContext({ requestId: undefined, traceparent: undefined }, () =>
                    worker.runCycle(1),
                  );

                  return {
                    requestId: getCurrentRequestId(),
                    traceparent: getCurrentTraceparent(),
                  };
                });
              },
            },
          ],
          dispose: async () => undefined,
        }),
        { loggerStream: capture.stream, loggerLevel: 'info' },
      );

      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/obs-flow/enqueue',
          headers: {
            'x-request-id': incomingRequestId,
            traceparent: incomingTraceparent,
          },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers['x-request-id']).toBe(incomingRequestId);
        expect(res.headers['traceparent']).toBe(incomingTraceparent);
      } finally {
        await app.close();
      }

      expect(capturedAuditCorrelation).toEqual({
        requestId: incomingRequestId,
        traceparent: incomingTraceparent,
      });
      expect(queuedOutbox[0]?.traceparent).toBe(incomingTraceparent);
      expect(deliveredContext?.traceparent).toBeTruthy();
      expect(extractTraceId(deliveredContext?.traceparent)).toBe(expectedTraceId);

      const entries = capture.entries();
      const workerLog = entries.find((e) => e.msg === 'Outbox notification processed successfully');
      expect(workerLog).toBeDefined();
      expect(workerLog?.traceId).toBe(expectedTraceId);
      expect(extractTraceId(String(workerLog?.traceparent))).toBe(expectedTraceId);
      expect(JSON.stringify(workerLog)).not.toContain('recipient@mail.escuelaing.edu.co');
    });
  });

  describe('OpenTelemetry conditional initialization and OTLP local collector export', () => {
    it('stays a no-op without APPLICATIONINSIGHTS_CONNECTION_STRING and avoids duplicate initialization when enabled', () => {
      expect(isOpenTelemetryInitialized()).toBe(false);

      const useAzureMonitorSpy = vi.fn();
      const disabledBootstrap = createTelemetryBootstrap();
      const missingResult = disabledBootstrap.initialize({
        env: {},
        useAzureMonitorFn: useAzureMonitorSpy,
      });
      expect(missingResult).toEqual({ enabled: false, reason: 'missing_connection_string' });
      expect(disabledBootstrap.isInitialized()).toBe(false);
      expect(useAzureMonitorSpy).not.toHaveBeenCalled();

      const fakeConnStr =
        'InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://local.test/';
      const enabledBootstrap = createTelemetryBootstrap();
      const firstInit = enabledBootstrap.initialize({
        env: { APPLICATIONINSIGHTS_CONNECTION_STRING: fakeConnStr },
        useAzureMonitorFn: useAzureMonitorSpy,
      });
      const secondInit = enabledBootstrap.initialize({
        env: { APPLICATIONINSIGHTS_CONNECTION_STRING: fakeConnStr },
        useAzureMonitorFn: useAzureMonitorSpy,
      });

      expect(firstInit).toEqual({ enabled: true, reason: 'initialized' });
      expect(secondInit).toEqual({ enabled: true, reason: 'already_initialized' });
      expect(enabledBootstrap.isInitialized()).toBe(true);
      expect(useAzureMonitorSpy).toHaveBeenCalledTimes(1);
      expect(useAzureMonitorSpy).toHaveBeenCalledWith({
        azureMonitorExporterOptions: { connectionString: fakeConnStr },
        instrumentationOptions: {
          http: { enabled: true },
          postgreSql: { enabled: true },
          console: { enabled: false },
        },
      });
    });

    it('exports correlated HTTP and in-process outbox worker spans to a local OTLP/HTTP collector', async () => {
      const collector = await startLocalOtlpCollector();
      const exporter = new OTLPTraceExporter({ url: collector.endpoint });
      const provider = new NodeTracerProvider({
        resource: resourceFromAttributes({ 'service.name': 'eci-mycampus-backend-test' }),
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      provider.register();

      try {
        let persistedTraceparent: string | null = null;
        let deliveredTraceparent: string | null = null;
        const tracer = trace.getTracer('eci-mycampus.test');

        const httpTraceId = await tracer.startActiveSpan('http.request.POST.enqueue', async (httpSpan) => {
          try {
            const sc = httpSpan.spanContext();
            persistedTraceparent = `00-${sc.traceId}-${sc.spanId}-01`;
            return sc.traceId;
          } finally {
            httpSpan.end();
          }
        });

        expect(isValidTraceparent(persistedTraceparent)).toBe(true);

        const { repo } = createInMemoryOutboxRepository([
          {
            id: 'outbox-otlp-1',
            recipientId: 'user-otlp-1',
            eventType: 'EVENT_APPROVED',
            idempotencyKey: 'mc:v1:EVENT_APPROVED:e1:user-otlp-1:1',
            channel: 'EMAIL',
            destination: 'otlp.recipient@mail.escuelaing.edu.co',
            subject: 'OTLP trace test',
            content: 'Trace continuity body',
            payload: {},
            status: 'PENDIENTE',
            retryCount: 0,
            maxRetries: 5,
            traceparent: persistedTraceparent,
            createdAt: new Date(),
          },
        ]);

        const worker = new OutboxProcessorService(
          repo,
          {
            async send(_to, _subject, _body, context) {
              deliveredTraceparent = context?.traceparent ?? null;
            },
          },
          { workerId: 'worker-otlp-test' },
        );

        await worker.runCycle(1);
        await provider.forceFlush();

        expect(extractTraceId(deliveredTraceparent)).toBe(httpTraceId);

        const allSpans = collector.receivedPayloads.flatMap(
          (payload) =>
            payload.resourceSpans?.flatMap(
              (rs) => rs.scopeSpans?.flatMap((ss) => ss.spans ?? []) ?? [],
            ) ?? [],
        );
        const httpSpanExport = allSpans.find((s) => s.name === 'http.request.POST.enqueue');
        const workerSpanExport = allSpans.find((s) => s.name === 'outbox.process');

        expect(httpSpanExport).toBeDefined();
        expect(workerSpanExport).toBeDefined();
        expect(workerSpanExport?.traceId.toLowerCase()).toBe(httpTraceId.toLowerCase());
        expect(workerSpanExport?.parentSpanId?.toLowerCase()).toBe(httpSpanExport?.spanId.toLowerCase());

        const workerSpanJson = JSON.stringify(workerSpanExport);
        expect(workerSpanJson).not.toContain('otlp.recipient@mail.escuelaing.edu.co');
      } finally {
        await provider.shutdown();
        trace.disable();
        propagation.disable();
        otelContext.disable();
        await collector.close();
      }
    });
  });
});
