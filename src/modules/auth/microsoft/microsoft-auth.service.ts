import { createHash, randomBytes } from 'node:crypto';
import { ConflictException } from '../../../shared/errors/app.exception';
import type { AppLogger } from '../../../shared/utils/logger';
import type { UserRole } from '../models/domain/enums';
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

/** Dominios de correo de la Escuela: estudiantes y personal (docentes y administrativos). */
export const STUDENT_DOMAIN = '@mail.escuelaing.edu.co';
export const STAFF_DOMAIN = '@escuelaing.edu.co';

export interface MicrosoftAuthOptions {
  allowedTenants: string[];
  /** Las tres listas de la Escuela. Se recalculan en cada ingreso: quitar un correo quita el permiso. */
  approverEmails?: string[];
  publisherEmails?: string[];
  adminEmails?: string[];
  /** Versión vigente del texto de tratamiento de datos que la persona debe aceptar. */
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
  /** Código de error que devuelve Microsoft cuando la persona cancela o la cuenta no puede continuar. */
  error?: string;
  /** El flujo que se guardó al empezar; `null` si la cookie falta, venció o fue alterada. */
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
    super('La sesión de bienvenida caducó.');
    this.name = 'PendingSessionExpiredError';
  }
}

/**
 * Inicio de sesión con Microsoft Entra ID (flujo de código con PKCE). Solo entra la gente de la Escuela: el tenant
 * debe estar permitido y el correo debe ser de uno de los dos dominios. La primera vez no se crea ningún perfil
 * hasta que la persona acepta el tratamiento de sus datos.
 */
export class MicrosoftAuthService {
  constructor(
    private readonly oidc: IMicrosoftOidcClient,
    private readonly users: IUserRepository,
    private readonly refreshTokens: IRefreshTokenRepository,
    private readonly logger: AppLogger,
    private readonly options: MicrosoftAuthOptions,
  ) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Prepara el viaje a Microsoft: state, nonce y PKCE nuevos en cada intento. */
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
    // Microsoft avisa si la persona canceló; cualquier otro motivo es un problema del lado de Microsoft.
    if (error) return { kind: 'error', error: error === 'access_denied' ? 'cancelado' : 'servicio' };

    // Sin el flujo que se guardó al empezar, o con un state distinto, el intento no es de esta persona (o caducó).
    if (!flow || !state || !code || !safeEqual(state, flow.state)) return { kind: 'error', error: 'expirado' };

    let identity: MicrosoftIdentity;
    try {
      identity = await this.oidc.exchangeAndVerify({ code, codeVerifier: flow.codeVerifier, nonce: flow.nonce });
    } catch (cause) {
      const service = cause instanceof MicrosoftOidcError && cause.reason === 'service';
      this.logger.warn({ reason: service ? 'service' : 'invalid' }, 'Inicio de sesión con Microsoft no completado');
      return { kind: 'error', error: service ? 'servicio' : 'expirado' };
    }

    if (!this.options.allowedTenants.includes(identity.tenantId) || !this.hasSchoolEmail(identity.email)) {
      this.logger.warn({ tenantId: identity.tenantId }, 'Cuenta de Microsoft fuera de la Escuela rechazada');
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

    const user = await this.signIn(existing, identity, ipAddress);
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

  /** Segundo paso del primer ingreso: con la aceptación expresa se crea el perfil y se abre la sesión. */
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
      fullName: pending.fullName,
    };

    // Un doble envío no duplica el perfil: si ya se creó, se entra con el que existe.
    const already = await this.users.findByMicrosoftOid(identity.oid);
    if (already) {
      const user = await this.signIn(already, identity, ipAddress);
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
    const permissions = this.permissionsFor(identity.email);
    const created = await this.users.create(
      new User({
        email: identity.email,
        passwordHash: null,
        microsoftOid: identity.oid,
        microsoftTenantId: identity.tenantId,
        lastLoginAt: now,
        role: permissions.role,
        isActive: true,
        // La Escuela ya verificó el correo al darle la cuenta de Microsoft.
        isEmailVerified: true,
        profile: new UserProfile({
          fullName: identity.fullName,
          facultyId: null,
          academicProgram: null,
          semester: null,
          interests: [],
          avatarUrl: null,
          isAuthorizedOrganizer: permissions.isAuthorizedOrganizer,
          habeasDataAcceptedAt: now,
          dataConsentVersion: this.options.dataConsentVersion,
          dataConsentAt: now,
        }),
      }),
    );

    await this.audit(created.id!, 'MICROSOFT_USER_CREATED', created.email, ipAddress, {
      dataConsentVersion: this.options.dataConsentVersion,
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

  /**
   * Rol y permiso de publicar según el dominio y las listas de la Escuela. Se recalcula en cada ingreso.
   * Administrador > aprobador > resto; los publicadores publican directo sin ser aprobadores.
   */
  permissionsFor(email: string): { role: UserRole; isAuthorizedOrganizer: boolean } {
    const mail = email.toLowerCase();
    const isAdmin = this.options.adminEmails?.includes(mail) ?? false;
    const isApprover = this.options.approverEmails?.includes(mail) ?? false;
    const isPublisher = this.options.publisherEmails?.includes(mail) ?? false;
    const base: UserRole = mail.endsWith(STUDENT_DOMAIN) ? 'ESTUDIANTE' : 'DOCENTE';
    return {
      role: isAdmin ? 'ADMIN' : isApprover ? 'MODERADOR' : base,
      isAuthorizedOrganizer: isAdmin || isApprover || isPublisher,
    };
  }

  private hasSchoolEmail(email: string): boolean {
    const mail = email.toLowerCase();
    return mail.endsWith(STUDENT_DOMAIN) || mail.endsWith(STAFF_DOMAIN);
  }

  /** Busca por el identificador de Microsoft; si no está, por correo (cuenta creada antes con contraseña). */
  private async findExisting(identity: MicrosoftIdentity): Promise<User | null | 'conflict'> {
    const byOid = await this.users.findByMicrosoftOid(identity.oid);
    if (byOid) return byOid;

    const byEmail = await this.users.findByEmail(identity.email);
    if (!byEmail) return null;
    // Ese correo ya pertenece a otra cuenta de Microsoft: no se le cede a quien llega ahora.
    if (byEmail.microsoftOid && byEmail.microsoftOid !== identity.oid) {
      this.logger.warn({ tenantId: identity.tenantId }, 'Correo ya vinculado a otra cuenta de Microsoft');
      return 'conflict';
    }
    return byEmail;
  }

  /** Vincula la cuenta si hace falta y refresca rol, permiso de publicar y último ingreso. */
  private async signIn(existing: User, identity: MicrosoftIdentity, ipAddress: string): Promise<User> {
    const permissions = this.permissionsFor(identity.email);
    const profile = existing.profile;
    const updated = await this.users.update(
      new User({
        ...existing,
        microsoftOid: identity.oid,
        microsoftTenantId: identity.tenantId,
        lastLoginAt: this.now(),
        role: permissions.role,
        isEmailVerified: true,
        profile: profile
          ? new UserProfile({ ...profile, isAuthorizedOrganizer: permissions.isAuthorizedOrganizer })
          : null,
      }),
    );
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
    actorId: string,
    action: string,
    email: string,
    ipAddress: string,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    const entry: AuditLogEntry = { actorId, action, targetEntity: 'User', targetId: actorId, payload: { email, ...payload }, ipAddress };
    try {
      await this.users.logAudit(entry);
    } catch (err) {
      this.logger.error({ err, action }, 'Fallo al registrar entrada de auditoría');
    }
  }
}
