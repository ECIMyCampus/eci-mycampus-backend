-- Retiro seguro de estado legado REUBICACION_LOGISTICA_PENDIENTE (PR-2.1, D-03 / SRS v3.0 Sec. 4).
-- Si existen filas con el estado obsoleto en BD, la migración falla explícitamente sin descartar ni reconvertir datos de oficio.
DO $$
DECLARE
  legacy_count INTEGER;
BEGIN
  SELECT COUNT(*)::INTEGER
    INTO legacy_count
    FROM "events_schema"."events"
   WHERE "status"::text = 'REUBICACION_LOGISTICA_PENDIENTE';

  IF legacy_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % event row(s) in events_schema.events still use REUBICACION_LOGISTICA_PENDIENTE. Explicit reconciliation is required before removing this enum value.', legacy_count;
  END IF;
END $$;

ALTER TABLE "events_schema"."events" ALTER COLUMN "status" DROP DEFAULT;

CREATE TYPE "events_schema"."EventStatus_new" AS ENUM (
  'BORRADOR',
  'PENDIENTE_APROBACION',
  'PUBLICADO',
  'RECHAZADO',
  'CANCELADO',
  'ARCHIVADO'
);

ALTER TABLE "events_schema"."events"
  ALTER COLUMN "status" TYPE "events_schema"."EventStatus_new"
  USING ("status"::text::"events_schema"."EventStatus_new");

ALTER TYPE "events_schema"."EventStatus" RENAME TO "EventStatus_old";
ALTER TYPE "events_schema"."EventStatus_new" RENAME TO "EventStatus";
DROP TYPE "events_schema"."EventStatus_old";

ALTER TABLE "events_schema"."events"
  ALTER COLUMN "status" SET DEFAULT 'PENDIENTE_APROBACION'::"events_schema"."EventStatus";
