#!/usr/bin/env bash
set -euo pipefail

# Reproducible PR-6.4 load test & PgBouncer calibration runner.
# Profiles:
#   - smoke: isolation proof + pg_hba verification + rate-limit check + smoke (1 backend, limit=8)
#   - full:  isolation proof + pg_hba verification + rate-limit check + complete matrix:
#              1) 1 backend, connection_limit=8, OUTBOX_WORKER_ENABLED=false (HTTP-only baseline)
#              2) 1 backend, connection_limit=4, OUTBOX_WORKER_ENABLED=true
#              3) 1 backend, connection_limit=8, OUTBOX_WORKER_ENABLED=true (+ stress)
#              4) 1 backend, connection_limit=12, OUTBOX_WORKER_ENABLED=true
#              5) 2 REAL backends behind nginx round-robin, connection_limit=8 each (+ stress)

PROFILE="${1:-full}"
RESULTS_DIR="${RESULTS_DIR:-$(pwd)/k6-results}"
K6_IMAGE="grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276"
COMPOSE_FILE="docker-compose.loadtest.yml"
COMPOSE_PROJECT="ecilt"
DB_NAME="ecimycampus_loadtest"

WORK_DIR="$(mktemp -d)"
PGBOUNCER_DIR="${WORK_DIR}/pgbouncer"
FIXTURES_FILE="${WORK_DIR}/loadtest-fixtures.json"
mkdir -p "${PGBOUNCER_DIR}" "${RESULTS_DIR}"
chmod 755 "${WORK_DIR}" "${PGBOUNCER_DIR}" "${RESULTS_DIR}"

export LT_POSTGRES_PASSWORD="$(openssl rand -hex 18)"
export LT_APP_PASSWORD="$(openssl rand -hex 18)"
export LT_MIGRATOR_PASSWORD="$(openssl rand -hex 18)"
export LT_OPS_PASSWORD="$(openssl rand -hex 18)"
export LT_JWT_SECRET="$(openssl rand -hex 24)"
export LT_QR_HMAC_SECRET="$(openssl rand -hex 24)"
export LT_AZURE_FDID="lt-fdid-$(openssl rand -hex 8)"
export LT_ORIGIN_VERIFY_SECRET="$(openssl rand -hex 24)"
export LT_ENTRA_CLIENT_SECRET="$(openssl rand -hex 18)"
export LT_PGBOUNCER_DIR="${PGBOUNCER_DIR}"

