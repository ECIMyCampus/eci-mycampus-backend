import fp from 'fastify-plugin';

/** Marca los guards que exigen sesión, para que la documentación se derive de ellos. */
const AUTH_GUARD = Symbol.for('eci-mycampus.auth-guard');

/** Marca un guard como "exige sesión". Devuelve el mismo guard. */
export function markAuthGuard<T extends (...args: never[]) => unknown>(guard: T): T {
  (guard as unknown as Record<symbol, boolean>)[AUTH_GUARD] = true;
  return guard;
}

const isAuthGuard = (handler: unknown): boolean =>
  typeof handler === 'function' && (handler as unknown as Record<symbol, boolean>)[AUTH_GUARD] === true;

/**
 * Documenta en OpenAPI la seguridad de cada ruta a partir de sus guards: si una ruta lleva
 * `requireAuth` o `requireCapabilities`, aparece con el candado de Bearer en Swagger. Así el botón
 * "Authorize" envía el token, y la documentación nunca queda desincronizada del guard real.
 * Debe registrarse antes de swagger y de las rutas. Respeta un `security` declarado a mano.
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
