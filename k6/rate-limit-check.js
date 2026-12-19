import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, buildHeaders, getFixtures } from './lib/config.js';

// Verifies real production rate-limit defaults remain enforced on a SINGLE IP / SINGLE user.
// Run separately from load tests so throughput benchmarks are not polluted by intentional 429s.
const observed200 = new Counter('rl_observed_200');
const observed429 = new Counter('rl_observed_429');
const observedRetryAfter = new Counter('rl_observed_retry_after');

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: {
    rl_observed_429: ['count>0'],
    rl_observed_retry_after: ['count>0'],
  },
};

export default function () {
  const fx = getFixtures();
  // Dedicated last student & IP untouched by smoke.js so we observe real 200s -> 429 transition.
  const singleUser = fx.students[fx.students.length - 1];
  const headers = buildHeaders({ token: singleUser.token, ip: '10.250.0.1' });

  // Production DEFAULT_GLOBAL_RATE_LIMIT = 100 req / 60s. Send 110 requests from 1 user / 1 IP.
  let got429 = false;
  for (let i = 0; i < 110; i += 1) {
    const res = http.get(`${BASE_URL}/api/v1/campus/buildings`, { headers });
    if (res.status === 200) {
      observed200.add(1);
    } else if (res.status === 429) {
      observed429.add(1);
      got429 = true;
      const retryAfter = Number(res.headers['Retry-After'] || res.headers['retry-after'] || 0);
      if (retryAfter > 0) {
        observedRetryAfter.add(1);
      }
      check(res, {
        '429 includes Retry-After > 0': () => retryAfter > 0,
      });
      break;
    }
  }

  check(null, { 'production global rate limit enforced (429)': () => got429 });
}

export function handleSummary(data) {
  const out = {
    scenario: 'rate-limit-check',
    timestamp: new Date().toISOString(),
    observed200: data.metrics.rl_observed_200?.values?.count ?? 0,
    observed429: data.metrics.rl_observed_429?.values?.count ?? 0,
    observedRetryAfter: data.metrics.rl_observed_retry_after?.values?.count ?? 0,
  };
  return {
    '/results/rate-limit-check.summary.json': JSON.stringify(data, null, 2),
    '/results/rate-limit-check.compact.json': JSON.stringify(out, null, 2),
    stdout: `\n[rate-limit-check] 200=${out.observed200} 429=${out.observed429} retryAfter=${out.observedRetryAfter}\n`,
  };
}