cleanup() {
  echo "Cleaning up load-testing stack..."
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" --profile multi-replica down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

# Generate PgBouncer auth files for least-privilege roles.
cat > "${PGBOUNCER_DIR}/userlist.txt" <<EOF
"ecimycampus_app" "${LT_APP_PASSWORD}"
"ecimycampus_ops" "${LT_OPS_PASSWORD}"
EOF

cat > "${PGBOUNCER_DIR}/pgbouncer_hba.conf" <<EOF
host ${DB_NAME} ecimycampus_app 0.0.0.0/0 scram-sha-256
host ${DB_NAME} ecimycampus_app ::/0 scram-sha-256
host pgbouncer ecimycampus_ops 0.0.0.0/0 scram-sha-256
host pgbouncer ecimycampus_ops ::/0 scram-sha-256
host all all 0.0.0.0/0 reject
host all all ::/0 reject
EOF
chmod 644 "${PGBOUNCER_DIR}/userlist.txt" "${PGBOUNCER_DIR}/pgbouncer_hba.conf"

# Record runner hardware environment for honest reporting.
{
  echo "=== RUNNER HARDWARE ==="
  date -u
  echo "CPUs: $(nproc)"
  free -h
  lscpu | grep -E "Model name|CPU\(s\)|Thread|Core" || true
  docker version --format 'Docker Server: {{.Server.Version}}' || true
} > "${RESULTS_DIR}/runner-hardware.txt"

echo "1) Building production backend image (runner target) and builder image (migrations/seed)..."
docker build -t eci-mycampus-backend:loadtest .
docker build --target builder -t eci-mycampus-backend:loadtest-builder .

echo "2) Starting PostgreSQL 16 with enforced pg_hba.loadtest.conf..."
docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" up -d --wait postgres
for _ in $(seq 1 30); do
  if docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -Atc "SELECT 1;" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "3) Verifying live pg_hba.conf inside PostgreSQL 16..."
{
  echo "=== SHOW hba_file ==="
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -c "SHOW hba_file;"
  echo "=== pg_hba_file_rules ==="
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -c "SELECT line_number, type, database, user_name, address, netmask, auth_method, error FROM pg_hba_file_rules ORDER BY line_number;"
} | tee "${RESULTS_DIR}/pg-hba-verification.txt"

HBA_ERRORS="$(docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -Atc "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL;")"
HBA_ACTIVE="$(docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -Atc "SHOW hba_file;")"
if [ "${HBA_ACTIVE}" != "/etc/postgresql/pg_hba.loadtest.conf" ] || [ "${HBA_ERRORS}" != "0" ]; then
  echo "FATAL: pg_hba.loadtest.conf is NOT cleanly applied (hba_file=${HBA_ACTIVE}, errors=${HBA_ERRORS})."
  exit 1
fi

echo "4) Provisioning least-privilege roles (migrator, app, ops)..."
docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -v ON_ERROR_STOP=1 <<SQL
CREATE ROLE ecimycampus_migrator WITH LOGIN PASSWORD '${LT_MIGRATOR_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2;
CREATE ROLE ecimycampus_app WITH LOGIN PASSWORD '${LT_APP_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 45;
CREATE ROLE ecimycampus_ops WITH LOGIN PASSWORD '${LT_OPS_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6;
GRANT CONNECT, CREATE ON DATABASE ${DB_NAME} TO ecimycampus_migrator;
GRANT ALL ON SCHEMA public TO ecimycampus_migrator;
GRANT CONNECT ON DATABASE ${DB_NAME} TO ecimycampus_app;
GRANT CONNECT ON DATABASE ${DB_NAME} TO ecimycampus_ops;
GRANT pg_read_all_stats TO ecimycampus_ops;
SQL

echo "5) Starting PgBouncer (transaction pooling on 172.30.0.10:6432)..."
docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" up -d pgbouncer
NETWORK_NAME="${COMPOSE_PROJECT}_loadtest_net"
for _ in $(seq 1 30); do
  if docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_OPS_PASSWORD}" postgres:16-alpine \
    psql -h 172.30.0.10 -p 6432 -U ecimycampus_ops -d pgbouncer -Atc "SHOW CONFIG;" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "6) Running REAL negative isolation test (ecimycampus_app direct to PG :5432 MUST fail)..."
NEG_OUT="$(docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_APP_PASSWORD}" postgres:16-alpine \
  psql -h 172.30.0.5 -p 5432 -U ecimycampus_app -d "${DB_NAME}" -c "SELECT 1;" 2>&1 || true)"
echo "Direct :5432 test output: ${NEG_OUT}" | tee "${RESULTS_DIR}/isolation-proof.txt"
if ! printf '%s' "${NEG_OUT}" | grep -qi "pg_hba.conf rejects connection"; then
  echo "FATAL: ecimycampus_app was NOT rejected by pg_hba.conf on direct :5432!"
  exit 1
fi
echo "PASS: ecimycampus_app REJECTED by PostgreSQL pg_hba.conf on direct :5432." | tee -a "${RESULTS_DIR}/isolation-proof.txt"

echo "7) Running positive connectivity test (ecimycampus_app via PgBouncer :6432 MUST succeed)..."
POS_OUT="$(docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_APP_PASSWORD}" postgres:16-alpine \
  psql -h 172.30.0.10 -p 6432 -U ecimycampus_app -d "${DB_NAME}" -Atc "SELECT current_user || ':' || inet_server_port();")"
