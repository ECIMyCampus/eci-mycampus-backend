import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env';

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
});
