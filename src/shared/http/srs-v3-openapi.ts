import { z } from 'zod';

/**
 * Separated endpoint and probe counts reconciled against SRS v3.0 Section 11
 * (`docs/requirements/revision/14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.md`, lines 5558-5641 / PDF pp. 217-220):
 * - `canonicalRestOperations`: 77 Pilot Web `/api/v1/*` domain REST operations
 *   (includes `GET /api/v1/admin/audit-logs`, SRS Sec. 11 line 5639 / PDF p. 220, `MC-ADM-RF-04`, `PA-14`)
 * - `infraProbes`: 2 non-domain infrastructure health probes (`GET /health`, `GET /health/ready`, `MC-RNF-03`, `MC-RNF-06`)
 * - `phase2PendingOperations`: 1 Phase 2 native mobile operation (`POST /api/v1/auth/microsoft/mobile/exchange`, SRS Sec. 6)
 * - `additionalBackendRoutes`: 63 active runtime routes outside SRS Sec. 11
 * - `srsSection11TableRows`: 80 total rows in the SRS v3.0 Section 11 table (`77 + 2 + 1`)
 */
export const SRS_V3_ROUTE_COUNTS = Object.freeze({
  canonicalRestOperations: 77,
  infraProbes: 2,
  phase2PendingOperations: 1,
  additionalBackendRoutes: 63,
  srsSection11TableRows: 80,
});

export const SRS_ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHENTICATED',
  'ACCESS_DENIED',
  'NOT_FOUND',
  'CONFLICT',
  'UNPROCESSABLE_ENTITY',
  'PAYLOAD_TOO_LARGE',
  'TOO_MANY_REQUESTS',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
] as const;

export type SrsErrorCode = (typeof SRS_ERROR_CODES)[number];