echo "PgBouncer :6432 test output: ${POS_OUT}" | tee -a "${RESULTS_DIR}/isolation-proof.txt"
if [ "${POS_OUT}" != "ecimycampus_app:5432" ]; then
  echo "FATAL: unexpected positive connectivity result: ${POS_OUT}"
  exit 1
fi
echo "PASS: ecimycampus_app connected cleanly via PgBouncer :6432." | tee -a "${RESULTS_DIR}/isolation-proof.txt"

echo "8) Applying Prisma migrations via ecimycampus_migrator on direct :5432..."
MIGRATOR_URL="postgresql://ecimycampus_migrator:${LT_MIGRATOR_PASSWORD}@172.30.0.5:5432/${DB_NAME}"
docker run --rm --network "${NETWORK_NAME}" \
  -e DATABASE_URL="${MIGRATOR_URL}" \
  -e DIRECT_URL="${MIGRATOR_URL}" \
  eci-mycampus-backend:loadtest-builder npx prisma migrate deploy

echo "9) Granting least-privilege runtime DML grants to ecimycampus_app..."
docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA auth_schema, campus_schema, events_schema TO ecimycampus_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth_schema, campus_schema, events_schema TO ecimycampus_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA auth_schema, campus_schema, events_schema TO ecimycampus_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA events_schema TO ecimycampus_app;
SQL

echo "10) Seeding 220 active events, 320 students, 1 admin, and 1 contention event..."
docker run --rm --network "${NETWORK_NAME}" \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -v "$(pwd)/k6:/app/k6:ro" -v "${WORK_DIR}:/out" \
  -e DATABASE_URL="${MIGRATOR_URL}" \
  -e DIRECT_URL="${MIGRATOR_URL}" \
  -e LT_JWT_SECRET="${LT_JWT_SECRET}" \
  -e LT_FIXTURES_OUTPUT="/out/loadtest-fixtures.json" \
  eci-mycampus-backend:loadtest-builder ./node_modules/.bin/tsx k6/seed-loadtest.ts
chmod 644 "${FIXTURES_FILE}"

# Helper: start 1 or 2 real backend containers.
start_backends() {
  local replicas="$1"
  local conn_limit="$2"
  local worker_enabled="$3"
  export PRISMA_CONNECTION_LIMIT="${conn_limit}"
  export OUTBOX_WORKER_ENABLED="${worker_enabled}"

  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" --profile multi-replica stop backend-1 backend-2 lb >/dev/null 2>&1 || true
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" --profile multi-replica rm -f backend-1 backend-2 lb >/dev/null 2>&1 || true

  if [ "${replicas}" = "2" ]; then
    docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" --profile multi-replica up -d --wait backend-1 backend-2 lb
  else
    docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" up -d --wait backend-1
  fi
}

