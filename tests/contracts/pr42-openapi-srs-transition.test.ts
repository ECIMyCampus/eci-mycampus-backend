import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { buildContainer } from '../../src/container';
import type { AppConfig } from '../../src/config/env';
import {
  auditBackendRoutesAgainstSrsV3,
  buildSrsV3TargetOpenApiDocument,
  LEGACY_AND_TRANSIENT_RUNTIME_ROUTES,
  normalizeRouteKey,
  SRS_ERROR_CODES,
  SRS_V3_CANONICAL_ENDPOINTS,
  SRS_V3_ROUTE_COUNTS,
  TargetSrsErrorResponseSchema,
  TRANSIENT_EXCEPTION_SECTION_3_3,
  type OpenApiDocument,
} from '../../src/shared/http/srs-v3-openapi';

const TEST_CONFIG: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://user:pass@localhost:6432/db?pgbouncer=true',
  jwtSecret: 'contract_test_jwt_secret_more_than_16',
  corsOrigin: true,
  emailFrom: 'no-reply@ecimycampus.dev',
  publicWebUrl: 'https://mycampus.escuelaing.edu.co',
  allowLocalLogin: true,
  allowLocalRegistration: true,
  requireEmailVerification: false,
  qrHmacSecret: 'contract_test_hmac_secret_1234',
};

const REPO_ROOT = path.resolve(__dirname, '../..');
const WORKSPACE_SRS_PATH = path.resolve(
  REPO_ROOT,
  '../docs/requirements/revision/14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.md',
);
const OPENAPI_ARTIFACT_PATH = path.resolve(REPO_ROOT, 'docs/api/openapi.srs-v3.json');
const TRANSITION_MATRIX_PATH = path.resolve(REPO_ROOT, 'docs/api/MATRIZ_TRANSICION_FE_BE.md');

function parseFastifyRadixRoutes(treeOutput: string): Array<{ method: string; path: string }> {
  const stack: string[] = [];
  const deduped = new Map<string, { method: string; path: string }>();

  for (const line of treeOutput.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const withMethods = /^([│ ]*)(?:├── |└── )(.+?)\s+\(([^)]+)\)$/.exec(line);
    if (!withMethods) {
      const branchOnly = /^([│ ]*)(?:├── |└── )(.+)$/.exec(line);
      if (branchOnly) {
        const depth = branchOnly[1].length / 4;
        stack[depth] = branchOnly[2];
        stack.length = depth + 1;
      }
      continue;
    }

    const depth = withMethods[1].length / 4;
    stack[depth] = withMethods[2];
    stack.length = depth + 1;
    const fullPath = stack.join('');
    if (fullPath === '*' || fullPath.startsWith('/docs')) continue;

    const methods = withMethods[3]
      .split(',')
      .map((item) => item.trim())
      .filter((method) => method !== 'HEAD');
    for (const method of methods) {
      deduped.set(normalizeRouteKey(method, fullPath), { method, path: fullPath });
    }
  }

  return [...deduped.values()];
}

