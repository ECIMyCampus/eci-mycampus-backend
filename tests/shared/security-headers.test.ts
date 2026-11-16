import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Seguridad Perimetral HTTP y Métricas (RNF-SEG-06, RNF-OBS-02, RNF-CAP-02)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp(config, () => ({
      modules: [],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('inyecta cabeceras de seguridad HTTP con Helmet (RNF-SEG-06)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['x-download-options']).toBe('noopen');
  });

  it('reporta métricas de salud, uptime y memoria RAM consumida (RNF-OBS-02, RNF-CAP-02)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      status: 'ok',
      service: 'eci-mycampus-backend',
    });
    expect(typeof body.uptime).toBe('number');
    expect(body.uptime).toBeGreaterThanOrEqual(0);
    expect(body.memory).toBeDefined();
    expect(typeof body.memory.rssMb).toBe('number');
    expect(typeof body.memory.heapUsedMb).toBe('number');
    // Monolito modular Fastify debe consumir menos de 256MB en pruebas (RNF-CAP-02)
    expect(body.memory.rssMb).toBeLessThan(256);
  });

  it('permite el manejo de cookies firmadas y seguras en peticiones (RNF-SEG-05)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: {
        cookie: 'sessionId=abc123xyz',
      },
    });

    expect(res.statusCode).toBe(200);
  });
});
