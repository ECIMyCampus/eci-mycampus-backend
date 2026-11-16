import type { INotificationRepository } from '../repositories/notification.repository';

export interface IOutboxEmailSender {
  send(to: string, subject: string, body: string): Promise<void>;
}

export class OutboxProcessorService {
  constructor(
    private readonly notificationRepository: INotificationRepository,
    private readonly emailSender?: IOutboxEmailSender,
  ) {}

  /**
   * Procesa mensajes encolados en el Transactional Outbox (RNF-DIS-01, RNF-RES-02).
   * Si el envío falla, registra el error y programa el reintento sin afectar transacciones de negocio.
   */
  async processPendingMessages(limit = 10): Promise<{ processed: number; failed: number }> {
    const messages = await this.notificationRepository.findPendingOutboxMessages(limit);
    let processed = 0;
    let failed = 0;

    for (const msg of messages) {
      if (msg.channel === 'EMAIL' && msg.destination && this.emailSender) {
        try {
          await this.emailSender.send(msg.destination, msg.subject, msg.content);
          await this.notificationRepository.markOutboxProcessed(msg.id);
          processed++;
        } catch (err: any) {
          await this.notificationRepository.markOutboxFailed(
            msg.id,
            err?.message ?? 'Error desconocido al despachar correo vía proveedor',
          );
          failed++;
        }
      } else {
        // Canal directo o sin remitente configurado: marcar como completado
        await this.notificationRepository.markOutboxProcessed(msg.id);
        processed++;
      }
    }

    return { processed, failed };
  }
}
