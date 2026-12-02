-- AlterTable: preferencias de foto de Microsoft y recordatorios por correo en el perfil
ALTER TABLE "auth_schema"."user_profiles"
  ADD COLUMN "use_microsoft_photo" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "email_reminders" BOOLEAN NOT NULL DEFAULT true;
