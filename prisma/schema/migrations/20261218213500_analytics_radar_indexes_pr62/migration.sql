-- PR-6.2 (T6.2 / BE-OBS-01..02): Composite indexes justifying SQL GROUP BY analytics and Radar/Map Pins queries.
-- 1. Radar feed default listing + temporal counts + analytics status/date range.
CREATE INDEX "events_status_is_public_start_time_created_at_idx"
  ON "events_schema"."events"("status", "is_public", "start_time", "created_at");

-- 2. Radar featured events carousel (status = PUBLICADO, is_public = true, is_featured = true, end_time >= now).
CREATE INDEX "events_status_is_public_is_featured_end_time_start_time_idx"
  ON "events_schema"."events"("status", "is_public", "is_featured", "end_time", "start_time");

-- 3. Analytics eventsByCategory GROUP BY + Radar/Map Pins category + date filtering.
CREATE INDEX "events_status_category_start_time_idx"
  ON "events_schema"."events"("status", "category", "start_time");

-- 4. Index-only scan support for analytics registration totals and check-in counts grouped by event/faculty.
CREATE INDEX "event_registrations_event_id_status_idx"
  ON "events_schema"."event_registrations"("event_id", "status");
