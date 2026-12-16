-- PR-3.3: Transactional Outbox Schema + Atomic Unit of Work state tracking
-- Compatibility: preserves all historical NULL `idempotency_key` rows and leaves terminal
-- `ENVIADO` / `FALLIDO` outbox records untouched while elevating active retries to `5`.

-- AlterTable: Event state versioning & D-03 reschedule notice flag
ALTER TABLE "events_schema"."events"
  ADD COLUMN "state_version" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "pending_reschedule_notice" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: EventRegistration cycle counter for deterministic repeat registration keys
ALTER TABLE "events_schema"."event_registrations"
  ADD COLUMN "cycle_count" INTEGER NOT NULL DEFAULT 1;

-- AlterTable: InAppNotification deterministic idempotency key
ALTER TABLE "events_schema"."in_app_notifications"
  ADD COLUMN "idempotency_key" TEXT;

-- AlterTable: NotificationOutbox metadata, idempotency key, W3C traceparent, retry/lease fields
ALTER TABLE "events_schema"."notification_outbox"
  ADD COLUMN "event_type" TEXT NOT NULL DEFAULT 'GENERIC_NOTIFICATION',
  ADD COLUMN "idempotency_key" TEXT,
  ADD COLUMN "locked_by" TEXT,
  ADD COLUMN "next_retry_at" TIMESTAMP(3),
  ADD COLUMN "traceparent" TEXT;

ALTER TABLE "events_schema"."notification_outbox"
  ALTER COLUMN "max_retries" SET DEFAULT 5;

-- Align only active non-terminal outbox entries with MC-NOT-RF-02 / MC-RNF-13 (`max_retries = 5`).
-- Terminal `ENVIADO` and `FALLIDO` records remain untouched to preserve historical audit evidence.
UPDATE "events_schema"."notification_outbox"
SET "max_retries" = 5
WHERE "status" IN (
    'PENDIENTE'::"events_schema"."OutboxStatus",
    'EN_PROCESO'::"events_schema"."OutboxStatus"
  )
  AND "max_retries" < 5;

-- CreateIndex
CREATE UNIQUE INDEX "in_app_notifications_idempotency_key_key"
  ON "events_schema"."in_app_notifications"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "notification_outbox_idempotency_key_key"
  ON "events_schema"."notification_outbox"("idempotency_key");

-- CreateIndex
CREATE INDEX "notification_outbox_status_next_retry_at_locked_until_idx"
  ON "events_schema"."notification_outbox"("status", "next_retry_at", "locked_until");

-- CreateIndex
CREATE INDEX "notification_outbox_event_type_created_at_idx"
  ON "events_schema"."notification_outbox"("event_type", "created_at");

-- ============================================================================
-- Reversible Rollback Strategy (execute via DIRECT_URL as ecimycampus_migrator)
-- Note: `max_retries` updates on historical active rows from 3 -> 5 are not
-- automatically distinguishable from newer rows; terminal rows remain unchanged.
-- DROP INDEX IF EXISTS "events_schema"."notification_outbox_event_type_created_at_idx";
-- DROP INDEX IF EXISTS "events_schema"."notification_outbox_status_next_retry_at_locked_until_idx";
-- DROP INDEX IF EXISTS "events_schema"."notification_outbox_idempotency_key_key";
-- DROP INDEX IF EXISTS "events_schema"."in_app_notifications_idempotency_key_key";
-- ALTER TABLE "events_schema"."notification_outbox" ALTER COLUMN "max_retries" SET DEFAULT 3;
-- ALTER TABLE "events_schema"."notification_outbox"
--   DROP COLUMN IF EXISTS "traceparent",
--   DROP COLUMN IF EXISTS "next_retry_at",
--   DROP COLUMN IF EXISTS "locked_by",
--   DROP COLUMN IF EXISTS "idempotency_key",
--   DROP COLUMN IF EXISTS "event_type";
-- ALTER TABLE "events_schema"."in_app_notifications" DROP COLUMN IF EXISTS "idempotency_key";
-- ALTER TABLE "events_schema"."event_registrations" DROP COLUMN IF EXISTS "cycle_count";
-- ALTER TABLE "events_schema"."events"
--   DROP COLUMN IF EXISTS "pending_reschedule_notice",
--   DROP COLUMN IF EXISTS "state_version";
-- ============================================================================
