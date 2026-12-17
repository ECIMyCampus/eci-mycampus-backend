-- PR-3.8 (MC-QA-RF-02A / MC-QA-RF-02B): answer edition metadata and soft-hide audit columns on event_questions.
ALTER TABLE "events_schema"."event_questions"
  ADD COLUMN "is_edited" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "answer_updated_at" TIMESTAMP(3),
  ADD COLUMN "moderation_reason" TEXT,
  ADD COLUMN "moderated_by" TEXT,
  ADD COLUMN "moderated_at" TIMESTAMP(3);

ALTER TABLE "events_schema"."event_questions"
  ADD CONSTRAINT "event_questions_moderated_by_fkey"
  FOREIGN KEY ("moderated_by") REFERENCES "auth_schema"."users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
