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
      // Re-verify live outbox/recipient status right before delivery so a concurrent user
      // anonymization never dispatches a stale in-memory destination or flips FALLIDO back to ENVIADO.
      const current = await this.notificationRepository.claimOutboxMessageForDelivery(msg.id);
      if (!current) {
        continue;
      }

      if (current.channel === 'EMAIL') {
        if (!current.destination || !this.emailSender) {
          await this.notificationRepository.markOutboxFailed(
            current.id,
            current.destination
              ? 'Email sender not configured for EMAIL outbox channel'
              : 'Missing destination address for EMAIL outbox channel',
          );
          failed++;
          continue;
        }

        try {
          await this.emailSender.send(current.destination, current.subject, current.content);
          await this.notificationRepository.markOutboxProcessed(current.id);
          processed++;
        } catch (err: unknown) {
          const message =
            err instanceof Error ? err.message : 'Error desconocido al despachar correo vía proveedor';
          await this.notificationRepository.markOutboxFailed(current.id, message);
          failed++;
        }
        continue;
      }

      await this.notificationRepository.markOutboxProcessed(current.id);
      processed++;
    }

    return { processed, failed };
  }
}
