import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { BASE_URL, buildHeaders, getFixtures, recordStatus, summaryToFiles } from './lib/config.js';

export const options = {
  vus: 5,
  duration: '20s',
  thresholds: {
    http_req_duration: ['p(95)<=350', 'p(99)<=500'],
    unexpected_errors: ['rate<0.01'],
    server_errors_5xx: ['count==0'],
  },
};

export default function () {
  const fx = getFixtures();
  // Rotate across seeded students (staying well inside production 100 req/min/user limit).
  const student = fx.students[exec.scenario.iterationInTest % (fx.students.length - 1)];
  const headers = buildHeaders({ token: student.token, ip: student.ip });

  // Unauthenticated probes keep pre-auth allowList behavior; rotate X-Forwarded-For to stay under the real 100 req/min/IP global limit.
  const probeHeaders = { 'X-Forwarded-For': student.ip };
  const health = http.get(`${BASE_URL}/health`, { headers: probeHeaders });
  check(health, { 'health 200': (r) => r.status === 200 });
  recordStatus(health, [200]);

  const ready = http.get(`${BASE_URL}/health/ready`, { headers: probeHeaders });
  check(ready, { 'ready 200': (r) => r.status === 200 });
  recordStatus(ready, [200]);

  const campus = http.get(`${BASE_URL}/api/v1/campus/buildings`, { headers });
  check(campus, {
    'campus buildings 200': (r) => r.status === 200,
    'campus buildings has ETag': (r) => Boolean(r.headers.Etag || r.headers.ETag),
  });
  recordStatus(campus, [200]);

  const radar = http.get(`${BASE_URL}/api/v1/radar`, { headers });
  check(radar, { 'radar 200': (r) => r.status === 200 });
  recordStatus(radar, [200]);

  sleep(0.2);
}

export function handleSummary(data) {
  return summaryToFiles(data, __ENV.RUN_LABEL || 'smoke');
}
