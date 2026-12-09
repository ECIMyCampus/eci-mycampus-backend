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
   *
   * Delivery guarantee: atomic, claim-token-fenced state persistence in PostgreSQL paired with
   * **at-least-once** external delivery (external *exactly-once* is NOT guaranteed).
   * - Database transactions in `findPendingOutboxMessages` and `claimOutboxMessageForDelivery`
   *   commit before `emailSender.send` so no PostgreSQL locks or PgBouncer `:6432` connections
   *   remain open across external network I/O.
   * - If external dispatch exceeds the lease (`DEFAULT_OUTBOX_LEASE_MS = 30_000`), another worker
   *   may reclaim the row with a new `claimToken` and execute a concurrent external send;
   *   `claimToken` fencing rejects `markOutboxProcessed` / `markOutboxFailed` from the stale
   *   worker so it never overwrites the newer claim or terminal states (`ENVIADO`, anonymization).
   * - Ambiguous external failures on an active claim trigger explicit retries via
   *   `markOutboxFailed` (`PENDIENTE` while `retryCount < maxRetries`, then terminal `FALLIDO`).
   *   Bounded HTTP timeouts (`<= 5_000 ms`) and provider `Idempotency-Key` belong to PR-3.3/PR-3.5.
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
