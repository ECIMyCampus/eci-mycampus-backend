import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { BASE_URL, buildHeaders, getFixtures, recordStatus, summaryToFiles } from './lib/config.js';

// Exact SRS v3.0 MC-RNF-05 / MC-RNF-03 targets:
// - Reads: P95 <= 350 ms, P99 <= 500 ms under sustained 50 req/s across 300+ users and 200+ active events.
// - Unexpected errors (including 5xx): < 1%.
export const options = {
  scenarios: {
    warmup: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 30,
      maxVUs: 100,
      stages: [{ target: 50, duration: '15s' }],
      exec: 'runRead',
    },
    sustained_50rps: {
      executor: 'constant-arrival-rate',
      rate: 50,
      timeUnit: '1s',
      duration: '60s',
      startTime: '15s',
      preAllocatedVUs: 60,
      maxVUs: 200,
      exec: 'runRead',
    },
  },
  thresholds: {
    'http_req_duration{scenario:sustained_50rps}': ['p(95)<=350', 'p(99)<=500'],
    'unexpected_errors{scenario:sustained_50rps}': ['rate<0.01'],
    'server_errors_5xx{scenario:sustained_50rps}': ['count==0'],
  },
};

export function runRead() {
  const fx = getFixtures();
  const idx = exec.scenario.iterationInTest;
  const student = fx.students[idx % fx.students.length];
  const eventId = fx.eventIds[idx % fx.eventIds.length];
  const headers = buildHeaders({ token: student.token, ip: student.ip });

  const bucket = idx % 10;
  let res;
  if (bucket < 2) {
    res = http.get(`${BASE_URL}/api/v1/events/radar`, { headers, tags: { endpoint: 'events_radar' } });
  } else if (bucket < 4) {
    res = http.get(`${BASE_URL}/api/v1/events/${eventId}`, { headers, tags: { endpoint: 'event_detail' } });
  } else if (bucket < 6) {
    res = http.get(`${BASE_URL}/api/v1/radar`, { headers, tags: { endpoint: 'radar' } });
  } else if (bucket === 6) {
    res = http.get(`${BASE_URL}/api/v1/radar/featured`, { headers, tags: { endpoint: 'radar_featured' } });
  } else if (bucket === 7) {
    res = http.get(`${BASE_URL}/api/v1/radar/map/pins`, { headers, tags: { endpoint: 'radar_map_pins' } });
  } else if (bucket === 8) {
    res = http.get(`${BASE_URL}/api/v1/campus/buildings`, { headers, tags: { endpoint: 'campus_buildings' } });
  } else {
    // 10% admin analytics reads (90d SQL GROUP BY query from PR-6.2) distributed across 6 admins
    // to respect the real 60 req/min/admin production rate limit without raising any cap.
    const admin = fx.admins[idx % fx.admins.length];
    const adminHeaders = buildHeaders({ token: admin.token, ip: admin.ip });
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    res = http.get(`${BASE_URL}/api/v1/analytics/dashboard?from=${from}&to=${to}`, {
      headers: adminHeaders,
      tags: { endpoint: 'analytics_dashboard' },
    });
  }

  check(res, { 'read status 200': (r) => r.status === 200 });
  recordStatus(res, [200]);
}

export function handleSummary(data) {
  return summaryToFiles(data, __ENV.RUN_LABEL || 'reads');
}
