# Procedimiento operativo de respaldo previo y reversión — PR-3.2 (`20261211000000_unaccent_checks_fks_pr32`)

## 1. Alcance y limitación documentada

La migración [`20261211000000_unaccent_checks_fks_pr32`](../../prisma/schema/migrations/20261211000000_unaccent_checks_fks_pr32/migration.sql) realiza dos tipos de operaciones:

1. **Cambios DDL reversibles:** habilitación de extensiones (`unaccent`, `pg_trgm`), creación de funciones `IMMUTABLE`, creación de 4 índices GIN, 2 restricciones `CHECK` y 12 claves foráneas inter-esquema.
2. **Canonicalización de datos en `events_schema.events.building_id`:** unifica valores legados que almacenaban `campus_schema.buildings.code` (p. ej. `BLQ-C`) hacia el UUID `campus_schema.buildings.id` correspondiente antes de activar `events_building_id_fkey`.

**Limitación de reversión automática:** el rollback SQL de DDL **no** revierte masivamente `building_id` desde `buildings.id` hacia `buildings.code`, porque tras la migración las filas creadas originalmente con UUID y las canonicalizadas desde `code` comparten exactamente el mismo formato UUID. Revertir en bloque sin respaldo previo corrompería las referencias nativas por UUID. En consecuencia, **la recuperación exacta de códigos legados solo está garantizada si se captura y valida un respaldo lógico antes de ejecutar `npx prisma migrate deploy`**.

> Nota operativa: este procedimiento está diseñado para el esquema de roles del proyecto (`ecimycampus_backup` solo lectura vía `:5432`; `ecimycampus_migrator` DDL vía `:5432`) y fue verificado funcionalmente en la lógica de extracción y restauración selectiva sobre PostgreSQL 16 en `tests/integration/pgbouncer-prisma.test.ts`; aún no se ha ejecutado contra una instancia administrada de Azure Database for PostgreSQL Flexible Server.

---

## 2. Respaldo previo obligatorio mediante `ecimycampus_backup`

Ejecutar **antes** del Container Apps Job de migraciones (`npx prisma migrate deploy`), conectándose directamente al puerto `:5432` con el rol de solo lectura `ecimycampus_backup` (sin pasar por PgBouncer `:6432`):

1. **Snapshot lógico completo en formato custom (`-Fc`) con consistencia transaccional:**

   ```bash
   TS="$(date -u +%Y%m%dT%H%M%SZ)"
   BACKUP_FILE="pre_pr32_${TS}.dump"
   MAP_FILE="pre_pr32_events_building_id_${TS}.csv"

   pg_dump "postgresql://ecimycampus_backup:${PG_BACKUP_PASSWORD}@${PG_DIRECT_HOST}:5432/${PG_DATABASE}?sslmode=require" \
     -Fc --no-owner --no-privileges \
     -f "${BACKUP_FILE}"
   ```

2. **Extracción liviana del mapa previo `(id, building_id)` para recuperación selectiva rápida:**

   ```bash
   psql "postgresql://ecimycampus_backup:${PG_BACKUP_PASSWORD}@${PG_DIRECT_HOST}:5432/${PG_DATABASE}?sslmode=require" \
     -c "\copy (SELECT id, building_id FROM events_schema.events ORDER BY id ASC) TO '${MAP_FILE}' WITH (FORMAT csv, HEADER true)"
   ```

3. **Almacenamiento del artefacto:** resguardar `${BACKUP_FILE}` y `${MAP_FILE}` fuera del contenedor efímero (p. ej., Azure Blob Storage privado cifrado con retención temporal de ventana de cambio), sin exponer datos personales en logs de CI ni repositorios Git.

---

## 3. Validación de recuperabilidad del respaldo (antes de migrar)

No iniciar `npx prisma migrate deploy` sin comprobar que el respaldo es legible y restaurable:

1. **Verificar índice y estructura del dump:**

   ```bash
   pg_restore --list "${BACKUP_FILE}" | head -n 40
   ```

2. **Validar restauración real en una base temporal aislada (nunca sobre la base activa):**

   ```bash
   VERIFY_DB="pre_pr32_restore_check_${TS}"

   createdb -h "${STAGING_OR_LOCAL_HOST}" -p 5432 -U "${ADMIN_OR_MIGRATOR_USER}" "${VERIFY_DB}"
   pg_restore --no-owner --no-privileges --exit-on-error \
     -h "${STAGING_OR_LOCAL_HOST}" -p 5432 -U "${ADMIN_OR_MIGRATOR_USER}" \
     -d "${VERIFY_DB}" "${BACKUP_FILE}"

   psql -h "${STAGING_OR_LOCAL_HOST}" -p 5432 -U "${ADMIN_OR_MIGRATOR_USER}" -d "${VERIFY_DB}" \
     -c "SELECT COUNT(*) AS total_events, COUNT(DISTINCT building_id) AS distinct_buildings FROM events_schema.events;"
   ```

3. Confirmar que el número de filas de `pre_pr32_events_building_id_${TS}.csv` (descontando cabecera) coincide con `total_events` y eliminar `VERIFY_DB` cuando finalice la comprobación.

