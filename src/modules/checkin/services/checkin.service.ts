import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import {
  BadRequestException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../shared/errors/app.exception';
import type {
  QrCredentialResponseDTO,
  ScanCheckinResponseDTO,
} from '../models/dto/checkin.dto';

export interface ICheckinService {
  generateCredential(registrationId: string, requesterUserId: string): Promise<QrCredentialResponseDTO>;
  scanAndCheckin(token: string, validatorUserId: string, validatorRole: string): Promise<ScanCheckinResponseDTO>;
}

export class CheckinServiceImpl implements ICheckinService {
  private readonly hmacSecret: string;

  constructor(
    private readonly prisma: PrismaClient,
    hmacSecret: string,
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

    if (!reg) {
      throw new ResourceNotFoundException(`Inscripción con ID '${registrationId}' no encontrada.`);
    }

    if (reg.userId !== requesterUserId) {
      throw new ForbiddenException('Solo el titular de la inscripción puede generar su credencial QR (RF-QRA-01).');
    }

    if (reg.status !== 'CONFIRMADA') {
      throw new BadRequestException('Solo inscripciones en estado CONFIRMADA admiten credencial de acceso.');
    }

    // Token con vigencia hasta 4 horas después de finalizar el evento
    const expiresAt = new Date(reg.event.endTime.getTime() + 4 * 60 * 60 * 1000);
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
    validatorUserId: string,
    validatorRole: string,
  ): Promise<ScanCheckinResponseDTO> {
    const token = rawToken.startsWith('ECI-QR:') ? rawToken.replace('ECI-QR:', '') : rawToken;
    const parts = token.split(':');

    if (parts.length !== 5) {
      throw new BadRequestException('Token de credencial QR corrupto o con formato inválido.');
    }

    const [registrationId, eventId, userId, expiresAtStr, signature] = parts;
    const expectedPayload = `${registrationId}:${eventId}:${userId}:${expiresAtStr}`;
    const expectedSig = createHmac('sha256', this.hmacSecret).update(expectedPayload).digest('hex');

    // Verificación criptográfica en tiempo constante O(1) < 5ms (RF-QRA-01, RNF-REN-02)
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new BadRequestException('Firma criptográfica de credencial QR inválida o adulterada.');
    }

    const expiresAtMs = parseInt(expiresAtStr, 10);
    if (Date.now() > expiresAtMs) {
      throw new BadRequestException('La credencial QR ha expirado.');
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

    // Validación de permisos del organizador o moderación (RF-QRA-02)
    const isOrganizer = reg.event.organizerId === validatorUserId;
    const isStaff = validatorRole === 'ADMIN' || validatorRole === 'MODERADOR';

    if (!isOrganizer && !isStaff) {
      throw new ForbiddenException('No tienes permisos para realizar check-in presencial en este evento (RF-QRA-02).');
    }

    // Control de unicidad de acceso: si ya asistió, rechazar duplicado
    if (reg.status === 'ASISTIO') {
      throw new BadRequestException('La credencial ya fue utilizada previamente para ingresar al evento.');
    }

    if (reg.status === 'CANCELADA') {
      throw new BadRequestException('La inscripción asociada a esta credencial fue cancelada previamente.');
    }

    // Marcar asistencia atómicamente
    await this.prisma.eventRegistration.update({
      where: { id: registrationId },
      data: { status: 'ASISTIO' },
    });

    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { fullName: true },
    });

    return {
      attendeeName: profile?.fullName ?? 'Estudiante',
      eventTitle: reg.event.title,
      status: 'ASISTIO',
      checkinAt: new Date().toISOString(),
      message: 'Ingreso presencial registrado con éxito.',
    };
  }
}