/** Target SRS v3.0 global error contract (activation deferred to FE-BE integration phase). */
export const TargetSrsErrorResponseSchema = z.object({
  status: z.number().int().min(400).max(599),
  error: z.string(),
  code: z.enum(SRS_ERROR_CODES),
  message: z.string(),
  path: z.string(),
  timestamp: z.iso.datetime(),
  details: z
    .array(
      z.object({
        field: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
});

export type TargetSrsErrorResponseDTO = z.infer<typeof TargetSrsErrorResponseSchema>;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type SrsScope = 'PILOT_WEB' | 'INFRA_PROBE' | 'PHASE_2_BACKLOG';
export type ImplementationStatus =
  | 'IMPLEMENTED'
  | 'IMPLEMENTED_WITH_COMPAT_GAPS'
  | 'IMPLEMENTED_UNDER_LEGACY_PATH'
  | 'PENDING_PHASE_2';

export type RuntimeClassification =
  | 'CANONICAL_ACTIVE'
  | 'ADDITIVE_ALIAS'
  | 'FROZEN_FE_COMPAT'
  | 'TRANSIENT_EXCEPTION_3_3'
  | 'LEGACY_ALIAS_OR_PREFIX'
  | 'LOCAL_AUTH_TRANSITIONAL';

export interface CanonicalEndpointSpec {
  domain: string;
  method: HttpMethod;
  path: string;
  scope: SrsScope;
  rf: string;
  access: string;
  tag: string;
  summary: string;
  implementationStatus: ImplementationStatus;
  /** Runtime (method + path) in `eci-mycampus-backend` backing this canonical contract, if mounted. */
  runtimeSources: ReadonlyArray<{ method: HttpMethod; path: string }>;
  feConsumers: readonly string[];
  deferredChanges: readonly string[];
  requiresBearer?: boolean;
}

export interface ExtraRuntimeRouteSpec {
  method: HttpMethod;
  path: string;
  classification: Exclude<RuntimeClassification, 'CANONICAL_ACTIVE' | 'ADDITIVE_ALIAS'>;
  canonicalTarget: string | null;
  feConsumers: readonly string[];
  removalGate: string;
  notes: string;
}

export const TRANSIENT_EXCEPTION_SECTION_3_3 = Object.freeze({
  id: 'EXC-3.3-USERS-ME-DATA',
  route: 'GET /api/v1/users/me/data',
  normAffected: ['MC-USR-RF-02', 'D-50', 'CI-01', 'SRS Section 11'],
  complianceStatus: 'CUMPLIMIENTO PARCIAL POR EXCEPCIÓN TRANSITORIA CONTROLADA',
  feConsumer: 'eci-mycampus-web/src/components/auth/DownloadMyData.tsx (ProfileView.tsx -> api.downloadMyData)',
  compensatoryControls: [
    'Strict requireAuth scoped exclusively to authenticated actor.id (no arbitrary :id parameter)',
    'Response stripped of third-party PII, tokens, secrets, and organizer attendee/reporter PII',
    'Dedicated strict rate limit (5 req / 60s)',
    'Immutable audit trail (DATA_EXPORT_SELF_DEPRECATED) and HTTP Deprecation: true header',
    'Self-service DELETE /api/v1/users/me already removed (404) in PR-1.6',
  ],
  canonicalReplacement: 'GET /api/v1/admin/users/:id/data-export (already implemented)',
  mandatoryRetirementCondition:
    'Must be retired simultaneously with the removal of DownloadMyData.tsx during the authorized FE-BE integration phase.',
});

const ERR_SCHEMA_REF = { $ref: '#/components/schemas/TargetSrsErrorResponse' } as const;
const X_REQ_ID_REF = { $ref: '#/components/headers/XRequestId' } as const;
const ETAG_REF = { $ref: '#/components/headers/ETag' } as const;
const CACHE_PUBLIC_REF = { $ref: '#/components/headers/CacheControlPublic' } as const;

const DEFERRED_ERROR_DTO = 'Global error payload `{ status, error, code?, mensaje, path, timestamp, detalles? }` -> target `{ status, error, code, message, path, timestamp, details? }`';

/**
 * Canonical Pilot Web `/api/v1/*` REST operations from SRS v3.0 Section 11 (77 operations).
 * Excludes infrastructure probes (`SRS_V3_INFRA_PROBES`) and Phase 2 backlog (`SRS_V3_PHASE_2_OPERATIONS`).
 */
export const SRS_V3_CANONICAL_REST_OPERATIONS: readonly CanonicalEndpointSpec[] = [
  // auth (5 Pilot Web REST operations)
  {
    domain: 'auth',
    method: 'GET',
    path: '/api/v1/auth/microsoft',
    scope: 'PILOT_WEB',
    rf: 'MC-ACC-RF-01',
    access: 'Public (initiates Entra ID OIDC + PKCE flow)',
    tag: 'Auth',
    summary: 'Initiate Microsoft Entra ID OIDC authorization redirect with PKCE',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'GET', path: '/api/v1/auth/microsoft' }],
    feConsumers: ['MicrosoftButton.tsx (NEXT_PUBLIC_MICROSOFT_LOGIN_URL + ?volver=)'],
    deferredChanges: ['Query param `volver` -> `returnTo` (max 256)', DEFERRED_ERROR_DTO],
  },
  {
    domain: 'auth',
    method: 'GET',
    path: '/api/v1/auth/microsoft/callback',
    scope: 'PILOT_WEB',
    rf: 'MC-ACC-RF-01',
    access: 'Public (Entra ID OIDC callback)',
    tag: 'Auth',
    summary: 'Complete Entra ID OIDC callback and redirect to destination or /bienvenida',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'GET', path: '/api/v1/auth/microsoft/callback' }],
    feConsumers: ['Entra ID redirect URI -> frontend callback /bienvenida?volver='],
    deferredChanges: ['Welcome redirect query `volver` -> `returnTo`', DEFERRED_ERROR_DTO],
  },
  {
    domain: 'auth',
    method: 'POST',
    path: '/api/v1/auth/microsoft/accept',
    scope: 'PILOT_WEB',
    rf: 'MC-ACC-RF-02',
    access: 'pending_onboarding cookie (max 15 min)',
    tag: 'Auth',
    summary: 'Accept Ley 1581 data treatment policy on first Microsoft sign-in',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [
      { method: 'POST', path: '/api/v1/auth/microsoft/accept' },
      { method: 'POST', path: '/api/v1/auth/microsoft/aceptar' },
    ],
    feConsumers: ['WelcomeForm.tsx -> api.acceptWelcome() (currently calls /aceptar)'],
    deferredChanges: [
      'Body `{ aceptacion, version, volver }` -> `{ accepted, dataConsentVersion, returnTo }`',
      'Response `{ token, user, volver }` -> `{ accessToken, user, returnTo }` without `role`/`isAuthorizedOrganizer`/`useMicrosoftPhoto`',
      'Retire `/api/v1/auth/microsoft/aceptar`',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'auth',
    method: 'POST',
    path: '/api/v1/auth/refresh',
    scope: 'PILOT_WEB',
    rf: 'MC-ACC-RF-03A',
    access: 'HttpOnly refreshToken cookie (max 24h absolute ceiling)',
    tag: 'Auth',
    summary: 'Rotate session access token and refresh token within 24h absolute ceiling',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'POST', path: '/api/v1/auth/refresh' }],
    feConsumers: ['api.ts -> refreshSession()'],
    deferredChanges: [
      'Response currently exposes compatibility fields `token`, `role`, `isAuthorizedOrganizer` alongside `affiliation` and `permissions[]`',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'auth',
    method: 'POST',
    path: '/api/v1/auth/logout',
    scope: 'PILOT_WEB',
    rf: 'MC-ACC-RF-03B',
    access: 'Optional refreshToken cookie (idempotent)',
    tag: 'Auth',
    summary: 'Revoke active session refresh token and clear session cookie',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'POST', path: '/api/v1/auth/logout' }],
    feConsumers: ['session.tsx:56 -> api.logout()'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },

  // users (9 Pilot Web)
  {
    domain: 'users',
    method: 'GET',
    path: '/api/v1/users/me',
    scope: 'PILOT_WEB',
    rf: 'MC-USR-RF-01A',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'Retrieve authenticated user profile, institutional affiliation, and capabilities',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'GET', path: '/api/v1/users/me' }],
    feConsumers: ['No direct FE caller yet; frozen FE currently calls GET /api/v1/auth/me (session.tsx:37 -> api.restoreSession() -> api.getMe())'],
    deferredChanges: [
      'Retire compatibility fields `role`, `isAuthorizedOrganizer`, `useMicrosoftPhoto`, and string `academicProgram` -> structured `{ id, name, facultyId } | null` + `initials`',
      'Retire duplicate `GET /api/v1/auth/me` during FE-BE integration',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'PATCH',
    path: '/api/v1/users/me',
    scope: 'PILOT_WEB',
    rf: 'MC-USR-RF-01B',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'Update authenticated user academic program, semester, interests, and email reminders',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [
      { method: 'PATCH', path: '/api/v1/users/me' },
      { method: 'PATCH', path: '/api/v1/users/me/profile' },
    ],
    feConsumers: ['ProfileEditor.tsx -> api.updateProfile() (currently calls PATCH /users/me/profile)'],
    deferredChanges: [
      'Remove `useMicrosoftPhoto`, `avatarUrl`, `fullName` from PATCH and use validated `academicProgramId` (UUID)',
      'Retire legacy `PATCH /api/v1/users/me/profile` during FE-BE integration',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'PUT',
    path: '/api/v1/users/me/photo',
    scope: 'PILOT_WEB',
    rf: 'MC-USR-RF-01C',
    access: 'Authenticated (multipart/form-data <= 2 MB)',
    tag: 'Users',
    summary: 'Upload and sanitize personal profile photo (JPEG/PNG/WebP <= 2 MB)',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PUT', path: '/api/v1/users/me/photo' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'DELETE',
    path: '/api/v1/users/me/photo',
    scope: 'PILOT_WEB',
    rf: 'MC-USR-RF-01C',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'Remove personal profile photo and revert to initials',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'DELETE', path: '/api/v1/users/me/photo' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'GET',
    path: '/api/v1/users/me/organized-events',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-06',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'List events organized by the authenticated user',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/events/organizer/my-events' }],
    feConsumers: ['Deferred visual backlog (Phase 5 organizer panel)'],
    deferredChanges: [
      'Move/expose canonical route `/api/v1/users/me/organized-events` and retire `/api/v1/events/organizer/my-events`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'GET',
    path: '/api/v1/users/me/registrations',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-03',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'List registrations and personal agenda of the authenticated user',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/registrations/itinerary' }],
    feConsumers: ['registrations.tsx:43 -> api.getItinerary() (consumed by AgendaView.tsx & ProfileView.tsx)'],
    deferredChanges: [
      'Switch FE & backend to `/api/v1/users/me/registrations` and retire `/api/v1/registrations/itinerary`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'GET',
    path: '/api/v1/users/me/favorites',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-04',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'List favorite events saved by the authenticated user without consuming capacity',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/registrations/favorites' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Migrate `/api/v1/registrations/favorites` -> `/api/v1/users/me/favorites` (with `page`/`size` pagination)',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'PUT',
    path: '/api/v1/users/me/favorites/:eventId',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-04',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'Idempotently mark an event as favorite (no seat reservation)',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/registrations/favorites/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Migrate `POST /api/v1/registrations/favorites/:id` -> idempotent `PUT /api/v1/users/me/favorites/:eventId` (200 OK)',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'users',
    method: 'DELETE',
    path: '/api/v1/users/me/favorites/:eventId',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-04',
    access: 'Authenticated',
    tag: 'Users',
    summary: 'Idempotently remove an event from user favorites',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'DELETE', path: '/api/v1/registrations/favorites/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Migrate `DELETE /api/v1/registrations/favorites/:id` (200) -> `DELETE /api/v1/users/me/favorites/:eventId` (204 No Content)',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },

  // events (18 Pilot Web)
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/radar',
    scope: 'PILOT_WEB',
    rf: 'MC-RAD-RF-01, 02, 04',
    access: 'Authenticated',
    tag: 'Events',
    summary: 'Query authenticated event radar with time-window cuts, filters, and unaccented search',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [
      { method: 'GET', path: '/api/v1/radar/' },
      { method: 'GET', path: '/api/v1/events/radar' },
    ],
    feConsumers: ['RadarFeed.tsx -> radar-service.ts:101 & map-service.ts:134 -> api.getRadar() (currently calls GET /api/v1/radar/)'],
    deferredChanges: [
      'Consolidate full paginated Radar query (`q`, `modality`, `featuredOnly`, etc.) onto `GET /api/v1/events/radar`, remove `@deprecated` flag, normalize `modality` `HIBRIDA` -> `HIBRIDO`, and retire `/api/v1/radar/*`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events/poster-validations',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-05',
    access: 'Authenticated (multipart/form-data <= 5 MB)',
    tag: 'Events',
    summary: 'Validate, strip EXIF metadata, and upload an event poster image (<= 5 MB)',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'POST', path: '/api/v1/events/poster-validations' }],
    feConsumers: ['Deferred visual backlog (Phase 5); legacy `/events/validate-poster` retained in BE for compatibility'],
    deferredChanges: ['Retire legacy `POST /api/v1/events/validate-poster` during FE-BE integration', DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-02',
    access: 'Authenticated (PUBLICADOR/APROBADOR auto-publish)',
    tag: 'Events',
    summary: 'Create an event draft, approval proposal, or directly published event',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'POST', path: '/api/v1/events/' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Target DTO field alignment (`startTime`/`endTime`/`facultyId`/`imageUrl` vs `startsAt`/`endsAt`/`targetFacultyId`/`posterUrl`) and `HIBRIDO` canonical modality',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-01',
    access: 'Authenticated (visibility rules by event state & ownership)',
    tag: 'Events',
    summary: 'Get complete event details subject to state and community access rules',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'GET', path: '/api/v1/events/:id' }],
    feConsumers: ['EventDetail.tsx -> api.getEvent()'],
    deferredChanges: [
      'Remove `HIBRIDA` tolerance in FE `CampusEvent.modality` -> `HIBRIDO` and `EventStatus.REUBICACION_LOGISTICA_PENDIENTE` in FE types',
      'Target nested `{ event, viewerRelation }` shape if adopted in FE-BE phase',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'PATCH',
    path: '/api/v1/events/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-03',
    access: 'Event organizer owner',
    tag: 'Events',
    summary: 'Edit event fields (enforces capacity >= confirmedCount and D-03 re-approval)',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/events/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5); legacy `PUT /api/v1/events/:id` still mounted'],
    deferredChanges: ['Retire legacy `PUT /api/v1/events/:id` during FE-BE integration', DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'PATCH',
    path: '/api/v1/events/:id/extend',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-04A',
    access: 'Event organizer owner (max +2h)',
    tag: 'Events',
    summary: 'Extend event end time up to +2 hours with overlap and building checks',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/events/:id/extend' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events/:id/cancel',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-04B',
    access: 'Event organizer owner',
    tag: 'Events',
    summary: 'Cancel an event with mandatory justification and outbox notifications',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'POST', path: '/api/v1/events/:id/cancel' }],
    feConsumers: ['Deferred visual backlog (Phase 5); coexists with legacy `PATCH /events/:id/cancel`'],
    deferredChanges: ['Retire legacy `PATCH /api/v1/events/:id/cancel` during FE-BE integration', DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'PATCH',
    path: '/api/v1/events/:id/relocate',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-04C',
    access: 'Event organizer owner',
    tag: 'Events',
    summary: 'Relocate an event to an active building/room without schedule overlaps',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/events/:id/relocate' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events/:id/duplicate',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-04D',
    access: 'Event organizer owner',
    tag: 'Events',
    summary: 'Duplicate an event into a clean BORRADOR draft for future dates',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'POST', path: '/api/v1/events/:id/duplicate' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/:id/calendar.ics',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-07',
    access: 'Authenticated',
    tag: 'Events',
    summary: 'Export RFC 5545 calendar file (.ics) with VTIMEZONE America/Bogota',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/events/:id/calendar.ics' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/:id/opengraph',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-10',
    access: 'Public (generic institutional metadata without PII, D-09)',
    tag: 'Events',
    summary: 'Retrieve generic institutional Open Graph metadata without exposing event details',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/events/:id/opengraph' }],
    feConsumers: ['Public link previews'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events/:id/reports',
    scope: 'PILOT_WEB',
    rf: 'MC-EVT-RF-08',
    access: 'Authenticated',
    tag: 'Events',
    summary: 'Report an event with closed reason catalog and threshold alert to APROBADOR',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'POST', path: '/api/v1/events/:id/reports' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events/:id/registrations',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-01',
    access: 'Authenticated (atomic concurrency control MC-RNF-12)',
    tag: 'Events',
    summary: 'Reserve a seat on an event atomically using SELECT ... FOR UPDATE',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'POST', path: '/api/v1/events/:id/registrations' }],
    feConsumers: ['api.registerToEvent() currently calls POST /api/v1/registrations/events/:id'],
    deferredChanges: [
      'Migrate FE `registerToEvent()` from `/registrations/events/:id` and retire legacy `/registrations/events/:id` & `/events/:id/register`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'DELETE',
    path: '/api/v1/events/:id/registrations/me',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-02',
    access: 'Authenticated (allowed up to 2h before startTime)',
    tag: 'Events',
    summary: 'Cancel own event registration up to 2 hours before event start',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'DELETE', path: '/api/v1/events/:id/registrations/me' }],
    feConsumers: ['api.cancelRegistration() currently calls DELETE /api/v1/registrations/events/:id'],
    deferredChanges: [
      'Migrate FE `cancelRegistration()` from `/registrations/events/:id` and retire legacy DELETE/POST cancel endpoints',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/:id/attendees',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-05',
    access: 'Event organizer owner only',
    tag: 'Events',
    summary: 'List confirmed/attended registrants for the event organizer only',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/registrations/events/:id/attendees' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/registrations/events/:id/attendees` -> `/api/v1/events/:id/attendees`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/:id/attendees/export',
    scope: 'PILOT_WEB',
    rf: 'MC-REG-RF-05',
    access: 'Event organizer owner only (CSV UTF-8 BOM)',
    tag: 'Events',
    summary: 'Export formula-safe UTF-8 BOM CSV of event attendees for the organizer only',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/registrations/events/:id/attendees/export' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/registrations/events/:id/attendees/export` -> `/api/v1/events/:id/attendees/export`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'GET',
    path: '/api/v1/events/:id/questions',
    scope: 'PILOT_WEB',
    rf: 'MC-QA-RF-01',
    access: 'Authenticated',
    tag: 'Q&A',
    summary: 'List public event questions (and hidden questions for organizer or APROBADOR)',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/qa/events/:id/questions' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/qa/events/:id/questions` -> `/api/v1/events/:id/questions`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'events',
    method: 'POST',
    path: '/api/v1/events/:id/questions',
    scope: 'PILOT_WEB',
    rf: 'MC-QA-RF-01',
    access: 'Authenticated (external text moderation <= 2s + es-CO lexical fallback)',
    tag: 'Q&A',
    summary: 'Submit an event question moderated via TextModerationPort with zero-PII guarantees',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/qa/events/:id/questions' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/qa/events/:id/questions` -> `/api/v1/events/:id/questions`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },

  // questions (3 Pilot Web)
  {
    domain: 'questions',
    method: 'POST',
    path: '/api/v1/questions/:questionId/answer',
    scope: 'PILOT_WEB',
    rf: 'MC-QA-RF-02A',
    access: 'Event organizer owner only (CI-05)',
    tag: 'Q&A',
    summary: 'Answer a community question (exclusive to the event organizer)',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/qa/questions/:questionId/answer' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/qa/questions/:questionId/answer` -> `/api/v1/questions/:questionId/answer`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'questions',
    method: 'PATCH',
    path: '/api/v1/questions/:questionId/answer',
    scope: 'PILOT_WEB',
    rf: 'MC-QA-RF-02A',
    access: 'Event organizer owner only (notifies question author only, D-51)',
    tag: 'Q&A',
    summary: 'Edit an existing question answer and notify the question author only',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/qa/questions/:questionId/answer' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/qa/questions/:questionId/answer` -> `/api/v1/questions/:questionId/answer`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'questions',
    method: 'PATCH',
    path: '/api/v1/questions/:questionId/visibility',
    scope: 'PILOT_WEB',
    rf: 'MC-QA-RF-02B',
    access: 'Event organizer owner or APROBADOR',
    tag: 'Q&A',
    summary: 'Hide or restore an event question with transactional audit logging',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/qa/questions/:questionId/visibility' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/qa/questions/:questionId/visibility` -> `/api/v1/questions/:questionId/visibility`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },

  // checkin (2 Pilot Web)
  {
    domain: 'checkin',
    method: 'GET',
    path: '/api/v1/registrations/:registrationId/qr-credential',
    scope: 'PILOT_WEB',
    rf: 'MC-CHK-RF-01',
    access: 'Registration owner (HMAC signed, 404 anti-IDOR)',
    tag: 'Check-in',
    summary: 'Issue HMAC-signed attendance QR credential for the registration owner',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/checkin/credential/:registrationId' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/checkin/credential/:registrationId` -> `/api/v1/registrations/:registrationId/qr-credential`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'checkin',
    method: 'POST',
    path: '/api/v1/checkin/scans',
    scope: 'PILOT_WEB',
    rf: 'MC-CHK-RF-02',
    access: 'Event organizer owner or APROBADOR (online mode)',
    tag: 'Check-in',
    summary: 'Verify HMAC QR credential within [startsAt-1h, endsAt+4h] and mark attendance atomically',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/checkin/scan' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/checkin/scan` -> `/api/v1/checkin/scans`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },

  // notifications (3 Pilot Web)
  {
    domain: 'notifications',
    method: 'GET',
    path: '/api/v1/notifications',
    scope: 'PILOT_WEB',
    rf: 'MC-NOT-RF-01',
    access: 'Authenticated (polling every 30s on visible tab)',
    tag: 'Notifications',
    summary: 'List in-app notifications for the authenticated user',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/notifications/' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'notifications',
    method: 'PATCH',
    path: '/api/v1/notifications/:id/read',
    scope: 'PILOT_WEB',
    rf: 'MC-NOT-RF-01',
    access: 'Notification owner',
    tag: 'Notifications',
    summary: 'Mark a single user notification as read',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/notifications/:id/read' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'notifications',
    method: 'PATCH',
    path: '/api/v1/notifications/read-all',
    scope: 'PILOT_WEB',
    rf: 'MC-NOT-RF-01',
    access: 'Authenticated',
    tag: 'Notifications',
    summary: 'Mark all unread notifications of the authenticated user as read',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/notifications/read-all' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },

  // campus (11 Pilot Web)
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/map/pins',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-01',
    access: 'Public (includes active events only with valid JWT; 401 on invalid JWT)',
    tag: 'Campus',
    summary: 'Get campus map building pins and optionally authenticated active event counts',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/radar/map/pins' }],
    feConsumers: ['Deferred migration from /campus/buildings + /radar calls in map-service.ts'],
    deferredChanges: [
      'Move route from `/api/v1/radar/map/pins` -> `/api/v1/campus/map/pins` (`CI-03`)',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/map/pins/:buildingId',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-01',
    access: 'Public (includes building events only with valid JWT; 401 on invalid JWT)',
    tag: 'Campus',
    summary: 'Get building detail pin and optionally authenticated building events',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/radar/map/pins/:buildingId' }],
    feConsumers: ['Deferred visual / map integration'],
    deferredChanges: [
      'Move route from `/api/v1/radar/map/pins/:buildingId` -> `/api/v1/campus/map/pins/:buildingId` (`CI-03`)',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/navigation/nodes',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-02',
    access: 'Public',
    tag: 'Campus',
    summary: 'List persisted campus pedestrian navigation graph nodes',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/navigation/nodes' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/navigation/nodes` -> `/api/v1/campus/navigation/nodes`',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/navigation/route',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-02',
    access: 'Public (supports accessibleOnly without stairs)',
    tag: 'Campus',
    summary: 'Compute shortest campus pedestrian route with optional step-free accessible mode',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/navigation/route' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/navigation/route` -> `/api/v1/campus/navigation/route`',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/places',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-04',
    access: 'Public',
    tag: 'Campus',
    summary: 'List active physical spaces and rooms in the campus catalog',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/places' }],
    feConsumers: ['Public catalog consumers (supports ETag / 304)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/sports',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-04',
    access: 'Public',
    tag: 'Campus',
    summary: 'List active campus sports facilities',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/sports' }],
    feConsumers: ['map-service.ts:130, radar-service.ts:105 & AgendaView.tsx:105 -> api.getSportsFacilities() (supports ETag / 304)'],
    deferredChanges: ['Unverified coordinates (`CAN-MUL`, `GIM-CEN`) remain null pending BE-08', DEFERRED_ERROR_DTO],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/services',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-04',
    access: 'Public',
    tag: 'Campus',
    summary: 'List active university services directory',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/services' }],
    feConsumers: ['Public catalog consumers (supports ETag / 304)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/faculties',
    scope: 'PILOT_WEB',
    rf: 'MC-CAT-RF-02',
    access: 'Public (PA-10 Single Source of Truth)',
    tag: 'Campus',
    summary: 'List active academic faculties with institutional colors',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/faculties' }],
    feConsumers: ['ProfileView.tsx -> api.getFaculties() (supports ETag / 304)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/programs',
    scope: 'PILOT_WEB',
    rf: 'MC-CAT-RF-01, 02',
    access: 'Public (PA-10 Single Source of Truth for /carreras and /perfil)',
    tag: 'Campus',
    summary: 'List academic programs enriched with facultyName, accentColor, and officialUrl',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/programs' }],
    feConsumers: ['FE `/carreras` and `ProfileEditor` migrate off static `PROGRAMS` in FE-BE phase (supports ETag / 304)'],
    deferredChanges: [
      'Switch FE `ProgramsExplorer.tsx` and `ProfileEditor.tsx` from static `PROGRAMS` to `/api/v1/campus/programs` (`CI-12`)',
      'Populate `officialUrl` / institutional program codes once verified (`PA-10` / `BE-08`)',
      DEFERRED_ERROR_DTO,
    ],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/buildings',
    scope: 'PILOT_WEB',
    rf: 'MC-CAT-RF-03',
    access: 'Public',
    tag: 'Campus',
    summary: 'List active campus buildings with rooms, services, and WGS84 coordinates',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/buildings' }],
    feConsumers: ['map-service.ts:130, radar-service.ts:104 & AgendaView.tsx:105 -> api.getBuildings() (supports ETag / 304)'],
    deferredChanges: ['Unverified coordinates (`BLQ-J/K/L`) remain null pending BE-08', DEFERRED_ERROR_DTO],
  },
  {
    domain: 'campus',
    method: 'GET',
    path: '/api/v1/campus/buildings/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-CAT-RF-03',
    access: 'Public',
    tag: 'Campus',
    summary: 'Get descriptive card of a single campus building',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/campus/buildings/:id' }],
    feConsumers: ['Public building detail consumers (supports ETag / 304)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },

  // admin (26 Pilot Web)
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/moderation/summary',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-03',
    access: 'APROBADOR',
    tag: 'Admin · Moderation',
    summary: 'Get unified pending proposal and open report counters for APROBADOR',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/moderation/summary' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/summary` -> `/api/v1/admin/moderation/summary`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/moderation/proposals',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-01',
    access: 'APROBADOR',
    tag: 'Admin · Moderation',
    summary: 'List pending event proposals ordered FIFO/by urgency',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/moderation/proposals' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/proposals` -> `/api/v1/admin/moderation/proposals`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/moderation/proposals/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-01',
    access: 'APROBADOR',
    tag: 'Admin · Moderation',
    summary: 'Inspect a single event moderation proposal',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/moderation/proposals/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/proposals/:id` -> `/api/v1/admin/moderation/proposals/:id`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/moderation/proposals/:id/approve',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-01',
    access: 'APROBADOR (forbids self-approval 403)',
    tag: 'Admin · Moderation',
    summary: 'Approve a pending event proposal (blocks self-approval and expired events)',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/moderation/proposals/:id/approve' }],
    feConsumers: ['Deferred visual backlog (Phase 5); legacy `PATCH /events/:id/approve` still mounted'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/proposals/:id/approve` -> `/api/v1/admin/moderation/proposals/:id/approve` and retire `PATCH /events/:id/approve`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/moderation/proposals/:id/reject',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-01',
    access: 'APROBADOR (reason mandatory)',
    tag: 'Admin · Moderation',
    summary: 'Reject a pending event proposal with mandatory reason',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/moderation/proposals/:id/reject' }],
    feConsumers: ['Deferred visual backlog (Phase 5); legacy `PATCH /events/:id/reject` still mounted'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/proposals/:id/reject` -> `/api/v1/admin/moderation/proposals/:id/reject` and retire `PATCH /events/:id/reject`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/moderation/reports',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-02',
    access: 'APROBADOR',
    tag: 'Admin · Moderation',
    summary: 'List citizen event reports for APROBADOR triage without reporter PII',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/moderation/reports' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/reports` -> `/api/v1/admin/moderation/reports`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/moderation/reports/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-02',
    access: 'APROBADOR',
    tag: 'Admin · Moderation',
    summary: 'Inspect a single citizen event report without exposing reporter PII',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/moderation/reports/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/reports/:id` -> `/api/v1/admin/moderation/reports/:id`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/moderation/reports/:id/resolve',
    scope: 'PILOT_WEB',
    rf: 'MC-MOD-RF-02',
    access: 'APROBADOR (note 10..500 chars required on CANCEL_EVENT)',
    tag: 'Admin · Moderation',
    summary: 'Resolve an event report (DISMISS, RESOLVE, or CANCEL_EVENT with mandatory note)',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/moderation/reports/:id/resolve' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/moderation/reports/:id/resolve` -> `/api/v1/admin/moderation/reports/:id/resolve`',
      'Align body `{ action: DESESTIMAR|DAR_DE_BAJA_EVENTO, resolutionNotes }` -> `{ resolution: DISMISS|RESOLVE|CANCEL_EVENT, note }`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PATCH',
    path: '/api/v1/admin/moderation/events/:id/featured',
    scope: 'PILOT_WEB',
    rf: 'MC-RAD-RF-02',
    access: 'APROBADOR (forbids self-curation 403)',
    tag: 'Admin · Moderation',
    summary: 'Mark or unmark a published event as featured on the radar',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/admin/moderation/events/:id/featured' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/analytics/dashboard',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-03',
    access: 'APROBADOR or ADMINISTRADOR (from/to <= 365d, zero PII)',
    tag: 'Admin · Analytics',
    summary: 'Get aggregated institutional event and attendance analytics without PII',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'GET', path: '/api/v1/admin/analytics/dashboard' }],
    feConsumers: ['Deferred visual backlog (Phase 5); coexists with legacy GET /api/v1/analytics/dashboard'],
    deferredChanges: [
      'Rewrite SQL aggregations with `from`, `to` (<= 365d, America/Bogota), and `category` filters + target `{ range, totals, byStatus, byCategory, timeSeriesDaily }` shape (scheduled in PR-6.2)',
      'Retire legacy `GET /api/v1/analytics/dashboard` during FE-BE integration',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/users',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-01',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Users',
    summary: 'List and filter institutional users with capability labels',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/users/admin' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/users/admin` -> `/api/v1/admin/users`',
      'Align query params `isActive`/`limit`/`role` -> `active`/`size` and omit legacy `role`/`isAuthorizedOrganizer` projection',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/users/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-01',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Users',
    summary: 'Get administrative user profile detail with capability labels',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'GET', path: '/api/v1/users/admin/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/users/admin/:id` -> `/api/v1/admin/users/:id` and omit legacy `role`/`isAuthorizedOrganizer`/`useMicrosoftPhoto`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PATCH',
    path: '/api/v1/admin/users/:id/status',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-01',
    access: 'ADMINISTRADOR (triggers deactivation cascade & session revocation)',
    tag: 'Admin · Users',
    summary: 'Activate or suspend a user account with mandatory reason and event/session cascade',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/users/admin/:id/status' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/users/admin/:id/status` -> `/api/v1/admin/users/:id/status`',
      'Align body field `isActive` -> `active` and return cascade summary `{ userId, isActive, sessionsRevokedCount, canceledFutureRegistrationsCount }`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/users/:id/permissions',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-02',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Users',
    summary: 'Read persisted user capability labels (PUBLICADOR, APROBADOR, ADMINISTRADOR)',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'GET', path: '/api/v1/admin/users/:id/permissions' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: ['Remove legacy projection fields `role` and `isAuthorizedOrganizer` in FE-BE phase', DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PUT',
    path: '/api/v1/admin/users/:id/permissions',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-02',
    access: 'ADMINISTRADOR (immediate session revocation & last-admin guard)',
    tag: 'Admin · Users',
    summary: 'Replace user capability labels atomically and revoke active sessions when downgraded',
    implementationStatus: 'IMPLEMENTED_WITH_COMPAT_GAPS',
    runtimeSources: [{ method: 'PUT', path: '/api/v1/admin/users/:id/permissions' }],
    feConsumers: ['Deferred visual backlog (Phase 5); legacy `/users/admin/:id/role|organizer` retained for compat'],
    deferredChanges: [
      'Retire `PATCH /api/v1/users/admin/:id/role` and `/organizer`, and remove `role`/`isAuthorizedOrganizer` projection',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/users/:id/data-export',
    scope: 'PILOT_WEB',
    rf: 'MC-USR-RF-02',
    access: 'ADMINISTRADOR (/privacidad institutional channel <= 10 business days)',
    tag: 'Admin · ARCO',
    summary: 'Export complete Ley 1581 personal data dossier for a user by administrative operator',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/admin/users/:id/data-export' }],
    feConsumers: ['Deferred visual backlog; transient exception §3.3 keeps GET /api/v1/users/me/data alive until DownloadMyData.tsx removal'],
    deferredChanges: [
      'Retire transient `GET /api/v1/users/me/data` (§3.3) together with `DownloadMyData.tsx` in FE-BE integration phase',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'DELETE',
    path: '/api/v1/admin/users/:id/anonymize',
    scope: 'PILOT_WEB',
    rf: 'MC-USR-RF-04',
    access: 'ADMINISTRADOR (Ley 1581 Art. 15 <= 15 business days)',
    tag: 'Admin · ARCO',
    summary: 'Transactionally anonymize user PII, cancel/transfer events, and log ARCO audit trail',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'DELETE', path: '/api/v1/admin/users/:id/anonymize' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/campus/buildings',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Create a campus building in the physical catalog',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/campus/admin/buildings' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/campus/admin/buildings` -> `/api/v1/admin/campus/buildings`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PATCH',
    path: '/api/v1/admin/campus/buildings/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Update building metadata, coordinates, or active status (blocks deactivation with active future events)',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [
      { method: 'PUT', path: '/api/v1/campus/admin/buildings/:id' },
      { method: 'PATCH', path: '/api/v1/campus/admin/buildings/:id/status' },
    ],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Consolidate `PUT /api/v1/campus/admin/buildings/:id` + `PATCH .../status` into `PATCH /api/v1/admin/campus/buildings/:id`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/campus/places',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Create a physical room/place within a campus building',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/campus/admin/places' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/campus/admin/places` -> `/api/v1/admin/campus/places`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PATCH',
    path: '/api/v1/admin/campus/places/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Update or activate/deactivate a campus room/place',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [
      { method: 'PUT', path: '/api/v1/campus/admin/places/:id' },
      { method: 'PATCH', path: '/api/v1/campus/admin/places/:id/status' },
    ],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Consolidate `PUT /api/v1/campus/admin/places/:id` + `PATCH .../status` into `PATCH /api/v1/admin/campus/places/:id`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/campus/sports',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Create a campus sports facility',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'POST', path: '/api/v1/admin/campus/sports' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PATCH',
    path: '/api/v1/admin/campus/sports/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Update or activate/deactivate a campus sports facility',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'PATCH', path: '/api/v1/admin/campus/sports/:id' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'POST',
    path: '/api/v1/admin/campus/services',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Create a university service entry in the campus catalog',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [{ method: 'POST', path: '/api/v1/campus/admin/services' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Move route from `/api/v1/campus/admin/services` -> `/api/v1/admin/campus/services`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'PATCH',
    path: '/api/v1/admin/campus/services/:id',
    scope: 'PILOT_WEB',
    rf: 'MC-MAP-RF-05',
    access: 'ADMINISTRADOR',
    tag: 'Admin · Campus',
    summary: 'Update or activate/deactivate a university service entry',
    implementationStatus: 'IMPLEMENTED_UNDER_LEGACY_PATH',
    runtimeSources: [
      { method: 'PUT', path: '/api/v1/campus/admin/services/:id' },
      { method: 'DELETE', path: '/api/v1/campus/admin/services/:id' },
    ],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [
      'Consolidate `PUT` + `DELETE /api/v1/campus/admin/services/:id` into `PATCH /api/v1/admin/campus/services/:id`',
      DEFERRED_ERROR_DTO,
    ],
    requiresBearer: true,
  },
  {
    domain: 'admin',
    method: 'GET',
    path: '/api/v1/admin/audit-logs',
    scope: 'PILOT_WEB',
    rf: 'MC-ADM-RF-04',
    access: 'ADMINISTRADOR (immutable, retention purge > 180 days)',
    tag: 'Admin · Audit',
    summary: 'Query immutable administrative and security audit logs',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/api/v1/admin/audit-logs/' }],
    feConsumers: ['Deferred visual backlog (Phase 5)'],
    deferredChanges: [DEFERRED_ERROR_DTO],
    requiresBearer: true,
  },
];

/**
 * Infrastructure health probes listed under `infra` in SRS v3.0 Section 11 (2 probes).
 * Separated from domain REST `/api/v1/*` operations (`hide: true` in Swagger UI).
 */
export const SRS_V3_INFRA_PROBES: readonly CanonicalEndpointSpec[] = [
  {
    domain: 'infra',
    method: 'GET',
    path: '/health',
    scope: 'INFRA_PROBE',
    rf: 'MC-RNF-03, MC-RNF-06',
    access: 'Public (Azure liveness probe, zero PII, exempt from origin-protection headers)',
    tag: 'Infrastructure',
    summary: 'Report process liveness and runtime memory telemetry without PII',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/health' }],
    feConsumers: ['Container health probe'],
    deferredChanges: [],
  },
  {
    domain: 'infra',
    method: 'GET',
    path: '/health/ready',
    scope: 'INFRA_PROBE',
    rf: 'MC-RNF-03, MC-RNF-06',
    access: 'Public (Azure readiness probe checking PostgreSQL SELECT 1 and critical env)',
    tag: 'Infrastructure',
    summary: 'Verify PostgreSQL readiness and critical runtime configuration (503 on failure)',
    implementationStatus: 'IMPLEMENTED',
    runtimeSources: [{ method: 'GET', path: '/health/ready' }],
    feConsumers: ['Container readiness probe'],
    deferredChanges: [DEFERRED_ERROR_DTO],
  },
];

/**
 * Phase 2 operations specified in SRS v3.0 Section 6 & Section 11 row 6 (1 operation).
 * Documented in target OpenAPI with `x-implementation-status: PENDING_PHASE_2`; intentionally unmounted (404) in runtime.
 */
export const SRS_V3_PHASE_2_OPERATIONS: readonly CanonicalEndpointSpec[] = [
  {
    domain: 'auth',
    method: 'POST',
    path: '/api/v1/auth/microsoft/mobile/exchange',
    scope: 'PHASE_2_BACKLOG',
    rf: 'MC-ACC-RF-06 (Sec. 6)',
    access: 'Public native mobile app (Phase 2)',
    tag: 'Auth (Phase 2)',
    summary: 'Exchange native mobile Entra ID PKCE authorization code for bearer/refresh tokens',
    implementationStatus: 'PENDING_PHASE_2',
    runtimeSources: [],
    feConsumers: [],
    deferredChanges: ['Not implemented in Pilot Web v1; planned for native mobile Phase 2 (SRS Sec. 6)'],
  },
];

/**
 * Combined 80 entries present in the SRS v3.0 Section 11 table:
 * 77 canonical REST operations + 2 infrastructure probes + 1 Phase 2 pending operation.
 */
export const SRS_V3_SECTION_11_ENTRIES: readonly CanonicalEndpointSpec[] = [
  ...SRS_V3_CANONICAL_REST_OPERATIONS,
  ...SRS_V3_INFRA_PROBES,
  ...SRS_V3_PHASE_2_OPERATIONS,
];

/**
 * Exhaustive inventory of the 63 active runtime routes outside SRS v3.0 Section 11
 * (kept intentionally for frozen FE compatibility, transient exception §3.3, or legacy transition).
 */
export const LEGACY_AND_TRANSIENT_RUNTIME_ROUTES: readonly ExtraRuntimeRouteSpec[] = [
  // Local auth (disabled by default in production; fail-fast guard in env.ts)
  {
    method: 'POST',
    path: '/api/v1/auth/register',
    classification: 'LOCAL_AUTH_TRANSITIONAL',
    canonicalTarget: null,
    feConsumers: [],
    removalGate: 'Disabled by default in production (SRS Sec. 5); remove when dev local-auth harness is retired.',
    notes: 'Returns 403 LOCAL_AUTH_DISABLED when ALLOW_LOCAL_REGISTRATION=false.',
  },
  {
    method: 'POST',
    path: '/api/v1/auth/login',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: null,
    feConsumers: ['LoginForm.tsx:54 -> session.tsx:48 -> api.login() (demo/dev conditional UI)'],
    removalGate: 'Retire demo UI in FE-BE integration phase; disabled in prod (ALLOW_LOCAL_LOGIN=false).',
    notes: 'Protected fail-fast in production by PR-1.3.',
  },
  {
    method: 'POST',
    path: '/api/v1/auth/forgot-password',
    classification: 'LOCAL_AUTH_TRANSITIONAL',
    canonicalTarget: null,
    feConsumers: [],
    removalGate: 'Disabled in prod (ALLOW_LOCAL_LOGIN=false); retire after Entra-only cutover.',
    notes: 'Local recovery endpoint outside SRS Section 11.',
  },
  {
    method: 'POST',
    path: '/api/v1/auth/reset-password',
    classification: 'LOCAL_AUTH_TRANSITIONAL',
    canonicalTarget: null,
    feConsumers: [],
    removalGate: 'Disabled in prod (ALLOW_LOCAL_LOGIN=false); retire after Entra-only cutover.',
    notes: 'Local reset endpoint outside SRS Section 11.',
  },
  {
    method: 'POST',
    path: '/api/v1/auth/verify-email',
    classification: 'LOCAL_AUTH_TRANSITIONAL',
    canonicalTarget: null,
    feConsumers: [],
    removalGate: 'Disabled in prod (ALLOW_LOCAL_REGISTRATION=false); retire after Entra-only cutover.',
    notes: 'Local email verification endpoint outside SRS Section 11.',
  },
  {
    method: 'POST',
    path: '/api/v1/auth/resend-verification',
    classification: 'LOCAL_AUTH_TRANSITIONAL',
    canonicalTarget: null,
    feConsumers: [],
    removalGate: 'Disabled in prod (ALLOW_LOCAL_REGISTRATION=false); retire after Entra-only cutover.',
    notes: 'Local verification resend endpoint outside SRS Section 11.',
  },
  {
    method: 'PATCH',
    path: '/api/v1/users/me/password',
    classification: 'LOCAL_AUTH_TRANSITIONAL',
    canonicalTarget: null,
    feConsumers: [],
    removalGate: 'Disabled in prod (ALLOW_LOCAL_LOGIN=false); retire after Entra-only cutover.',
    notes: 'Local password update outside SRS Section 11.',
  },

  // Frozen FE active consumers & transient §3.3 exception
  {
    method: 'GET',
    path: '/api/v1/auth/me',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'GET /api/v1/users/me',
    feConsumers: ['session.tsx:37 -> api.restoreSession() -> api.getMe()'],
    removalGate: 'Switch api.getMe() to GET /api/v1/users/me in FE-BE integration phase.',
    notes: 'Not present in SRS Section 11; retained for frozen frontend session restoration.',
  },
  {
    method: 'POST',
    path: '/api/v1/auth/microsoft/aceptar',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'POST /api/v1/auth/microsoft/accept',
    feConsumers: ['WelcomeForm.tsx -> api.acceptWelcome()'],
    removalGate: 'Switch WelcomeForm/api.ts to /auth/microsoft/accept with English payload.',
    notes: 'Spanish path preserved for frozen FE while /accept additive alias is already mounted.',
  },
  {
    method: 'PATCH',
    path: '/api/v1/users/me/profile',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'PATCH /api/v1/users/me',
    feConsumers: ['ProfileEditor.tsx -> api.updateProfile()'],
    removalGate: 'Switch api.updateProfile() to PATCH /api/v1/users/me in FE-BE integration phase.',
    notes: 'Preserved alongside additive canonical alias PATCH /api/v1/users/me.',
  },
  {
    method: 'GET',
    path: '/api/v1/users/me/data',
    classification: 'TRANSIENT_EXCEPTION_3_3',
    canonicalTarget: 'GET /api/v1/admin/users/:id/data-export (MC-USR-RF-02 / D-50 / CI-01)',
    feConsumers: ['ProfileView.tsx -> DownloadMyData.tsx -> api.downloadMyData()'],
    removalGate: 'MANDATORY retirement alongside DownloadMyData.tsx removal in FE-BE integration phase.',
    notes:
      'Formal Transient Exception §3.3: strict requireAuth (actor.id), zero third-party PII, strict rate limit, Deprecation: true header, AuditLog DATA_EXPORT_SELF_DEPRECATED.',
  },
  {
    method: 'GET',
    path: '/api/v1/radar/',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'GET /api/v1/events/radar',
    feConsumers: ['RadarFeed.tsx -> radar-service.ts:101 & map-service.ts:134 -> api.getRadar()'],
    removalGate: 'Migrate FE radar client to GET /api/v1/events/radar with full query filters.',
    notes: 'Requires JWT (PR-1.2); kept active for frozen FE.',
  },
  {
    method: 'POST',
    path: '/api/v1/registrations/events/:id',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'POST /api/v1/events/:id/registrations',
    feConsumers: ['registrations.tsx -> api.registerToEvent()'],
    removalGate: 'Switch api.registerToEvent() to POST /api/v1/events/:id/registrations.',
    notes: 'Delegates to unified RegistrationsServiceImpl (PR-2.3).',
  },
  {
    method: 'DELETE',
    path: '/api/v1/registrations/events/:id',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'DELETE /api/v1/events/:id/registrations/me',
    feConsumers: ['registrations.tsx -> api.cancelRegistration()'],
    removalGate: 'Switch api.cancelRegistration() to DELETE /api/v1/events/:id/registrations/me.',
    notes: 'Delegates to unified RegistrationsServiceImpl (PR-2.3).',
  },
  {
    method: 'GET',
    path: '/api/v1/registrations/itinerary',
    classification: 'FROZEN_FE_COMPAT',
    canonicalTarget: 'GET /api/v1/users/me/registrations',
    feConsumers: ['registrations.tsx -> api.getItinerary()'],
    removalGate: 'Switch api.getItinerary() to GET /api/v1/users/me/registrations.',
    notes: 'Retained for frozen FE agenda view.',
  },

  // Legacy prefixes / methods / duplicates pending FE-BE transition
  { method: 'GET', path: '/api/v1/users/admin', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/users', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy admin prefix' },
  { method: 'GET', path: '/api/v1/users/admin/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/users/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy admin prefix' },
  { method: 'PATCH', path: '/api/v1/users/admin/:id/status', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/users/:id/status', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy admin prefix' },
  { method: 'PATCH', path: '/api/v1/users/admin/:id/role', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PUT /api/v1/admin/users/:id/permissions', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy Role model compat (D-53)' },
  { method: 'PATCH', path: '/api/v1/users/admin/:id/organizer', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PUT /api/v1/admin/users/:id/permissions', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy organizer flag compat (D-53)' },
  { method: 'GET', path: '/api/v1/analytics/dashboard', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/analytics/dashboard', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Replaced by additive canonical alias' },
  { method: 'GET', path: '/api/v1/events/organizer/my-events', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/users/me/organized-events', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy organizer prefix' },
  { method: 'PUT', path: '/api/v1/events/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/events/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy HTTP verb PUT' },
  { method: 'PATCH', path: '/api/v1/events/:id/cancel', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/events/:id/cancel', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy HTTP verb PATCH' },
  { method: 'POST', path: '/api/v1/events/validate-poster', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/events/poster-validations', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy Base64/multipart endpoint' },
  { method: 'POST', path: '/api/v1/events/:id/register', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/events/:id/registrations', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-13 legacy registration endpoint' },
  { method: 'PATCH', path: '/api/v1/events/:id/approve', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/moderation/proposals/:id/approve', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-13 duplicated moderation route' },
  { method: 'PATCH', path: '/api/v1/events/:id/reject', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/moderation/proposals/:id/reject', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-13 duplicated moderation route' },
  { method: 'GET', path: '/api/v1/radar/featured', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/events/radar?featuredOnly=true', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-13 legacy radar route' },
  { method: 'GET', path: '/api/v1/radar/map/pins', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/campus/map/pins', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-03 legacy map pins route' },
  { method: 'GET', path: '/api/v1/radar/map/pins/:buildingId', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/campus/map/pins/:buildingId', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-03 legacy building pins route' },
  { method: 'POST', path: '/api/v1/registrations/events/:id/cancel', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'DELETE /api/v1/events/:id/registrations/me', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'CI-13 legacy POST cancel route' },
  { method: 'GET', path: '/api/v1/registrations/favorites', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/users/me/favorites', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy favorites prefix' },
  { method: 'POST', path: '/api/v1/registrations/favorites/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PUT /api/v1/users/me/favorites/:eventId', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy POST favorites endpoint' },
  { method: 'DELETE', path: '/api/v1/registrations/favorites/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'DELETE /api/v1/users/me/favorites/:eventId', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy DELETE favorites endpoint' },
  { method: 'GET', path: '/api/v1/registrations/events/:id/attendees', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/events/:id/attendees', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy attendees prefix' },
  { method: 'GET', path: '/api/v1/registrations/events/:id/attendees/export', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/events/:id/attendees/export', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy attendees CSV prefix' },
  { method: 'GET', path: '/api/v1/navigation/nodes', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/campus/navigation/nodes', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy navigation prefix' },
  { method: 'GET', path: '/api/v1/navigation/route', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/campus/navigation/route', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy navigation prefix' },
  { method: 'GET', path: '/api/v1/qa/events/:id/questions', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/events/:id/questions', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy QA prefix' },
  { method: 'POST', path: '/api/v1/qa/events/:id/questions', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/events/:id/questions', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy QA prefix' },
  { method: 'POST', path: '/api/v1/qa/questions/:questionId/answer', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/questions/:questionId/answer', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy QA prefix' },
  { method: 'PATCH', path: '/api/v1/qa/questions/:questionId/answer', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/questions/:questionId/answer', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy QA prefix' },
  { method: 'PATCH', path: '/api/v1/qa/questions/:questionId/visibility', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/questions/:questionId/visibility', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy QA prefix' },
  { method: 'GET', path: '/api/v1/checkin/credential/:registrationId', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/registrations/:registrationId/qr-credential', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy checkin credential path' },
  { method: 'POST', path: '/api/v1/checkin/scan', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/checkin/scans', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy singular scan path' },
  { method: 'GET', path: '/api/v1/moderation/summary', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/moderation/summary', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'GET', path: '/api/v1/moderation/proposals', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/moderation/proposals', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'GET', path: '/api/v1/moderation/proposals/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/moderation/proposals/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'POST', path: '/api/v1/moderation/proposals/:id/approve', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/moderation/proposals/:id/approve', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'POST', path: '/api/v1/moderation/proposals/:id/reject', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/moderation/proposals/:id/reject', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'GET', path: '/api/v1/moderation/reports', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/moderation/reports', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'GET', path: '/api/v1/moderation/reports/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'GET /api/v1/admin/moderation/reports/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'POST', path: '/api/v1/moderation/reports/:id/resolve', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/moderation/reports/:id/resolve', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy moderation prefix' },
  { method: 'POST', path: '/api/v1/campus/admin/buildings', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/campus/buildings', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy campus admin prefix' },
  { method: 'PUT', path: '/api/v1/campus/admin/buildings/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/campus/buildings/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy PUT building update' },
  { method: 'PATCH', path: '/api/v1/campus/admin/buildings/:id/status', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/campus/buildings/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy split status endpoint' },
  { method: 'POST', path: '/api/v1/campus/admin/places', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/campus/places', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy campus admin prefix' },
  { method: 'PUT', path: '/api/v1/campus/admin/places/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/campus/places/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy PUT place update' },
  { method: 'PATCH', path: '/api/v1/campus/admin/places/:id/status', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/campus/places/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy split status endpoint' },
  { method: 'POST', path: '/api/v1/campus/admin/services', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'POST /api/v1/admin/campus/services', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy campus admin prefix' },
  { method: 'PUT', path: '/api/v1/campus/admin/services/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/campus/services/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy PUT service update' },
  { method: 'DELETE', path: '/api/v1/campus/admin/services/:id', classification: 'LEGACY_ALIAS_OR_PREFIX', canonicalTarget: 'PATCH /api/v1/admin/campus/services/:id', feConsumers: [], removalGate: 'FE-BE transition cutover', notes: 'Legacy DELETE service deactivation' },
];

export type OpenApiOperationObject = Record<string, unknown>;
export type OpenApiDocument = {
  openapi: string;
  info: Record<string, unknown>;
  tags: Array<{ name: string; description: string }>;
  components: {
    securitySchemes: Record<string, unknown>;
    headers: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
  paths: Record<string, Record<string, OpenApiOperationObject>>;
  'x-srs-summary': Record<string, unknown>;
  'x-transient-exceptions': readonly unknown[];
};

export function toOpenApiPath(routePath: string): string {
  return routePath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

export function normalizeRouteKey(method: string, routePath: string): string {
  const normalizedPath =
    routePath
      .replace(/\{[^}]+\}/g, ':param')
      .replace(/:[A-Za-z0-9_]+/g, ':param')
      .replace(/\/$/, '') || '/';
  return `${method.toUpperCase()} ${normalizedPath}`;
}

function isLegacyErrorSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const candidate = schema as { properties?: Record<string, unknown> };
  const props = candidate.properties;
  return Boolean(props && 'mensaje' in props && 'status' in props && 'error' in props && 'timestamp' in props);
}

function sanitizeJsonSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonSchemaValue);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (isLegacyErrorSchema(value)) {
    return { ...ERR_SCHEMA_REF };
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'schema' && isLegacyErrorSchema(entry)) {
      cloned[key] = { ...ERR_SCHEMA_REF };
    } else {
      cloned[key] = sanitizeJsonSchemaValue(entry);
    }
  }
  return cloned;
}

function findSwaggerOperation(
  swaggerDoc: { paths?: Record<string, Record<string, OpenApiOperationObject>> },
  source: { method: HttpMethod; path: string },
): OpenApiOperationObject | undefined {
  const targetKey = normalizeRouteKey(source.method, source.path);
  for (const [rawPath, methods] of Object.entries(swaggerDoc.paths ?? {})) {
    const rawOp = methods?.[source.method.toLowerCase()];
    if (rawOp && normalizeRouteKey(source.method, rawPath) === targetKey) {
      return sanitizeJsonSchemaValue(rawOp) as OpenApiOperationObject;
    }
  }
  return undefined;
}

function extractPathParameterNames(openApiPath: string): string[] {
  return [...openApiPath.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
}

function buildCanonicalParameters(
  openApiPath: string,
  inheritedParams: unknown[],
  extraQueryParams: Array<Record<string, unknown>> = [],
  dropQueryNames: Set<string> = new Set(),
): unknown[] {
  const pathParamNames = extractPathParameterNames(openApiPath);
  const existingParams = Array.isArray(inheritedParams) ? inheritedParams : [];
  const inheritedPathParams = existingParams.filter(
    (param) => (param as { in?: string }).in === 'path',
  ) as Array<Record<string, unknown>>;
  const queryParams = existingParams.filter((param) => {
    const typed = param as { in?: string; name?: string };
    return typed.in === 'query' && typed.name && !dropQueryNames.has(typed.name);
  }) as Array<Record<string, unknown>>;

  const alignedPathParams = pathParamNames.map((name, index) => {
    const matched =
      inheritedPathParams.find((param) => param.name === name) ?? inheritedPathParams[index] ?? {};
    return {
      schema: { type: 'string', format: 'uuid' },
      required: true,
      description: `Canonical UUID path parameter (${name})`,
      ...matched,
      in: 'path',
      name,
    };
  });

  const mergedQueries = [...queryParams];
  for (const extra of extraQueryParams) {
    const name = String(extra.name ?? '');
    const idx = mergedQueries.findIndex((item) => item.name === name);
    if (idx >= 0) mergedQueries[idx] = extra;
    else mergedQueries.push(extra);
  }

  return [...alignedPathParams, ...mergedQueries];
}

function withCommonHeaders(
  responses: Record<string, Record<string, unknown>>,
  includePublicCacheHeaders: boolean,
): Record<string, Record<string, unknown>> {
  const updated: Record<string, Record<string, unknown>> = {};
  for (const [statusCode, response] of Object.entries(responses)) {
    const existingHeaders =
      response.headers && typeof response.headers === 'object'
        ? (response.headers as Record<string, unknown>)
        : {};
    const nextHeaders: Record<string, unknown> = {
      ...existingHeaders,
      'X-Request-Id': { ...X_REQ_ID_REF },
    };
    if (includePublicCacheHeaders && (statusCode === '200' || statusCode === '304')) {
      nextHeaders.ETag = { ...ETAG_REF };
      nextHeaders['Cache-Control'] = { ...CACHE_PUBLIC_REF };
    }
    updated[statusCode] = { ...response, headers: nextHeaders };
  }
  return updated;
}

function applySrsTargetOverlays(
  spec: CanonicalEndpointSpec,
  openApiPath: string,
  baseOp: OpenApiOperationObject,
  swaggerDoc: { paths?: Record<string, Record<string, OpenApiOperationObject>> },
): OpenApiOperationObject {
  const operation: OpenApiOperationObject = {
    ...baseOp,
    tags: [spec.tag],
    summary: spec.summary,
  };
  delete operation.deprecated;

  const responses: Record<string, Record<string, unknown>> = {
    ...((operation.responses as Record<string, Record<string, unknown>>) ?? {}),
  };

  let parameters = buildCanonicalParameters(
    openApiPath,
    (operation.parameters as unknown[]) ?? [],
  );

  // Target SRS Section 6: mobile OIDC PKCE exchange
  if (spec.method === 'POST' && spec.path === '/api/v1/auth/microsoft/mobile/exchange') {
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/MobileExchangeRequest' },
        },
      },
    };
    responses['200'] = {
      description: 'Session tokens or onboarding pending token for native mobile client',
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/MobileExchangeResponse' },
        },
      },
    };
    responses['400'] = { description: 'VALIDATION_ERROR', content: { 'application/json': { schema: ERR_SCHEMA_REF } } };
    responses['403'] = { description: 'ACCESS_DENIED', content: { 'application/json': { schema: ERR_SCHEMA_REF } } };
    responses['429'] = { description: 'TOO_MANY_REQUESTS', content: { 'application/json': { schema: ERR_SCHEMA_REF } } };
  }

  // Target SRS MC-ACC-RF-01: returnTo replaces volver
  if (spec.method === 'GET' && spec.path === '/api/v1/auth/microsoft') {
    parameters = buildCanonicalParameters(
      openApiPath,
      parameters,
      [
        {
          in: 'query',
          name: 'returnTo',
          required: false,
          schema: { type: 'string', maxLength: 256 },
          description: 'Safe internal path starting with `/` (replaces transitional `?volver=`)',
        },
      ],
      new Set(['volver']),
    );
    responses['302'] = { description: 'Redirect to Microsoft Entra ID authorization endpoint' };
  }

  if (spec.method === 'GET' && spec.path === '/api/v1/auth/microsoft/callback') {
    responses['302'] = { description: 'Redirect to target internal path, `/bienvenida`, or `/login?error=<reason>`' };
  }

  // Target SRS MC-ACC-RF-02: { accepted: true, dataConsentVersion, returnTo? }
  if (spec.method === 'POST' && spec.path === '/api/v1/auth/microsoft/accept') {
    operation.security = [{ pendingOnboardingCookie: [] }];
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['accepted', 'dataConsentVersion'],
            additionalProperties: false,
            properties: {
              accepted: { type: 'boolean', enum: [true] },
              dataConsentVersion: { type: 'string', minLength: 1, maxLength: 32 },
              returnTo: { type: 'string', maxLength: 256 },
            },
          },
        },
      },
    };
  }

  if (spec.method === 'POST' && spec.path === '/api/v1/auth/refresh') {
    operation.security = [{ refreshTokenCookie: [] }];
  }

  // Target SRS MC-USR-RF-01B: PATCH /users/me drops useMicrosoftPhoto and uses academicProgramId
  if (spec.method === 'PATCH' && spec.path === '/api/v1/users/me') {
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              academicProgramId: { type: 'string', format: 'uuid', nullable: true },
              semester: { type: 'integer', minimum: 1, maximum: 14, nullable: true },
              emailReminders: { type: 'boolean' },
              interests: { type: 'array', maxItems: 6, items: { type: 'string' } },
            },
          },
        },
      },
    };
  }

  // Binary multipart uploads (not emitted by JSON schema transform in Fastify)
  if (
    (spec.method === 'PUT' && spec.path === '/api/v1/users/me/photo') ||
    (spec.method === 'POST' && spec.path === '/api/v1/events/poster-validations')
  ) {
    const maxMb = spec.path === '/api/v1/users/me/photo' ? '2 MB' : '5 MB';
    operation.requestBody = {
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            required: ['file'],
            properties: {
              file: {
                type: 'string',
                format: 'binary',
                description: `JPEG, PNG, or WebP binary image up to ${maxMb} (EXIF stripped)`,
              },
            },
          },
        },
      },
    };
  }

  // Target SRS MC-REG-RF-04: GET/PUT/DELETE favorites statuses
  if (spec.method === 'PUT' && spec.path === '/api/v1/users/me/favorites/:eventId') {
    responses['200'] = {
      description: 'Event marked as favorite idempotently without consuming capacity',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['eventId', 'favorite'],
            properties: { eventId: { type: 'string', format: 'uuid' }, favorite: { type: 'boolean', enum: [true] } },
          },
        },
      },
    };
  }
  if (spec.method === 'DELETE' && spec.path === '/api/v1/users/me/favorites/:eventId') {
    delete responses['200'];
    responses['204'] = { description: 'Favorite removed idempotently with no content' };
  }

  // Target SRS MC-MOD-RF-02: resolution / note
  if (spec.method === 'POST' && spec.path === '/api/v1/admin/moderation/reports/:id/resolve') {
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['resolution'],
            additionalProperties: false,
            properties: {
              resolution: { type: 'string', enum: ['DISMISS', 'RESOLVE', 'CANCEL_EVENT'] },
              note: { type: 'string', minLength: 10, maxLength: 500 },
            },
          },
        },
      },
    };
  }

  // Target SRS MC-ADM-RF-03: analytics SQL range query
  if (spec.method === 'GET' && spec.path === '/api/v1/admin/analytics/dashboard') {
    parameters = buildCanonicalParameters(
      openApiPath,
      [],
      [
        { in: 'query', name: 'from', required: false, schema: { type: 'string', format: 'date-time' } },
        { in: 'query', name: 'to', required: false, schema: { type: 'string', format: 'date-time' } },
        {
          in: 'query',
          name: 'category',
          required: false,
          schema: { type: 'string', enum: ['ACADEMICO', 'DEPORTIVO', 'CULTURAL', 'ESTUDIANTIL', 'INSTITUCIONAL', 'BIENESTAR'] },
        },
      ],
    );
  }

  // Target SRS MC-ADM-RF-01: admin users query (active/size) & status body (active)
  if (spec.method === 'GET' && spec.path === '/api/v1/admin/users') {
    parameters = buildCanonicalParameters(
      openApiPath,
      parameters,
      [
        { in: 'query', name: 'active', required: false, schema: { type: 'boolean' } },
        { in: 'query', name: 'size', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
      ],
      new Set(['role', 'isActive', 'limit']),
    );
  }

  if (spec.method === 'PATCH' && spec.path === '/api/v1/admin/users/:id/status') {
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['active'],
            additionalProperties: false,
            properties: {
              active: { type: 'boolean' },
              reason: { type: 'string', minLength: 5, maxLength: 300 },
            },
          },
        },
      },
    };
  }

  // Merge legacy PUT + PATCH /status schemas for /admin/campus/{buildings,places,services}/:id
  if (
    spec.method === 'PATCH' &&
    (spec.path === '/api/v1/admin/campus/buildings/:id' ||
      spec.path === '/api/v1/admin/campus/places/:id' ||
      spec.path === '/api/v1/admin/campus/services/:id')
  ) {
    const putOp = findSwaggerOperation(swaggerDoc, spec.runtimeSources[0]);
    const putProps =
      ((putOp?.requestBody as { content?: { 'application/json'?: { schema?: { properties?: Record<string, unknown> } } } })
        ?.content?.['application/json']?.schema?.properties) ?? {};
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ...putProps,
              isActive: { type: 'boolean' },
              ...(spec.path.includes('/buildings/')
                ? { reason: { type: 'string', minLength: 5, maxLength: 300 } }
                : {}),
            },
          },
        },
      },
    };
  }

  // /events/:id/calendar.ics binary text/calendar response
  if (spec.method === 'GET' && spec.path === '/api/v1/events/:id/calendar.ics') {
    responses['200'] = {
      description: 'RFC 5545 iCalendar payload with VTIMEZONE America/Bogota',
      content: { 'text/calendar': { schema: { type: 'string' } } },
    };
  }

  // /events/:id/attendees/export text/csv response
  if (spec.method === 'GET' && spec.path === '/api/v1/events/:id/attendees/export') {
    responses['200'] = {
      description: 'Formula-safe UTF-8 BOM CSV export of confirmed/attended registrants',
      content: { 'text/csv': { schema: { type: 'string' } } },
    };
  }

  // Infrastructure health probes
  if (spec.method === 'GET' && spec.path === '/health') {
    responses['200'] = {
      description: 'Service liveness status',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
    };
  }
  if (spec.method === 'GET' && spec.path === '/health/ready') {
    responses['200'] = {
      description: 'Service readiness status (PostgreSQL and critical config verified)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthReadyResponse' } } },
    };
    responses['503'] = {
      description: 'Service unavailable (PostgreSQL probe or critical configuration failure)',
      content: { 'application/json': { schema: ERR_SCHEMA_REF } },
    };
  }

  const hasPublicEtag =
    spec.method === 'GET' &&
    ((spec.path.startsWith('/api/v1/campus/') && !spec.path.startsWith('/api/v1/campus/map/')) ||
      spec.path === '/api/v1/campus/navigation/nodes') &&
    spec.path !== '/api/v1/campus/navigation/route';

  if (spec.requiresBearer && !operation.security) {
    operation.security = [{ bearerAuth: [] }];
  }
  if ((spec.requiresBearer || spec.path.startsWith('/api/v1/campus/map/pins')) && !responses['401']) {
    responses['401'] = { description: 'UNAUTHENTICATED', content: { 'application/json': { schema: ERR_SCHEMA_REF } } };
  }
  if (spec.method === 'GET' && spec.path === '/api/v1/events/radar' && !responses['400']) {
    responses['400'] = { description: 'VALIDATION_ERROR', content: { 'application/json': { schema: ERR_SCHEMA_REF } } };
  }
  if (parameters.length > 0) {
    operation.parameters = parameters;
  } else {
    delete operation.parameters;
  }

  operation.responses = withCommonHeaders(responses, hasPublicEtag);
  operation['x-srs-rf'] = spec.rf;
  operation['x-srs-scope'] = spec.scope;
  operation['x-implementation-status'] = spec.implementationStatus;
  operation['x-runtime-sources'] = spec.runtimeSources.map((src) => `${src.method} ${src.path}`);
  operation['x-fe-consumers'] = [...spec.feConsumers];
  operation['x-deferred-fe-be-changes'] = [...spec.deferredChanges];

  return operation;
}

