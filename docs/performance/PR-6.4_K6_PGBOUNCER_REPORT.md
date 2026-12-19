# Informe de pruebas de carga k6 y calibración de PgBouncer — PR-6.4

- **Repositorio:** `ECIMyCampus/eci-mycampus-backend`
- **Rama:** `perf/be-k6-pgbouncer-load-validation`
- **PR:** https://github.com/ECIMyCampus/eci-mycampus-backend/pull/47
- **Ejecución verificada:** GitHub Actions `Load Test (k6 + PgBouncer)` — Run [`50468031036`](https://github.com/ECIMyCampus/eci-mycampus-backend/actions/runs/50468031036) (HEAD `d6ea9039077d7f123c67017c686da8a53a83e991`, duración total `17m59s`)
- **Artefacto descargable:** `k6-load-test-reports`
- **Fecha de ejecución:** `2026-12-19T08:58:43Z`
- **Nota de trazabilidad:** las métricas de este informe provienen directamente del artefacto real del run `50468031036` (HEAD `d6ea9039077d7f123c67017c686da8a53a83e991`). El script `k6/run-calibration.sh` (paso 12) fue actualizado posteriormente solo en su generador de `calibration-summary.csv` / `calibration-summary.md` para emitir explícitamente métricas de fase sostenida separadas del throughput agregado.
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
| `rate-limit-check.js` (aislada, 1 usuario envía `101` peticiones) | **PASS** (`exit 0`) | `rl_observed_200=100`, `rl_observed_429=1`, `rl_observed_retry_after=1` (`checks: 2/2`, `0.51s`) |
| `smoke.js` (`5` VUs, `20s`, probes sin `Authorization` rotando `X-Forwarded-For`) | **PASS** (`exit 0`) | `1,760` reqs, throughput agregado `87.03 RPS`, `P50=6.2 ms`, `P95=14.7 ms`, `P99=25.2 ms`, `0` `5xx`, `0` `429` |

> **Hallazgo operativo real detectado durante `smoke.js` (run previo `50464844992`):** en `src/app.ts:274-295`, `checkPreAuthRateLimit` excluye correctamente `/health` y `/health/ready` cuando no llevan `Authorization`, pero el plugin global `@fastify/rate-limit` (`hook: 'preValidation'`) **no tiene `allowList` para esas dos sondas**. En un escenario real con una sola IP fija de sondeo superando `100 req/min` combinados entre `/health` y `/health/ready`, el backend respondería `429`. No se modificó `src/app.ts` en este PR por alcance; se recomienda evaluar una `allowList` dedicada en un PR correctivo separado.

---

## 4. Resultados completos de k6 — Run `50468031036` (`14/14` escenarios con `exit code 0`)

### 4.1 Fases sostenidas (métricas etiquetadas de k6 — base contractual SRS v3.0)

> Las métricas siguientes provienen directamente de las series etiquetadas `http_req_duration{scenario:...}` y `unexpected_errors{scenario:...}` de cada `*.summary.json`:
> - **Lecturas (`sustained_50rps`):** `50 req/s` constantes durante **`60 s`** (excluye el calentamiento previo de `15 s` de `10→50 req/s`).
> - **Escrituras (`sustained_writes`):** `25 pares/s` (`POST register` + `DELETE registration`), equivalentes a **`50 solicitudes HTTP/s`** constantes durante **`45 s`** (excluye la pausa de `5 s` y la ráfaga posterior de contención de cupos `100 → 20`).

| Corrida | Sub-escenario k6 | Réplicas | `connection_limit` | Worker | Ventana (s) | Reqs | HTTP RPS | Pares/s | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) |
| :--- | :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off_reads` | `sustained_50rps` | 1 | 8 | OFF | 60 | 3,000 | **50.00** | — | 6.8 | **10.7** | **16.2** | 41.9 | 0.00 |
| `r1_cl4_worker_on_reads` | `sustained_50rps` | 1 | 4 | ON | 60 | 3,001 | **50.02** | — | 6.8 | **10.8** | **15.0** | 37.3 | 0.00 |
| `r1_cl8_worker_on_reads` | `sustained_50rps` | 1 | 8 | ON | 60 | 3,001 | **50.02** | — | 6.8 | **10.4** | **14.1** | 45.0 | 0.00 |
| `r1_cl12_worker_on_reads` | `sustained_50rps` | 1 | 12 | ON | 60 | 3,001 | **50.02** | — | 6.9 | **10.7** | **14.9** | 33.1 | 0.00 |
| `r2_cl8_worker_on_reads` | `sustained_50rps` | **2** | 8 c/u | ON | 60 | 3,001 | **50.02** | — | 7.7 | **12.2** | **17.8** | 39.1 | 0.00 |
| `r1_cl8_worker_off_writes` | `sustained_writes` | 1 | 8 | OFF | 45 | 2,250 | **50.00** | **25.00** | 12.4 | **18.1** | **24.3** | 42.5 | 0.00 |
| `r1_cl4_worker_on_writes` | `sustained_writes` | 1 | 4 | ON | 45 | 2,252 | **50.04** | **25.02** | 12.9 | **25.4** | **40.2** | 62.2 | 0.00 |
| `r1_cl8_worker_on_writes` | `sustained_writes` | 1 | 8 | ON | 45 | 2,252 | **50.04** | **25.02** | 13.0 | **23.8** | **34.8** | 60.7 | 0.00 |
| `r1_cl12_worker_on_writes` | `sustained_writes` | 1 | 12 | ON | 45 | 2,250 | **50.00** | **25.00** | 13.0 | **24.0** | **34.8** | 67.4 | 0.00 |
| `r2_cl8_worker_on_writes` | `sustained_writes` | **2** | 8 c/u | ON | 45 | 2,252 | **50.04** | **25.02** | 13.7 | **27.9** | **45.2** | 92.2 | 0.00 |

### 4.2 Métricas agregadas por corrida (throughput agregado global)

> **Advertencia de lectura:** el throughput agregado de esta tabla mezcla calentamiento (`warmup`), fase sostenida y, en escrituras, la ráfaga posterior de contención de cupos (`capacity_contention`: `100` peticiones simultáneas sobre una única fila). **No debe interpretarse como el throughput de la fase sostenida.**

| Escenario | Réplicas | `connection_limit` | Worker | Duración (s) | Reqs (agregado) | Throughput agregado (RPS) | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) | 5xx | 429 | Exit |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `smoke` | 1 | 8 | ON | 20.2 | 1,760 | 87.03 | 6.2 | 14.7 | 25.2 | 54.9 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_off_reads` | 1 | 8 | OFF | 75.0 | 3,449 | 45.99 | 6.9 | 10.9 | 16.5 | 41.9 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_off_writes` | 1 | 8 | OFF | 50.5 | 2,350 | 46.58 | 12.5 | 25.7 | 289.0 | 298.7 | 0.00 | 0 | 0 | 0 |
| `r1_cl4_worker_on_reads` | 1 | 4 | ON | 75.0 | 3,451 | 46.01 | 6.9 | 11.0 | 16.6 | 47.2 | 0.00 | 0 | 0 | 0 |
| `r1_cl4_worker_on_writes` | 1 | 4 | ON | 50.6 | 2,352 | 46.50 | 13.1 | 41.5 | 420.7 | 430.7 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_reads` | 1 | 8 | ON | 75.0 | 3,451 | 46.01 | 6.9 | 10.7 | 14.8 | 45.0 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_writes` | 1 | 8 | ON | 50.6 | 2,352 | 46.48 | 13.1 | 36.6 | 400.2 | 463.5 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_stress` | 1 | 8 | ON | 130.0 | 9,390 | 72.23 | 10.5 | 36.0 | 60.1 | 152.2 | 0.00 | 0 | 0 | 0 |
| `r1_cl12_worker_on_reads` | 1 | 12 | ON | 75.0 | 3,450 | 45.99 | 7.0 | 11.0 | 15.4 | 33.1 | 0.00 | 0 | 0 | 0 |
| `r1_cl12_worker_on_writes` | 1 | 12 | ON | 50.6 | 2,350 | 46.48 | 13.2 | 35.8 | 389.6 | 418.2 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_reads` | **2** | 8 c/u | ON | 75.0 | 3,451 | 46.00 | 7.8 | 12.2 | 18.3 | 39.1 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_writes` | **2** | 8 c/u | ON | 50.5 | 2,352 | 46.58 | 13.8 | 48.0 | 323.6 | 364.3 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_stress` | **2** | 8 c/u | ON | 130.0 | 9,390 | 72.23 | 11.6 | 44.1 | 90.9 | 356.9 | 0.00 | 0 | 0 | 0 |

### 4.3 Integridad de contención de cupos (100 solicitudes simultáneas por 20 cupos)

| Caso | `contention_201` | `contention_409` | Registros activos en PostgreSQL | Esperado | Sobrecupo |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `r1_cl8_worker_off` | 20 | 80 | 20 | 20 | NO |
| `r1_cl4_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r1_cl8_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r1_cl12_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r2_cl8_worker_on` | 20 | 80 | 20 | 20 | NO |

> **Contraste entre fase sostenida y cola agregada en `*_writes`:** el `P99` agregado de `289.0–420.7 ms` contrasta con el `P99` de la fase sostenida `sustained_writes` (`24.3–45.2 ms`). Esto confirma que la cola alta de las corridas agregadas pertenece exclusivamente a la serialización de `100` peticiones simultáneas sobre la misma fila en `capacity_contention`, y no a saturación de PgBouncer ni del pool Prisma.

---

## 5. Telemetría de PgBouncer (`SHOW POOLS` / `SHOW STATS`) y `pg_stat_activity`

| Caso | Muestras | `max cl_active` | `max cl_waiting` | `max sv_active` | `max sv_idle` | `maxwait_us` | `max PG app`¹ | Δ `total_xact` | Δ `total_query` | Δ `total_wait_time` (µs) | `avg_xact_time` (µs) | `avg_query_time` (µs) | `client/server parse` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off` | 51 | 8 | **0** | 1 | 8 | **0** | 8 | 14,769 | 180,813 | 2,266 | 3,067 | 119 | `0 / 0` |
| `r1_cl4_worker_on` | 50 | 4 | **0** | 4 | 8 | **0** | 8¹ | 18,827 | 227,250 | 0 | 5,010 | 134 | `0 / 0` |
| `r1_cl8_worker_on` | 99 | 8 | **0** | 7 | 8 | **0** | 8 | 45,743 | 593,353 | 2,260 | 5,765 | 221 | `0 / 0` |
| `r1_cl12_worker_on` | 50 | 12 | **0** | 5 | 12 | **0** | 12 | 18,844 | 226,970 | 52,416 | 3,931 | 149 | `0 / 0` |
| `r2_cl8_worker_on` | 98 | 16 | **0** | 10 | 16 | **0** | 16 | 48,888 | 624,086 | 160,550 | 7,106 | 298 | `0 / 0` |

