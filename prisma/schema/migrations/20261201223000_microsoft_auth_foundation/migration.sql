-- AlterTable: permitir cuentas sin contraseña local y registrar identidad Microsoft Entra ID
ALTER TABLE "auth_schema"."users"
  ALTER COLUMN "password_hash" DROP NOT NULL,
  ADD COLUMN "microsoft_oid" TEXT,
  ADD COLUMN "microsoft_tenant_id" TEXT,
  ADD COLUMN "last_login_at" TIMESTAMP(3);

-- CreateIndex: clave estable única para el oid de Microsoft Entra ID
CREATE UNIQUE INDEX "users_microsoft_oid_key" ON "auth_schema"."users"("microsoft_oid");

-- AlterTable: semestre opcional (1 a 14) y versión/fecha del texto de tratamiento de datos aceptado
ALTER TABLE "auth_schema"."user_profiles"
  ADD COLUMN "semester" INTEGER,
  ADD COLUMN "data_consent_version" TEXT,
  ADD COLUMN "data_consent_at" TIMESTAMP(3);

-- Restricción de integridad para el rango válido de semestre cuando se informa
ALTER TABLE "auth_schema"."user_profiles"
  ADD CONSTRAINT "user_profiles_semester_range_check"
  CHECK ("semester" IS NULL OR ("semester" >= 1 AND "semester" <= 14));