export function buildSrsV3TargetOpenApiDocument(currentSwaggerDoc: {
  paths?: Record<string, Record<string, OpenApiOperationObject>>;
  components?: { schemas?: Record<string, unknown> };
}): OpenApiDocument {
  const paths: Record<string, Record<string, OpenApiOperationObject>> = {};

  for (const spec of SRS_V3_SECTION_11_ENTRIES) {
    const openApiPath = toOpenApiPath(spec.path);
    const inherited =
      spec.runtimeSources.length > 0 ? findSwaggerOperation(currentSwaggerDoc, spec.runtimeSources[0]) ?? {} : {};
    const operation = applySrsTargetOverlays(spec, openApiPath, inherited, currentSwaggerDoc);
    if (!paths[openApiPath]) paths[openApiPath] = {};
    paths[openApiPath][spec.method.toLowerCase()] = operation;
  }

  const existingSchemas = sanitizeJsonSchemaValue(currentSwaggerDoc.components?.schemas ?? {}) as Record<
    string,
    unknown
  >;

  return {
    openapi: '3.0.3',
    info: {
      title: 'ECI-MyCampus API (Target Specification — SRS v3.0 Section 11)',
      version: '3.0.0',
      description:
        'Target OpenAPI 3.0.3 specification derived from SRS v3.0 Section 11: 77 canonical Pilot Web `/api/v1/*` REST operations (including `GET /api/v1/admin/audit-logs`, Sec. 11 line 5639 / PDF p. 220, `MC-ADM-RF-04`, `PA-14`), separated from 2 infrastructure health probes (`/health`, `/health/ready`, `INFRA_PROBE`), 1 Phase 2 pending operation (`POST /api/v1/auth/microsoft/mobile/exchange`, `PHASE_2_BACKLOG`, Sec. 6), and 63 additional runtime routes (`LEGACY_AND_TRANSIENT_RUNTIME_ROUTES`). Active runtime preserves compatibility routes for frozen `eci-mycampus-web` and transient exception §3.3 (`GET /api/v1/users/me/data`); overall regulatory status remains CUMPLIMIENTO PARCIAL POR EXCEPCIÓN TRANSITORIA CONTROLADA until FE-BE integration cutover.',
    },
    tags: [
      { name: 'Auth', description: 'Microsoft Entra ID OIDC + PKCE session management (MC-ACC-RF-01..03B)' },
      { name: 'Auth (Phase 2)', description: 'Out-of-pilot native mobile OIDC exchange backlog (SRS Sec. 6)' },
      { name: 'Users', description: 'Personal profile, photo upload, organized events, registrations, favorites' },
      { name: 'Events', description: 'Event lifecycle, radar, poster validations, .ics, OpenGraph, reports, attendees' },
      { name: 'Q&A', description: 'Moderated event Q&A, organizer answers, and soft-hide moderation' },
      { name: 'Check-in', description: 'HMAC-signed QR credentials and online door scan attendance' },
      { name: 'Notifications', description: 'In-app notification inbox and read markers' },
      { name: 'Campus', description: 'Public campus map pins, accessible navigation, and academic/physical catalogs' },
      { name: 'Admin · Moderation', description: 'APROBADOR moderation workbench, reports resolution, and featured events' },
      { name: 'Admin · Analytics', description: 'Zero-PII institutional analytics dashboard' },
      { name: 'Admin · Users', description: 'ADMINISTRADOR user lifecycle and persisted capability labels (D-53)' },
      { name: 'Admin · ARCO', description: 'Ley 1581 administrative data export and anonymization (D-50, CI-01)' },
      { name: 'Admin · Campus', description: 'ADMINISTRADOR campus buildings, places, sports, and services CRUD' },
      { name: 'Admin · Audit', description: 'Immutable security and domain audit logs' },
      { name: 'Infrastructure', description: 'Azure Container Apps liveness and readiness probes' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        pendingOnboardingCookie: { type: 'apiKey', in: 'cookie', name: 'pending_onboarding' },
        refreshTokenCookie: { type: 'apiKey', in: 'cookie', name: 'refreshToken' },
      },
      headers: {
        XRequestId: {
          description: 'End-to-end correlation request identifier propagated on every HTTP response',
          schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$' },
        },
        ETag: {
          description: 'Strong SHA-256 entity tag emitted on public cacheable campus/navigation GET endpoints',
          schema: { type: 'string' },
        },
        CacheControlPublic: {
          description: 'Public cache directive (`public, max-age=300`)',
          schema: { type: 'string', example: 'public, max-age=300' },
        },
      },
      schemas: {
        ...existingSchemas,
        TargetSrsErrorResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['status', 'error', 'code', 'message', 'path', 'timestamp'],
          description:
            'Target SRS v3.0 global error contract (deferred to FE-BE integration; runtime preserves `{ mensaje, detalles }` for frozen frontend)',
          properties: {
            status: { type: 'integer', minimum: 400, maximum: 599 },
            error: { type: 'string' },
            code: { type: 'string', enum: [...SRS_ERROR_CODES] },
            message: { type: 'string' },
            path: { type: 'string' },
            timestamp: { type: 'string', format: 'date-time' },
            details: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['field', 'message'],
                properties: {
                  field: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
          },
        },
        MobileExchangeRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'codeVerifier', 'redirectUri'],
          properties: {
            code: { type: 'string', minLength: 1 },
            codeVerifier: { type: 'string', minLength: 43, maxLength: 128 },
            redirectUri: { type: 'string', format: 'uri' },
          },
        },
        MobileExchangeResponse: {
          oneOf: [
            {
              type: 'object',
              required: ['accessToken', 'refreshToken'],
              additionalProperties: false,
              properties: {
                accessToken: { type: 'string' },
                refreshToken: { type: 'string' },
              },
            },
            {
              type: 'object',
              required: ['pendingToken'],
              additionalProperties: false,
              properties: {
                pendingToken: { type: 'string' },
              },
            },
          ],
        },
        HealthResponse: {
          type: 'object',
          required: ['status', 'service', 'timestamp', 'uptime', 'memory'],
          properties: {
            status: { type: 'string', enum: ['ok'] },
            service: { type: 'string' },
            timestamp: { type: 'string', format: 'date-time' },
            uptime: { type: 'number' },
            memory: {
              type: 'object',
              required: ['rssMb', 'heapUsedMb'],
              properties: {
                rssMb: { type: 'integer' },
                heapUsedMb: { type: 'integer' },
              },
            },
          },
        },
        HealthReadyResponse: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['ready'] },
          },
        },
      },
    },
    paths,
    'x-srs-summary': {
      counts: SRS_V3_ROUTE_COUNTS,
      dec003Reconciliation:
        'SRS v3.0 Section 11 table (lines 5558-5641; PDF pp. 217-220) contains 80 rows cleanly separated into: 77 canonical Pilot Web `/api/v1/*` REST operations + 2 non-domain infrastructure probes (`/health`, `/health/ready`) + 1 Phase 2 native mobile operation (`POST /api/v1/auth/microsoft/mobile/exchange`).',
      normativeReference:
        'docs/requirements/revision/14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.md (lines 5558-5641; PDF pp. 217-220), mirrored in docs/api/SRS_V3_SECTION_11_REFERENCE.md.',
      classificationBreakdown: {
        canonicalRestOperations: {
          total: SRS_V3_CANONICAL_REST_OPERATIONS.length,
          implementedOnCanonicalRoute: SRS_V3_CANONICAL_REST_OPERATIONS.filter(
            (e) => e.implementationStatus === 'IMPLEMENTED',
          ).length,
          implementedOnCanonicalRouteWithCompatGaps: SRS_V3_CANONICAL_REST_OPERATIONS.filter(
            (e) => e.implementationStatus === 'IMPLEMENTED_WITH_COMPAT_GAPS',
          ).length,
          implementedUnderLegacyRoute: SRS_V3_CANONICAL_REST_OPERATIONS.filter(
            (e) => e.implementationStatus === 'IMPLEMENTED_UNDER_LEGACY_PATH',
          ).length,
        },
        infraProbes: {
          total: SRS_V3_INFRA_PROBES.length,
          implemented: SRS_V3_INFRA_PROBES.filter((e) => e.implementationStatus === 'IMPLEMENTED').length,
          routes: SRS_V3_INFRA_PROBES.map((e) => `${e.method} ${e.path}`),
        },
        phase2PendingOperations: {
          total: SRS_V3_PHASE_2_OPERATIONS.length,
          pendingPhase2: SRS_V3_PHASE_2_OPERATIONS.filter((e) => e.implementationStatus === 'PENDING_PHASE_2').length,
          routes: SRS_V3_PHASE_2_OPERATIONS.map((e) => `${e.method} ${e.path}`),
        },
        additionalBackendRuntimeRoutes: {
          total: LEGACY_AND_TRANSIENT_RUNTIME_ROUTES.length,
        },
      },
    },
    'x-transient-exceptions': [TRANSIENT_EXCEPTION_SECTION_3_3],
  };
}

