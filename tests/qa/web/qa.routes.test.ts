import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { qaHttpModule, QaServiceImpl, type IQaRepository } from '../../../src/modules/qa';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import type { UserCapability } from '../../../src/shared/security/identity';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('QA API (Endpoints and exclusive organizer ownership)', () => {
  let app: FastifyInstance;
  let mockRepository: IQaRepository;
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

    mockRepository = {
      findEventSummaryById: async (eventId) =>
        eventId === EVENT_ID
          ? { id: EVENT_ID, status: state.eventStatus, organizerId: ORG_ID }
          : null,
      findPublicQuestionsByEvent: async () => [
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
      findAllQuestionsByEvent: async () => [],
      createQuestion: async (data) => ({
        id: '33333333-3333-4333-8333-333333333333',
        ...data,
        answer: null,
        answeredBy: null,
        answeredAt: null,
        createdAt: new Date(),
      }),
      lockQuestionForUpdate: vi.fn(),
      findQuestionWithEventById: async (questionId) =>
        questionId === QUESTION_ID
          ? {
              id: QUESTION_ID,
              eventId: EVENT_ID,
              isPublic: state.isPublic,
              event: { organizerId: ORG_ID, status: state.eventStatus },
            }
          : null,
      answerQuestion: async (data) => ({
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
      editAnswer: vi.fn(),
      setQuestionVisibility: vi.fn(),
      logVisibilityAudit: vi.fn(),
    };

    const baseUow = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
    const service = new QaServiceImpl(mockRepository, undefined, baseUow);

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

  it('GET /events/:id/questions requires session (401 without or invalid token) and returns 200 authenticated', async () => {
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

  it('POST /events/:id/questions and /answer reject anonymous or invalid tokens with 401', async () => {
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

  it('POST /events/:id/questions allows authenticated user to post a question', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/events/${EVENT_ID}/questions`,
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
      payload: { question: '¿Cuál es el software requerido para el taller?' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().question).toContain('software');
  });

  it('POST /questions/:id/answer allows only organizer to answer and rejects ADMIN/APROBADOR/third parties with 403', async () => {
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

  it('covers PR-3.8 routes: HTML/offensive rejection 400, PATCH /answer, and PATCH /visibility with exact RBAC', async () => {
    let storedAnswer: string | null = 'Respuesta inicial.';
    let isPublic = true;
    let moderationReason: string | null = null;
    let moderatedAt: Date | null = null;
    let isEdited = false;
    let answerUpdatedAt: Date | null = null;

    const fullRepo: IQaRepository = {
      findEventSummaryById: async (eventId) =>
        eventId === EVENT_ID
          ? { id: EVENT_ID, status: state.eventStatus, organizerId: ORG_ID }
          : null,
      findPublicQuestionsByEvent: async () =>
        isPublic
          ? [
              {
                id: QUESTION_ID,
                eventId: EVENT_ID,
                userId: 'student-1',
                authorName: 'Estudiante',
                question: '¿Habrá refrigerio?',
                answer: storedAnswer,
                answeredBy: ORG_ID,
                answeredAt: new Date('2026-12-17T08:00:00.000Z'),
                isEdited,
                answerUpdatedAt,
                isPublic,
                moderationReason,
                moderatedAt,
                createdAt: new Date('2026-12-17T07:00:00.000Z'),
              },
            ]
          : [],
      findAllQuestionsByEvent: async () => [
        {
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Estudiante',
          question: '¿Habrá refrigerio?',
          answer: storedAnswer,
          answeredBy: ORG_ID,
          answeredAt: new Date('2026-12-17T08:00:00.000Z'),
          isEdited,
          answerUpdatedAt,
          isPublic,
          moderationReason,
          moderatedAt,
          createdAt: new Date('2026-12-17T07:00:00.000Z'),
        },
      ],
      createQuestion: async (data) => ({
        id: '33333333-3333-4333-8333-333333333333',
        ...data,
        answer: null,
        answeredBy: null,
        answeredAt: null,
        createdAt: new Date(),
      }),
      lockQuestionForUpdate: vi.fn(),
      findQuestionWithEventById: async (id) =>
        id === QUESTION_ID
          ? {
              id: QUESTION_ID,
              eventId: EVENT_ID,
              userId: 'student-1',
              answer: storedAnswer,
              isPublic,
              moderationReason,
              moderatedAt,
              event: { organizerId: ORG_ID, status: state.eventStatus },
            }
          : null,
      answerQuestion: async (data) => {
        storedAnswer = data.answer;
        return {
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Estudiante',
          question: '¿Habrá refrigerio?',
          answer: data.answer,
          answeredBy: data.answeredBy,
          answeredAt: data.answeredAt,
          isPublic,
          createdAt: new Date(),
        };
      },
      editAnswer: async (data) => {
        storedAnswer = data.answer;
        isEdited = true;
        answerUpdatedAt = data.answerUpdatedAt;
        return {
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Estudiante',
          question: '¿Habrá refrigerio?',
          answer: storedAnswer,
          answeredBy: data.answeredBy,
          answeredAt: new Date('2026-12-17T08:00:00.000Z'),
          isEdited: true,
          answerUpdatedAt: data.answerUpdatedAt,
          isPublic,
          moderationReason,
          moderatedAt,
          createdAt: new Date('2026-12-17T07:00:00.000Z'),
        };
      },
      setQuestionVisibility: async (params) => {
        isPublic = params.isPublic;
        moderationReason = params.moderationReason;
        moderatedAt = params.moderatedAt;
        return {
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Estudiante',
          question: '¿Habrá refrigerio?',
          answer: storedAnswer,
          answeredBy: ORG_ID,
          answeredAt: new Date('2026-12-17T08:00:00.000Z'),
          isEdited,
          answerUpdatedAt,
          isPublic,
          moderationReason,
          moderatedAt,
          createdAt: new Date('2026-12-17T07:00:00.000Z'),
        };
      },
      logVisibilityAudit: async () => {},
    };

    const routeUow = createPrismaUnitOfWork({
      $transaction: async (fn) => fn({}),
    });

    await app.close();
    app = await buildApp(config, () => ({
      modules: [qaHttpModule({ qaService: new QaServiceImpl(fullRepo, undefined, routeUow) })],
      dispose: async () => {},
    }));

    // HTML rejection (400) and es-CO offensive language (400)
    const htmlAsk = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/events/${EVENT_ID}/questions`,
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
      payload: { question: '<script>alert(1)</script> pregunta' },
    });
    expect(htmlAsk.statusCode).toBe(400);

    const offensiveAsk = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/events/${EVENT_ID}/questions`,
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
      payload: { question: 'Eres un malparido organizador' },
    });
    expect(offensiveAsk.statusCode).toBe(400);

    // PATCH .../answer: organizer only (403 third parties/APROBADOR/ADMIN), 200 organizer
    const forbiddenEdit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
      headers: { authorization: tokenFor('approver-1', 'MODERADOR', ['APROBADOR']) },
      payload: { answer: 'Edición indebida' },
    });
    expect(forbiddenEdit.statusCode).toBe(403);

    const okEdit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { answer: 'Respuesta actualizada con nueva sala.' },
    });
    expect(okEdit.statusCode).toBe(200);
    expect(okEdit.json()).toMatchObject({
      answer: 'Respuesta actualizada con nueva sala.',
      isEdited: true,
    });

    // PATCH .../visibility: 400 without reason on hide, 403 pure ADMIN, 200 APROBADOR
    const missingReason = await app.inject({
      method: 'PATCH',
      url: `/api/v1/qa/questions/${QUESTION_ID}/visibility`,
      headers: { authorization: tokenFor('approver-1', 'MODERADOR', ['APROBADOR']) },
      payload: { hidden: true },
    });
    expect(missingReason.statusCode).toBe(400);

    const pureAdminHide = await app.inject({
      method: 'PATCH',
      url: `/api/v1/qa/questions/${QUESTION_ID}/visibility`,
      headers: { authorization: tokenFor('admin-only', 'ADMIN', ['ADMINISTRADOR']) },
      payload: { hidden: true, reason: 'Sin capacidad APROBADOR' },
    });
    expect(pureAdminHide.statusCode).toBe(403);

    const approverHide = await app.inject({
      method: 'PATCH',
      url: `/api/v1/qa/questions/${QUESTION_ID}/visibility`,
      headers: { authorization: tokenFor('approver-1', 'MODERADOR', ['APROBADOR']) },
      payload: { hidden: true, reason: 'Incumple normas de convivencia' },
    });
    expect(approverHide.statusCode).toBe(200);
    expect(approverHide.json().isHidden).toBe(true);

    // Hidden on standard GET; accessible with ?includeHidden=true only for organizer or APROBADOR
    const stdList = await app.inject({
      method: 'GET',
      url: `/api/v1/qa/events/${EVENT_ID}/questions`,
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
    });
    expect(stdList.statusCode).toBe(200);
    expect(stdList.json()).toEqual([]);

    const modList = await app.inject({
      method: 'GET',
      url: `/api/v1/qa/events/${EVENT_ID}/questions?includeHidden=true`,
      headers: { authorization: tokenFor('approver-1', 'MODERADOR', ['APROBADOR']) },
    });
    expect(modList.statusCode).toBe(200);
    expect(modList.json()).toHaveLength(1);
    expect(modList.json()[0].isHidden).toBe(true);
  });
});
