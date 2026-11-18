-- Cambios posteriores al init: refresh tokens, programas académicos, outbox y notificaciones, preguntas, estado ASISTIO, etc.
-- CreateEnum
CREATE TYPE "events_schema"."OutboxStatus" AS ENUM ('PENDIENTE', 'EN_PROCESO', 'ENVIADO', 'FALLIDO');

-- AlterEnum
ALTER TYPE "events_schema"."RegistrationStatus" ADD VALUE 'ASISTIO';

-- AlterTable
ALTER TABLE "auth_schema"."users" ADD COLUMN     "email_verification_expires_at" TIMESTAMP(3),
ADD COLUMN     "email_verification_token" TEXT,
ADD COLUMN     "failed_login_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "locked_until" TIMESTAMP(3),
ADD COLUMN     "password_reset_expires_at" TIMESTAMP(3),
ADD COLUMN     "password_reset_token" TEXT;

-- AlterTable
ALTER TABLE "campus_schema"."buildings" ALTER COLUMN "svg_element_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "campus_schema"."campus_places" ADD COLUMN     "type" TEXT NOT NULL DEFAULT 'AULA';

-- AlterTable
ALTER TABLE "campus_schema"."campus_services" ADD COLUMN     "is_active" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "events_schema"."events" ADD COLUMN     "cancellation_reason" TEXT,
ADD COLUMN     "is_featured" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "modality" TEXT NOT NULL DEFAULT 'PRESENCIAL',
ADD COLUMN     "payment_instructions" TEXT,
ADD COLUMN     "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "auth_schema"."refresh_tokens" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "is_revoked" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replaced_by" TEXT,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campus_schema"."academic_programs" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "degree_level" TEXT NOT NULL DEFAULT 'PREGRADO',
    "faculty_id" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "academic_programs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "events_schema"."notification_outbox" (
    "id" TEXT NOT NULL,
    "recipient_id" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "destination" TEXT,
    "subject" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "payload" JSONB,
    "status" "events_schema"."OutboxStatus" NOT NULL DEFAULT 'PENDIENTE',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "max_retries" INTEGER NOT NULL DEFAULT 3,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "events_schema"."in_app_notifications" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'INFO',
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "read_at" TIMESTAMP(3),
    "link_url" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "in_app_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "events_schema"."event_questions" (
    "id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "author_name" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT,
    "answered_by" TEXT,
    "answered_at" TIMESTAMP(3),
    "is_public" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "event_questions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "auth_schema"."refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "refresh_tokens_user_id_is_revoked_idx" ON "auth_schema"."refresh_tokens"("user_id", "is_revoked");

-- CreateIndex
CREATE UNIQUE INDEX "academic_programs_code_key" ON "campus_schema"."academic_programs"("code");

-- CreateIndex
CREATE INDEX "academic_programs_faculty_id_idx" ON "campus_schema"."academic_programs"("faculty_id");

-- CreateIndex
CREATE INDEX "notification_outbox_status_retry_count_idx" ON "events_schema"."notification_outbox"("status", "retry_count");

-- CreateIndex
CREATE INDEX "in_app_notifications_user_id_is_read_idx" ON "events_schema"."in_app_notifications"("user_id", "is_read");

-- CreateIndex
CREATE INDEX "event_questions_event_id_is_public_idx" ON "events_schema"."event_questions"("event_id", "is_public");

-- AddForeignKey
ALTER TABLE "auth_schema"."refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_schema"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campus_schema"."academic_programs" ADD CONSTRAINT "academic_programs_faculty_id_fkey" FOREIGN KEY ("faculty_id") REFERENCES "campus_schema"."faculties"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "events_schema"."event_questions" ADD CONSTRAINT "event_questions_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events_schema"."events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

