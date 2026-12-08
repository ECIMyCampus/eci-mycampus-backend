import { describe, expect, it } from 'vitest';
import { DATA_CONSENT_VERSION, getCriticalConfigIssues, loadConfig } from '../../src/config/env';

const REQUIRED = {
  DATABASE_URL: 'postgresql://x',
  JWT_SECRET: 'secreto_de_pruebas_suficiente',
  QR_HMAC_SECRET: 'qr_hmac_secreto_pruebas_suficiente',
};

describe('loadConfig (fail-fast de variables de entorno)', () => {
  it('aplica valores por defecto en desarrollo', () => {
    const config = loadConfig({
      DATABASE_URL: REQUIRED.DATABASE_URL,
      JWT_SECRET: REQUIRED.JWT_SECRET,
      NODE_ENV: 'development',
    });

    expect(config.port).toBe(4000);
    expect(config.corsOrigin).toBe(true);
    expect(config.emailFrom).toContain('ECI-MyCampus');
    expect(config.qrHmacSecret).toBe('dev_qr_hmac_secret_for_eci_mycampus_local_only');
    expect(config.requireEmailVerification).toBe(false);
    expect(config.allowLocalRegistration).toBe(true);
    expect(config.allowLocalLogin).toBe(true);
    expect(config.dataConsentVersion).toBe(DATA_CONSENT_VERSION);
    expect(config.microsoft).toEqual({
      isConfigured: false,
      clientId: undefined,
      clientSecret: undefined,
      allowedTenants: [],
      redirectUri: undefined,
    });
    expect(config.eventApproverEmails).toEqual([]);
  });

  it('exige DATABASE_URL', () => {
    expect(() => loadConfig({ JWT_SECRET: REQUIRED.JWT_SECRET, QR_HMAC_SECRET: REQUIRED.QR_HMAC_SECRET })).toThrow(
      'DATABASE_URL',
    );
  });

  it.each(['development', 'production', 'test'])('exige JWT_SECRET en %s: no hay secreto por defecto', (NODE_ENV) => {
    expect(() =>
      loadConfig({ DATABASE_URL: 'postgresql://x', QR_HMAC_SECRET: REQUIRED.QR_HMAC_SECRET, NODE_ENV }),
    ).toThrow('JWT_SECRET');
  });

  it('rechaza un JWT_SECRET demasiado corto', () => {
    expect(() => loadConfig({ ...REQUIRED, JWT_SECRET: 'corto' })).toThrow('JWT_SECRET');
  });

  it('rechaza en producción el secreto de ejemplo, que es público', () => {
    const JWT_SECRET = 'dev_jwt_secret_key_for_eci_mycampus_local_only';

    expect(() => loadConfig({ ...REQUIRED, JWT_SECRET, NODE_ENV: 'production' })).toThrow('valor de ejemplo');
    expect(loadConfig({ ...REQUIRED, JWT_SECRET, NODE_ENV: 'development' }).jwtSecret).toBe(JWT_SECRET);
  });

  it('exige QR_HMAC_SECRET en producción y rechaza el secreto de ejemplo', () => {
    const QR_HMAC_SECRET = 'dev_qr_hmac_secret_for_eci_mycampus_local_only';

    expect(() =>
      loadConfig({ DATABASE_URL: REQUIRED.DATABASE_URL, JWT_SECRET: REQUIRED.JWT_SECRET, NODE_ENV: 'production' }),
    ).toThrow('QR_HMAC_SECRET');
    expect(() => loadConfig({ ...REQUIRED, QR_HMAC_SECRET, NODE_ENV: 'production' })).toThrow('valor de ejemplo');
    expect(() => loadConfig({ ...REQUIRED, QR_HMAC_SECRET: 'corto' })).toThrow('QR_HMAC_SECRET');
  });

  it('sin NODE_ENV explícito no acepta los secretos de ejemplo ni habilita CORS', () => {
    const JWT_SECRET = 'dev_jwt_secret_key_for_eci_mycampus_local_only';

    expect(() => loadConfig({ ...REQUIRED, JWT_SECRET })).toThrow('valor de ejemplo');
    expect(loadConfig(REQUIRED).corsOrigin).toBe(false);
  });

  it('separa múltiples orígenes CORS', () => {
    const config = loadConfig({ ...REQUIRED, CORS_ORIGIN: 'http://a.com, http://b.com' });

    expect(config.corsOrigin).toEqual(['http://a.com', 'http://b.com']);
  });

  it('en producción no habilita CORS si no se configura y exige verificación de correo por defecto', () => {
    const prod = loadConfig({ ...REQUIRED, NODE_ENV: 'production' });
    expect(prod.corsOrigin).toBe(false);
    expect(prod.requireEmailVerification).toBe(true);
  });

  it('permite configurar políticas de rate limit y registro local', () => {
    const config = loadConfig({
      ...REQUIRED,
      GLOBAL_RATE_LIMIT_MAX: '250',
      GLOBAL_RATE_LIMIT_WINDOW_SECONDS: '120',
      REFRESH_RATE_LIMIT_MAX: '45',
      REFRESH_RATE_LIMIT_WINDOW_SECONDS: '30',
      REGISTRATION_RATE_LIMIT_MAX: '15',
      REGISTRATION_RATE_LIMIT_WINDOW_SECONDS: '90',
      REQUIRE_EMAIL_VERIFICATION: 'false',
      ALLOW_LOCAL_REGISTRATION: 'false',
      NODE_ENV: 'production',
    });

    expect(config.rateLimits).toEqual({
      global: { max: 250, windowSeconds: 120 },
      auth: { max: 10, windowSeconds: 60 },
      refresh: { max: 45, windowSeconds: 30 },
      registration: { max: 15, windowSeconds: 90 },
    });
    expect(config.requireEmailVerification).toBe(false);
    expect(config.allowLocalRegistration).toBe(false);
  });

  it('trata RESEND_API_KEY vacía como ausente', () => {
    expect(loadConfig({ ...REQUIRED, RESEND_API_KEY: '' }).resendApiKey).toBeUndefined();
  });

  it('acepta variables de Microsoft vacías en desarrollo y las marca como no configuradas', () => {
    const config = loadConfig({
      ...REQUIRED,
      NODE_ENV: 'development',
      MICROSOFT_CLIENT_ID: '',
      MICROSOFT_CLIENT_SECRET: '',
      MICROSOFT_ALLOWED_TENANTS: '',
      MICROSOFT_REDIRECT_URI: '',
      EVENT_APPROVER_EMAILS: '',
    });

    expect(config.microsoft?.isConfigured).toBe(false);
    expect(config.microsoft?.allowedTenants).toEqual([]);
    expect(config.eventApproverEmails).toEqual([]);
  });

  it('valida y normaliza una configuración completa de Microsoft Entra ID y aprobadores', () => {
    const config = loadConfig({
      ...REQUIRED,
      NODE_ENV: 'production',
      ALLOW_LOCAL_LOGIN: 'false',
      MICROSOFT_CLIENT_ID: 'client-id-123',
      MICROSOFT_CLIENT_SECRET: 'client-secret-abc',
      MICROSOFT_ALLOWED_TENANTS: 'tenant-a, tenant-b, tenant-a',
      MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
      EVENT_APPROVER_EMAILS: ' Bienestar@escuelaing.edu.co , decanatura@escuelaing.edu.co, bienestar@escuelaing.edu.co ',
      EVENT_PUBLISHER_EMAILS: 'Profe.Uno@escuelaing.edu.co,profe.dos@escuelaing.edu.co',
      ADMIN_EMAILS: ' Admin@escuelaing.edu.co ',
    });

    expect(config.allowLocalLogin).toBe(false);
    expect(config.microsoft).toEqual({
      isConfigured: true,
      clientId: 'client-id-123',
      clientSecret: 'client-secret-abc',
      allowedTenants: ['tenant-a', 'tenant-b'],
      redirectUri: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
    });
    expect(config.eventApproverEmails).toEqual([
      'bienestar@escuelaing.edu.co',
      'decanatura@escuelaing.edu.co',
    ]);
    expect(config.eventPublisherEmails).toEqual(['profe.uno@escuelaing.edu.co', 'profe.dos@escuelaing.edu.co']);
    expect(config.adminEmails).toEqual(['admin@escuelaing.edu.co']);
  });

  it('las listas de permisos quedan vacías si no se definen', () => {
    const config = loadConfig({ ...REQUIRED });

    expect(config.eventApproverEmails).toEqual([]);
    expect(config.eventPublisherEmails).toEqual([]);
    expect(config.adminEmails).toEqual([]);
  });

  it('falla al arrancar si la configuración de Microsoft queda a medias', () => {
    expect(() =>
      loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        MICROSOFT_CLIENT_ID: 'solo-client-id',
      }),
    ).toThrow('Configuración incompleta de Microsoft Entra ID');
  });

  it('exige HTTPS para MICROSOFT_REDIRECT_URI fuera de desarrollo y valida el formato URL', () => {
    expect(() =>
      loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        MICROSOFT_CLIENT_ID: 'cid',
        MICROSOFT_CLIENT_SECRET: 'csec',
        MICROSOFT_ALLOWED_TENANTS: 't1',
        MICROSOFT_REDIRECT_URI: 'no-es-url',
      }),
    ).toThrow('MICROSOFT_REDIRECT_URI');

    expect(() =>
      loadConfig({
        ...REQUIRED,
        NODE_ENV: 'production',
        MICROSOFT_CLIENT_ID: 'cid',
        MICROSOFT_CLIENT_SECRET: 'csec',
        MICROSOFT_ALLOWED_TENANTS: 't1',
        MICROSOFT_REDIRECT_URI: 'http://localhost:4000/api/v1/auth/microsoft/callback',
      }),
    ).toThrow('https');

    expect(
      loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        MICROSOFT_CLIENT_ID: 'cid',
        MICROSOFT_CLIENT_SECRET: 'csec',
        MICROSOFT_ALLOWED_TENANTS: 't1',
        MICROSOFT_REDIRECT_URI: 'http://localhost:4000/api/v1/auth/microsoft/callback',
      }).microsoft?.isConfigured,
    ).toBe(true);
  });

  it('rechaza correos inválidos en EVENT_APPROVER_EMAILS', () => {
    expect(() =>
      loadConfig({
        ...REQUIRED,
        EVENT_APPROVER_EMAILS: 'valido@escuelaing.edu.co, no-valido',
      }),
    ).toThrow('EVENT_APPROVER_EMAILS');
  });

  it('rechaza correos inválidos en las listas de publicadores y administradores', () => {
    expect(() => loadConfig({ ...REQUIRED, EVENT_PUBLISHER_EMAILS: 'profe@escuelaing.edu.co, sin-arroba' })).toThrow(
      'EVENT_PUBLISHER_EMAILS',
    );
    expect(() => loadConfig({ ...REQUIRED, ADMIN_EMAILS: 'esto no es un correo' })).toThrow('ADMIN_EMAILS');
  });

  it('rejects non-postgres or malformed DATABASE_URL without exposing credentials in the error', () => {
    const secretUrl = 'http://user:super_secret_pw@db.internal:5432/ecimycampus';
    let capturedError = '';
    try {
      loadConfig({ ...REQUIRED, DATABASE_URL: secretUrl });
    } catch (error) {
      capturedError = error instanceof Error ? error.message : String(error);
    }
    expect(capturedError).toContain('DATABASE_URL');
    expect(capturedError).not.toContain('super_secret_pw');
    expect(capturedError).not.toContain('db.internal');
  });

  it('reports critical runtime configuration issues via getCriticalConfigIssues', () => {
    const validProd = loadConfig({
      ...REQUIRED,
      NODE_ENV: 'production',
      ALLOW_LOCAL_LOGIN: 'false',
      MICROSOFT_CLIENT_ID: 'client-id-prod',
      MICROSOFT_CLIENT_SECRET: 'client-secret-prod',
      MICROSOFT_ALLOWED_TENANTS: 'tenant-prod',
      MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
    });
    expect(getCriticalConfigIssues(validProd)).toEqual([]);

    expect(getCriticalConfigIssues({ ...validProd, databaseUrl: '' })).toContain('DATABASE_URL');
    expect(getCriticalConfigIssues({ ...validProd, databaseUrl: 'mysql://host/db' })).toContain('DATABASE_URL');
    expect(getCriticalConfigIssues({ ...validProd, jwtSecret: 'short' })).toContain('JWT_SECRET');
    expect(
      getCriticalConfigIssues({ ...validProd, jwtSecret: 'dev_jwt_secret_key_for_eci_mycampus_local_only' }),
    ).toContain('JWT_SECRET');
    expect(getCriticalConfigIssues({ ...validProd, qrHmacSecret: undefined })).toContain('QR_HMAC_SECRET');
    expect(
      getCriticalConfigIssues({ ...validProd, qrHmacSecret: 'dev_qr_hmac_secret_for_eci_mycampus_local_only' }),
    ).toContain('QR_HMAC_SECRET');
    expect(getCriticalConfigIssues({ ...validProd, emailFrom: '   ' })).toContain('EMAIL_FROM');
    expect(getCriticalConfigIssues({ ...validProd, port: 0 })).toContain('PORT');
  });

  describe('Microsoft Entra ID validation in getCriticalConfigIssues', () => {
    const baseProd: ReturnType<typeof loadConfig> = loadConfig({
      ...REQUIRED,
      NODE_ENV: 'production',
      ALLOW_LOCAL_LOGIN: 'false',
      MICROSOFT_CLIENT_ID: 'cid-prod',
      MICROSOFT_CLIENT_SECRET: 'csec-prod',
      MICROSOFT_ALLOWED_TENANTS: 'tenant-1',
      MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
    });

    it('accepts complete Microsoft configuration in production (configured scenario)', () => {
      expect(getCriticalConfigIssues(baseProd)).toEqual([]);
    });

    it('rejects partially configured Microsoft settings in local and production environments', () => {
      const partialProd = {
        ...baseProd,
        microsoft: {
          isConfigured: false,
          clientId: 'partial-only',
          allowedTenants: [],
        },
      };
      expect(getCriticalConfigIssues(partialProd)).toContain('MICROSOFT_AUTH');

      const partialAllowedLocal = {
        ...baseProd,
        nodeEnv: 'development' as const,
        allowLocalLogin: true,
        microsoft: {
          isConfigured: false,
          clientId: 'partial-only',
          allowedTenants: [],
        },
      };
      expect(getCriticalConfigIssues(partialAllowedLocal)).toContain('MICROSOFT_AUTH');

      const nonHttpsProd = {
        ...baseProd,
        microsoft: {
          isConfigured: true,
          clientId: 'cid-prod',
          clientSecret: 'csec-prod',
          allowedTenants: ['tenant-1'],
          redirectUri: 'http://campus.escuelaing.edu.co/callback',
        },
      };
      expect(getCriticalConfigIssues(nonHttpsProd)).toContain('MICROSOFT_AUTH');
    });

    it('rejects absent or unconfigured Microsoft settings when institutional auth is mandatory', () => {
      const absentInProd = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'production',
        ALLOW_LOCAL_LOGIN: 'false',
      });
      expect(getCriticalConfigIssues(absentInProd)).toContain('MICROSOFT_AUTH');

      const undefinedMsInProd = {
        ...baseProd,
        allowLocalLogin: undefined,
        microsoft: undefined,
      };
      expect(getCriticalConfigIssues(undefinedMsInProd)).toContain('MICROSOFT_AUTH');

      const mandatoryLocalWithoutMs = {
        ...baseProd,
        nodeEnv: 'development' as const,
        allowLocalLogin: false,
        microsoft: undefined,
      };
      expect(getCriticalConfigIssues(mandatoryLocalWithoutMs)).toContain('MICROSOFT_AUTH');
    });

    it('permits missing Microsoft configuration only when local auth mode is explicitly enabled or local env', () => {
      const devWithoutMs = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
      });
      expect(getCriticalConfigIssues(devWithoutMs)).toEqual([]);

      const prodTransitionWithLocalLogin = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'production',
        ALLOW_LOCAL_LOGIN: 'true',
      });
      expect(getCriticalConfigIssues(prodTransitionWithLocalLogin)).toEqual([]);
    });

    it('validates optional PUBLIC_WEB_URL cleanly across development and production', () => {
      const prodWithoutPublicUrl = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'production',
        ALLOW_LOCAL_LOGIN: 'true',
      });
      expect(prodWithoutPublicUrl.publicWebUrl).toBeUndefined();
      expect(getCriticalConfigIssues(prodWithoutPublicUrl)).toEqual([]);

      const prodWithHttps = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'production',
        PUBLIC_WEB_URL: 'https://campus.example.edu/',
      });
      expect(prodWithHttps.publicWebUrl).toBe('https://campus.example.edu');
      expect(getCriticalConfigIssues({ ...prodWithHttps, allowLocalLogin: true })).toEqual([]);

      const devWithHttp = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        PUBLIC_WEB_URL: 'http://localhost:3000/',
      });
      expect(devWithHttp.publicWebUrl).toBe('http://localhost:3000');
      expect(getCriticalConfigIssues(devWithHttp)).toEqual([]);

      expect(() => loadConfig({ ...REQUIRED, NODE_ENV: 'production', PUBLIC_WEB_URL: 'http://campus.example.edu' })).toThrow(
        'PUBLIC_WEB_URL',
      );
      expect(() => loadConfig({ ...REQUIRED, NODE_ENV: 'development', PUBLIC_WEB_URL: 'no-es-url' })).toThrow(
        'PUBLIC_WEB_URL',
      );
      expect(getCriticalConfigIssues({ ...devWithHttp, nodeEnv: 'production', allowLocalLogin: true })).toContain(
        'PUBLIC_WEB_URL',
      );
    });
  });
});
