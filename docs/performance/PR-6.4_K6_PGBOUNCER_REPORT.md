# Informe de pruebas de carga k6 y calibración de PgBouncer — PR-6.4

- **Repositorio:** `ECIMyCampus/eci-mycampus-backend`
- **Rama:** `perf/be-k6-pgbouncer-load-validation`
- **PR:** https://github.com/ECIMyCampus/eci-mycampus-backend/pull/47
- **Ejecución verificada:** GitHub Actions `Load Test (k6 + PgBouncer)` — Run [`50466304310`](https://github.com/ECIMyCampus/eci-mycampus-backend/actions/runs/50466304310) (commit `fef88af18daa8c997b5dac4a41c96d8ebd8daaf4`, duración total `17m51s`)
- **Artefacto descargable:** `k6-load-test-reports`
- **Fecha de ejecución:** `2026-12-19T08:39:06Z`
- **Objetivo:** Validar rendimiento, concurrencia, aislamiento estricto de PostgreSQL vía PgBouncer (`:6432`), impacto del worker in-process del Transactional Outbox y calibración de `connection_limit` con 1 y 2 réplicas reales del backend.

---

## 1. Entorno de ejecución y advertencia metodológica

> **Distinción obligatoria entre runner de CI y producción:** las mediciones de este informe provienen de un runner efímero de GitHub Actions con red Docker local (`172.30.0.0/24`), sin latencia WAN, sin Azure Front Door real, sin Azure Database for PostgreSQL Flexible Server administrado y sin tráfico real de Microsoft Entra ID ni Resend. **Estos resultados demuestran ausencia de cuellos de botella de código, serialización correcta de cupos, aislamiento real de red y estabilidad del pooling en condiciones de laboratorio**, pero **no sustituyen una garantía de rendimiento ni un soak test en el entorno productivo de Azure**.

| Componente | Especificación verificada |
| :--- | :--- |
| Runner GitHub Actions | `4 vCPU`, `15 GiB RAM` (`13 GiB` disponibles), `Intel(R) Xeon(R) 6975P-C`, Docker `29.4.2` |
| PostgreSQL | `postgres:16-alpine` (`max_connections=100`, `shared_buffers=256MB`, `hba_file=/etc/postgresql/pg_hba.loadtest.conf`) |
| PgBouncer | `edoburu/pgbouncer:v1.26.1-p0` (`POOL_MODE=transaction`, `DEFAULT_POOL_SIZE=40`, `MAX_CLIENT_CONN=500`, `MAX_PREPARED_STATEMENTS=0`, `SERVER_RESET_QUERY=DISCARD ALL`, `AUTH_TYPE=hba`) |
| Backend | Imagen de producción `eci-mycampus-backend:loadtest` (`NODE_ENV=production`, `TRUST_PROXY=true`, **límites de rate limiting reales de producción sin overrides**) |
| Balanceador (2 réplicas) | `nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10` (round-robin entre `172.30.0.21:4000` y `172.30.0.22:4000`) |
| Generador de carga | `grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276` |
| Datos sembrados | `220` eventos activos publicados (`availableCapacity=5000`), `1` evento de contención (`maxCapacity=availableCapacity=20`), `320` estudiantes y `6` administradores (para respetar el límite real `60 req/min/admin`) |

---

## 2. Verificación real de `pg_hba.conf` y aislamiento PostgreSQL `:5432` vs PgBouncer `:6432`

### 2.1 `pg_hba.loadtest.conf` aplicado en el contenedor activo

Consultas ejecutadas directamente contra PostgreSQL 16 en ejecución (`pg-hba-verification.txt`):

- `SHOW hba_file;` → **`/etc/postgresql/pg_hba.loadtest.conf`**
- Reglas con `error IS NOT NULL` → **`0`**

| Línea | Tipo | Base de datos | Rol | Dirección / Máscara | Método | Error |
| ---: | :--- | :--- | :--- | :--- | :--- | :--- |
| 6 | `local` | `{all}` | `{postgres}` | — | `trust` | — |
| 7 | `local` | `{all}` | `{all}` | — | `scram-sha-256` | — |
| 10 | `host` | `{ecimycampus_loadtest}` | `{ecimycampus_app}` | `172.30.0.10 / 255.255.255.255` | `scram-sha-256` | — |
| 12 | `host` | `{all}` | `{ecimycampus_app}` | `0.0.0.0 / 0.0.0.0` | `reject` | — |
| 13 | `host` | `{all}` | `{ecimycampus_app}` | `:: / ::` | `reject` | — |
| 16 | `host` | `{ecimycampus_loadtest}` | `{ecimycampus_migrator}` | `172.30.0.0 / 255.255.255.0` | `scram-sha-256` | — |
| 17 | `host` | `{ecimycampus_loadtest}` | `{ecimycampus_ops}` | `172.30.0.0 / 255.255.255.0` | `scram-sha-256` | — |
| 20 | `host` | `{all}` | `{postgres}` | `127.0.0.1 / 255.255.255.255` | `scram-sha-256` | — |
| 21 | `host` | `{all}` | `{postgres}` | `172.30.0.0 / 255.255.255.0` | `scram-sha-256` | — |
| 24 | `host` | `{all}` | `{all}` | `0.0.0.0 / 0.0.0.0` | `reject` | — |
| 25 | `host` | `{all}` | `{all}` | `:: / ::` | `reject` | — |

### 2.2 Prueba negativa y positiva de conectividad (`isolation-proof.txt`)

- **Prueba negativa (`ecimycampus_app` directo a PostgreSQL `172.30.0.5:5432`):**
  ```text
  psql: error: connection to server at "172.30.0.5", port 5432 failed:
  FATAL:  pg_hba.conf rejects connection for host "172.30.0.2", user "ecimycampus_app", database "ecimycampus_loadtest", no encryption
  PASS: ecimycampus_app REJECTED by PostgreSQL pg_hba.conf on direct :5432.
  ```
- **Prueba positiva (`ecimycampus_app` vía PgBouncer `172.30.0.10:6432`):**
  ```text
  ecimycampus_app:5432
  PASS: ecimycampus_app connected cleanly via PgBouncer :6432.
  ```
- **Auditoría continua durante carga (`pg_stat_activity`):** `direct_app_connections_outside_pgbouncer=0` en los **5 casos** ejecutados.

---

## 3. Separación de rate limiting y pruebas de carga

Las pruebas de carga operan con los límites reales de producción intactos (sin overrides en `docker-compose.loadtest.yml` ni en `src/config/env.ts`).

| Prueba | Resultado | Evidencia |
| :--- | :--- | :--- |
| `rate-limit-check.js` (aislada, 1 usuario envía `101` peticiones) | **PASS** (`exit 0`) | `rl_observed_200=100`, `rl_observed_429=1`, `rl_observed_retry_after=1` (`checks: 2/2`, `0.49s`) |
| `smoke.js` (`5` VUs, `20s`, probes sin `Authorization` rotando `X-Forwarded-For`) | **PASS** (`exit 0`) | `1,788` reqs, `88.72 RPS`, `P50=5.6 ms`, `P95=11.2 ms`, `P99=18.7 ms`, `0` `5xx`, `0` `429` |

> **Hallazgo operativo real detectado durante `smoke.js` (run previo `50464844992`):** en `src/app.ts:274-295`, `checkPreAuthRateLimit` excluye correctamente `/health` y `/health/ready` cuando no llevan `Authorization`, pero el plugin global `@fastify/rate-limit` (`hook: 'preValidation'`) **no tiene `allowList` para esas dos sondas**. En un escenario real con una sola IP fija de sondeo superando `100 req/min` combinados entre `/health` y `/health/ready`, el backend respondería `429`. No se modificó `src/app.ts` en este PR por alcance; se recomienda evaluar una `allowList` dedicada en un PR correctivo separado.

---

## 4. Resultados completos de k6 (`14/14` escenarios con `exit code 0`)

### 4.1 Latencia, throughput y errores por escenario

| Escenario | Réplicas | `connection_limit` | Worker | Duración (s) | Reqs | RPS | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) | 5xx | 429 | Exit |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `smoke` | 1 | 8 | ON | 20.2 | 1,788 | 88.72 | 5.6 | 11.2 | 18.7 | 51.0 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_off_reads` | 1 | 8 | OFF | 75.0 | 3,451 | 46.01 | 5.8 | 9.4 | 13.3 | 25.9 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_off_writes` | 1 | 8 | OFF | 50.6 | 2,352 | 46.50 | 10.7 | 22.5 | 420.0 | 456.6 | 0.00 | 0 | 0 | 0 |
| `r1_cl4_worker_on_reads` | 1 | 4 | ON | 75.0 | 3,451 | 46.01 | 5.4 | 8.9 | 12.8 | 28.2 | 0.00 | 0 | 0 | 0 |
| `r1_cl4_worker_on_writes` | 1 | 4 | ON | 50.6 | 2,352 | 46.52 | 10.8 | 34.0 | 373.5 | 394.4 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_reads` | 1 | 8 | ON | 75.0 | 3,450 | 45.99 | 5.5 | 9.2 | 12.9 | 29.3 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_writes` | 1 | 8 | ON | 50.4 | 2,350 | 46.62 | 11.0 | 34.3 | 280.6 | 300.0 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_stress` | 1 | 8 | ON | 130.0 | 9,390 | 72.23 | 9.5 | 29.1 | 49.4 | 100.9 | 0.00 | 0 | 0 | 0 |
| `r1_cl12_worker_on_reads` | 1 | 12 | ON | 75.0 | 3,451 | 46.01 | 5.5 | 9.0 | 12.7 | 37.5 | 0.00 | 0 | 0 | 0 |
| `r1_cl12_worker_on_writes` | 1 | 12 | ON | 50.6 | 2,352 | 46.45 | 10.5 | 33.1 | 435.0 | 455.6 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_reads` | **2** | 8 c/u | ON | 75.0 | 3,450 | 45.99 | 5.8 | 9.6 | 14.0 | 29.8 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_writes` | **2** | 8 c/u | ON | 50.6 | 2,350 | 46.41 | 11.1 | 35.0 | 404.2 | 516.4 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_stress` | **2** | 8 c/u | ON | 130.0 | 9,391 | 72.23 | 9.8 | 34.5 | 62.6 | 142.7 | 0.00 | 0 | 0 | 0 |