describe('PR-4.2: SRS v3.0 Target OpenAPI Specification and FE-BE Transition Matrix', () => {
  let app: FastifyInstance;
  let runtimeRoutes: Array<{ method: string; path: string }> = [];
  let swaggerDoc: {
    openapi?: string;
    paths?: Record<string, Record<string, Record<string, unknown>>>;
    components?: { schemas?: Record<string, unknown> };
  };
  let targetOpenApi: OpenApiDocument;
  let artifactOpenApi: OpenApiDocument;

  beforeAll(async () => {
    app = await buildApp(TEST_CONFIG, (logger) => buildContainer(TEST_CONFIG, logger));
    await app.ready();

    runtimeRoutes = parseFastifyRadixRoutes(app.printRoutes({ commonPrefix: false }));
    swaggerDoc = app.swagger() as typeof swaggerDoc;
    targetOpenApi = buildSrsV3TargetOpenApiDocument(swaggerDoc);
    artifactOpenApi = JSON.parse(fs.readFileSync(OPENAPI_ARTIFACT_PATH, 'utf8')) as OpenApiDocument;
  });

  afterAll(async () => {
    await app.close();
  });

  it('reconciles exact SRS v3.0 Section 11 counts (77 Pilot Web API + 2 infra = 79 Pilot Web + 1 Phase 2 = 80)', () => {
    const pilotApi = SRS_V3_CANONICAL_ENDPOINTS.filter((item) => item.scope === 'PILOT_WEB');
    const infraProbes = SRS_V3_CANONICAL_ENDPOINTS.filter((item) => item.scope === 'INFRA_PROBE');
    const phase2 = SRS_V3_CANONICAL_ENDPOINTS.filter((item) => item.scope === 'PHASE_2_BACKLOG');

    expect(pilotApi).toHaveLength(SRS_V3_ROUTE_COUNTS.pilotApiRoutes);
    expect(infraProbes).toHaveLength(SRS_V3_ROUTE_COUNTS.infraProbeRoutes);
    expect(pilotApi.length + infraProbes.length).toBe(SRS_V3_ROUTE_COUNTS.pilotWebTotal);
    expect(phase2).toHaveLength(SRS_V3_ROUTE_COUNTS.phase2BacklogRoutes);
    expect(SRS_V3_CANONICAL_ENDPOINTS).toHaveLength(SRS_V3_ROUTE_COUNTS.section11Total);
    expect(SRS_V3_ROUTE_COUNTS).toEqual({
      pilotApiRoutes: 77,
      infraProbeRoutes: 2,
      pilotWebTotal: 79,
      phase2BacklogRoutes: 1,
      section11Total: 80,
    });

    const uniqueKeys = new Set(SRS_V3_CANONICAL_ENDPOINTS.map((item) => normalizeRouteKey(item.method, item.path)));
    expect(uniqueKeys.size).toBe(80);
  });

  it('matches docs/api/openapi.srs-v3.json deterministically against the live Fastify schema transformer', () => {
    expect(artifactOpenApi).toEqual(targetOpenApi);
    expect(artifactOpenApi.openapi).toBe('3.0.3');

    const artifactOperations: string[] = [];
    for (const [openApiPath, methods] of Object.entries(artifactOpenApi.paths)) {
      for (const method of Object.keys(methods)) {
        artifactOperations.push(`${method.toUpperCase()} ${openApiPath}`);
      }
    }
    expect(artifactOperations).toHaveLength(80);
  });

  it('enforces TargetSrsErrorResponse schema across all target operations without legacy Spanish error keys', () => {
    const validSample = TargetSrsErrorResponseSchema.parse({
      status: 400,
      error: 'Bad Request',
      code: 'VALIDATION_ERROR',
      message: 'La solicitud contiene datos inválidos.',
      path: '/api/v1/events',
      timestamp: '2026-12-17T23:55:00.000Z',
      details: [{ field: 'title', message: 'El título es obligatorio' }],
    });
    expect(validSample.code).toBe('VALIDATION_ERROR');
    expect(SRS_ERROR_CODES).toContain('UNAUTHENTICATED');
    expect(SRS_ERROR_CODES).toContain('TOO_MANY_REQUESTS');

    const targetErrorSchema = artifactOpenApi.components.schemas.TargetSrsErrorResponse as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(targetErrorSchema.required).toEqual(['status', 'error', 'code', 'message', 'path', 'timestamp']);
    expect(targetErrorSchema.properties).toHaveProperty('details');
    expect(targetErrorSchema.properties).not.toHaveProperty('mensaje');
    expect(targetErrorSchema.properties).not.toHaveProperty('detalles');

    for (const [openApiPath, methods] of Object.entries(artifactOpenApi.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const serialized = JSON.stringify(operation);
        expect(serialized, `Legacy "mensaje" leaked into ${method.toUpperCase()} ${openApiPath}`).not.toContain(
          '"mensaje"',
        );
        expect(serialized, `Legacy "detalles" leaked into ${method.toUpperCase()} ${openApiPath}`).not.toContain(
          '"detalles"',
        );
        const responses = operation.responses as Record<string, { headers?: Record<string, unknown> }>;
        for (const response of Object.values(responses)) {
          expect(response.headers?.['X-Request-Id']).toEqual({ $ref: '#/components/headers/XRequestId' });
        }
      }
    }
  });

  it('accounts for 100% of active runtime routes without missing mappings or silent removals of frozen FE endpoints', () => {
    const audit = auditBackendRoutesAgainstSrsV3(runtimeRoutes);

    expect(audit.unaccountedRuntimeRoutes).toEqual([]);
    expect(audit.missingExpectedRuntimeRoutes).toEqual([]);
    expect(audit.canonicalCount).toBe(80);
    expect(audit.canonicalImplementedCount).toBe(44);
    expect(audit.canonicalLegacyBackedCount).toBe(35);
    expect(audit.canonicalPendingCount).toBe(1);
    expect(audit.extraRuntimeCount).toBe(LEGACY_AND_TRANSIENT_RUNTIME_ROUTES.length);
    expect(audit.totalAccountedRuntimeRoutes).toBe(runtimeRoutes.length);
    expect(runtimeRoutes).toHaveLength(107);

    // Every frozen frontend route must remain mounted in live runtime.
    const liveKeys = new Set(runtimeRoutes.map((route) => normalizeRouteKey(route.method, route.path)));
    const frozenFeRoutes = LEGACY_AND_TRANSIENT_RUNTIME_ROUTES.filter(
      (route) => route.classification === 'FROZEN_FE_COMPAT' || route.classification === 'TRANSIENT_EXCEPTION_3_3',
    );
    expect(frozenFeRoutes.length).toBeGreaterThanOrEqual(8);
    for (const feRoute of frozenFeRoutes) {
      expect(liveKeys.has(normalizeRouteKey(feRoute.method, feRoute.path)), `${feRoute.method} ${feRoute.path}`).toBe(
        true,
      );
    }

    // Phase 2 backlog endpoint must be present in target OpenAPI and absent from live runtime.
    const mobileKey = normalizeRouteKey('POST', '/api/v1/auth/microsoft/mobile/exchange');
    expect(liveKeys.has(mobileKey)).toBe(false);
    const mobileOp = artifactOpenApi.paths['/api/v1/auth/microsoft/mobile/exchange']?.post;
    expect(mobileOp?.['x-srs-scope']).toBe('PHASE_2_BACKLOG');
    expect(mobileOp?.['x-implementation-status']).toBe('PENDING_PHASE_2');

    // Public catalog GET routes carry ETag and Cache-Control in target OpenAPI.
    for (const publicCatalogPath of [
      '/api/v1/campus/buildings',
      '/api/v1/campus/buildings/{id}',
      '/api/v1/campus/places',
      '/api/v1/campus/services',
      '/api/v1/campus/faculties',
      '/api/v1/campus/programs',
      '/api/v1/campus/sports',
      '/api/v1/campus/navigation/nodes',
    ]) {
      const res200 = (
        artifactOpenApi.paths[publicCatalogPath]?.get?.responses as Record<string, { headers?: Record<string, unknown> }>
      )['200'];
      expect(res200?.headers?.ETag).toEqual({ $ref: '#/components/headers/ETag' });
      expect(res200?.headers?.['Cache-Control']).toEqual({ $ref: '#/components/headers/CacheControlPublic' });
    }
  });

  it('tracks transient exception §3.3 (GET /api/v1/users/me/data) explicitly in OpenAPI, runtime, and FE-BE matrix', async () => {
    expect(artifactOpenApi['x-transient-exceptions']).toEqual([TRANSIENT_EXCEPTION_SECTION_3_3]);

    const meDataOp = swaggerDoc.paths?.['/api/v1/users/me/data']?.get;
    expect(meDataOp?.deprecated).toBe(true);

    // Live runtime boundary checks: `/users/me/data` remains active & authenticated; `mobile/exchange` is unmounted (404);
    // and `/docs/json` reflects live runtime (105 ops) separately from the 80-op target OpenAPI artifact.
    const unauthMeData = await app.inject({ method: 'GET', url: '/api/v1/users/me/data' });
    expect(unauthMeData.statusCode).toBe(401);

    const mobileExchangeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/microsoft/mobile/exchange',
      payload: { code: 'c', codeVerifier: 'v'.repeat(43), redirectUri: 'ecimycampus://callback' },
    });
    expect(mobileExchangeRes.statusCode).toBe(404);

    const docsRes = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docsRes.statusCode).toBe(200);
    const runtimeOpsCount = Object.values(
      (docsRes.json() as { paths: Record<string, Record<string, unknown>> }).paths,
    ).reduce((sum, methods) => sum + Object.keys(methods).length, 0);
    expect(runtimeOpsCount).toBe(105);

    const matrixContent = fs.readFileSync(TRANSITION_MATRIX_PATH, 'utf8');
    expect(matrixContent).toContain('CUMPLIMIENTO PARCIAL POR EXCEPCIÓN TRANSITORIA CONTROLADA');
    expect(matrixContent).toContain('/api/v1/users/me/data');
    expect(matrixContent).toContain('DownloadMyData.tsx');
    expect(matrixContent).toContain('/api/v1/admin/users/:id/data-export');
    expect(matrixContent).toContain('POST /api/v1/auth/microsoft/mobile/exchange');

    for (const canonical of SRS_V3_CANONICAL_ENDPOINTS) {
      expect(matrixContent, `Missing canonical path ${canonical.method} ${canonical.path} in transition matrix`).toContain(
        canonical.path,
      );
    }
    for (const extra of LEGACY_AND_TRANSIENT_RUNTIME_ROUTES) {
      expect(matrixContent, `Missing legacy/extra path ${extra.method} ${extra.path} in transition matrix`).toContain(
        extra.path,
      );
    }
  });

  it('verifies 100% parity with SRS v3.0 Section 11 table when workspace parent SRS document is present', () => {
    if (!fs.existsSync(WORKSPACE_SRS_PATH)) {
      return;
    }
    const rawLines = fs.readFileSync(WORKSPACE_SRS_PATH, 'utf8').split(/\r?\n/);
    const sec11Start = rawLines.findIndex((line) => line.startsWith('## 11. CONTRATO MAESTRO DE ENDPOINTS'));
    expect(sec11Start).toBeGreaterThan(-1);

    const srsTableRows: Array<{ method: string; path: string }> = [];
    for (let i = sec11Start + 1; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (line.startsWith('## 12.')) break;
      const match = /^\|\s*[^|]+\s*\|\s*(GET|POST|PUT|PATCH|DELETE)\s*\|\s*([^\s|]+)\s*\|/.exec(line);
      if (match) {
        srsTableRows.push({ method: match[1], path: match[2] });
      }
    }

    expect(srsTableRows).toHaveLength(80);
    const catalogSet = new Set(SRS_V3_CANONICAL_ENDPOINTS.map((item) => `${item.method} ${item.path}`));
    for (const row of srsTableRows) {
      expect(catalogSet.has(`${row.method} ${row.path}`), `Missing from catalog: ${row.method} ${row.path}`).toBe(
        true,
      );
    }
  });
});