---

## 4. Procedimiento si el despliegue de PR-3.2 debe revertirse

Si el despliegue falla o requiere volver a la revisión `N-1`:

1. **Revertir aplicación (`aca-api`):** reasignar el tráfico 100 % a la revisión anterior (`N-1`) antes de alterar el esquema.
2. **Revertir DDL aplicado por PR-3.2 (si ya se ejecutó `migrate deploy`):** conectarse por `DIRECT_URL` (`:5432`) como **`ecimycampus_migrator`** y ejecutar en transacción el bloque de reversión DDL documentado al final de `migration.sql`:

   ```sql
   BEGIN;
   ALTER TABLE "events_schema"."notification_outbox" DROP CONSTRAINT IF EXISTS "notification_outbox_recipient_id_fkey";
   ALTER TABLE "events_schema"."in_app_notifications" DROP CONSTRAINT IF EXISTS "in_app_notifications_user_id_fkey";
   ALTER TABLE "events_schema"."event_questions" DROP CONSTRAINT IF EXISTS "event_questions_answered_by_fkey";
   ALTER TABLE "events_schema"."event_questions" DROP CONSTRAINT IF EXISTS "event_questions_user_id_fkey";
   ALTER TABLE "events_schema"."event_reports" DROP CONSTRAINT IF EXISTS "event_reports_reviewed_by_fkey";
   ALTER TABLE "events_schema"."event_reports" DROP CONSTRAINT IF EXISTS "event_reports_reporter_user_id_fkey";
   ALTER TABLE "events_schema"."event_favorites" DROP CONSTRAINT IF EXISTS "event_favorites_user_id_fkey";
   ALTER TABLE "events_schema"."event_registrations" DROP CONSTRAINT IF EXISTS "event_registrations_user_id_fkey";
   ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_building_id_fkey";
   ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_organizer_id_fkey";
   ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_faculty_id_fkey";
   ALTER TABLE "auth_schema"."user_profiles" DROP CONSTRAINT IF EXISTS "user_profiles_faculty_id_fkey";
   ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_time_order_check";
   ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_available_capacity_bounds";
   DROP INDEX IF EXISTS "events_schema"."events_tags_trgm_gin_idx";
   DROP INDEX IF EXISTS "events_schema"."events_organizer_name_trgm_gin_idx";
   DROP INDEX IF EXISTS "events_schema"."events_description_trgm_gin_idx";
   DROP INDEX IF EXISTS "events_schema"."events_title_trgm_gin_idx";
   DROP FUNCTION IF EXISTS "events_schema"."normalize_search_tags"(TEXT[]);
   DROP FUNCTION IF EXISTS "events_schema"."normalize_search_text"(TEXT);
   DROP EXTENSION IF EXISTS "pg_trgm";
   DROP EXTENSION IF EXISTS "unaccent";
   COMMIT;
   ```

   Nota: dado que `isBuildingActiveTx`, `PrismaRadarRepository` y `eci-mycampus-web` aceptan tanto `buildings.id` como `buildings.code`, las filas que conserven su `buildings.id` siguen operando normalmente tras el rollback DDL.

---

## 5. Recuperación selectiva de los `building_id` originales sin alterar registros válidos

Si además de revertir el DDL se necesita restaurar literalmente las cadenas `buildings.code` previas en `events_schema.events` **sin afectar** filas que ya usaban UUID ni eventos creados después de la migración:

1. **Precondición:** `events_building_id_fkey` ya debe haber sido eliminada (Paso 4.2), porque los códigos legados como `BLQ-C` no coinciden con `buildings.id`.
2. **Carga en tabla temporal y actualización condicionada por `id` de evento (`ecimycampus_migrator` por `:5432`):**

   ```sql
   BEGIN;

   CREATE TEMP TABLE tmp_pre_pr32_building_map (
     id TEXT PRIMARY KEY,
     original_building_id TEXT NOT NULL
   ) ON COMMIT DROP;

   -- Cargar desde el respaldo CSV previo validado en el Paso 2
   \copy tmp_pre_pr32_building_map (id, original_building_id) FROM 'pre_pr32_events_building_id_<TIMESTAMP>.csv' WITH (FORMAT csv, HEADER true);

   UPDATE "events_schema"."events" e
   SET "building_id" = m."original_building_id"
   FROM tmp_pre_pr32_building_map m
   WHERE e."id" = m."id"
     AND e."building_id" IS DISTINCT FROM m."original_building_id";

   COMMIT;
   ```

3. **Garantías de seguridad de esta restauración selectiva:**
   - **Eventos nuevos creados después de `migrate deploy`:** no existen en `tmp_pre_pr32_building_map`, por lo que `WHERE e."id" = m."id"` nunca los modifica.
   - **Eventos preexistentes que ya tenían `buildings.id`:** cumplen `e."building_id" = m."original_building_id"`, por lo que `IS DISTINCT FROM` los deja intactos.
   - **Eventos legados con `buildings.code`:** son los únicos registros actualizados, recuperando su cadena original exacta sin pérdida ni invención de datos.
