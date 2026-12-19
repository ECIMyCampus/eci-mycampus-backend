import { getCurrentRequestId, getCurrentTraceparent } from '../utils/request-context';

export interface AuditCorrelationFields {
  requestId: string | null;
  traceparent: string | null;
}

/**
 * Returns the active request/trace correlation identifiers to persist on `auth_schema.audit_logs`
 * without altering the structured `payload` contract.
 */
export function getAuditCorrelationFields(
  overrides?: Partial<AuditCorrelationFields>,
): AuditCorrelationFields {
  return {
    requestId: overrides?.requestId ?? getCurrentRequestId(),
    traceparent: overrides?.traceparent ?? getCurrentTraceparent(),
  };
}
