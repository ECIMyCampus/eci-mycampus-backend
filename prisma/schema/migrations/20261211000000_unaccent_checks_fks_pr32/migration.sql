-- PR-3.2 (BE-DB-02, BE-DB-03):
-- 1. Trusted PostgreSQL extensions (`unaccent`, `pg_trgm`), IMMUTABLE search normalization functions, and GIN trigram indexes.
-- 2. CHECK invariants on events capacity bounds and temporal ordering (`end_time > start_time`).
-- 3. Audited cross-schema FOREIGN KEY constraints across `auth_schema`, `campus_schema`, and `events_schema`.

-- ============================================================================
-- A. Search extensions, immutable normalization helpers & GIN trigram indexes
-- ============================================================================
CREATE EXTENSION IF NOT EXISTS "unaccent" SCHEMA "public";
CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA "public";

-- Using two-argument `public.unaccent('public.unaccent'::regdictionary, ...)` guarantees search_path independence
-- so PostgreSQL allows IMMUTABLE expression GIN indexes safely under PgBouncer and VACUUM/REINDEX.
CREATE OR REPLACE FUNCTION "events_schema"."normalize_search_text"("input_text" TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT lower(public.unaccent('public.unaccent'::regdictionary, COALESCE("input_text", '')))
$$;

CREATE OR REPLACE FUNCTION "events_schema"."normalize_search_tags"("tags" TEXT[])
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT lower(public.unaccent('public.unaccent'::regdictionary, COALESCE(array_to_string("tags", ' '), '')))
$$;

CREATE INDEX IF NOT EXISTS "events_title_trgm_gin_idx"
  ON "events_schema"."events"
  USING GIN ("events_schema"."normalize_search_text"("title") "public"."gin_trgm_ops");

CREATE INDEX IF NOT EXISTS "events_description_trgm_gin_idx"
  ON "events_schema"."events"
  USING GIN ("events_schema"."normalize_search_text"("description") "public"."gin_trgm_ops");

CREATE INDEX IF NOT EXISTS "events_organizer_name_trgm_gin_idx"
  ON "events_schema"."events"
  USING GIN ("events_schema"."normalize_search_text"("organizer_name") "public"."gin_trgm_ops");

CREATE INDEX IF NOT EXISTS "events_tags_trgm_gin_idx"
  ON "events_schema"."events"
  USING GIN ("events_schema"."normalize_search_tags"("tags") "public"."gin_trgm_ops");

-- ============================================================================
-- B. Deterministic pre-constraint canonicalization & integrity audit
-- ============================================================================
-- Historically events could store either `campus_schema.buildings.id` or `campus_schema.buildings.code`.
-- Guard before canonicalizing: fail if any row's building_id is ambiguous (matches both a building id and another building's code).
DO $$
DECLARE
  v_ambiguous INTEGER;
BEGIN
  SELECT COUNT(*)::INTEGER INTO v_ambiguous
    FROM "events_schema"."events" e
   WHERE EXISTS (SELECT 1 FROM "campus_schema"."buildings" b_id WHERE b_id."id" = e."building_id")
     AND EXISTS (
       SELECT 1
         FROM "campus_schema"."buildings" b_code
        WHERE b_code."code" = e."building_id"
          AND b_code."id" <> e."building_id"
     );
  IF v_ambiguous > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % row(s) in events_schema.events have ambiguous building_id matching both buildings.id and another building code.', v_ambiguous;
  END IF;
END $$;

-- Canonicalize matching `buildings.code` values to their authoritative `buildings.id` UUID before enabling the FK,
-- never modifying rows whose `building_id` already resolves to an existing `buildings.id`.
UPDATE "events_schema"."events" e
SET "building_id" = b."id"
FROM "campus_schema"."buildings" b
WHERE e."building_id" = b."code"
  AND e."building_id" <> b."id"
  AND NOT EXISTS (
    SELECT 1
      FROM "campus_schema"."buildings" b_existing
     WHERE b_existing."id" = e."building_id"
  );

-- Fail loudly with explicit diagnostic counts if any existing rows violate CHECK invariants or cross-schema FKs.
DO $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."events"
   WHERE "available_capacity" < 0
      OR ("max_capacity" IS NOT NULL AND "available_capacity" > "max_capacity");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % row(s) in events_schema.events violate available_capacity bounds [0, max_capacity].', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."events"
   WHERE "end_time" <= "start_time";
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % row(s) in events_schema.events violate end_time > start_time.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "auth_schema"."user_profiles" up
   WHERE up."faculty_id" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "campus_schema"."faculties" f WHERE f."id" = up."faculty_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan faculty_id reference(s) in auth_schema.user_profiles.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."events" e
   WHERE e."faculty_id" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "campus_schema"."faculties" f WHERE f."id" = e."faculty_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan faculty_id reference(s) in events_schema.events.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."events" e
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = e."organizer_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan organizer_id reference(s) in events_schema.events.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."events" e
   WHERE NOT EXISTS (SELECT 1 FROM "campus_schema"."buildings" b WHERE b."id" = e."building_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan building_id reference(s) in events_schema.events.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."event_registrations" er
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = er."user_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan user_id reference(s) in events_schema.event_registrations.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."event_favorites" ef
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = ef."user_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan user_id reference(s) in events_schema.event_favorites.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."event_reports" rep
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = rep."reporter_user_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan reporter_user_id reference(s) in events_schema.event_reports.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."event_reports" rep
   WHERE rep."reviewed_by" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = rep."reviewed_by");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan reviewed_by reference(s) in events_schema.event_reports.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."event_questions" q
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = q."user_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan user_id reference(s) in events_schema.event_questions.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."event_questions" q
   WHERE q."answered_by" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = q."answered_by");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan answered_by reference(s) in events_schema.event_questions.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."in_app_notifications" n
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = n."user_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan user_id reference(s) in events_schema.in_app_notifications.', v_count;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_count
    FROM "events_schema"."notification_outbox" o
   WHERE NOT EXISTS (SELECT 1 FROM "auth_schema"."users" u WHERE u."id" = o."recipient_id");
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Migration blocked: % orphan recipient_id reference(s) in events_schema.notification_outbox.', v_count;
  END IF;
