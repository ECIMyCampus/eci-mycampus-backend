import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../shared/errors/app.exception';
import type { Actor } from '../../../shared/security/identity';
import type {
  QrCredentialResponseDTO,
  ScanCheckinResponseDTO,
} from '../models/dto/checkin.dto';

const CHECKIN_PRE_START_MS = 60 * 60 * 1000;
const CHECKIN_POST_END_MS = 4 * 60 * 60 * 1000;

export type CheckinActor = Pick<Actor, 'id' | 'permissions'>;

export interface ICheckinService {
  generateCredential(registrationId: string, requesterUserId: string): Promise<QrCredentialResponseDTO>;
  scanAndCheckin(token: string, actor: CheckinActor, ipAddress?: string): Promise<ScanCheckinResponseDTO>;
}

export class CheckinServiceImpl implements ICheckinService {
  private readonly hmacSecret: string;

  constructor(
    private readonly prisma: PrismaClient,
    hmacSecret: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!hmacSecret || hmacSecret.length < 16) {
      throw new Error('CheckinServiceImpl requiere un secreto HMAC de al menos 16 caracteres.');
    }
    this.hmacSecret = hmacSecret;
  }

  async generateCredential(registrationId: string, requesterUserId: string): Promise<QrCredentialResponseDTO> {
    const reg = await this.prisma.eventRegistration.findUnique({
      where: { id: registrationId },
      include: { event: true },
    });

    // Anti-IDOR (MC-CHK-RF-01): return 404 for both missing and third-party registrations.
    if (!reg || reg.userId !== requesterUserId) {
      throw new ResourceNotFoundException(`Inscripción con ID '${registrationId}' no encontrada.`);
    }

    if (reg.status === 'CANCELADA') {
      throw new ConflictException('La inscripción fue cancelada y no admite credencial de acceso.');
    }

    if (reg.status !== 'CONFIRMADA' && reg.status !== 'ASISTIO') {
      throw new ConflictException('Solo inscripciones confirmadas admiten credencial de acceso.');
    }

    if (reg.event.status !== 'PUBLICADO') {
      throw new ConflictException('El evento no está disponible para emitir credencial de acceso.');
    }

    // Dynamic expiration: valid until 4 hours after current event endTime.
    const expiresAt = new Date(reg.event.endTime.getTime() + CHECKIN_POST_END_MS);
    const payload = `${reg.id}:${reg.eventId}:${reg.userId}:${expiresAt.getTime()}`;
    const signature = createHmac('sha256', this.hmacSecret).update(payload).digest('hex');
    const token = `${payload}:${signature}`;

    return {
      registrationId: reg.id,
      eventId: reg.eventId,
      token,
      qrPayload: `ECI-QR:${token}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async scanAndCheckin(
    rawToken: string,
    actor: CheckinActor,
    ipAddress = 'internal',
  ): Promise<ScanCheckinResponseDTO> {
    const auditIp = ipAddress.trim() || 'internal';
    const token = rawToken.startsWith('ECI-QR:') ? rawToken.slice('ECI-QR:'.length) : rawToken;
    const parts = token.split(':');

    if (parts.length !== 5) {
      throw new BadRequestException('Token de credencial QR corrupto o con formato inválido.');
    }

    const [registrationId, eventId, userId, expiresAtStr, signature] = parts;
    const expiresAtMs = Number(expiresAtStr);
    if (!Number.isInteger(expiresAtMs)) {
      throw new BadRequestException('Token de credencial QR con marca de expiración inválida.');
    }

    const expectedPayload = `${registrationId}:${eventId}:${userId}:${expiresAtStr}`;
    const expectedSig = createHmac('sha256', this.hmacSecret).update(expectedPayload).digest('hex');

    // Constant-time cryptographic verification (MC-CHK-RF-01 / MC-CHK-RF-02).
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new BadRequestException('Firma criptográfica de credencial QR inválida o adulterada.');
    }

    const reg = await this.prisma.eventRegistration.findUnique({
      where: { id: registrationId },
      include: { event: true },
    });

    if (!reg) {
      throw new ResourceNotFoundException('Inscripción no encontrada en la base de datos.');
    }

    if (reg.eventId !== eventId || reg.userId !== userId) {
      throw new BadRequestException('La credencial QR no corresponde al evento o asistente registrado.');
    }

    // Authorize only event organizer or explicit APROBADOR capability (D-21, MC-CHK-RF-02).
    const isOrganizer = reg.event.organizerId === actor.id;
    const isApprover = actor.permissions.includes('APROBADOR');
    if (!isOrganizer && !isApprover) {
      throw new ForbiddenException(
        'Solo el organizador del evento o un usuario con capacidad APROBADOR puede registrar asistencia presencial.',
      );
    }

    if (reg.event.status !== 'PUBLICADO') {
      throw new ConflictException('El evento no se encuentra PUBLICADO para registrar asistencia.');
    }

    const now = this.now();
    const nowMs = now.getTime();
    const windowStartMs = reg.event.startTime.getTime() - CHECKIN_PRE_START_MS;
    const windowEndMs = reg.event.endTime.getTime() + CHECKIN_POST_END_MS;
    const originalEnd = (reg.event as { originalEndTime?: Date }).originalEndTime ?? reg.event.endTime;
    const originalWindowEndMs = originalEnd.getTime() + CHECKIN_POST_END_MS;
    // MC-RN-050: extending event endTime automatically extends associated QR credentials up to endsAt + 4h.
    const isExtendedCredentialValid =
      reg.event.endTime.getTime() > originalEnd.getTime() &&
      expiresAtMs >= originalWindowEndMs &&
      expiresAtMs <= windowEndMs;
    const effectiveCredentialEndMs = isExtendedCredentialValid ? windowEndMs : expiresAtMs;

    if (nowMs < windowStartMs) {
      throw new ConflictException(
        'El check-in presencial solo se habilita desde 1 hora antes del inicio del evento.',
      );
    }

    if (nowMs > windowEndMs || nowMs > effectiveCredentialEndMs) {
      throw new BusinessRuleException(
        'La credencial QR o la ventana de asistencia (+4 h tras el cierre del evento) ha expirado.',
      );
    }

    if (reg.status === 'ASISTIO') {
      throw new ConflictException('La credencial ya fue utilizada previamente para ingresar al evento.');
    }

    if (reg.status === 'CANCELADA') {
      throw new ConflictException('La inscripción asociada a esta credencial fue cancelada previamente.');
    }

    if (reg.status !== 'CONFIRMADA') {
      throw new ConflictException('La inscripción no se encuentra en estado CONFIRMADA.');
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.eventRegistration.updateMany({
        where: { id: registrationId, status: 'CONFIRMADA' },
        data: { status: 'ASISTIO' },
      });

      if (updated.count === 0) {
        throw new ConflictException('La credencial ya fue utilizada o la inscripción cambió de estado.');
      }

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'CHECKIN_SCANNED',
          targetEntity: 'EventRegistration',
          targetId: registrationId,
          payload: {
            eventId: reg.eventId,
            previousStatus: reg.status,
            newStatus: 'ASISTIO',
          },
          ipAddress: auditIp,
        },
      });
    });

    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { fullName: true },
    });

    return {
      attendeeName: profile?.fullName ?? 'Estudiante',
      eventTitle: reg.event.title,
      status: 'ASISTIO',
      checkinAt: now.toISOString(),
      message: 'Ingreso presencial registrado con éxito.',
    };
  }
}
