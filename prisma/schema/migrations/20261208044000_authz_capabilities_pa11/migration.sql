-- CreateEnum
CREATE TYPE "auth_schema"."Affiliation" AS ENUM ('ESTUDIANTE', 'PERSONAL');

-- CreateEnum
CREATE TYPE "auth_schema"."Capability" AS ENUM ('PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR');

-- AlterTable
ALTER TABLE "auth_schema"."users"
  ADD COLUMN "affiliation" "auth_schema"."Affiliation" NOT NULL DEFAULT 'ESTUDIANTE',
  ADD COLUMN "token_version" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "auth_schema"."user_capabilities" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "capability" "auth_schema"."Capability" NOT NULL,
  "granted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "granted_by" TEXT,

  CONSTRAINT "user_capabilities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_capabilities_user_id_capability_key" ON "auth_schema"."user_capabilities"("user_id", "capability");

-- CreateIndex
CREATE INDEX "user_capabilities_capability_idx" ON "auth_schema"."user_capabilities"("capability");

-- AddForeignKey
ALTER TABLE "auth_schema"."user_capabilities"
  ADD CONSTRAINT "user_capabilities_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- PA-11 deterministic affiliation backfill respecting email verification policy and historical roles
-- Unverified accounts stay on base ESTUDIANTE; verified @escuelaing.edu.co and verified legacy ENTRENADOR/ADMIN map to PERSONAL;
-- DOCENTE and MODERADOR derive affiliation strictly from their verified email domain per SRS v3.0 PA-11.
UPDATE "auth_schema"."users"
SET "affiliation" = CASE
  WHEN "is_email_verified" = true
   AND (
     TRIM(LOWER("email")) ~ '^[^[:cntrl:][:space:]@.]+(\.[^[:cntrl:][:space:]@.]+)*@escuelaing\.edu\.co$'
     OR "role" IN ('ENTRENADOR', 'ADMIN')
   )
  THEN 'PERSONAL'::"auth_schema"."Affiliation"
  ELSE 'ESTUDIANTE'::"auth_schema"."Affiliation"
END;

-- PA-11 deterministic capability backfill (idempotent across pre-existing or partially migrated accounts)
INSERT INTO "auth_schema"."user_capabilities" ("id", "user_id", "capability", "granted_at", "granted_by")
SELECT gen_random_uuid()::text, u."id", cap."capability", CURRENT_TIMESTAMP, NULL
FROM "auth_schema"."users" u
LEFT JOIN "auth_schema"."user_profiles" p ON p."user_id" = u."id"
CROSS JOIN LATERAL (
  SELECT 'PUBLICADOR'::"auth_schema"."Capability" AS "capability"
  WHERE u."role" IN ('ENTRENADOR', 'ADMIN') OR COALESCE(p."is_authorized_organizer", false) = true
  UNION ALL
  SELECT 'APROBADOR'::"auth_schema"."Capability" AS "capability"
  WHERE u."role" IN ('MODERADOR', 'ADMIN')
  UNION ALL
  SELECT 'ADMINISTRADOR'::"auth_schema"."Capability" AS "capability"
  WHERE u."role" = 'ADMIN'
) cap
ON CONFLICT ("user_id", "capability") DO NOTHING;