# Helper: poll PgBouncer SHOW POOLS, SHOW STATS, and PG pg_stat_activity every 2s using real CSV headers.
start_metrics_sampler() {
  local label="$1"
  local csv_pools="${RESULTS_DIR}/${label}.pgbouncer-pools.csv"
  local csv_stats="${RESULTS_DIR}/${label}.pgbouncer-stats.csv"
  local csv_pg="${RESULTS_DIR}/${label}.pg-activity.csv"

  local pools_hdr stats_hdr
  pools_hdr="$(docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_OPS_PASSWORD}" postgres:16-alpine \
    psql -h 172.30.0.10 -p 6432 -U ecimycampus_ops -d pgbouncer --csv -c "SHOW POOLS;" | head -n 1)"
  stats_hdr="$(docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_OPS_PASSWORD}" postgres:16-alpine \
    psql -h 172.30.0.10 -p 6432 -U ecimycampus_ops -d pgbouncer --csv -c "SHOW STATS;" | head -n 1)"
  echo "ts,${pools_hdr}" > "${csv_pools}"
  echo "ts,${stats_hdr}" > "${csv_stats}"
  echo "ts,usename,client_addr,state,count" > "${csv_pg}"

  (
    while true; do
      ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_OPS_PASSWORD}" postgres:16-alpine \
        psql -h 172.30.0.10 -p 6432 -U ecimycampus_ops -d pgbouncer --csv -c "SHOW POOLS;" 2>/dev/null \
        | tail -n +2 | awk -v ts="${ts}" -v db="${DB_NAME}" -F',' '$1==db {print ts","$0}' >> "${csv_pools}" || true
      docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_OPS_PASSWORD}" postgres:16-alpine \
        psql -h 172.30.0.10 -p 6432 -U ecimycampus_ops -d pgbouncer --csv -c "SHOW STATS;" 2>/dev/null \
        | tail -n +2 | awk -v ts="${ts}" -v db="${DB_NAME}" -F',' '$1==db {print ts","$0}' >> "${csv_stats}" || true
      docker run --rm --network "${NETWORK_NAME}" -e PGPASSWORD="${LT_OPS_PASSWORD}" postgres:16-alpine \
        psql -h 172.30.0.5 -p 5432 -U ecimycampus_ops -d "${DB_NAME}" -AtF',' \
        -c "SELECT usename, COALESCE(host(client_addr),'local'), COALESCE(state,'idle'), count(*) FROM pg_stat_activity WHERE datname='${DB_NAME}' GROUP BY 1,2,3;" 2>/dev/null \
        | awk -v ts="${ts}" '{print ts","$0}' >> "${csv_pg}" || true
      sleep 2
    done
  ) &
  SAMPLER_PID=$!
}

stop_metrics_sampler() {
  if [ -n "${SAMPLER_PID:-}" ]; then
    kill "${SAMPLER_PID}" >/dev/null 2>&1 || true
    wait "${SAMPLER_PID}" >/dev/null 2>&1 || true
    SAMPLER_PID=""
  fi
}

reset_write_events() {
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -v ON_ERROR_STOP=1 -c \
    "DELETE FROM events_schema.event_registrations WHERE event_id IN (SELECT id FROM events_schema.events WHERE title LIKE 'Evento Carga %' OR title = 'Evento Contención Cupos PR-6.4');
     UPDATE events_schema.events SET available_capacity = max_capacity WHERE title LIKE 'Evento Carga %' OR title = 'Evento Contención Cupos PR-6.4';
     DELETE FROM events_schema.notification_outbox WHERE recipient_id IN (SELECT id FROM auth_schema.users WHERE email LIKE 'loadtest.%');
     DELETE FROM events_schema.in_app_notifications WHERE user_id IN (SELECT id FROM auth_schema.users WHERE email LIKE 'loadtest.%');" >/dev/null
}

run_k6() {
  local script="$1"
  local label="$2"
  local target_url="$3"
  set +e
  docker run --rm --network "${NETWORK_NAME}" \
    --user "$(id -u):$(id -g)" \
    -v "$(pwd)/k6:/scripts:ro" \
    -v "${WORK_DIR}:/fixtures:ro" \
    -v "${RESULTS_DIR}:/results" \
    -e TARGET_URL="${target_url}" \
    -e LT_AZURE_FDID="${LT_AZURE_FDID}" \
    -e LT_ORIGIN_VERIFY_SECRET="${LT_ORIGIN_VERIFY_SECRET}" \
    -e LT_FIXTURES_PATH="/fixtures/loadtest-fixtures.json" \
    -e RUN_LABEL="${label}" \
    "${K6_IMAGE}" run --summary-trend-stats="avg,min,med,max,p(50),p(90),p(95),p(99)" "/scripts/${script}"
  local rc=$?
  set -e
  echo "k6 ${label} exited with code ${rc}" >> "${RESULTS_DIR}/k6-exit-codes.txt"
}