¹ En `r1_cl4_worker_on`, `max sv_active` fue exactamente **`4`**; el valor `max PG app = 8` (en estado `idle`) proviene de conexiones servidor precalentadas conservadas por PgBouncer tras finalizar el caso previo (`r1_cl8_worker_off`) dentro de `server_idle_timeout` por defecto (`600 s`).

- **Cero prepared statements filtrados en modo transacción:** `total_client_parse_count = 0` y `total_server_parse_count = 0` durante más de `1,852,000` consultas acumuladas (`pgbouncer=true`, `MAX_PREPARED_STATEMENTS=0`).
- **Cero saturación de cola:** `cl_waiting = 0` y `maxwait_us = 0` en todas las muestras.

---

## 6. Impacto conjunto: HTTP + Worker in-process del Outbox (`worker_off` vs `worker_on`) y 1 vs 2 réplicas reales

| Caso | Réplicas | `connection_limit` | Worker | Outbox total | Outbox pendiente al cierre de `writes` | Procesadas en ~50 s | `sustained_writes` P50 / P95 / P99 (ms) | `agg_writes` P95 (ms) | `avg_xact_time` (µs) |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off` | 1 | 8 | OFF | 2,270 | 2,270 | **0** (0.0 %) | 12.4 / 18.1 / 24.3 | 25.7 | 3,067 |
| `r1_cl4_worker_on` | 1 | 4 | ON | 2,272 | 584 | **1,688** (74.3 %) | 12.9 / 25.4 / 40.2 | 41.5 | 5,010 |
| `r1_cl8_worker_on` | 1 | 8 | ON | 2,272 | 569 | **1,703** (75.0 %) | 13.0 / 23.8 / 34.8 | 36.6 | 5,765 |
| `r1_cl12_worker_on` | 1 | 12 | ON | 2,270 | 575 | **1,695** (74.7 %) | 13.0 / 24.0 / 34.8 | 35.8 | 3,931 |
| `r2_cl8_worker_on` | **2** | 8 c/u | ON | 2,272 | **0** | **2,272** (100.0 %) | 13.7 / 27.9 / 45.2 | 48.0 | 7,106 |

**Conclusiones medidas:**

1. **Impacto del Worker in-process compartiendo el mismo pool Prisma (`r1_cl8_worker_off` → `r1_cl8_worker_on`):**
   - El tráfico de lectura sostenido (`sustained_50rps`) no sufre degradación (`P95` `10.7` → `10.4 ms`; `P99` `16.2` → `14.1 ms`).
   - En escrituras sostenidas (`sustained_writes`), `P50` sube apenas `+0.6 ms` (`12.4` → `13.0 ms`), `P95` sube `+5.7 ms` (`18.1` → `23.8 ms`) y `P99` sube `+10.5 ms` (`24.3` → `34.8 ms`), **drenando simultáneamente `1,703` notificaciones del Outbox (`75.0 %`)** — menos del `5 %` del presupuesto `P95 <= 500 ms`.
2. **Escalado real con 2 réplicas detrás de Nginx (`r1_cl8_worker_on` → `r2_cl8_worker_on`):**
   - Las dos instancias independientes de Fastify comparten PgBouncer (`max_cl_active=16`, `max_sv_active=10`, `max PG app=16`, `0` errores de coordinación), drenan el **`100 %` (`2,272/2,272`)** del Outbox en paralelo mediante `FOR UPDATE SKIP LOCKED` y mantienen `contention=20/20` sin sobrecupos.
   - El incremento acotado en latencia (`sustained_50rps` `P95` `10.4` → `12.2 ms`; `sustained_writes` `P95` `23.8` → `27.9 ms`; `stress` `P95` `36.0` → `44.1 ms`) es consistente con el salto HTTP adicional del proxy Nginx y la coordinación de locks entre dos réplicas en la misma CPU de 4 núcleos.

---

## 7. Contraste contra el SRS v3.0

| Requisito SRS v3.0 | Umbral contractual | Mejor / peor valor medido en CI (`50468031036`) | Estado en entorno de pruebas |
| :--- | :--- | :--- | :---: |
| **MC-RNF-05** (`sustained_50rps`: 50 req/s × 60 s, 200+ eventos activos) | `P95 <= 350 ms`, `P99 <= 500 ms` | `P95: 10.4–12.2 ms`, `P99: 14.1–17.8 ms` (`50.00–50.02 req/s`, `220` eventos) | **PASS** (holgura > 28×) |
| **MC-RNF-05** (`sustained_writes`: 25 pares/s = 50 HTTP req/s × 45 s) | `P95 <= 500 ms` | `P95: 18.1–27.9 ms`, `P99: 24.3–45.2 ms` (`50.00–50.04 HTTP req/s`) | **PASS** (holgura > 17×) |
| **MC-RNF-05** (`stress` escalonado 25→100→10 req/s) | `P95 <= 350 ms`, `P99 <= 500 ms` | `P95: 36.0–44.1 ms`, `P99: 60.1–90.9 ms` (agregado `72.23 RPS`) | **PASS** (holgura > 5×) |
| **MC-RNF-03** (≥ 300 usuarios lógicos, 5xx < 1 %) | `5xx < 1 %`, sin degradación de `P95` | `0` `5xx` (`0.00 %`), `320` estudiantes + `6` admins | **PASS** |
| **MC-RNF-05** (`ETag` en rutas públicas `/campus/*`) | Presente en `/api/v1/campus/buildings` | Verificado en `smoke` (`100 %` de respuestas) | **PASS** |

---

## 8. Recomendaciones de calibración (sin modificar producción en PR-6.4)

1. **`PRISMA_CONNECTION_LIMIT=8` por réplica** resulta el punto equilibrado frente a `4` y `12`:
   - `4` elevó ligeramente `sustained_writes` (`P95` `25.4` vs `23.8 ms`, `P99` `40.2` vs `34.8 ms`) y deja menor margen para ráfagas con jobs periódicos + worker in-process + HTTP en paralelo.
   - `12` no mejoró `sustained_writes` (`P95` `24.0` vs `23.8 ms`, `P99` `34.8` vs `34.8 ms`) ni `sustained_50rps` (`P95` `10.7` vs `10.4 ms`), pero incrementó `max PG app` un `50 %` (`8` → `12`) y elevó `Δ total_wait_time` en picos de conexión (`52,416 µs` vs `2,260 µs`).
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