END $$;

-- ============================================================================
-- C. CHECK invariants & audited cross-schema FOREIGN KEY constraints
-- ============================================================================
ALTER TABLE "events_schema"."events"
  ADD CONSTRAINT "events_available_capacity_bounds"
  CHECK ("available_capacity" >= 0 AND ("max_capacity" IS NULL OR "available_capacity" <= "max_capacity"));

ALTER TABLE "events_schema"."events"
  ADD CONSTRAINT "events_time_order_check"
  CHECK ("end_time" > "start_time");

ALTER TABLE "auth_schema"."user_profiles"
  ADD CONSTRAINT "user_profiles_faculty_id_fkey"
  FOREIGN KEY ("faculty_id") REFERENCES "campus_schema"."faculties"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "events_schema"."events"
  ADD CONSTRAINT "events_faculty_id_fkey"
  FOREIGN KEY ("faculty_id") REFERENCES "campus_schema"."faculties"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."events"
  ADD CONSTRAINT "events_organizer_id_fkey"
  FOREIGN KEY ("organizer_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."events"
  ADD CONSTRAINT "events_building_id_fkey"
  FOREIGN KEY ("building_id") REFERENCES "campus_schema"."buildings"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."event_registrations"
  ADD CONSTRAINT "event_registrations_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."event_favorites"
  ADD CONSTRAINT "event_favorites_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."event_reports"
  ADD CONSTRAINT "event_reports_reporter_user_id_fkey"
  FOREIGN KEY ("reporter_user_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."event_reports"
  ADD CONSTRAINT "event_reports_reviewed_by_fkey"
  FOREIGN KEY ("reviewed_by") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."event_questions"
  ADD CONSTRAINT "event_questions_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."event_questions"
  ADD CONSTRAINT "event_questions_answered_by_fkey"
  FOREIGN KEY ("answered_by") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."in_app_notifications"
  ADD CONSTRAINT "in_app_notifications_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "events_schema"."notification_outbox"
  ADD CONSTRAINT "notification_outbox_recipient_id_fkey"
  FOREIGN KEY ("recipient_id") REFERENCES "auth_schema"."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================
-- Reversible Rollback Strategy & Data Irreversibility Policy
-- (execute via DIRECT_URL as ecimycampus_migrator)
-- ============================================================================
-- 1. Schema DDL rollback below is lossless and leaves all tables, rows, and UUID
--    `events.building_id` values operational (application code accepts both `id` and `code`).
-- 2. Data canonicalization (`buildings.code -> buildings.id`) is intentionally NOT auto-reverted
--    in SQL: after migration, rows originally stored with `buildings.id` and rows converted from
--    `buildings.code` both hold UUIDs, so bulk reverting `building_id` back to `buildings.code`
--    would corrupt pre-existing UUID rows. Exact restoration of legacy code strings requires a
--    pre-deploy PITR / logical backup (`pg_dump` via `ecimycampus_backup`).
-- ALTER TABLE "events_schema"."notification_outbox" DROP CONSTRAINT IF EXISTS "notification_outbox_recipient_id_fkey";
-- ALTER TABLE "events_schema"."in_app_notifications" DROP CONSTRAINT IF EXISTS "in_app_notifications_user_id_fkey";
-- ALTER TABLE "events_schema"."event_questions" DROP CONSTRAINT IF EXISTS "event_questions_answered_by_fkey";
-- ALTER TABLE "events_schema"."event_questions" DROP CONSTRAINT IF EXISTS "event_questions_user_id_fkey";
-- ALTER TABLE "events_schema"."event_reports" DROP CONSTRAINT IF EXISTS "event_reports_reviewed_by_fkey";
-- ALTER TABLE "events_schema"."event_reports" DROP CONSTRAINT IF EXISTS "event_reports_reporter_user_id_fkey";
-- ALTER TABLE "events_schema"."event_favorites" DROP CONSTRAINT IF EXISTS "event_favorites_user_id_fkey";
-- ALTER TABLE "events_schema"."event_registrations" DROP CONSTRAINT IF EXISTS "event_registrations_user_id_fkey";
-- ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_building_id_fkey";
-- ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_organizer_id_fkey";
-- ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_faculty_id_fkey";
-- ALTER TABLE "auth_schema"."user_profiles" DROP CONSTRAINT IF EXISTS "user_profiles_faculty_id_fkey";
-- ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_time_order_check";
-- ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_available_capacity_bounds";
-- DROP INDEX IF EXISTS "events_schema"."events_tags_trgm_gin_idx";
-- DROP INDEX IF EXISTS "events_schema"."events_organizer_name_trgm_gin_idx";
-- DROP INDEX IF EXISTS "events_schema"."events_description_trgm_gin_idx";
-- DROP INDEX IF EXISTS "events_schema"."events_title_trgm_gin_idx";
-- DROP FUNCTION IF EXISTS "events_schema"."normalize_search_tags"(TEXT[]);
-- DROP FUNCTION IF EXISTS "events_schema"."normalize_search_text"(TEXT);
-- DROP EXTENSION IF EXISTS "pg_trgm";
-- DROP EXTENSION IF EXISTS "unaccent";
