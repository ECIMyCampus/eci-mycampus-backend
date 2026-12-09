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
   * Processes Transactional Outbox messages (`RNF-DIS-01`, `RNF-RES-02`).
   * Claims close before external provider I/O to avoid holding PostgreSQL transactions open across
   * network latency; if user anonymization commits in the post-claim/in-flight window, database
   * completion guards reject reverting `FALLIDO` / `destination = null` back to `ENVIADO` or `PENDIENTE`.
   */
  async processPendingMessages(limit = 10): Promise<{ processed: number; failed: number }> {
    const messages = await this.notificationRepository.findPendingOutboxMessages(limit);
    let processed = 0;
    let failed = 0;

    for (const msg of messages) {
      // Re-verify live outbox/recipient status and claimToken fencing before dispatch so an expired
      // batch entry superseded by a newer worker or canceled by anonymization aborts immediately.
      const current = await this.notificationRepository.claimOutboxMessageForDelivery(
        msg.id,
        msg.claimToken ?? undefined,
      );
      if (!current) {
        continue;
      }

      const activeClaimToken = current.claimToken ?? undefined;

      if (current.channel === 'EMAIL') {
        if (!current.destination || !this.emailSender) {
          const markedFailed = await this.notificationRepository.markOutboxFailed(
            current.id,
            current.destination
              ? 'Email sender not configured for EMAIL outbox channel'
              : 'Missing destination address for EMAIL outbox channel',
            activeClaimToken,
          );
          if (markedFailed) {
            failed++;
          }
          continue;
        }

        try {
          await this.emailSender.send(current.destination, current.subject, current.content);
          const markedProcessed = await this.notificationRepository.markOutboxProcessed(
            current.id,
            activeClaimToken,
          );
          if (markedProcessed) {
            processed++;
          }
        } catch (err: unknown) {
          const message =
            err instanceof Error ? err.message : 'Error desconocido al despachar correo vía proveedor';
          const markedFailed = await this.notificationRepository.markOutboxFailed(
            current.id,
            message,
            activeClaimToken,
          );
          if (markedFailed) {
            failed++;
          }
        }
        continue;
      }

      const markedProcessed = await this.notificationRepository.markOutboxProcessed(
        current.id,
        activeClaimToken,
      );
      if (markedProcessed) {
        processed++;
      }
    }

    return { processed, failed };
  }
}
