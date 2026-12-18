import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/app';
import { buildContainer } from '../src/container';
import type { AppConfig } from '../src/config/env';
import { buildSrsV3TargetOpenApiDocument } from '../src/shared/http/srs-v3-openapi';

const DOCS_CONFIG: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://user:pass@localhost:6432/db?pgbouncer=true',
  jwtSecret: 'openapi_export_placeholder_secret_1234',
  corsOrigin: true,
  emailFrom: 'no-reply@ecimycampus.dev',
  publicWebUrl: 'https://mycampus.escuelaing.edu.co',
  allowLocalLogin: true,
  allowLocalRegistration: true,
  requireEmailVerification: false,
  qrHmacSecret: 'openapi_export_qr_hmac_secret_12345',
};

async function exportTargetOpenApi(): Promise<void> {
  const app = await buildApp(DOCS_CONFIG, (logger) => buildContainer(DOCS_CONFIG, logger));
  try {
    await app.ready();
    const swaggerDoc = app.swagger() as {
      paths?: Record<string, Record<string, Record<string, unknown>>>;
      components?: { schemas?: Record<string, unknown> };
    };
    const targetOpenApi = buildSrsV3TargetOpenApiDocument(swaggerDoc);
    const outPath = path.resolve(process.cwd(), 'docs/api/openapi.srs-v3.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(targetOpenApi, null, 2)}\n`, 'utf8');
    console.log(
      `Exported SRS v3.0 target OpenAPI to ${path.relative(process.cwd(), outPath)} (${Object.keys(targetOpenApi.paths).length} paths).`,
    );
  } finally {
    await app.close();
  }
}

void exportTargetOpenApi().then(() => process.exit(0));
