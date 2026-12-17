import { describe, expect, it } from 'vitest';
import { DATA_CONSENT_VERSION, getCriticalConfigIssues, loadConfig } from '../../src/config/env';

const REQUIRED = {
  DATABASE_URL: 'postgresql://x',
  JWT_SECRET: 'secreto_de_pruebas_suficiente',
  QR_HMAC_SECRET: 'qr_hmac_secreto_pruebas_suficiente',
};

const PROD_DATABASE_URL =
  'postgresql://ecimycampus_app:prod_secret@pgbouncer.internal:6432/ecimycampus?pgbouncer=true&connection_limit=8&pool_timeout=10';

const PROD_REQUIRED = {
  ...REQUIRED,
  DATABASE_URL: PROD_DATABASE_URL,
};

const PROD_ORIGIN = {
  EXPECTED_AZURE_FDID: 'fdid-prod-1234',
  ORIGIN_VERIFY_SECRET: 'origin_secret_at_least_16_chars',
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
    expect(config.bootstrapAdminEmails).toEqual([]);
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

    expect(() => loadConfig({ ...PROD_REQUIRED, JWT_SECRET, NODE_ENV: 'production' })).toThrow('valor de ejemplo');
    expect(loadConfig({ ...REQUIRED, JWT_SECRET, NODE_ENV: 'development' }).jwtSecret).toBe(JWT_SECRET);
  });

  it('exige QR_HMAC_SECRET en producción y rechaza el secreto de ejemplo', () => {
    const QR_HMAC_SECRET = 'dev_qr_hmac_secret_for_eci_mycampus_local_only';

    expect(() =>
      loadConfig({ DATABASE_URL: PROD_DATABASE_URL, JWT_SECRET: REQUIRED.JWT_SECRET, NODE_ENV: 'production' }),
    ).toThrow('QR_HMAC_SECRET');
    expect(() => loadConfig({ ...PROD_REQUIRED, QR_HMAC_SECRET, NODE_ENV: 'production' })).toThrow('valor de ejemplo');
    expect(() => loadConfig({ ...REQUIRED, QR_HMAC_SECRET: 'corto' })).toThrow('QR_HMAC_SECRET');
  });

  it('sin NODE_ENV explícito no acepta los secretos de ejemplo ni habilita CORS', () => {
    const JWT_SECRET = 'dev_jwt_secret_key_for_eci_mycampus_local_only';

    expect(() => loadConfig({ ...REQUIRED, JWT_SECRET })).toThrow('valor de ejemplo');
    expect(loadConfig(REQUIRED).corsOrigin).toBe(false);
  });

  it('separa múltiples orígenes CORS en desarrollo y exige HTTPS sin comodines en producción', () => {
    const devCors = loadConfig({ ...REQUIRED, NODE_ENV: 'development', CORS_ORIGIN: 'http://a.com, http://b.com' });
    expect(devCors.corsOrigin).toEqual(['http://a.com', 'http://b.com']);

    const prodCors = loadConfig({
      ...PROD_REQUIRED,
      ...PROD_ORIGIN,
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://mycampus.escuelaing.edu.co/, https://mycampus.escuelaing.edu.co',
    });
    expect(prodCors.corsOrigin).toEqual(['https://mycampus.escuelaing.edu.co']);

    expect(() => loadConfig({ ...REQUIRED, NODE_ENV: 'development', CORS_ORIGIN: '*' })).toThrow('comodín');
    expect(() =>
      loadConfig({ ...PROD_REQUIRED, ...PROD_ORIGIN, NODE_ENV: 'production', CORS_ORIGIN: 'https://a.com, *' }),
    ).toThrow('CORS_ORIGIN');
    expect(() =>
      loadConfig({
        ...PROD_REQUIRED,
        ...PROD_ORIGIN,
        NODE_ENV: 'production',
        CORS_ORIGIN: 'http://mycampus.escuelaing.edu.co',
      }),
    ).toThrow('https');
    expect(() =>
      loadConfig({
        ...PROD_REQUIRED,
        ...PROD_ORIGIN,
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://mycampus.escuelaing.edu.co/ruta',
      }),
    ).toThrow('CORS_ORIGIN');
  });

  it('en producción deshabilita CORS y acceso local por defecto, y falla fail-fast si se habilita acceso local', () => {
    const prod = loadConfig({ ...PROD_REQUIRED, ...PROD_ORIGIN, NODE_ENV: 'production' });
    expect(prod.corsOrigin).toBe(false);
    expect(prod.requireEmailVerification).toBe(true);
    expect(prod.allowLocalLogin).toBe(false);
    expect(prod.allowLocalRegistration).toBe(false);

    expect(() =>
      loadConfig({ ...PROD_REQUIRED, ...PROD_ORIGIN, NODE_ENV: 'production', ALLOW_LOCAL_LOGIN: 'true' }),
    ).toThrow('ALLOW_LOCAL_LOGIN');
    expect(() =>
      loadConfig({ ...PROD_REQUIRED, ...PROD_ORIGIN, NODE_ENV: 'production', ALLOW_LOCAL_REGISTRATION: 'true' }),
    ).toThrow('ALLOW_LOCAL_REGISTRATION');
  });

  it('permite configurar políticas de rate limit y registro local explícito en desarrollo/producción segura', () => {
    const config = loadConfig({
      ...PROD_REQUIRED,
      ...PROD_ORIGIN,
      GLOBAL_RATE_LIMIT_MAX: '250',
      GLOBAL_RATE_LIMIT_WINDOW_SECONDS: '120',
      REFRESH_RATE_LIMIT_MAX: '45',
      REFRESH_RATE_LIMIT_WINDOW_SECONDS: '30',
      REGISTRATION_RATE_LIMIT_MAX: '15',
      REGISTRATION_RATE_LIMIT_WINDOW_SECONDS: '90',
      REQUIRE_EMAIL_VERIFICATION: 'false',
      ALLOW_LOCAL_REGISTRATION: 'false',
      ALLOW_LOCAL_LOGIN: 'false',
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
    expect(config.allowLocalLogin).toBe(false);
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
      BOOTSTRAP_ADMIN_EMAILS: '',
    });

    expect(config.microsoft?.isConfigured).toBe(false);
    expect(config.microsoft?.allowedTenants).toEqual([]);
    expect(config.bootstrapAdminEmails).toEqual([]);
  });

  it('valida y normaliza una configuración completa de Microsoft Entra ID y BOOTSTRAP_ADMIN_EMAILS', () => {
    const config = loadConfig({
      ...PROD_REQUIRED,
      ...PROD_ORIGIN,
      NODE_ENV: 'production',
      ALLOW_LOCAL_LOGIN: 'false',
      MICROSOFT_CLIENT_ID: 'client-id-123',
      MICROSOFT_CLIENT_SECRET: 'client-secret-abc',
      MICROSOFT_ALLOWED_TENANTS: 'tenant-a, tenant-b, tenant-a',
      MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
      BOOTSTRAP_ADMIN_EMAILS: ' Admin.Uno@escuelaing.edu.co , admin.dos@escuelaing.edu.co, admin.uno@escuelaing.edu.co ',
    });

    expect(config.allowLocalLogin).toBe(false);
    expect(config.microsoft).toEqual({
      isConfigured: true,
      clientId: 'client-id-123',
      clientSecret: 'client-secret-abc',
      allowedTenants: ['tenant-a', 'tenant-b'],
      redirectUri: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
    });
    expect(config.bootstrapAdminEmails).toEqual(['admin.uno@escuelaing.edu.co', 'admin.dos@escuelaing.edu.co']);
  });

  it('deja BOOTSTRAP_ADMIN_EMAILS vacío si no se define', () => {
    const config = loadConfig({ ...REQUIRED });

    expect(config.bootstrapAdminEmails).toEqual([]);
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
        ...PROD_REQUIRED,
        ...PROD_ORIGIN,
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

  it('rechaza correos inválidos en BOOTSTRAP_ADMIN_EMAILS', () => {
    expect(() =>
      loadConfig({
        ...REQUIRED,
        BOOTSTRAP_ADMIN_EMAILS: 'admin@escuelaing.edu.co, no-valido',
      }),
    ).toThrow('BOOTSTRAP_ADMIN_EMAILS');
    expect(() =>
      loadConfig({
        ...REQUIRED,
        BOOTSTRAP_ADMIN_EMAILS: 'esto no es un correo',
      }),
    ).toThrow('BOOTSTRAP_ADMIN_EMAILS');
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
      ...PROD_REQUIRED,
      ...PROD_ORIGIN,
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
      ...PROD_REQUIRED,
      ...PROD_ORIGIN,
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
        ...PROD_REQUIRED,
        ...PROD_ORIGIN,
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

    it('permits missing Microsoft configuration only in local development or test mode', () => {
      const devWithoutMs = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
      });
      expect(getCriticalConfigIssues(devWithoutMs)).toEqual([]);

      const prodWithoutMs = loadConfig({
        ...PROD_REQUIRED,
        ...PROD_ORIGIN,
        NODE_ENV: 'production',
      });
      expect(getCriticalConfigIssues(prodWithoutMs)).toContain('MICROSOFT_AUTH');

      expect(getCriticalConfigIssues({ ...baseProd, allowLocalLogin: true })).toContain('ALLOW_LOCAL_LOGIN');
      expect(getCriticalConfigIssues({ ...baseProd, allowLocalRegistration: true })).toContain(
        'ALLOW_LOCAL_REGISTRATION',
      );
      expect(getCriticalConfigIssues({ ...baseProd, corsOrigin: true })).toContain('CORS_ORIGIN');
    });

    it('enforces EXPECTED_AZURE_FDID and ORIGIN_VERIFY_SECRET in production while keeping dev/test flexible', () => {
      const baseMsProd = {
        ...PROD_REQUIRED,
        NODE_ENV: 'production' as const,
        MICROSOFT_CLIENT_ID: 'cid-prod',
        MICROSOFT_CLIENT_SECRET: 'csec-prod',
        MICROSOFT_ALLOWED_TENANTS: 'tenant-1',
        MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
      };

      // Both missing in production -> fail fast mentioning both variables
      let bothMissingError = '';
      try {
        loadConfig(baseMsProd);
      } catch (error) {
        bothMissingError = error instanceof Error ? error.message : String(error);
      }
      expect(bothMissingError).toContain('EXPECTED_AZURE_FDID');
      expect(bothMissingError).toContain('ORIGIN_VERIFY_SECRET');

      // Missing only EXPECTED_AZURE_FDID -> fail fast
      expect(() =>
        loadConfig({ ...baseMsProd, ORIGIN_VERIFY_SECRET: PROD_ORIGIN.ORIGIN_VERIFY_SECRET }),
      ).toThrow('EXPECTED_AZURE_FDID');
      expect(() =>
        loadConfig({
          ...baseMsProd,
          EXPECTED_AZURE_FDID: '   ',
          ORIGIN_VERIFY_SECRET: PROD_ORIGIN.ORIGIN_VERIFY_SECRET,
        }),
      ).toThrow('EXPECTED_AZURE_FDID');

      // Missing only ORIGIN_VERIFY_SECRET -> fail fast
      expect(() =>
        loadConfig({ ...baseMsProd, EXPECTED_AZURE_FDID: PROD_ORIGIN.EXPECTED_AZURE_FDID }),
      ).toThrow('ORIGIN_VERIFY_SECRET');
      expect(() =>
        loadConfig({
          ...baseMsProd,
          EXPECTED_AZURE_FDID: PROD_ORIGIN.EXPECTED_AZURE_FDID,
          ORIGIN_VERIFY_SECRET: '   ',
        }),
      ).toThrow('ORIGIN_VERIFY_SECRET');

      const prodWithoutPublicUrl = loadConfig({
        ...baseMsProd,
        ...PROD_ORIGIN,
      });
      expect(prodWithoutPublicUrl.publicWebUrl).toBeUndefined();
      expect(prodWithoutPublicUrl.expectedAzureFdid).toBe(PROD_ORIGIN.EXPECTED_AZURE_FDID);
      expect(prodWithoutPublicUrl.originVerifySecret).toBe(PROD_ORIGIN.ORIGIN_VERIFY_SECRET);
      expect(getCriticalConfigIssues(prodWithoutPublicUrl)).toEqual([]);

      const prodWithOriginAndPublicUrl = loadConfig({
        ...baseMsProd,
        ...PROD_ORIGIN,
        PUBLIC_WEB_URL: 'https://campus.example.edu/',
      });
      expect(prodWithOriginAndPublicUrl.publicWebUrl).toBe('https://campus.example.edu');
      expect(prodWithOriginAndPublicUrl.expectedAzureFdid).toBe(PROD_ORIGIN.EXPECTED_AZURE_FDID);
      expect(prodWithOriginAndPublicUrl.originVerifySecret).toBe(PROD_ORIGIN.ORIGIN_VERIFY_SECRET);
      expect(getCriticalConfigIssues(prodWithOriginAndPublicUrl)).toEqual([]);

      // Development & test remain flexible without origin protection vars
      const emptyDevOriginVars = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        EXPECTED_AZURE_FDID: '   ',
        ORIGIN_VERIFY_SECRET: '',
      });
      expect(emptyDevOriginVars.expectedAzureFdid).toBeUndefined();
      expect(emptyDevOriginVars.originVerifySecret).toBeUndefined();
      expect(getCriticalConfigIssues(emptyDevOriginVars)).toEqual([]);

      const emptyTestOriginVars = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'test',
      });
      expect(emptyTestOriginVars.expectedAzureFdid).toBeUndefined();
      expect(emptyTestOriginVars.originVerifySecret).toBeUndefined();
      expect(getCriticalConfigIssues(emptyTestOriginVars)).toEqual([]);

      expect(() =>
        loadConfig({ ...baseMsProd, EXPECTED_AZURE_FDID: PROD_ORIGIN.EXPECTED_AZURE_FDID, ORIGIN_VERIFY_SECRET: 'too-short' }),
      ).toThrow('ORIGIN_VERIFY_SECRET');
      expect(getCriticalConfigIssues({ ...baseProd, expectedAzureFdid: undefined })).toContain(
        'EXPECTED_AZURE_FDID',
      );
      expect(getCriticalConfigIssues({ ...baseProd, originVerifySecret: undefined })).toContain(
        'ORIGIN_VERIFY_SECRET',
      );
      expect(getCriticalConfigIssues({ ...baseProd, originVerifySecret: 'short' })).toContain(
        'ORIGIN_VERIFY_SECRET',
      );
      expect(getCriticalConfigIssues({ ...baseProd, expectedAzureFdid: '  ' })).toContain(
        'EXPECTED_AZURE_FDID',
      );
      expect(
        getCriticalConfigIssues({ ...baseProd, expectedAzureFdid: undefined, originVerifySecret: undefined }),
      ).toEqual(expect.arrayContaining(['EXPECTED_AZURE_FDID', 'ORIGIN_VERIFY_SECRET']));

      const devWithHttp = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        PUBLIC_WEB_URL: 'http://localhost:3000/',
      });
      expect(devWithHttp.publicWebUrl).toBe('http://localhost:3000');
      expect(getCriticalConfigIssues(devWithHttp)).toEqual([]);

      expect(() =>
        loadConfig({ ...PROD_REQUIRED, ...PROD_ORIGIN, NODE_ENV: 'production', PUBLIC_WEB_URL: 'http://campus.example.edu' }),
      ).toThrow('PUBLIC_WEB_URL');
      expect(() => loadConfig({ ...REQUIRED, NODE_ENV: 'development', PUBLIC_WEB_URL: 'no-es-url' })).toThrow(
        'PUBLIC_WEB_URL',
      );
      expect(getCriticalConfigIssues({ ...devWithHttp, nodeEnv: 'production', allowLocalLogin: false })).toContain(
        'PUBLIC_WEB_URL',
      );
    });
  });

  describe('PgBouncer (:6432) and DIRECT_URL separation (PR-3.1)', () => {
    const baseProdEnv = {
      ...PROD_REQUIRED,
      ...PROD_ORIGIN,
      NODE_ENV: 'production' as const,
      ALLOW_LOCAL_LOGIN: 'false' as const,
      MICROSOFT_CLIENT_ID: 'cid-prod',
      MICROSOFT_CLIENT_SECRET: 'csec-prod',
      MICROSOFT_ALLOWED_TENANTS: 'tenant-1',
      MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
    };

    it('accepts valid production PgBouncer URLs on port 6432 with pgbouncer=true', () => {
      const dockerOrCiProd = loadConfig(baseProdEnv);
      expect(dockerOrCiProd.databaseUrl).toBe(PROD_DATABASE_URL);
      expect(getCriticalConfigIssues(dockerOrCiProd)).toEqual([]);

      const azureProd = loadConfig({
        ...baseProdEnv,
        DATABASE_URL:
          'postgresql://ecimycampus_app:secret@ecimycampus-pg.postgres.database.azure.com:6432/ecimycampus?sslmode=require&pgbouncer=true&connection_limit=8&pool_timeout=10',
      });
      expect(getCriticalConfigIssues(azureProd)).toEqual([]);
    });

    it('rejects direct port 5432, implicit default port, wrong ports, and missing pgbouncer=true in production', () => {
      expect(() =>
        loadConfig({
          ...baseProdEnv,
          DATABASE_URL: 'postgresql://ecimycampus_app:secret@pg.internal:5432/ecimycampus?pgbouncer=true',
        }),
      ).toThrow('5432');

      expect(() =>
        loadConfig({
          ...baseProdEnv,
          DATABASE_URL: 'postgresql://ecimycampus_app:secret@pg.internal/ecimycampus?pgbouncer=true',
        }),
      ).toThrow('6432');

      expect(() =>
        loadConfig({
          ...baseProdEnv,
          DATABASE_URL: 'postgresql://ecimycampus_app:secret@pg.internal:5433/ecimycampus?pgbouncer=true',
        }),
      ).toThrow('6432');

      expect(() =>
        loadConfig({
          ...baseProdEnv,
          DATABASE_URL: 'postgresql://ecimycampus_app:secret@pg.internal:6432/ecimycampus',
        }),
      ).toThrow('pgbouncer=true');

      expect(() =>
        loadConfig({
          ...baseProdEnv,
          DATABASE_URL: 'postgresql://ecimycampus_app:secret@pg.internal:6432/ecimycampus?pgbouncer=false',
        }),
      ).toThrow('pgbouncer=true');

      expect(() =>
        loadConfig({
          ...baseProdEnv,
          DATABASE_URL:
            'postgresql://ecimycampus_app:secret@ecimycampus.postgres.database.azure.com:6432/ecimycampus?pgbouncer=true',
        }),
      ).toThrow('sslmode=require');
    });

    it('reports DATABASE_URL via getCriticalConfigIssues when production config bypasses PgBouncer', () => {
      const validProdConfig = loadConfig(baseProdEnv);

      expect(
        getCriticalConfigIssues({
          ...validProdConfig,
          databaseUrl: 'postgresql://ecimycampus_app:secret@pg.internal:5432/ecimycampus?pgbouncer=true',
        }),
      ).toContain('DATABASE_URL');

      expect(
        getCriticalConfigIssues({
          ...validProdConfig,
          databaseUrl: 'postgresql://ecimycampus_app:secret@pg.internal:6432/ecimycampus',
        }),
      ).toContain('DATABASE_URL');

      expect(
        getCriticalConfigIssues({
          ...validProdConfig,
          databaseUrl:
            'postgresql://ecimycampus_app:secret@ecimycampus.postgres.database.azure.com:6432/ecimycampus?pgbouncer=true&sslmode=disable',
        }),
      ).toContain('DATABASE_URL');
    });

    it('keeps local development/test flexible for localhost/dynamic Testcontainers ports and validates optional DIRECT_URL', () => {
      const devDirect = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/ecimycampus_db',
        DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@localhost:5432/ecimycampus_db',
      });
      expect(getCriticalConfigIssues(devDirect)).toEqual([]);

      const testMappedPort = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://ecimycampus_app:secret@127.0.0.1:49154/ecimycampus_test?pgbouncer=true',
      });
      expect(getCriticalConfigIssues(testMappedPort)).toEqual([]);

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@localhost:6432/ecimycampus_db?pgbouncer=true',
        }),
      ).toThrow('6432');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@localhost:5433/ecimycampus_db',
        }),
      ).toThrow('5432');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'test',
          DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@localhost/ecimycampus_db',
        }),
      ).toThrow('5432');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@localhost:5432/ecimycampus_db?pgbouncer=true',
        }),
      ).toThrow('PgBouncer');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'production',
          ...PROD_ORIGIN,
          DATABASE_URL: PROD_DATABASE_URL,
          DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@pg.internal:5432/ecimycampus?pgbouncer=false',
        }),
      ).toThrow('PgBouncer');

      const validProdWithDirect = loadConfig({
        ...baseProdEnv,
        DIRECT_URL: 'postgresql://ecimycampus_migrator:secret@pg.internal:5432/ecimycampus?sslmode=require',
      });
      expect(getCriticalConfigIssues(validProdWithDirect)).toEqual([]);

      // Azure Flexible Server DIRECT_URL requires sslmode=require / verify-ca / verify-full
      for (const validSslMode of ['require', 'verify-ca', 'verify-full']) {
        const azureDirect = loadConfig({
          ...baseProdEnv,
          DIRECT_URL: `postgresql://ecimycampus_migrator:secret@ecimycampus-pg.postgres.database.azure.com:5432/ecimycampus?sslmode=${validSslMode}`,
        });
        expect(getCriticalConfigIssues(azureDirect)).toEqual([]);
      }

      // Azure DIRECT_URL without sslmode or with insecure sslmode fails in any environment
      for (const invalidAzureDirect of [
        'postgresql://ecimycampus_migrator:secret@ecimycampus-pg.postgres.database.azure.com:5432/ecimycampus',
        'postgresql://ecimycampus_migrator:secret@ecimycampus-pg.postgres.database.azure.com:5432/ecimycampus?sslmode=disable',
        'postgresql://ecimycampus_migrator:secret@ecimycampus-pg.postgres.database.azure.com:5432/ecimycampus?sslmode=prefer',
        'postgresql://ecimycampus_migrator:secret@ecimycampus-pg.postgres.database.azure.com:5432/ecimycampus?sslmode=invalid',
      ]) {
        expect(() =>
          loadConfig({
            ...REQUIRED,
            NODE_ENV: 'development',
            DIRECT_URL: invalidAzureDirect,
          }),
        ).toThrow('sslmode=require');
      }

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          DIRECT_URL: 'not-a-postgres-url',
        }),
      ).toThrow('DIRECT_URL');
    });
  });

  describe('Outbox Worker configuration (PR-3.4)', () => {
    it('deshabilita el worker por defecto en test y lo habilita en development/production con límites seguros', () => {
      const testCfg = loadConfig({ ...REQUIRED, NODE_ENV: 'test' });
      expect(testCfg.outboxWorker).toEqual({
        enabled: false,
        pollIntervalMs: 5_000,
        busyPollDelayMs: 250,
        batchSize: 10,
        concurrency: 4,
        leaseDurationMs: 30_000,
        heartbeatIntervalMs: 10_000,
        sendTimeoutMs: 5_000,
        shutdownDrainTimeoutMs: 10_000,
      });

      const devCfg = loadConfig({ ...REQUIRED, NODE_ENV: 'development' });
      expect(devCfg.outboxWorker?.enabled).toBe(true);

      const optedInTest = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'test',
        OUTBOX_WORKER_ENABLED: 'true',
        OUTBOX_BATCH_SIZE: '20',
        OUTBOX_WORKER_CONCURRENCY: '2',
        OUTBOX_LEASE_MS: '15000',
      });
      expect(optedInTest.outboxWorker).toMatchObject({
        enabled: true,
        batchSize: 20,
        concurrency: 2,
        leaseDurationMs: 15_000,
        heartbeatIntervalMs: 5_000,
      });
    });

    it('rechaza heartbeat >= lease o timeouts HTTP superiores a 5s', () => {
      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          OUTBOX_LEASE_MS: '10000',
          OUTBOX_HEARTBEAT_INTERVAL_MS: '10000',
        }),
      ).toThrow('OUTBOX_HEARTBEAT_INTERVAL_MS');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          OUTBOX_SEND_TIMEOUT_MS: '6000',
        }),
      ).toThrow('OUTBOX_SEND_TIMEOUT_MS');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'development',
          OUTBOX_BATCH_SIZE: '21',
        }),
      ).toThrow('OUTBOX_BATCH_SIZE');
    });
  });

  describe('CAMPUS_ADDRESS configuration (PR-3.9)', () => {
    it('acepta CAMPUS_ADDRESS opcional, lo normaliza y rechaza valores excesivos', () => {
      const withoutAddr = loadConfig({ ...REQUIRED, NODE_ENV: 'test' });
      expect(withoutAddr.campusAddress).toBeUndefined();

      const emptyAddr = loadConfig({ ...REQUIRED, NODE_ENV: 'test', CAMPUS_ADDRESS: '   ' });
      expect(emptyAddr.campusAddress).toBeUndefined();

      const withAddr = loadConfig({
        ...REQUIRED,
        NODE_ENV: 'test',
        CAMPUS_ADDRESS: '  Avenida Carrera 45 # 205-59  ',
      });
      expect(withAddr.campusAddress).toBe('Avenida Carrera 45 # 205-59');

      expect(() =>
        loadConfig({
          ...REQUIRED,
          NODE_ENV: 'test',
          CAMPUS_ADDRESS: 'x'.repeat(301),
        }),
      ).toThrow('CAMPUS_ADDRESS');
    });
  });
});