run_case() {
  local label="$1"
  local replicas="$2"
  local conn_limit="$3"
  local worker_enabled="$4"
  local run_stress="$5"
  local target_url="http://172.30.0.21:4000"
  if [ "${replicas}" = "2" ]; then
    target_url="http://172.30.0.30:4000"
  fi

  echo "=== CASE: ${label} (replicas=${replicas}, connection_limit=${conn_limit}, worker=${worker_enabled}) ==="
  reset_write_events
  start_backends "${replicas}" "${conn_limit}" "${worker_enabled}"
  start_metrics_sampler "${label}"

  run_k6 reads.js "${label}_reads" "${target_url}"
  reset_write_events
  run_k6 writes.js "${label}_writes" "${target_url}"

  local contention_count
  contention_count="$(docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -Atc \
    "SELECT count(*) FROM events_schema.event_registrations r JOIN events_schema.events e ON e.id = r.event_id WHERE e.title = 'Evento Contención Cupos PR-6.4' AND r.status <> 'CANCELADA';")"
  echo "${label} contention_active_registrations=${contention_count} (expected=20)" | tee -a "${RESULTS_DIR}/integrity-checks.txt"
  if [ "${contention_count}" != "20" ]; then
    stop_metrics_sampler
    echo "FATAL: oversell/integrity failure detected in ${label}: active=${contention_count}"
    exit 1
  fi

  local outbox_total outbox_pending
  outbox_total="$(docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -Atc "SELECT count(*) FROM events_schema.notification_outbox;")"
  outbox_pending="$(docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" exec -T postgres psql -U postgres -d "${DB_NAME}" -Atc "SELECT count(*) FROM events_schema.notification_outbox WHERE status = 'PENDIENTE';")"
  echo "${label} outbox_total=${outbox_total} outbox_pending=${outbox_pending} worker=${worker_enabled}" | tee -a "${RESULTS_DIR}/outbox-impact.txt"

  if [ "${run_stress}" = "true" ]; then
    reset_write_events
    run_k6 stress.js "${label}_stress" "${target_url}"
  fi

  sleep 4
  stop_metrics_sampler

  # Verify ZERO direct ecimycampus_app connections bypassed PgBouncer (172.30.0.10).
  local bypassed
  bypassed="$(awk -F',' '$2=="ecimycampus_app" && $3!="172.30.0.10" && $3!="local" {c++} END{print c+0}' "${RESULTS_DIR}/${label}.pg-activity.csv")"
  echo "${label} direct_app_connections_outside_pgbouncer=${bypassed}" | tee -a "${RESULTS_DIR}/integrity-checks.txt"
  if [ "${bypassed}" != "0" ]; then
    echo "FATAL: detected ${bypassed} ecimycampus_app connection(s) outside PgBouncer!"
    exit 1
  fi
}

echo "11) Running smoke & separate production rate-limit verification..."
start_backends 1 8 true
run_k6 smoke.js "smoke" "http://172.30.0.21:4000"
run_k6 rate-limit-check.js "rate-limit-check" "http://172.30.0.21:4000"

if [ "${PROFILE}" = "full" ]; then
  run_case "r1_cl8_worker_off" 1 8 false false
  run_case "r1_cl4_worker_on"  1 4 true  false
  run_case "r1_cl8_worker_on"  1 8 true  true
  run_case "r1_cl12_worker_on" 1 12 true false
  run_case "r2_cl8_worker_on"  2 8 true  true
fi