### 4.2 Integridad de contención de cupos (100 solicitudes simultáneas por 20 cupos)

| Caso | `contention_201` | `contention_409` | Registros activos en PostgreSQL | Esperado | Sobrecupo |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `r1_cl8_worker_off` | 20 | 80 | 20 | 20 | NO |
| `r1_cl4_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r1_cl8_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r1_cl12_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r2_cl8_worker_on` | 20 | 80 | 20 | 20 | NO |

> **Nota sobre la cola P99 en `*_writes`:** el `P99` de `280.6–435.0 ms` (frente a `P95` de `22.5–35.0 ms`) corresponde exclusivamente a la ráfaga simultánea de `100` peticiones compitiendo por el bloqueo de fila de un único evento (`Evento Contención Cupos PR-6.4`). En `stress` (tráfico repartido sobre múltiples eventos a `72.23 RPS`), el `P99` se mantiene en `49.4 ms` (1 réplica) y `62.6 ms` (2 réplicas).

---

## 5. Telemetría de PgBouncer (`SHOW POOLS` / `SHOW STATS`) y `pg_stat_activity`

| Caso | Muestras | `max cl_active` | `max cl_waiting` | `max sv_active` | `max sv_idle` | `maxwait_us` | `max PG app`¹ | Δ `total_xact` | Δ `total_query` | Δ `total_wait_time` (µs) | `avg_xact_time` (µs) | `avg_query_time` (µs) | `client/server parse` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off` | 51 | 8 | **0** | 8 | 8 | **0** | 8 | 14,778 | 180,557 | 8,037 | 2,890 | 112 | `0 / 0` |
| `r1_cl4_worker_on` | 51 | 4 | **0** | 4 | 8 | **0** | 8¹ | 18,865 | 227,289 | 0 | 4,508 | 120 | `0 / 0` |
| `r1_cl8_worker_on` | 101 | 8 | **0** | 6 | 8 | **0** | 8 | 45,857 | 595,210 | 1,949 | 5,028 | 184 | `0 / 0` |
| `r1_cl12_worker_on` | 51 | 12 | **0** | 6 | 12 | **0** | 12 | 18,880 | 227,506 | 82,122 | 3,591 | 135 | `0 / 0` |
| `r2_cl8_worker_on` | 101 | 16 | **0** | 16 | 16 | **0** | 16 | 48,871 | 624,143 | 73,822 | 5,819 | 226 | `0 / 0` |

¹ En `r1_cl4_worker_on`, `max sv_active` fue exactamente **`4`**; el valor `max PG app = 8` (en estado `idle`) proviene de conexiones servidor precalentadas conservadas por PgBouncer tras finalizar el caso previo (`r1_cl8_worker_off`) dentro de `server_idle_timeout` por defecto (`600 s`).

- **Cero prepared statements filtrados en modo transacción:** `total_client_parse_count = 0` y `total_server_parse_count = 0` durante más de `1,850,000` consultas acumuladas (`pgbouncer=true`, `MAX_PREPARED_STATEMENTS=0`).
- **Cero saturación de cola:** `cl_waiting = 0` y `maxwait_us = 0` en todas las muestras.

---

## 6. Impacto conjunto: HTTP + Worker in-process del Outbox (`worker_off` vs `worker_on`) y 1 vs 2 réplicas reales

| Caso | Réplicas | `connection_limit` | Worker | Outbox total | Outbox pendiente al cierre de `writes` | Procesadas en ~50 s | `writes` P50 / P95 (ms) | `avg_xact_time` (µs) |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off` | 1 | 8 | OFF | 2,272 | 2,272 | **0** (0.0 %) | 10.7 / 22.5 | 2,890 |
| `r1_cl4_worker_on` | 1 | 4 | ON | 2,272 | 557 | **1,715** (75.5 %) | 10.8 / 34.0 | 4,508 |
| `r1_cl8_worker_on` | 1 | 8 | ON | 2,270 | 554 | **1,716** (75.6 %) | 11.0 / 34.3 | 5,028 |
| `r1_cl12_worker_on` | 1 | 12 | ON | 2,272 | 546 | **1,726** (76.0 %) | 10.5 / 33.1 | 3,591 |
| `r2_cl8_worker_on` | **2** | 8 c/u | ON | 2,270 | **0** | **2,270** (100.0 %) | 11.1 / 35.0 | 5,819 |

