import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { qaHttpModule } from '../../../src/modules/qa/module';
import { QaServiceImpl } from '../../../src/modules/qa/services/qa.service';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('QA API (Endpoints & Moderación)', () => {
  let app: FastifyInstance;
  let fakePrisma: any;

  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const QUESTION_ID = '22222222-2222-4222-8222-222222222222';
  const ORG_ID = 'org-docente';

  const tokenFor = (id: string, role: string) =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: `User ${id}`, role })}`;

  beforeEach(async () => {
    fakePrisma = {
      event: {
        findUnique: async () => ({ id: EVENT_ID, status: 'PUBLICADO', organizerId: ORG_ID }),
      },
      eventQuestion: {
        findMany: async () => [
          {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-1',
            authorName: 'Estudiante',
            question: '¿Habrá refrigerio?',
            answer: null,
            answeredBy: null,
            answeredAt: null,
            isPublic: true,
            createdAt: new Date(),
          },
        ],
        create: async ({ data }: any) => ({
          id: '33333333-3333-4333-8333-333333333333',
          ...data,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: new Date(),
        }),
        findUnique: async () => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          event: { organizerId: ORG_ID },
        }),
        update: async ({ data }: any) => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Estudiante',
          question: '¿Habrá refrigerio?',
          answer: data.answer,
          answeredBy: data.answeredBy,
          answeredAt: data.answeredAt,
          isPublic: true,
          createdAt: new Date(),
        }),
      },
    };

    const service = new QaServiceImpl(fakePrisma);

    app = await buildApp(config, () => ({
      modules: [qaHttpModule({ qaService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /events/:id/questions exige sesión (401 sin token o inválido) y responde 200 autenticado', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/v1/qa/events/${EVENT_ID}/questions` })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/qa/events/${EVENT_ID}/questions`,
          headers: { authorization: 'Bearer invalido' },
        })
      ).statusCode,
    ).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/qa/events/${EVENT_ID}/questions`,
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0].question).toContain('refrigerio');
  });

  it('POST /events/:id/questions y /answer rechazan anónimo o token inválido con 401', async () => {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/events/${EVENT_ID}/questions`,
          payload: { question: '¿Cuál es el software requerido?' },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
          headers: { authorization: 'Bearer invalido' },
          payload: { answer: 'Respuesta cualquiera.' },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('POST /events/:id/questions permite publicar pregunta a usuario autenticado', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/events/${EVENT_ID}/questions`,
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
      payload: { question: '¿Cuál es el software requerido para el taller?' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().question).toContain('software');
  });

  it('POST /questions/:id/answer permite al organizador responder', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE') },
      payload: { answer: 'Sí, tendremos refrigerio en el intermedio.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer).toContain('refrigerio');
  });
});
