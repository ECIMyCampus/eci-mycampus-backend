-- AlterTable: persist initial session start and hard 24-hour absolute session ceiling (D-43)
ALTER TABLE "auth_schema"."refresh_tokens"
  ADD COLUMN "session_started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "absolute_expires_at" TIMESTAMP(3);

-- Backfill existing tokens cleanly capping their ceiling at most 24 hours from creation
UPDATE "auth_schema"."refresh_tokens"
SET
  "session_started_at" = "created_at",
  "absolute_expires_at" = LEAST("expires_at", "created_at" + INTERVAL '24 hours');

ALTER TABLE "auth_schema"."refresh_tokens"
  ALTER COLUMN "absolute_expires_at" SET NOT NULL;