**Conclusiones medidas:**

1. **Impacto del Worker in-process compartiendo el mismo pool Prisma (`r1_cl8_worker_off` → `r1_cl8_worker_on`):**
   - El tráfico de lectura no sufre degradación (`P95` `9.4 ms` → `9.2 ms`; `P99` `13.3 ms` → `12.9 ms`).
   - En escrituras, `P50` sube apenas `+0.3 ms` (`10.7` → `11.0 ms`) y `P95` sube `+11.8 ms` (`22.5` → `34.3 ms`), **drenando simultáneamente `1,716` notificaciones del Outbox (`75.6 %`)** — menos del `7 %` del presupuesto `P95 <= 500 ms`.
2. **Escalado real con 2 réplicas detrás de Nginx (`r1_cl8_worker_on` → `r2_cl8_worker_on`):**
   - Las dos instancias independientes de Fastify comparten PgBouncer (`max_cl_active=16`, `max_sv_active=16`, `max PG app=16`, `0` errores de coordinación), drenan el **`100 %` (`2,270/2,270`)** del Outbox en paralelo mediante `FOR UPDATE SKIP LOCKED` y mantienen `contention=20/20` sin sobrecupos.
   - El salto mínimo en latencia (`stress` `P95` `29.1` → `34.5 ms`, `P99` `49.4` → `62.6 ms`) es consistente con el salto HTTP adicional del proxy Nginx y la coordinación de locks entre dos réplicas en la misma CPU de 4 núcleos.

