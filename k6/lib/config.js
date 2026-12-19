import { SharedArray } from 'k6/data';
import { Counter, Rate } from 'k6/metrics';

export const BASE_URL = __ENV.TARGET_URL || 'http://172.30.0.21:4000';
export const AZURE_FDID = __ENV.LT_AZURE_FDID || '';
export const ORIGIN_VERIFY_SECRET = __ENV.LT_ORIGIN_VERIFY_SECRET || '';
export const FIXTURES_PATH = __ENV.LT_FIXTURES_PATH || '/fixtures/loadtest-fixtures.json';

export const unexpectedErrors = new Rate('unexpected_errors');
export const serverErrors5xx = new Counter('server_errors_5xx');
export const rateLimited429 = new Counter('rate_limited_429');

export const fixtures = new SharedArray('loadtest_fixtures', () => {
  const data = JSON.parse(open(FIXTURES_PATH));
  return [data];
});

export function getFixtures() {
  return fixtures[0];
}

export function buildHeaders(options = {}) {
  const headers = {
    'X-Azure-FDID': AZURE_FDID,
    'X-Origin-Verify': ORIGIN_VERIFY_SECRET,
  };
  if (options.ip) {
    headers['X-Forwarded-For'] = options.ip;
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.json) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

export function recordStatus(res, allowedStatuses = [200]) {
  const ok = allowedStatuses.includes(res.status);
  unexpectedErrors.add(!ok);
  if (res.status >= 500) {
    serverErrors5xx.add(1);
  }
  if (res.status === 429) {
    rateLimited429.add(1);
  }
  return ok;
}

export function summaryToFiles(data, prefix) {
  const metrics = data.metrics || {};
  const duration = metrics.http_req_duration?.values || {};
  const reqs = metrics.http_reqs?.values || {};
  const failed = metrics.unexpected_errors?.values || {};
  const c5xx = metrics.server_errors_5xx?.values || {};
  const c429 = metrics.rate_limited_429?.values || {};

  const summary = {
    scenario: prefix,
    timestamp: new Date().toISOString(),
    targetUrl: BASE_URL,
    requests: reqs.count ?? 0,
    throughputRps: reqs.rate ?? 0,
    latencyMs: {
      avg: duration.avg ?? 0,
      p50: duration.med ?? 0,
      p95: duration['p(95)'] ?? 0,
      p99: duration['p(99)'] ?? 0,
      max: duration.max ?? 0,
    },
    unexpectedErrorRate: failed.rate ?? 0,
    errors5xx: c5xx.count ?? 0,
    rateLimited429: c429.count ?? 0,
    thresholds: data.root_group ? data.metrics : {},
  };

  return {
    [`/results/${prefix}.summary.json`]: JSON.stringify(data, null, 2),
    [`/results/${prefix}.compact.json`]: JSON.stringify(summary, null, 2),
    stdout: `\n[${prefix}] reqs=${summary.requests} rps=${summary.throughputRps.toFixed(2)} p50=${summary.latencyMs.p50.toFixed(1)}ms p95=${summary.latencyMs.p95.toFixed(1)}ms p99=${summary.latencyMs.p99.toFixed(1)}ms errRate=${(summary.unexpectedErrorRate * 100).toFixed(2)}% 5xx=${summary.errors5xx} 429=${summary.rateLimited429}\n`,
  };
}