echo "12) Generating consolidated CSV and Markdown summary..."
node -e "
const fs = require('fs');
const path = require('path');
const dir = process.argv[1];
const files = fs.readdirSync(dir).filter(f => f.endsWith('.compact.json') && !f.startsWith('rate-limit')).sort();
const rows = [];
for (const f of files) {
  const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const rawFile = path.join(dir, f.replace('.compact.json', '.summary.json'));
  const raw = fs.existsSync(rawFile) ? JSON.parse(fs.readFileSync(rawFile, 'utf8')) : { metrics: {} };
  const metrics = raw.metrics || {};

  // Separate tagged sustained-phase metrics from aggregate run totals.
  let sustainedScenario = '', sustainedWindowS = '', sustainedReqs = '', sustainedRps = '', sustainedPairsRps = '';
  let sustainedP50 = '', sustainedP95 = '', sustainedP99 = '', sustainedMax = '', sustainedErrPct = '';
  const candidateScenario = s.scenario.endsWith('_reads')
    ? { scenarioName: 'sustained_50rps', windowS: 60, isPair: false }
    : s.scenario.endsWith('_writes')
      ? { scenarioName: 'sustained_writes', windowS: 45, isPair: true }
      : null;

  if (candidateScenario) {
    const durMetric = metrics['http_req_duration{scenario:' + candidateScenario.scenarioName + '}']?.values;
    const errMetric = metrics['unexpected_errors{scenario:' + candidateScenario.scenarioName + '}']?.values;
    sustainedScenario = candidateScenario.scenarioName;
    sustainedWindowS = candidateScenario.windowS;
    if (errMetric) {
      const reqCount = (errMetric.passes ?? 0) + (errMetric.fails ?? 0);
      sustainedReqs = reqCount;
      sustainedRps = (reqCount / candidateScenario.windowS).toFixed(2);
      sustainedPairsRps = candidateScenario.isPair ? (reqCount / 2 / candidateScenario.windowS).toFixed(2) : '';
      sustainedErrPct = ((errMetric.rate ?? 0) * 100).toFixed(2);
    }
    if (durMetric) {
      sustainedP50 = (durMetric.med ?? 0).toFixed(1);
      sustainedP95 = (durMetric['p(95)'] ?? 0).toFixed(1);
      sustainedP99 = (durMetric['p(99)'] ?? 0).toFixed(1);
      sustainedMax = (durMetric.max ?? 0).toFixed(1);
    }
  }

  const caseKey = s.scenario.replace(/_(reads|writes|stress)$/, '');
  let maxClWaiting = '', maxSvActive = '', maxWaitMs = '', maxPgApp = '';
  const poolsFile = path.join(dir, caseKey + '.pgbouncer-pools.csv');
  if (fs.existsSync(poolsFile)) {
    const lines = fs.readFileSync(poolsFile, 'utf8').trim().split(/\r?\n/);
    const hdr = (lines[0] || '').split(',');
    const idxWait = hdr.indexOf('cl_waiting');
    const idxSv = hdr.indexOf('sv_active');
    const idxMaxWait = hdr.indexOf('maxwait');
    const body = lines.slice(1).filter(Boolean);
    if (body.length > 0) {
      maxClWaiting = idxWait >= 0 ? Math.max(0, ...body.map(l => Number(l.split(',')[idxWait]) || 0)) : '';
      maxSvActive = idxSv >= 0 ? Math.max(0, ...body.map(l => Number(l.split(',')[idxSv]) || 0)) : '';
      maxWaitMs = idxMaxWait >= 0 ? Math.max(0, ...body.map(l => Number(l.split(',')[idxMaxWait]) || 0)) : '';
    }
  }
  const pgFile = path.join(dir, caseKey + '.pg-activity.csv');
  if (fs.existsSync(pgFile)) {
    const lines = fs.readFileSync(pgFile, 'utf8').trim().split(/\r?\n/).slice(1);
    const byTs = new Map();
    for (const l of lines) {
      const parts = l.split(',');
      if (parts[1] === 'ecimycampus_app') {
        const ts = parts[0];
        byTs.set(ts, (byTs.get(ts) || 0) + (Number(parts[4]) || 0));
      }
    }
    maxPgApp = byTs.size > 0 ? Math.max(0, ...byTs.values()) : 0;
  }
  rows.push({
    scenario: s.scenario,
    aggRequests: s.requests,
    aggRps: s.throughputRps.toFixed(2),
    aggP50: s.latencyMs.p50.toFixed(1),
    aggP95: s.latencyMs.p95.toFixed(1),
    aggP99: s.latencyMs.p99.toFixed(1),
    aggErrPct: (s.unexpectedErrorRate * 100).toFixed(2),
    c5xx: s.errors5xx,
    c429: s.rateLimited429,
    sustainedScenario,
    sustainedWindowS,
    sustainedReqs,
    sustainedRps,
    sustainedPairsRps,
    sustainedP50,
    sustainedP95,
    sustainedP99,
    sustainedMax,
    sustainedErrPct,
    maxClWaiting,
    maxSvActive,
    maxWaitMs,
    maxPgApp,
  });
}
const csvHeader = 'scenario,agg_requests,agg_rps,agg_p50_ms,agg_p95_ms,agg_p99_ms,agg_err_pct,5xx,429,sustained_scenario,sustained_window_s,sustained_requests,sustained_http_rps,sustained_pairs_rps,sustained_p50_ms,sustained_p95_ms,sustained_p99_ms,sustained_max_ms,sustained_err_pct,max_cl_waiting,max_sv_active,max_wait_s,max_pg_app_conns';
const csvBody = rows.map(r => [r.scenario,r.aggRequests,r.aggRps,r.aggP50,r.aggP95,r.aggP99,r.aggErrPct,r.c5xx,r.c429,r.sustainedScenario,r.sustainedWindowS,r.sustainedReqs,r.sustainedRps,r.sustainedPairsRps,r.sustainedP50,r.sustainedP95,r.sustainedP99,r.sustainedMax,r.sustainedErrPct,r.maxClWaiting,r.maxSvActive,r.maxWaitMs,r.maxPgApp].join(','));
fs.writeFileSync(path.join(dir, 'calibration-summary.csv'), [csvHeader, ...csvBody].join('\n') + '\n');