---

## 7. Contraste contra el SRS v3.0

| Requisito SRS v3.0 | Umbral contractual | Mejor / peor valor medido en CI | Estado en entorno de pruebas |
| :--- | :--- | :--- | :---: |
| **MC-RNF-05** (lecturas @ ~50 RPS, 200+ eventos activos) | `P95 <= 350 ms`, `P99 <= 500 ms` | `P95: 8.9–9.6 ms`, `P99: 12.7–14.0 ms` (`46 RPS`, `220` eventos) | **PASS** (holgura > 35×) |
| **MC-RNF-05** (escrituras piloto concurrentes) | `P95 <= 500 ms` | `P95: 22.5–35.0 ms` (`46.4–46.6 RPS`) | **PASS** (holgura > 14×) |
| **MC-RNF-05** (`stress` sostenido) | `P95 <= 350 ms`, `P99 <= 500 ms` | `P95: 29.1–34.5 ms`, `P99: 49.4–62.6 ms` (`72.23 RPS`) | **PASS** (holgura > 7×) |
| **MC-RNF-03** (≥ 300 usuarios lógicos, 5xx < 1 %) | `5xx < 1 %`, sin degradación de `P95` | `0` `5xx` (`0.00 %`), `320` estudiantes + `6` admins | **PASS** |
| **MC-RNF-05** (`ETag` en rutas públicas `/campus/*`) | Presente en `/api/v1/campus/buildings` | Verificado en `smoke` (`100 %` de respuestas) | **PASS** |

