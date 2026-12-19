import { createHash, randomBytes } from 'node:crypto';
import { ConflictException } from '../../../shared/errors/app.exception';
import {
  deriveAffiliationFromVerifiedEmail,
  isInstitutionalEmail,
  type UserAffiliation,
} from '../../../shared/security/identity';
import type { AppLogger } from '../../../shared/utils/logger';
import { createInitialSessionWindow } from '../models/domain/session-policy';
import type { AuditLogEntry } from '../models/domain/types';
import { User, UserProfile } from '../models/domain/user';
import type { IRefreshTokenRepository } from '../repositories/refresh-token.repository';
import type { IUserRepository } from '../repositories/user.repository';
import type { FlowState, PendingState } from './flow-cookie';
import {
  MicrosoftOidcError,
  type IMicrosoftOidcClient,
  type MicrosoftAccessError,
  type MicrosoftIdentity,
} from './microsoft.types';
import { codeChallengeFor, randomToken, safeEqual } from './pkce';
import { safeReturnPath } from './return-path';

export interface MicrosoftAuthOptions {
  allowedTenants: string[];
  /**
   * Lowercase emails eligible for initial admin bootstrap ONLY while zero active
   * ADMINISTRADOR accounts exist in PostgreSQL (`MC-ADM-RF-02`, `D-29`).
   */
  bootstrapAdminEmails?: string[];
  /** Active version of the data-treatment consent text that users must accept. */
  dataConsentVersion: string;
  now?: () => Date;
  refreshWindowMs?: number;
}

export interface BeginResult {
  authorizationUrl: string;
  flow: Omit<FlowState, 'kind' | 'exp'>;
}

export interface CallbackParams {
  code?: string;
  state?: string;
  /** Error code returned by Microsoft when the user cancels or cannot continue. */
  error?: string;
  /** Flow state stored at start; `null` if cookie is missing, expired, or tampered. */
  flow: FlowState | null;
  ipAddress: string;
}

export type CallbackOutcome =
  | {
      kind: 'login';
      user: User;
      refreshToken: string;
      expiresAt: Date;
      absoluteExpiresAt: Date;
      issuedAt: Date;
      volver: string;
    }
  | { kind: 'welcome'; pending: Omit<PendingState, 'kind' | 'exp'>; volver: string }
  | { kind: 'error'; error: MicrosoftAccessError };

export interface AcceptParams {
  pending: PendingState | null;
  aceptacion: boolean;
  version: string;
  ipAddress: string;
}

export interface AcceptResult {
  user: User;
  refreshToken: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  issuedAt: Date;
  volver: string;
}

export class PendingSessionExpiredError extends Error {
  constructor() {
    super('Welcome onboarding session expired.');
    this.name = 'PendingSessionExpiredError';
  }
}

/**
 * Microsoft Entra ID authentication (authorization code + PKCE). Restricts access to
 * allowed institutional tenants and verified institutional emails. Admin and publisher
 * capabilities live in `user_capabilities`, with one-time initial bootstrap via `BOOTSTRAP_ADMIN_EMAILS`.
 */
export class MicrosoftAuthService {
  private readonly normalizedBootstrapEmails: string[];

