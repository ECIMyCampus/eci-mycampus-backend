-- AlterTable: add lease expiration (`locked_until`) and claim fencing (`claim_token`) on `notification_outbox`
-- Allows deterministic crash recovery of expired `EN_PROCESO` claims without open TXs over external I/O
-- and prevents stale workers from overwriting newer claims or anonymization cancellations.
ALTER TABLE "events_schema"."notification_outbox"
  ADD COLUMN "locked_until" TIMESTAMP(3),
  ADD COLUMN "claim_token" TEXT;

-- CreateIndex
CREATE INDEX "notification_outbox_status_locked_until_idx"
  ON "events_schema"."notification_outbox"("status", "locked_until");