---

## 8. Recomendaciones de calibración (sin modificar producción en PR-6.4)

1. **`PRISMA_CONNECTION_LIMIT=8` por réplica** resulta el punto equilibrado frente a `4` y `12`:
   - `4` no redujo latencia de lectura/escritura y deja menor margen para ráfagas con jobs periódicos + worker in-process + HTTP en paralelo.
   - `12` no mejoró throughput ni `P95` (`33.1 ms` vs `34.3 ms`) pero incrementó `max PG app` un `50 %` (`8` → `12`) y elevó `Δ total_wait_time` en picos de conexión (`82,122 µs` vs `1,949 µs`).
2. **Dimensionamiento de PgBouncer respecto a réplicas:** mantener `DEFAULT_POOL_SIZE` >= `N_replicas × connection_limit + margen` (p. ej. para 2 réplicas × `8` = `16`, `DEFAULT_POOL_SIZE=40` ofrece margen holgado y se mantiene muy por debajo de `max_connections=100`, preservando cupo para `migrator` y `ops`).
3. **Seguimiento recomendado (fuera del alcance de PR-6.4):**
   - Evaluar `allowList` en el plugin global `@fastify/rate-limit` (`src/app.ts:274`) para `/health` y `/health/ready` sin `Authorization`, alineándolo con `checkPreAuthRateLimit`.
   - Ejecutar un soak test en staging de Azure con latencia WAN real, proveedor SMTP real (o sandbox) y Azure Database for PostgreSQL Flexible Server antes de declarar SLA productivos definitivos.
   - Añadir `SHOW STATS` / `SHOW POOLS` a alertas de observabilidad productiva (`cl_waiting > 0` sostenido, `maxwait > 1s`, `avg_xact_time` anómalo).

---

## 9. Archivos agregados en PR-6.4

- `docker-compose.loadtest.yml`
- `k6/pg_hba.loadtest.conf`
- `k6/nginx.loadtest.conf`
- `k6/seed-loadtest.ts`
- `k6/lib/config.js`
- `k6/smoke.js`
- `k6/rate-limit-check.js`
- `k6/reads.js`
- `k6/writes.js`
- `k6/stress.js`
- `k6/run-calibration.sh`
- `.github/workflows/load-test.yml`
- `docs/performance/PR-6.4_K6_PGBOUNCER_REPORT.md`

No se modificaron `src/`, `prisma/`, `package.json`, `docker-compose.yml` base, `.github/workflows/ci.yml`, `.github/workflows/security.yml` ni el frontend.