export interface RouteInventoryAuditResult {
  canonicalRestCount: number;
  canonicalRestMountedCount: number;
  canonicalRestLegacyBackedCount: number;
  infraProbesCount: number;
  infraProbesMountedCount: number;
  phase2PendingCount: number;
  additionalBackendRoutesCount: number;
  totalAccountedRuntimeRoutes: number;
  unaccountedRuntimeRoutes: string[];
  missingExpectedRuntimeRoutes: string[];
}

/**
 * Reconciles live Fastify routes against SRS v3.0 canonical REST operations,
 * infrastructure probes, Phase 2 backlog, and additional/legacy runtime routes.
 */
export function auditBackendRoutesAgainstSrsV3(
  runtimeRoutes: ReadonlyArray<{ method: string; path: string }>,
): RouteInventoryAuditResult {
  const canonicalRestKeys = new Set<string>();
  const infraProbeKeys = new Set<string>();
  const extraRuntimeKeys = new Set<string>();

  for (const canonical of SRS_V3_CANONICAL_REST_OPERATIONS) {
    for (const src of canonical.runtimeSources) {
      canonicalRestKeys.add(normalizeRouteKey(src.method, src.path));
    }
  }
  for (const probe of SRS_V3_INFRA_PROBES) {
    for (const src of probe.runtimeSources) {
      infraProbeKeys.add(normalizeRouteKey(src.method, src.path));
    }
  }
  for (const extra of LEGACY_AND_TRANSIENT_RUNTIME_ROUTES) {
    extraRuntimeKeys.add(normalizeRouteKey(extra.method, extra.path));
  }

  const accountedKeys = new Set([...canonicalRestKeys, ...infraProbeKeys, ...extraRuntimeKeys]);
  const liveMap = new Map<string, string>();
  for (const route of runtimeRoutes) {
    liveMap.set(normalizeRouteKey(route.method, route.path), `${route.method.toUpperCase()} ${route.path}`);
  }

  const unaccountedRuntimeRoutes: string[] = [];
  for (const [key, display] of liveMap.entries()) {
    if (!accountedKeys.has(key)) {
      unaccountedRuntimeRoutes.push(display);
    }
  }

  const missingExpectedRuntimeRoutes: string[] = [];
  for (const expectedKey of accountedKeys) {
    if (!liveMap.has(expectedKey)) {
      missingExpectedRuntimeRoutes.push(expectedKey);
    }
  }

  return {
    canonicalRestCount: SRS_V3_CANONICAL_REST_OPERATIONS.length,
    canonicalRestMountedCount: SRS_V3_CANONICAL_REST_OPERATIONS.filter(
      (item) => item.implementationStatus === 'IMPLEMENTED' || item.implementationStatus === 'IMPLEMENTED_WITH_COMPAT_GAPS',
    ).length,
    canonicalRestLegacyBackedCount: SRS_V3_CANONICAL_REST_OPERATIONS.filter(
      (item) => item.implementationStatus === 'IMPLEMENTED_UNDER_LEGACY_PATH',
    ).length,
    infraProbesCount: SRS_V3_INFRA_PROBES.length,
    infraProbesMountedCount: SRS_V3_INFRA_PROBES.filter(
      (item) => item.implementationStatus === 'IMPLEMENTED',
    ).length,
    phase2PendingCount: SRS_V3_PHASE_2_OPERATIONS.length,
    additionalBackendRoutesCount: LEGACY_AND_TRANSIENT_RUNTIME_ROUTES.length,
    totalAccountedRuntimeRoutes: accountedKeys.size,
    unaccountedRuntimeRoutes: unaccountedRuntimeRoutes.sort(),
    missingExpectedRuntimeRoutes: missingExpectedRuntimeRoutes.sort(),
  };
}
