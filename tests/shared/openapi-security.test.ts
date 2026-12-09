import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { DEFAULT_ERROR_MESSAGES } from '../../src/shared/errors/error-handler';
import { requireAuth, requireCapabilities } from '../../src/shared/security/auth.guard';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Swagger refleja los guards de cada ruta', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp(config, () => ({
      modules: [
        {
          prefix: '/api/v1/prueba',
          errorMessages: DEFAULT_ERROR_MESSAGES,
          routes: async (fastify) => {
            fastify.get('/publica', { schema: { tags: ['Prueba'] } }, async () => ({ ok: true }));
            fastify.get('/con-sesion', { schema: { tags: ['Prueba'] }, preHandler: requireAuth }, async () => ({ ok: true }));
            fastify.get(
              '/solo-moderacion',
              { schema: { tags: ['Prueba'] }, preHandler: requireCapabilities('APROBADOR', 'ADMINISTRADOR') },
              async () => ({ ok: true }),
            );
            // Sin `schema` declarado: la seguridad también debe aparecer.
            fastify.get('/sin-schema', { preHandler: [requireAuth] }, async () => ({ ok: true }));
            // Seguridad escrita a mano: se respeta.
            fastify.get(
              '/a-mano',
              { schema: { tags: ['Prueba'], security: [{ bearerAuth: [] }] }, preHandler: requireAuth },
              async () => ({ ok: true }),
            );
          },
        },
      ],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  const operation = async (path: string) => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    return spec.paths[`/api/v1/prueba${path}`].get;
  };

  it('una ruta pública no muestra candado', async () => {
    expect((await operation('/publica')).security).toBeUndefined();
  });

  it.each(['/con-sesion', '/solo-moderacion', '/sin-schema', '/a-mano'])('%s muestra el candado de Bearer', async (path) => {
    expect((await operation(path)).security).toEqual([{ bearerAuth: [] }]);
  });

  it('el guard sigue rechazando lo que documenta', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/prueba/con-sesion' });
    const guest = await app.inject({
      method: 'GET',
      url: '/api/v1/prueba/solo-moderacion',
      headers: { authorization: `Bearer ${app.jwt.sign({ id: 'u1', role: 'ESTUDIANTE' })}` },
    });

    expect(anonymous.statusCode).toBe(401);
    expect(guest.statusCode).toBe(403);
  });
});
