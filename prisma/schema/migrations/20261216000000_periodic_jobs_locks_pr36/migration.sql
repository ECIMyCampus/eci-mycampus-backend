-- PR-3.6: Multi-replica in-process periodic jobs coordination & idempotency
-- Adds distributed lease locks (`background_job_locks`), `-1 h` reminder idempotency
-- timestamp (`event_registrations.reminder_sent_at`), and supporting retention/cleanup indexes.

-- AlterTable: EventRegistration reminder tracking
ALTER TABLE "events_schema"."event_registrations"
  ADD COLUMN "reminder_sent_at" TIMESTAMP(3);

-- CreateTable: Multi-replica fenced job lease locks (PgBouncer transaction-mode safe)
CREATE TABLE "events_schema"."background_job_locks" (
  "job_name" TEXT NOT NULL,
  "locked_by" TEXT,
  "lock_token" TEXT,
  "locked_until" TIMESTAMP(3),
  "last_run_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "background_job_locks_pkey" PRIMARY KEY ("job_name")
);

-- CreateIndex
CREATE INDEX "background_job_locks_locked_until_idx"
  ON "events_schema"."background_job_locks"("locked_until");

-- CreateIndex
CREATE INDEX "event_registrations_status_reminder_sent_at_idx"
  ON "events_schema"."event_registrations"("status", "reminder_sent_at");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx"
  ON "auth_schema"."audit_logs"("created_at");

-- CreateIndex
CREATE INDEX "refresh_tokens_expires_at_idx"
  ON "auth_schema"."refresh_tokens"("expires_at");

-- CreateIndex
CREATE INDEX "refresh_tokens_absolute_expires_at_idx"
  ON "auth_schema"."refresh_tokens"("absolute_expires_at");

-- CreateIndex
CREATE INDEX "users_password_reset_expires_at_idx"
  ON "auth_schema"."users"("password_reset_expires_at");

-- CreateIndex
CREATE INDEX "users_email_verification_expires_at_idx"
  ON "auth_schema"."users"("email_verification_expires_at");

-- ============================================================================
-- Reversible Rollback Strategy (execute via DIRECT_URL as ecimycampus_migrator)
-- DROP INDEX IF EXISTS "auth_schema"."users_email_verification_expires_at_idx";
-- DROP INDEX IF EXISTS "auth_schema"."users_password_reset_expires_at_idx";
-- DROP INDEX IF EXISTS "auth_schema"."refresh_tokens_absolute_expires_at_idx";
-- DROP INDEX IF EXISTS "auth_schema"."refresh_tokens_expires_at_idx";
-- DROP INDEX IF EXISTS "auth_schema"."audit_logs_created_at_idx";
-- DROP INDEX IF EXISTS "events_schema"."event_registrations_status_reminder_sent_at_idx";
-- DROP INDEX IF EXISTS "events_schema"."background_job_locks_locked_until_idx";
-- DROP TABLE IF EXISTS "events_schema"."background_job_locks";
-- ALTER TABLE "events_schema"."event_registrations" DROP COLUMN IF EXISTS "reminder_sent_at";
-- ============================================================================
