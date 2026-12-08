import { createHash, timingSafeEqual } from 'node:crypto';
import fp from 'fastify-plugin';
import { OriginForbiddenException } from '../errors/app.exception';

export interface OriginProtectionOptions {
  isProduction?: boolean;
  expectedAzureFdid?: string;
  originVerifySecret?: string;
}

/**
 * Compares two strings in constant time without leaking length differences.
 * Digesting both operands with SHA-256 ensures equal buffer lengths for `timingSafeEqual`.
 */
export function constantTimeStringEqual(actual: string, expected: string): boolean {
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

function requestPathname(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  return queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
}

export function isHealthPath(rawUrl: string): boolean {
  const pathname = requestPathname(rawUrl);
  return pathname === '/health' || pathname.startsWith('/health/');
}

export function isApiV1Path(rawUrl: string): boolean {
  const pathname = requestPathname(rawUrl);
  return pathname === '/api/v1' || pathname.startsWith('/api/v1/');
}

function readSingleHeader(headerValue: string | string[] | undefined): string | null {
  if (typeof headerValue !== 'string') return null;
  return headerValue.length > 0 ? headerValue : null;
}

/**
 * Enforces Azure Front Door (`X-Azure-FDID`) and Vercel BFF (`X-Origin-Verify`) headers
 * on `/api/v1/*`, excluding `/health*` for Azure Container Apps probes.
 * Fails fast on startup when `isProduction` is true and either header secret is missing.
 */
export function originProtectionPlugin(options: OriginProtectionOptions) {
  const expectedFdid = options.expectedAzureFdid?.trim() || undefined;
  const expectedSecret = options.originVerifySecret?.trim() || undefined;

  if (options.isProduction && (!expectedFdid || !expectedSecret)) {
    throw new Error(
      '[security] EXPECTED_AZURE_FDID and ORIGIN_VERIFY_SECRET are mandatory in production and cannot be omitted',
    );
  }

  return fp(async (fastify) => {
    if (!expectedFdid && !expectedSecret) {
      return;
    }

    fastify.addHook('onRequest', async (request) => {
      if (isHealthPath(request.url) || !isApiV1Path(request.url)) {
        return;
      }

      if (expectedFdid) {
        const providedFdid = readSingleHeader(request.headers['x-azure-fdid']);
        if (!providedFdid || !constantTimeStringEqual(providedFdid, expectedFdid)) {
          request.log.warn(
            { reason: 'invalid_azure_fdid', path: requestPathname(request.url) },
            'Rejected request without valid Azure Front Door ID',
          );
          throw new OriginForbiddenException();
        }
      }

      if (expectedSecret) {
        const providedSecret = readSingleHeader(request.headers['x-origin-verify']);
        if (!providedSecret || !constantTimeStringEqual(providedSecret, expectedSecret)) {
          request.log.warn(
            { reason: 'invalid_origin_verify_secret', path: requestPathname(request.url) },
            'Rejected request without valid BFF origin secret',
          );
          throw new OriginForbiddenException();
        }
      }
    });
  });
}