  constructor(
    private readonly oidc: IMicrosoftOidcClient,
    private readonly users: IUserRepository,
    private readonly refreshTokens: IRefreshTokenRepository,
    private readonly logger: AppLogger,
    private readonly options: MicrosoftAuthOptions,
  ) {
    this.normalizedBootstrapEmails = [
      ...new Set((options.bootstrapAdminEmails ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean)),
    ];
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Generates fresh state, nonce, and PKCE verifier for a Microsoft redirect attempt. */
  begin(volver: string | undefined): BeginResult {
    const state = randomToken();
    const nonce = randomToken();
    const codeVerifier = randomToken(48);
    return {
      authorizationUrl: this.oidc.buildAuthorizationUrl({ state, nonce, codeChallenge: codeChallengeFor(codeVerifier) }),
      flow: { state, nonce, codeVerifier, volver: safeReturnPath(volver) },
    };
  }

  async complete({ code, state, error, flow, ipAddress }: CallbackParams): Promise<CallbackOutcome> {
    if (error) return { kind: 'error', error: error === 'access_denied' ? 'cancelado' : 'servicio' };
    if (!flow || !state || !code || !safeEqual(state, flow.state)) return { kind: 'error', error: 'expirado' };

    let identity: MicrosoftIdentity;
    try {
      identity = await this.oidc.exchangeAndVerify({ code, codeVerifier: flow.codeVerifier, nonce: flow.nonce });
    } catch (cause) {
      const service = cause instanceof MicrosoftOidcError && cause.reason === 'service';
      this.logger.warn({ reason: service ? 'service' : 'invalid' }, 'Microsoft sign-in flow did not complete');
      return { kind: 'error', error: service ? 'servicio' : 'expirado' };
    }

    const affiliation = this.resolveVerifiedAffiliation(identity);
    if (!this.options.allowedTenants.includes(identity.tenantId) || !affiliation) {
      await this.audit(null, 'MICROSOFT_LOGIN_BLOCKED', identity.email, ipAddress, {
        reason: 'tenant_or_domain_rejected',
        tenantId: identity.tenantId,
        emailVerified: identity.emailVerified,
      });
      this.logger.warn(
        { tenantId: identity.tenantId, emailVerified: identity.emailVerified },
        'Rejected Microsoft account outside allowed tenant or without verified institutional email',
      );
      return { kind: 'error', error: 'dominio' };
    }

    const existing = await this.findExisting(identity);
    if (existing === 'conflict') return { kind: 'error', error: 'desactivada' };

    if (!existing) {
      return {
        kind: 'welcome',
        volver: flow.volver,
        pending: {
          oid: identity.oid,
          tenantId: identity.tenantId,
          email: identity.email,
          fullName: identity.fullName,
          volver: flow.volver,
        },
      };
    }

    if (!existing.isActive) {
      await this.audit(existing.id!, 'MICROSOFT_LOGIN_BLOCKED', existing.email, ipAddress);
      return { kind: 'error', error: 'desactivada' };
    }

    const user = await this.signIn(existing, identity, affiliation, ipAddress);
    const issued = await this.issueRefreshToken(user.id!);
    return {
      kind: 'login',
      user,
      refreshToken: issued.refreshToken,
      expiresAt: issued.expiresAt,
      absoluteExpiresAt: issued.absoluteExpiresAt,
      issuedAt: issued.issuedAt,
      volver: flow.volver,
    };
  }

  /** Second step of first-time onboarding: creates profile upon explicit consent and starts session. */
  async accept({ pending, aceptacion, version, ipAddress }: AcceptParams): Promise<AcceptResult> {
    if (!pending) throw new PendingSessionExpiredError();
    if (!aceptacion) throw new ConflictException('Debes aceptar el tratamiento de tus datos para continuar.');
    if (version !== this.options.dataConsentVersion) {
      throw new ConflictException('El texto de tratamiento de datos cambió. Vuelve a cargar la pantalla y léelo de nuevo.');
    }

    const identity: MicrosoftIdentity = {
      oid: pending.oid,
      tenantId: pending.tenantId,
      email: pending.email,
      emailVerified: true,
      fullName: pending.fullName,
    };
    const affiliation = this.resolveVerifiedAffiliation(identity);
    if (!affiliation) {
      throw new PendingSessionExpiredError();
    }

    // Double submission avoids duplicate profile creation; links/logs in idempotently.
    const already = await this.users.findByMicrosoftOid(identity.oid);
    if (already) {
      const user = await this.signIn(already, identity, affiliation, ipAddress);
      const issued = await this.issueRefreshToken(user.id!);
      return {
        user,
        refreshToken: issued.refreshToken,
        expiresAt: issued.expiresAt,
        absoluteExpiresAt: issued.absoluteExpiresAt,
        issuedAt: issued.issuedAt,
        volver: pending.volver,
      };
    }

    const now = this.now();
    let created: User;
    try {
      created = await this.users.create(
        new User({
          email: identity.email,
          passwordHash: null,
          microsoftOid: identity.oid,
          microsoftTenantId: identity.tenantId,
          lastLoginAt: now,
          affiliation,
          capabilities: [],
          isActive: true,
          isEmailVerified: true,
          profile: new UserProfile({
            fullName: identity.fullName,
            facultyId: null,
            academicProgram: null,
            semester: null,
            interests: [],
            avatarUrl: null,
            isAuthorizedOrganizer: false,
            habeasDataAcceptedAt: now,
            dataConsentVersion: this.options.dataConsentVersion,
            dataConsentAt: now,
          }),
        }),
        { bootstrapAdminEmails: this.normalizedBootstrapEmails },
      );
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'P2002') {
        const concurrent = await this.users.findByMicrosoftOid(identity.oid);
        if (concurrent) {
          const user = await this.signIn(concurrent, identity, affiliation, ipAddress);
          const issued = await this.issueRefreshToken(user.id!);
          return {
            user,
            refreshToken: issued.refreshToken,
            expiresAt: issued.expiresAt,
            absoluteExpiresAt: issued.absoluteExpiresAt,
            issuedAt: issued.issuedAt,
            volver: pending.volver,
          };
        }
      }
      throw err;
    }

    await this.audit(created.id!, 'MICROSOFT_USER_CREATED', created.email, ipAddress, {
      dataConsentVersion: this.options.dataConsentVersion,
      affiliation: created.affiliation,
      permissions: created.capabilities,
    });
    await this.audit(created.id!, 'MICROSOFT_LOGIN', created.email, ipAddress);
    const issued = await this.issueRefreshToken(created.id!);
    return {
      user: created,
      refreshToken: issued.refreshToken,
      expiresAt: issued.expiresAt,
      absoluteExpiresAt: issued.absoluteExpiresAt,
      issuedAt: issued.issuedAt,
      volver: pending.volver,
    };
  }

