import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { navigationHttpModule, NavigationServiceImpl } from '../../../src/modules/campus';
import { createInMemoryNavigationRepository } from '../../campus/support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Navigation API (Endpoints Públicos)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const service = new NavigationServiceImpl(createInMemoryNavigationRepository());

    app = await buildApp(config, () => ({
      modules: [navigationHttpModule({ navigationService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /nodes responde 200 con la lista de nodos del campus (RF-NAV-01)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/navigation/nodes',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBeTruthy();
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const body = res.json();
    expect(body.length).toBeGreaterThan(0);
    expect(body[0].code).toBeDefined();

    const cached = await app.inject({
      method: 'GET',
      url: '/api/v1/navigation/nodes',
      headers: { 'if-none-match': res.headers.etag as string },
    });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
  });

  it('GET /route calcula la ruta asistida y responde 200 (RF-NAV-01)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/navigation/route?from=BLQ-A&to=BLQ-E',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.from).toBe('BLQ-A');
    expect(body.to).toBe('BLQ-E');
    expect(body.totalDistanceMeters).toBe(85);
    expect(body.steps.length).toBeGreaterThanOrEqual(2);
  });
});
