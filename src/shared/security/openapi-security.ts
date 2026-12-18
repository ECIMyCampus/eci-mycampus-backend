import fp from 'fastify-plugin';

/** Marks route guards that require authentication so OpenAPI security can be derived automatically. */
const AUTH_GUARD = Symbol.for('eci-mycampus.auth-guard');

/** Tags a guard handler as requiring an active session and returns the same guard. */
export function markAuthGuard<T extends (...args: never[]) => unknown>(guard: T): T {
  Reflect.set(guard, AUTH_GUARD, true);
  return guard;
}

const isAuthGuard = (handler: unknown): boolean =>
  typeof handler === 'function' && Reflect.get(handler, AUTH_GUARD) === true;

/**
 * Derives OpenAPI security schemes from route guards: routes protected by
 * `requireAuth` or `requireCapabilities` receive Bearer auth in Swagger so the
 * "Authorize" button always stays synchronized with runtime guards.
 * Must be registered before swagger and module routes; preserves explicit `security`.
 */
export const openApiSecurityPlugin = fp(async (fastify) => {
  fastify.addHook('onRoute', (route) => {
    const handlers = ([] as unknown[]).concat(route.preHandler ?? []);
    if (!handlers.some(isAuthGuard)) return;
    const schema = (route.schema ?? {}) as Record<string, unknown>;
    if (schema.security) return;
    route.schema = { ...schema, security: [{ bearerAuth: [] }] };
  });
});
