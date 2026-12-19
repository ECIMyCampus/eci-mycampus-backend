import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, buildHeaders, getFixtures, recordStatus, summaryToFiles } from './lib/config.js';

const contention201 = new Counter('contention_201');
const contention409 = new Counter('contention_409');

// Exact SRS v3.0 MC-RNF-05 transactional write target:
// - 25 register+cancel pairs/sec = 50 transactional write req/s sustained across 320 users.
// - Writes P95 <= 500 ms, unexpected errors < 1%.
// - Separate 100-VU contention scenario targeting 1 event with strict maxCapacity = 20.
export const options = {
  scenarios: {
    sustained_writes: {
      executor: 'constant-arrival-rate',
      rate: 25,
      timeUnit: '1s',
      duration: '45s',
      preAllocatedVUs: 60,
      maxVUs: 200,
      exec: 'runWritePair',
    },
    capacity_contention: {
      executor: 'per-vu-iterations',
      vus: 100,
      iterations: 1,
      startTime: '50s',
      maxDuration: '30s',
      exec: 'runContention',
    },
  },
  thresholds: {
    'http_req_duration{scenario:sustained_writes}': ['p(95)<=500'],
    'unexpected_errors{scenario:sustained_writes}': ['rate<0.01'],
    'server_errors_5xx': ['count==0'],
    contention_201: ['count==20'],
    contention_409: ['count==80'],
  },
};

export function runWritePair() {
  const fx = getFixtures();
  const idx = exec.scenario.iterationInTest;
  const student = fx.students[idx % fx.students.length];
  const eventId = fx.writeEventIds[Math.floor(idx / fx.students.length) % fx.writeEventIds.length];
  const headers = buildHeaders({ token: student.token, ip: student.ip });

  const regRes = http.post(`${BASE_URL}/api/v1/events/${eventId}/register`, null, {
    headers,
    tags: { endpoint: 'register' },
  });
  check(regRes, { 'register 201': (r) => r.status === 201 });
  recordStatus(regRes, [201]);

  if (regRes.status === 201) {
    const cancelRes = http.del(`${BASE_URL}/api/v1/events/${eventId}/registrations/me`, null, {
      headers,
      tags: { endpoint: 'cancel_registration' },
    });
    check(cancelRes, { 'cancel 200/204': (r) => r.status === 200 || r.status === 204 });
    recordStatus(cancelRes, [200, 204]);
  }
}

export function runContention() {
  const fx = getFixtures();
  // Use distinct students 0..99 hitting the single maxCapacity=20 event simultaneously.
  const student = fx.students[(__VU - 1) % fx.students.length];
  const headers = buildHeaders({ token: student.token, ip: student.ip });

  const res = http.post(`${BASE_URL}/api/v1/events/${fx.contentionEventId}/register`, null, {
    headers,
    tags: { endpoint: 'contention_register' },
  });
  if (res.status === 201) {
    contention201.add(1);
  } else if (res.status === 409) {
    contention409.add(1);
  }
  check(res, { 'contention 201 or 409': (r) => r.status === 201 || r.status === 409 });
  recordStatus(res, [201, 409]);
}

export function handleSummary(data) {
  const files = summaryToFiles(data, __ENV.RUN_LABEL || 'writes');
  const c201 = data.metrics.contention_201?.values?.count ?? 0;
  const c409 = data.metrics.contention_409?.values?.count ?? 0;
  files.stdout += `[${__ENV.RUN_LABEL || 'writes'}] contention: 201=${c201} 409=${c409}\n`;
  return files;
}
