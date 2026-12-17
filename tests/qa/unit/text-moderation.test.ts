import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/config/env';
import { evaluateSpanishColombiaLexicon } from '../../../src/modules/qa';
import {
  ExternalModerationBlockedError,
  MAX_TEXT_MODERATION_TIMEOUT_MS,
  sanitizeTextForExternalModeration,
  type TextModerationPort,
} from '../../../src/shared/application/text-moderation';
import { CircuitBreaker, CircuitOpenError } from '../../../src/shared/persistence/moderation/circuit-breaker';
import { HttpTextModerationAdapter } from '../../../src/shared/persistence/moderation/http-text-moderation.adapter';
import { ResilientTextModerationAdapter } from '../../../src/shared/persistence/moderation/resilient-text-moderation.adapter';

describe('TextModerationPort, CircuitBreaker, PII Scrubber & es-CO Fallback (PR-3.8)', () => {
  describe('sanitizeTextForExternalModeration (cero PII saliente)', () => {
    it('detecta y suprime correos, teléfonos, documentos, UUIDs, JWT/Bearer y parámetros sensibles de URL', () => {
      const sampleUuid = '11111111-1111-4111-8111-111111111111';
      const rawText = [
        'Hola soy esteban.torres@mail.escuelaing.edu.co,',
        'mi celular es +57 310 456 7890 o (601) 555 1234,',
        'cédula CC 1.020.345.678, usuario',
        sampleUuid,
        'y link https://campus.test/reset?token=secret-jwt-99&email=otro@escuelaing.edu.co',
        'con Bearer abcDEF.123_456',
      ].join(' ');

      const scrubbed = sanitizeTextForExternalModeration(rawText);

      expect(scrubbed.hadPii).toBe(true);
      expect(scrubbed.redactedCategories).toEqual(
        expect.arrayContaining(['email', 'phone', 'document', 'uuid', 'token']),
      );
      expect(scrubbed.sanitizedText).not.toContain('esteban.torres@mail.escuelaing.edu.co');
      expect(scrubbed.sanitizedText).not.toContain('otro@escuelaing.edu.co');
      expect(scrubbed.sanitizedText).not.toContain('310 456 7890');
      expect(scrubbed.sanitizedText).not.toContain('555 1234');
      expect(scrubbed.sanitizedText).not.toContain('1.020.345.678');
      expect(scrubbed.sanitizedText).not.toContain(sampleUuid);
      expect(scrubbed.sanitizedText).not.toContain('secret-jwt-99');
      expect(scrubbed.sanitizedText).not.toContain('abcDEF.123_456');
      expect(scrubbed.sanitizedText).toContain('[redacted-email]');
      expect(scrubbed.sanitizedText).toContain('[redacted-phone]');
      expect(scrubbed.sanitizedText).toContain('[redacted-document]');
      expect(scrubbed.sanitizedText).toContain('[redacted-id]');
    });

    it('mantiene intacto texto académico limpio sin PII', () => {
      const clean = '¿El taller del bloque L a las 2:00 pm incluye certificado de asistencia?';
      const result = sanitizeTextForExternalModeration(clean);
      expect(result.hadPii).toBe(false);
      expect(result.redactedCategories).toEqual([]);
      expect(result.sanitizedText).toBe(clean);
      expect(result.safeForExternalModeration).toBe(true);
    });

    it('detecta y anonimiza nombres personales, direcciones físicas, documentos sin etiqueta, credenciales y combinaciones de PII', () => {
      const rawCombined = [
        'Hola, me llamo María Camila Rodríguez (también preguntar por juan perez o Prof. Andrés Mendoza).',
        'Vivo en la Calle 127 # 15-40 Apto 502, Barrio Cedritos.',
        'Mi cédula sin etiqueta es 1020345678, alterna 52.345.678 y pasaporte PA1234567.',
        'Correo alternativo: camila.rodriguez@mail.escuelaing.edu.co, tel 3114567890.',
        'Credenciales: password=ClaveUltraSecreta99 y token sk_live_secret1234567890.',
      ].join(' ');

      const scrubbed = sanitizeTextForExternalModeration(rawCombined);

      expect(scrubbed.hadPii).toBe(true);
      expect(scrubbed.safeForExternalModeration).toBe(true);
      expect(scrubbed.redactedCategories).toEqual(
        expect.arrayContaining(['person_name', 'address', 'document', 'email', 'phone', 'token']),
      );
      for (const forbidden of [
        'María Camila Rodríguez',
        'juan perez',
        'Andrés Mendoza',
        'Calle 127 # 15-40',
        'Apto 502',
        'Barrio Cedritos',
        '1020345678',
        '52.345.678',
        'PA1234567',
        'camila.rodriguez@mail.escuelaing.edu.co',
        '3114567890',
        'ClaveUltraSecreta99',
        'sk_live_secret1234567890',
      ]) {
        expect(scrubbed.sanitizedText).not.toContain(forbidden);
      }
      expect(scrubbed.sanitizedText).toContain('[redacted-name]');
      expect(scrubbed.sanitizedText).toContain('[redacted-address]');
      expect(scrubbed.sanitizedText).toContain('[redacted-document]');
      expect(scrubbed.sanitizedText).toContain('[redacted-email]');
      expect(scrubbed.sanitizedText).toContain('[redacted-phone]');
      expect(scrubbed.sanitizedText).toContain('[redacted-token]');
    });

    it('anonimiza variantes de nombres, direcciones sin # y documentos espaciados sin romper roles genéricos del campus', () => {
      const genericQuestion = 'Hola, soy estudiante de quinto semestre de la Escuela Colombiana de Ingeniería en el bloque H-204.';
      expect(sanitizeTextForExternalModeration(genericQuestion)).toMatchObject({
        hadPii: false,
        safeForExternalModeration: true,
        sanitizedText: genericQuestion,
      });

      const trickyPii = sanitizeTextForExternalModeration(
        'Soy Aurelio Casillas, Cra. 45 205-59 Vereda La Balsa, id sin etiqueta 1 0 2 0 3 4 5 6 7 8, @acasillas',
      );
      expect(trickyPii.safeForExternalModeration).toBe(true);
      expect(trickyPii.sanitizedText).not.toContain('Aurelio Casillas');
      expect(trickyPii.sanitizedText).not.toContain('Cra. 45 205-59');
      expect(trickyPii.sanitizedText).not.toContain('Vereda La Balsa');
      expect(trickyPii.sanitizedText).not.toContain('1 0 2 0 3 4 5 6 7 8');
      expect(trickyPii.sanitizedText).not.toContain('@acasillas');
    });

    it('aplica política fail-closed si la anonimización no puede garantizarse (caracteres invisibles, homoglyphs, payload opaco o tamaño excesivo)', () => {
      const zeroWidth = sanitizeTextForExternalModeration('Mi correo es j\u200Buan@escuelaing.edu.co');
      expect(zeroWidth.safeForExternalModeration).toBe(false);
      expect(zeroWidth.blockedReason).toBe('obfuscated_or_evasive_text');
      expect(zeroWidth.sanitizedText).not.toContain('escuelaing.edu.co');

      const homoglyph = sanitizeTextForExternalModeration('Preguntar por Ιvаn en recepción');
      expect(homoglyph.safeForExternalModeration).toBe(false);
      expect(homoglyph.blockedReason).toBe('obfuscated_or_evasive_text');

      const opaquePayload = sanitizeTextForExternalModeration('Revisa este bloque: QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTA=');
      expect(opaquePayload.safeForExternalModeration).toBe(false);
      expect(opaquePayload.blockedReason).toBe('opaque_payload_detected');

      const oversized = sanitizeTextForExternalModeration('Pregunta válida '.repeat(600));
      expect(oversized.safeForExternalModeration).toBe(false);
      expect(oversized.blockedReason).toBe('text_exceeds_analysis_limit');
    });

    it('rechaza externamente (fail-closed) nombres desconocidos en minúsculas, mayúsculas y compuestos sin etiquetas ni depender solo de diccionarios', () => {
      const unknownCases = [
        'yurley acosta necesita información sobre el evento',
        'YURLEY ACOSTA PREGUNTA POR EL EVENTO',
        'dayana katherine ballesteros quiere confirmar el horario',
        'CARLOS EDUARDO VILLAMIZAR SOLICITA CERTIFICADO',
        'de la hoz cuadrado necesita soporte',
        'maria de los angeles nino zambrano pregunto por el salon',
        'jhonatan.castro pregunta si hay cupos',
        'flores necesita ayuda con el registro',
      ];

      for (const candidate of unknownCases) {
        const res = sanitizeTextForExternalModeration(candidate);
        expect(res.safeForExternalModeration, `Debió bloquear salida externa para: ${candidate}`).toBe(false);
        expect(res.blockedReason).toBe('unverified_lexical_tokens_fail_closed');
        expect(res.sanitizedText).toBe('[redacted-unverified]');
      }

      // Incluso nombres compuestos con conectores múltiples nunca dejan escapar partes originales
      const mixedCompound = sanitizeTextForExternalModeration(
        'María de los Ángeles Niño Zambrano preguntó por el salón',
      );
      if (mixedCompound.safeForExternalModeration) {
        expect(mixedCompound.sanitizedText).not.toContain('María');
        expect(mixedCompound.sanitizedText).not.toContain('Ángeles');
        expect(mixedCompound.sanitizedText).not.toContain('Niño');
        expect(mixedCompound.sanitizedText).not.toContain('Zambrano');
      } else {
        expect(mixedCompound.sanitizedText).toBe('[redacted-unverified]');
      }
    });
  });

  describe('evaluateSpanishColombiaLexicon (es-CO)', () => {
    it('rechaza insultos, groserías locales es-CO, amenazas y evasión con leetspeak/puntuación', () => {
      for (const offensive of [
        'Eres un malparido incompetente',
        'Qué evento tan gonorrea',
        'Deja de decir tanta mierda en clase',
        'No seas h1ju3put4 con los demás',
        'Eso es de g.o.n.o.r.r.e.a',
        'Qué h.p. organización tan mala',
        'Eres un hp irresponsable',
        'Cállate maricon estúpido',
        'Te voy a matar a la salida del campus',
      ]) {
        const res = evaluateSpanishColombiaLexicon(offensive);
        expect(res.allowed, `Se esperaba rechazo para: ${offensive}`).toBe(false);
      }
    });

    it('no produce falsos positivos con preguntas académicas y logísticas cotidianas en Colombia', () => {
      for (const innocent of [
        '¿Puedo llevar mi portátil HP al laboratorio de computación?',
        '¿Dónde se realiza la capacitación sobre análisis y cálculo vectorial?',
        '¿El seminario incluye participación virtual o espacio en el bloque H-204?',
        '¿Hay refrigerio y parqueadero de bicicletas disponibles para estudiantes?',
        '¿Cuál es la metodología de evaluación del semillero de investigación?',
      ]) {
        const res = evaluateSpanishColombiaLexicon(innocent);
        expect(res.allowed, `Falso positivo en: ${innocent}`).toBe(true);
      }
    });
  });

  describe('HttpTextModerationAdapter (timeout <= 2s, sin PII, manejo de errores)', () => {
    it('envía únicamente texto saneado sin PII ni userId y acepta decisiones allowed=true/false', async () => {
      const capturedBodies: string[] = [];
      const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
        capturedBodies.push(String(init?.body ?? ''));
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { text: string };
        return new Response(
          JSON.stringify({
            allowed: !parsed.text.includes('prohibida'),
            reason: parsed.text.includes('prohibida') ? 'Lenguaje prohibido externo' : undefined,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const adapter = new HttpTextModerationAdapter({
        endpointUrl: 'https://moderation.example.test/v1/screen',
        apiKey: 'secret-api-key',
        timeoutMs: 10_000, // Clamped strictly to <= 2000 ms
        fetchFn: mockFetch,
      });

      const ok = await adapter.moderate({
        text: '¿Escribo a laura@mail.escuelaing.edu.co o al 3104567890 para el aula?',
        contentKind: 'qa_question',
      });
      expect(ok).toEqual({ allowed: true, source: 'external', degraded: false });

      const sentPayload = JSON.parse(capturedBodies[0]!) as Record<string, unknown>;
      expect(sentPayload).toEqual({
        text: '¿Escribo a [redacted-email] o al [redacted-phone] para el aula?',
        language: 'es-CO',
        contentType: 'qa_question',
      });
      expect(capturedBodies[0]).not.toContain('laura@mail.escuelaing.edu.co');
      expect(capturedBodies[0]).not.toContain('3104567890');

      const rejected = await adapter.moderate({
        text: 'Frase prohibida en el campus',
        contentKind: 'qa_answer',
      });
      expect(rejected).toEqual({
        allowed: false,
        source: 'external',
        degraded: false,
        reason: 'Lenguaje prohibido externo',
      });
    });

    it('aborta solicitudes lentas respetando el tope máximo de 2000 ms', async () => {
      vi.useFakeTimers();
      try {
        let abortedSignal: AbortSignal | undefined;
        const slowFetch: typeof fetch = vi.fn(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              abortedSignal = init?.signal;
              init?.signal?.addEventListener('abort', () => {
                reject(init.signal?.reason ?? new Error('aborted'));
              });
            }),
        ) as unknown as typeof fetch;

        const adapter = new HttpTextModerationAdapter({
          endpointUrl: 'https://moderation.example.test/v1/screen',
          timeoutMs: 9_000, // Clamped to MAX_TEXT_MODERATION_TIMEOUT_MS (2000 ms)
          fetchFn: slowFetch,
        });

        const pending = adapter.moderate({ text: '¿Dónde queda el auditorio?', contentKind: 'qa_question' });
        const rejectionCheck = expect(pending).rejects.toThrow(`${MAX_TEXT_MODERATION_TIMEOUT_MS}ms`);
        await vi.advanceTimersByTimeAsync(MAX_TEXT_MODERATION_TIMEOUT_MS + 5);
        await rejectionCheck;
        expect(abortedSignal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('falla explícitamente ante HTTP 5xx o payload malformado', async () => {
      const serverErrFetch: typeof fetch = vi.fn(async () => new Response('fail', { status: 503 })) as unknown as typeof fetch;
      const badJsonFetch: typeof fetch = vi.fn(
        async () => new Response(JSON.stringify({ ok: 'invalid-shape' }), { status: 200 }),
      ) as unknown as typeof fetch;

      const adapterErr = new HttpTextModerationAdapter({
        endpointUrl: 'https://moderation.example.test/v1/screen',
        fetchFn: serverErrFetch,
      });
      await expect(adapterErr.moderate({ text: '¿Horario?', contentKind: 'qa_question' })).rejects.toThrow('HTTP 503');

      const adapterMalformed = new HttpTextModerationAdapter({
        endpointUrl: 'https://moderation.example.test/v1/screen',
        fetchFn: badJsonFetch,
      });
      await expect(adapterMalformed.moderate({ text: '¿Horario?', contentKind: 'qa_question' })).rejects.toThrow(
        'Malformed moderation provider response',
      );
    });

    it('nunca envía PII combinada en cuerpo HTTP y bloquea sin invocar fetch si la anonimización falla', async () => {
      const fetchMock: typeof fetch = vi.fn(async (_url, init) => {
        const body = String(init?.body ?? '');
        expect(body).not.toContain('Carlos Méndez');
        expect(body).not.toContain('Carrera 15 # 80-25');
        expect(body).not.toContain('1098765432');
        expect(body).not.toContain('ClavePrivada77');
        return new Response(JSON.stringify({ allowed: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const adapter = new HttpTextModerationAdapter({
        endpointUrl: 'https://moderation.example.test/v1/screen',
        fetchFn: fetchMock,
      });

      const okRes = await adapter.moderate({
        text: 'Carlos Méndez pregunta desde Carrera 15 # 80-25, doc 1098765432, clave=ClavePrivada77',
        contentKind: 'qa_question',
      });
      expect(okRes.allowed).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expect(
        adapter.moderate({
          text: 'Texto con evasión \u200B oculta y PII',
          contentKind: 'qa_question',
        }),
      ).rejects.toThrow(ExternalModerationBlockedError);
      // Nunca se ejecuta fetch cuando la anonimización no se garantiza
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('CircuitBreaker & ResilientTextModerationAdapter', () => {
    it('transiciona CLOSED -> OPEN -> HALF_OPEN -> CLOSED y aplica single-flight + fallback léxico es-CO', async () => {
      let nowMs = 1_000_000;
      const transitions: Array<{ from: string; to: string }> = [];
      const loggerStub = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      };

      const circuitBreaker = new CircuitBreaker({
        failureThreshold: 3,
        resetTimeoutMs: 30_000,
        halfOpenSuccessThreshold: 2,
        clock: () => nowMs,
        onStateChange: ({ from, to }) => transitions.push({ from, to }),
      });

      let upstreamMode: 'fail' | 'allow' | 'hang' = 'fail';
      const externalMock: TextModerationPort = {
        moderate: vi.fn<TextModerationPort['moderate']>(async () => {
          if (upstreamMode === 'hang') {
            return new Promise(() => {});
          }
          if (upstreamMode === 'fail') {
            throw new Error('Upstream unavailable');
          }
          return { allowed: true, source: 'external', degraded: false };
        }),
      };

      const resilient = new ResilientTextModerationAdapter({
        externalProvider: externalMock,
        evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
        timeoutMs: 150,
        circuitBreaker,
        logger: loggerStub as never,
      });

      // 1-3: Tres fallos consecutivos activan fallback léxico es-CO y abren el circuito
      const clean1 = await resilient.moderate({ text: '¿El laboratorio abre temprano?', contentKind: 'qa_question' });
      expect(clean1).toEqual({
        allowed: true,
        source: 'fallback_lexical',
        degraded: true,
        circuitState: 'CLOSED',
      });

      const offensive2 = await resilient.moderate({ text: 'Son unos malparidos', contentKind: 'qa_question' });
      expect(offensive2).toEqual({
        allowed: false,
        source: 'fallback_lexical',
        degraded: true,
        circuitState: 'CLOSED',
        reason: 'Tu mensaje contiene lenguaje no permitido.',
      });

      await resilient.moderate({ text: '¿Habrá certificado?', contentKind: 'qa_question' });
      expect(resilient.getCircuitBreakerState().state).toBe('OPEN');
      expect(transitions).toEqual([{ from: 'CLOSED', to: 'OPEN' }]);

      // 4: Mientras el circuito está OPEN no invoca al proveedor externo
      const callsBeforeOpen = (externalMock.moderate as ReturnType<typeof vi.fn>).mock.calls.length;
      const openDecision = await resilient.moderate({ text: '¿Habrá transmisión?', contentKind: 'qa_question' });
      expect(openDecision.circuitState).toBe('OPEN');
      expect(openDecision.degraded).toBe(true);
      expect((externalMock.moderate as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeOpen);

      // 5: Avanzamos el reloj para habilitar HALF_OPEN y validamos probe con falla que re-abre a OPEN
      nowMs += 30_000;
      expect(resilient.getCircuitBreakerState().state).toBe('HALF_OPEN');
      const halfOpenFail = await resilient.moderate({ text: '¿Costo de entrada?', contentKind: 'qa_question' });
      expect(halfOpenFail.degraded).toBe(true);
      expect(resilient.getCircuitBreakerState().state).toBe('OPEN');

      // 6: Avanzamos el reloj nuevamente, lanzamos 2 solicitudes concurrentes en HALF_OPEN (single-flight: solo 1 sonda)
      nowMs += 30_000;
      upstreamMode = 'allow';
      let releaseProbe!: () => void;
      const probeGate = new Promise<void>((res) => {
        releaseProbe = res;
      });
      let probeStarted!: () => void;
      const probeStartedPromise = new Promise<void>((res) => {
        probeStarted = res;
      });
      vi.mocked(externalMock.moderate).mockImplementationOnce(async () => {
        probeStarted();
        await probeGate;
        return { allowed: true, source: 'external', degraded: false };
      });

      const firstHalfOpen = resilient.moderate({ text: '¿Dónde queda el bloque C?', contentKind: 'qa_question' });
      await probeStartedPromise;
      const concurrentDuringHalfOpen = await resilient.moderate({
        text: '¿Puedo asistir sin portátil?',
        contentKind: 'qa_question',
      });
      expect(concurrentDuringHalfOpen).toEqual({
        allowed: true,
        source: 'fallback_lexical',
        degraded: true,
        circuitState: 'HALF_OPEN',
      });
      releaseProbe();
      expect(await firstHalfOpen).toMatchObject({ allowed: true, source: 'external', degraded: false });
      expect(resilient.getCircuitBreakerState().state).toBe('HALF_OPEN');

      // Segundo éxito consecutivo en HALF_OPEN cierra el circuito a CLOSED
      const secondHalfOpen = await resilient.moderate({ text: '¿Hay parqueadero?', contentKind: 'qa_question' });
      expect(secondHalfOpen).toEqual({
        allowed: true,
        source: 'external',
        degraded: false,
        circuitState: 'CLOSED',
      });
      expect(resilient.getCircuitBreakerState().state).toBe('CLOSED');

      // Verifica además que ningún log incluyó texto del usuario
      const serializedWarnCalls = JSON.stringify(loggerStub.warn.mock.calls);
      expect(serializedWarnCalls).not.toContain('malparidos');
      expect(serializedWarnCalls).not.toContain('laboratorio');
      expect(CircuitOpenError).toBeDefined();
    });

    it('rechaza respuestas negativas explícitas del proveedor sin abrir el Circuit Breaker', async () => {
      const externalRejects: TextModerationPort = {
        moderate: vi.fn<TextModerationPort['moderate']>(async () => ({
          allowed: false,
          source: 'external',
          degraded: false,
          reason: 'Toxicity policy violation',
        })),
      };

      const resilient = new ResilientTextModerationAdapter({
        externalProvider: externalRejects,
        evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
        circuitBreakerOptions: { failureThreshold: 2 },
      });

      for (let i = 0; i < 4; i += 1) {
        const res = await resilient.moderate({ text: 'Mensaje bloqueado por API', contentKind: 'qa_question' });
        expect(res.allowed).toBe(false);
        expect(res.source).toBe('external');
      }
      expect(resilient.getCircuitBreakerState().state).toBe('CLOSED');
    });

    it('corta promesas colgadas que ignoran AbortSignal al expirar el timeout y cae a fallback', async () => {
      vi.useFakeTimers();
      try {
        const hangingProvider: TextModerationPort = {
          moderate: () => new Promise(() => {}),
        };
        const resilient = new ResilientTextModerationAdapter({
          externalProvider: hangingProvider,
          evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
          timeoutMs: 2_000,
        });

        const promise = resilient.moderate({ text: '¿Cuál es el aforo?', contentKind: 'qa_question' });
        await vi.advanceTimersByTimeAsync(2_010);
        const res = await promise;
        expect(res).toEqual({
          allowed: true,
          source: 'fallback_lexical',
          degraded: true,
          circuitState: 'CLOSED',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('bloquea la salida al proveedor externo cuando no se garantiza la anonimización y aplica fallback local es-CO sin exponer PII en logs', async () => {
      const externalSpy = vi.fn<TextModerationPort['moderate']>();
      const loggerStub = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      };

      const resilient = new ResilientTextModerationAdapter({
        externalProvider: { moderate: externalSpy },
        evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
        logger: loggerStub as never,
      });

      const cleanBlocked = await resilient.moderate({
        text: 'Hola soy Ιvаn y mi código secreto es ABCDEF0123456789ABCDEF',
        contentKind: 'qa_question',
      });
      expect(cleanBlocked).toEqual({
        allowed: true,
        source: 'fallback_lexical',
        degraded: true,
        circuitState: 'CLOSED',
      });

      const offensiveBlocked = await resilient.moderate({
        text: 'Soy Ιvаn y esto es una gonorrea malparido',
        contentKind: 'qa_question',
      });
      expect(offensiveBlocked).toEqual({
        allowed: false,
        source: 'fallback_lexical',
        degraded: true,
        circuitState: 'CLOSED',
        reason: 'Tu mensaje contiene lenguaje no permitido.',
      });

      expect(externalSpy).not.toHaveBeenCalled();
      expect(resilient.getCircuitBreakerState().consecutiveFailures).toBe(0);

      const serializedLogs = JSON.stringify(loggerStub.warn.mock.calls);
      expect(serializedLogs).toContain('pii_anonymization_not_guaranteed');
      expect(serializedLogs).not.toContain('Ιvаn');
      expect(serializedLogs).not.toContain('ABCDEF0123456789ABCDEF');
      expect(serializedLogs).not.toContain('gonorrea');
    });

    it('nunca envía al proveedor HTTP simulado nombres desconocidos en minúsculas, mayúsculas ni compuestos sin indicadores y no los registra en logs', async () => {
      const fetchCalls: string[] = [];
      const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
        fetchCalls.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ allowed: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const loggerStub = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      };

      const httpAdapter = new HttpTextModerationAdapter({
        endpointUrl: 'https://moderation.example.test/v1/screen',
        fetchFn: mockFetch,
      });

      const resilient = new ResilientTextModerationAdapter({
        externalProvider: httpAdapter,
        evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
        logger: loggerStub as never,
      });

      const unsafeInputs = [
        'yurley acosta necesita información sobre el evento',
        'YURLEY ACOSTA PREGUNTA POR EL EVENTO',
        'dayana katherine ballesteros quiere confirmar el horario',
        'de la hoz cuadrado necesita soporte',
        'María de los Ángeles Niño Zambrano preguntó por el salón',
      ];

      for (const text of unsafeInputs) {
        const res = await resilient.moderate({ text, contentKind: 'qa_question' });
        expect(res).toEqual({
          allowed: true,
          source: 'fallback_lexical',
          degraded: true,
          circuitState: 'CLOSED',
        });
      }

      const offensiveUnknown = await resilient.moderate({
        text: 'yurley acosta dice que son unos malparidos',
        contentKind: 'qa_question',
      });
      expect(offensiveUnknown).toEqual({
        allowed: false,
        source: 'fallback_lexical',
        degraded: true,
        circuitState: 'CLOSED',
        reason: 'Tu mensaje contiene lenguaje no permitido.',
      });

      // Ningún contenido incierto o inseguro llegó al endpoint HTTP simulado
      expect(mockFetch).not.toHaveBeenCalled();
      expect(fetchCalls).toHaveLength(0);

      // Ni texto original ni nombres desconocidos aparecen en logs
      const serializedLogs = JSON.stringify(loggerStub.warn.mock.calls);
      for (const sensitive of ['yurley', 'YURLEY', 'acosta', 'ACOSTA', 'dayana', 'ballesteros', 'Zambrano', 'malparidos']) {
        expect(serializedLogs).not.toContain(sensitive);
      }
    });
  });

  describe('loadConfig validaciones de moderación de texto (TEXT_MODERATION_*)', () => {
    const baseEnv = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://app:pass@pgbouncer:6432/db?pgbouncer=true',
      DIRECT_URL: 'postgresql://mig:pass@pg:5432/db',
      JWT_SECRET: 'prod_jwt_secret_minimum_32_characters_long',
      QR_HMAC_SECRET: 'prod_qr_secret_minimum_32_characters_long',
      EXPECTED_AZURE_FDID: 'prod-azure-fdid-1234',
      ORIGIN_VERIFY_SECRET: 'prod_origin_verify_secret_123456',
    };

    it('rechaza TEXT_MODERATION_TIMEOUT_MS > 2000 y URLs sin HTTPS en producción', () => {
      expect(() =>
        loadConfig({
          ...baseEnv,
          TEXT_MODERATION_TIMEOUT_MS: '2500',
        }),
      ).toThrow('TEXT_MODERATION_TIMEOUT_MS');

      expect(() =>
        loadConfig({
          ...baseEnv,
          TEXT_MODERATION_API_URL: 'http://insecure.moderation.test/v1',
        }),
      ).toThrow('https://');

      const valid = loadConfig({
        ...baseEnv,
        TEXT_MODERATION_API_URL: 'https://moderation.ecimycampus.edu.co/v1/screen',
        TEXT_MODERATION_API_KEY: 'mod-key-123',
        TEXT_MODERATION_TIMEOUT_MS: '2000',
      });
      expect(valid.textModeration).toEqual({
        apiUrl: 'https://moderation.ecimycampus.edu.co/v1/screen',
        apiKey: 'mod-key-123',
        timeoutMs: 2000,
        circuitBreakerFailureThreshold: 3,
        circuitBreakerResetTimeoutMs: 30_000,
        circuitBreakerHalfOpenSuccesses: 2,
      });
    });
  });
});
