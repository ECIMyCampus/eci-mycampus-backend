import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { BASE_URL, buildHeaders, getFixtures, recordStatus, summaryToFiles } from './lib/config.js';

// Stepped stress profile (25 -> 50 -> 75 -> 100 req/s + cooldown) to identify pool saturation knee
// and confirm clean recovery with zero leaked PgBouncer/PostgreSQL connections.
export const options = {
  scenarios: {
    stress_ramp: {
      executor: 'ramping-arrival-rate',
      startRate: 25,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 320,
      stages: [
        { target: 25, duration: '20s' },
        { target: 50, duration: '30s' },
        { target: 75, duration: '30s' },
        { target: 100, duration: '30s' },
        { target: 10, duration: '20s' },
      ],
    },
  },
  thresholds: {
    server_errors_5xx: ['count==0'],
  },
};

export default function () {
  const fx = getFixtures();
  const idx = exec.scenario.iterationInTest;
  const student = fx.students[idx % fx.students.length];
  const eventId = fx.eventIds[idx % fx.eventIds.length];
  const headers = buildHeaders({ token: student.token, ip: student.ip });

  const mod = idx % 10;
  let res;
  if (mod < 7) {
    // 70% mixed reads
    const url =
      mod < 3
        ? `${BASE_URL}/api/v1/events/radar`
        : mod < 5
          ? `${BASE_URL}/api/v1/radar/map/pins`
          : `${BASE_URL}/api/v1/events/${eventId}`;
    res = http.get(url, { headers, tags: { kind: 'read' } });
    check(res, { 'stress read 200': (r) => r.status === 200 });
    recordStatus(res, [200]);
  } else {
    // 30% register/cancel writes exercising transactional locks & in-process Outbox worker
    const writeEventId = fx.writeEventIds[Math.floor(idx / fx.students.length) % fx.writeEventIds.length];
    res = http.post(`${BASE_URL}/api/v1/events/${writeEventId}/register`, null, {
      headers,
      tags: { kind: 'write' },
    });
    if (res.status === 201) {
      const del = http.del(`${BASE_URL}/api/v1/events/${writeEventId}/registrations/me`, null, {
        headers,
        tags: { kind: 'write_cancel' },
      });
      recordStatus(del, [200, 204]);
    }
    check(res, { 'stress write 201/409': (r) => r.status === 201 || r.status === 409 });
    recordStatus(res, [201, 409]);
  }
}

export function handleSummary(data) {
  return summaryToFiles(data, __ENV.RUN_LABEL || 'stress');
}
