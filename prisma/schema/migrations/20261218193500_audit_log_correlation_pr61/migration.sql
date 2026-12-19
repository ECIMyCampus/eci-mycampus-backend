-- Additive observability columns for W3C traceparent and X-Request-Id correlation (PR-6.1 / T6.1).
ALTER TABLE "auth_schema"."audit_logs"
  ADD COLUMN "request_id" TEXT,
  ADD COLUMN "traceparent" TEXT;

CREATE INDEX "audit_logs_request_id_idx" ON "auth_schema"."audit_logs"("request_id");
CREATE INDEX "audit_logs_traceparent_idx" ON "auth_schema"."audit_logs"("traceparent");
