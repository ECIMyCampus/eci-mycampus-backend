import { z } from 'zod';

/**
 * Short-lived Microsoft sign-in flow cookies. Signed with `@fastify/cookie` (HMAC) so
 * clients cannot tamper with them; only payload shapes and TTLs are defined here.
 */
export const FLOW_COOKIE = 'ms_flow';
export const PENDING_COOKIE = 'ms_pending';
/** Both cookies are scoped strictly to the Microsoft auth path so the rest of the API never receives them. */
export const FLOW_COOKIE_PATH = '/api/v1/auth/microsoft';
export const FLOW_TTL_SECONDS = 10 * 60;
export const PENDING_TTL_SECONDS = 15 * 60;

/** Server-side OIDC flow state persisted between redirect to Microsoft and callback return. */
const FlowStateSchema = z.object({
  kind: z.literal('flow'),
  state: z.string().min(16),
  nonce: z.string().min(16),
  codeVerifier: z.string().min(43),
  volver: z.string(),
  exp: z.number().int(),
});

/** Verified Microsoft account pending data-treatment consent before profile creation. */
const PendingStateSchema = z.object({
  kind: z.literal('pending'),
  oid: z.string().min(1),
  tenantId: z.string().min(1),
  email: z.string().email(),
  fullName: z.string().min(1),
  volver: z.string(),
  exp: z.number().int(),
});

export type FlowState = z.infer<typeof FlowStateSchema>;
export type PendingState = z.infer<typeof PendingStateSchema>;

type Without<T> = Omit<T, 'exp' | 'kind'>;

const encode = (payload: object): string => Buffer.from(JSON.stringify(payload)).toString('base64url');

function decode<T>(raw: string | undefined, schema: z.ZodType<T & { exp: number }>, now: number): T | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    if (!parsed.success || parsed.data.exp <= now) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export const encodeFlow = (data: Without<FlowState>, now = Date.now()): string =>
  encode({ ...data, kind: 'flow', exp: now + FLOW_TTL_SECONDS * 1000 });

export const decodeFlow = (raw: string | undefined, now = Date.now()): FlowState | null =>
  decode<FlowState>(raw, FlowStateSchema, now);

export const encodePending = (data: Without<PendingState>, now = Date.now()): string =>
  encode({ ...data, kind: 'pending', exp: now + PENDING_TTL_SECONDS * 1000 });

export const decodePending = (raw: string | undefined, now = Date.now()): PendingState | null =>
  decode<PendingState>(raw, PendingStateSchema, now);
