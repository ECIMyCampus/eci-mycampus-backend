import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { qaHttpModule } from '../../../src/modules/qa/module';
import { QaServiceImpl } from '../../../src/modules/qa/services/qa.service';
import type { UserCapability } from '../../../src/shared/security/identity';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

interface MockQuestionRow {
  id: string;
  eventId: string;
  userId: string;
  authorName: string;
  question: string;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: Date | null;
  isPublic: boolean;
  createdAt: Date;
}

interface FakeQaPrisma {
  event: {
    findUnique: (args: { where: { id: string } }) => Promise<{
      id: string;
      status: string;
      organizerId: string;
    } | null>;
  };
  eventQuestion: {
    findMany: () => Promise<MockQuestionRow[]>;
    create: (args: {
      data: {
        eventId: string;
        userId: string;
        authorName: string;
        question: string;
        isPublic: boolean;
      };
    }) => Promise<MockQuestionRow>;
    findUnique: (args: { where: { id: string } }) => Promise<{
      id: string;
      eventId: string;
      isPublic: boolean;
      event: { organizerId: string; status: string };
    } | null>;
    update: (args: {
      data: { answer: string; answeredBy: string; answeredAt: Date };
    }) => Promise<MockQuestionRow>;
  };
}

describe('QA API (Endpoints y propiedad exclusiva del organizador)', () => {
  let app: FastifyInstance;
  let fakePrisma: FakeQaPrisma;
  let state: {
    eventStatus: string;
    isPublic: boolean;
  };

  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const QUESTION_ID = '22222222-2222-4222-8222-222222222222';
  const MISSING_QUESTION_ID = '99999999-9999-4999-8999-999999999999';
  const ORG_ID = 'org-docente';

  const tokenFor = (id: string, role: string, permissions: UserCapability[] = []) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `User ${id}`,
      role,
      permissions,
    })}`;

  beforeEach(async () => {
    state = {
      eventStatus: 'PUBLICADO',
      isPublic: true,
    };

    fakePrisma = {
      event: {
        findUnique: async ({ where }) =>
          where.id === EVENT_ID
            ? { id: EVENT_ID, status: state.eventStatus, organizerId: ORG_ID }
            : null,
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
        create: async ({ data }) => ({
          id: '33333333-3333-4333-8333-333333333333',
          ...data,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: new Date(),
        }),
        findUnique: async ({ where }) =>
          where.id === QUESTION_ID
            ? {
                id: QUESTION_ID,
                eventId: EVENT_ID,
                isPublic: state.isPublic,
                event: { organizerId: ORG_ID, status: state.eventStatus },
              }
            : null,
        update: async ({ data }) => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Estudiante',
          question: '¿Habrá refrigerio?',
          answer: data.answer,
          answeredBy: data.answeredBy,
          answeredAt: data.answeredAt,
          isPublic: state.isPublic,
          createdAt: new Date(),
        }),
      },
    };

    const service = new QaServiceImpl(fakePrisma as unknown as PrismaClient);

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

  it('POST /questions/:id/answer permite responder únicamente al organizador y rechaza 403 a ADMIN/APROBADOR/terceros', async () => {
    for (const caller of [
      { id: 'admin-1', role: 'ADMIN', permissions: ['ADMINISTRADOR'] as UserCapability[] },
      { id: 'mod-1', role: 'MODERADOR', permissions: ['APROBADOR'] as UserCapability[] },
      { id: 'super-1', role: 'ADMIN', permissions: ['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR'] as UserCapability[] },
      { id: 'pub-other', role: 'DOCENTE', permissions: ['PUBLICADOR'] as UserCapability[] },
      { id: 'student-1', role: 'ESTUDIANTE', permissions: [] as UserCapability[] },
    ]) {
      const denied = await app.inject({
        method: 'POST',
        url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
        headers: { authorization: tokenFor(caller.id, caller.role, caller.permissions) },
        payload: { answer: 'Intento no autorizado.' },
      });
      expect(denied.statusCode).toBe(403);
    }

    const notFound = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/questions/${MISSING_QUESTION_ID}/answer`,
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { answer: 'Respuesta.' },
    });
    expect(notFound.statusCode).toBe(404);

    state.isPublic = false;
    const hidden = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { answer: 'Respuesta.' },
    });
    expect(hidden.statusCode).toBe(404);

    state.isPublic = true;
    state.eventStatus = 'CANCELADO';
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { answer: 'Respuesta.' },
    });
    expect(cancelled.statusCode).toBe(409);

    state.eventStatus = 'PUBLICADO';
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { answer: 'Sí, tendremos refrigerio en el intermedio.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer).toContain('refrigerio');
  });
});