  private resolveVerifiedAffiliation(identity: MicrosoftIdentity): UserAffiliation | null {
    if (!identity.emailVerified || !isInstitutionalEmail(identity.email)) return null;
    return deriveAffiliationFromVerifiedEmail(identity.email, identity.emailVerified);
  }

  /** Looks up by Microsoft OID first; falls back to email for legacy password-created accounts. */
  private async findExisting(identity: MicrosoftIdentity): Promise<User | null | 'conflict'> {
    const byOid = await this.users.findByMicrosoftOid(identity.oid);
    if (byOid) return byOid;

    const byEmail = await this.users.findByEmail(identity.email);
    if (!byEmail) return null;
    if (byEmail.microsoftOid && byEmail.microsoftOid !== identity.oid) {
      this.logger.warn({ tenantId: identity.tenantId }, 'Email already linked to a different Microsoft account');
      return 'conflict';
    }
    return byEmail;
  }

  /** Links account if needed, syncs domain affiliation, and preserves persisted DB capabilities. */
  private async signIn(
    existing: User,
    identity: MicrosoftIdentity,
    affiliation: UserAffiliation,
    ipAddress: string,
  ): Promise<User> {
    const updated = await this.users.syncMicrosoftSignIn({
      userId: existing.id!,
      microsoftOid: identity.oid,
      microsoftTenantId: identity.tenantId,
      lastLoginAt: this.now(),
      affiliation,
      bootstrapAdminEmails: this.normalizedBootstrapEmails,
    });
    await this.audit(updated.id!, 'MICROSOFT_LOGIN', updated.email, ipAddress);
    return updated;
  }

  private async issueRefreshToken(
    userId: string,
  ): Promise<{ refreshToken: string; expiresAt: Date; absoluteExpiresAt: Date; issuedAt: Date }> {
    const raw = randomBytes(32).toString('hex');
    const now = this.now();
    const sessionWindow = createInitialSessionWindow(now, this.options.refreshWindowMs);
    await this.refreshTokens.create({
      userId,
      tokenHash: createHash('sha256').update(raw).digest('hex'),
      expiresAt: sessionWindow.expiresAt,
      sessionStartedAt: sessionWindow.sessionStartedAt,
      absoluteExpiresAt: sessionWindow.absoluteExpiresAt,
    });
    return {
      refreshToken: raw,
      expiresAt: sessionWindow.expiresAt,
      absoluteExpiresAt: sessionWindow.absoluteExpiresAt,
      issuedAt: now,
    };
  }

  private async audit(
    actorId: string | null,
    action: string,
    email: string,
    ipAddress: string,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    const entry: AuditLogEntry = {
      actorId,
      action,
      targetEntity: 'User',
      targetId: actorId ?? 'unauthenticated',
      payload: { email, ...payload },
      ipAddress,
    };
    try {
      await this.users.logAudit(entry);
    } catch (err) {
      this.logger.error({ err, action }, 'Failed to record audit log entry');
    }
  }
}