const sustainedRows = rows.filter(r => r.sustainedScenario);
const mdLines = [
  '# Resumen de calibración k6 + PgBouncer (PR-6.4)',
  '',
  '## 1. Fases sostenidas (métricas etiquetadas de k6)',
  '',
  '> Lecturas: \`sustained_50rps\` (50 req/s durante 60 s, excluye warmup de 15 s). Escrituras: \`sustained_writes\` (25 pares/s = 50 solicitudes HTTP/s durante 45 s, excluye ráfaga de contención de cupos).',
  '',
  '| Corrida | Sub-escenario k6 | Ventana (s) | Reqs | HTTP RPS | Pares/s | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) |',
  '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...sustainedRows.map(r => '| ' + [r.scenario,r.sustainedScenario,r.sustainedWindowS,r.sustainedReqs,r.sustainedRps,r.sustainedPairsRps || '—',r.sustainedP50,r.sustainedP95,r.sustainedP99,r.sustainedMax,r.sustainedErrPct].join(' | ') + ' |'),
  '',
  '## 2. Métricas agregadas por corrida (throughput agregado global)',
  '',
  '> El throughput agregado mezcla calentamiento, fase sostenida y, en escrituras, la ráfaga de contención de cupos (100 peticiones simultáneas sobre 1 fila). No debe interpretarse como throughput de fase sostenida.',
  '',
  '| Corrida | Reqs (agregado) | Throughput agregado (RPS) | P50 (ms) | P95 (ms) | P99 (ms) | Err (%) | 5xx | 429 | Max cl_waiting | Max sv_active | Max wait (s) | Max PG app |',
  '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...rows.map(r => '| ' + [r.scenario,r.aggRequests,r.aggRps,r.aggP50,r.aggP95,r.aggP99,r.aggErrPct,r.c5xx,r.c429,r.maxClWaiting,r.maxSvActive,r.maxWaitMs,r.maxPgApp].join(' | ') + ' |'),
];
fs.writeFileSync(path.join(dir, 'calibration-summary.md'), mdLines.join('\n') + '\n');
console.log(mdLines.join('\n'));
" "${RESULTS_DIR}"

if [ -f "${RESULTS_DIR}/k6-exit-codes.txt" ] && grep -vE 'exited with code 0$' "${RESULTS_DIR}/k6-exit-codes.txt" >/dev/null; then
  echo "FATAL: one or more k6 scenarios exited non-zero:"
  cat "${RESULTS_DIR}/k6-exit-codes.txt"
  exit 1
fi

echo "PR-6.4 load-test suite finished cleanly. Artifacts stored in ${RESULTS_DIR}."
