# Informe de pruebas de carga k6 y calibración de PgBouncer — PR-6.4

- **Repositorio:** `ECIMyCampus/eci-mycampus-backend`
- **Rama:** `perf/be-k6-pgbouncer-load-validation`
- **PR:** https://github.com/ECIMyCampus/eci-mycampus-backend/pull/47
- **Ejecución verificada:** GitHub Actions `Load Test (k6 + PgBouncer)` — Run [`50528981548`](https://github.com/ECIMyCampus/eci-mycampus-backend/actions/runs/50528981548) (HEAD `52bc13544f9b50c8d8dec136c56fa4075ba012ac`, duración total `18m21s`)
- **Artefacto descargable:** `k6-load-test-reports` — ID **`17326733572`** (`70,334` bytes, `sha256:3163c917b24c0f49082b9d92cddfa10cd4fdee6b4a64c75608b4d322b0fd91c3`)
- **Fecha de ejecución:** `2026-12-19T19:19:46Z`
- **Trazabilidad:** el `100 %` de las tablas, métricas y conclusiones de este informe provienen exclusivamente de los archivos originales del artefacto **`17326733572`** (run `50528981548`). No se reutilizan métricas de ejecuciones previas.
- **Objetivo:** Validar rendimiento, concurrencia, aislamiento estricto de PostgreSQL vía PgBouncer (`:6432`), impacto del worker in-process del Transactional Outbox y calibración de `connection_limit` con 1 y 2 réplicas reales del backend.

---

## 1. Entorno de ejecución y advertencia metodológica

> **Distinción obligatoria entre runner de CI y producción:** las mediciones de este informe provienen de un runner efímero de GitHub Actions con red Docker local (`172.30.0.0/24`), sin latencia WAN, sin Azure Front Door real, sin Azure Database for PostgreSQL Flexible Server administrado y sin tráfico real de Microsoft Entra ID ni Resend. Además, PostgreSQL, PgBouncer, 1 o 2 instancias Node.js, Nginx y k6 comparten las mismas `4 vCPU`. **Estos resultados demuestran ausencia de errores de servidor, serialización correcta de cupos, aislamiento real de red y estabilidad del pooling en laboratorio**, pero **no sustituyen una garantía de rendimiento ni un soak test en staging/producción de Azure**.

| Componente | Especificación verificada (`runner-hardware.txt`) |
| :--- | :--- |
| Runner GitHub Actions | `4 vCPU`, `15 GiB RAM` (`14 GiB` disponibles), `AMD EPYC 9V74 80-Core Processor`, Docker `29.4.2` |
| PostgreSQL | `postgres:16-alpine` (`max_connections=100`, `shared_buffers=256MB`, `hba_file=/etc/postgresql/pg_hba.loadtest.conf`) |
| PgBouncer | `edoburu/pgbouncer:v1.26.1-p0` (`POOL_MODE=transaction`, `DEFAULT_POOL_SIZE=40`, `MAX_CLIENT_CONN=500`, `MAX_PREPARED_STATEMENTS=0`, `SERVER_RESET_QUERY=DISCARD ALL`, `AUTH_TYPE=hba`) |
| Backend | Imagen de producción `eci-mycampus-backend:loadtest` (`NODE_ENV=production`, `TRUST_PROXY=true`, **límites de rate limiting reales de producción sin overrides**) |
| Balanceador (2 réplicas) | `nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10` (round-robin entre `172.30.0.21:4000` y `172.30.0.22:4000`) |
| Generador de carga | `grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276` |
| Datos sembrados | `220` eventos activos publicados (`availableCapacity=5000`), `1` evento de contención (`maxCapacity=availableCapacity=20`), `320` estudiantes y `6` administradores (para respetar el límite real `60 req/min/admin`) |

---

## 2. Verificación real de `pg_hba.conf` y aislamiento PostgreSQL `:5432` vs PgBouncer `:6432`

### 2.1 `pg_hba.loadtest.conf` aplicado en el contenedor activo (`pg-hba-verification.txt`)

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
- **Auditoría continua durante carga (`integrity-checks.txt`):** `direct_app_connections_outside_pgbouncer=0` en los **5 casos** ejecutados.

---

## 3. Separación de rate limiting y pruebas de carga

Las pruebas de carga operan con los límites reales de producción intactos (sin overrides en `docker-compose.loadtest.yml` ni en `src/config/env.ts`).

| Prueba | Resultado | Evidencia (`50528981548`) |
| :--- | :--- | :--- |
| `rate-limit-check.js` (aislada, 1 usuario envía `101` peticiones) | **PASS** (`exit 0`) | `rl_observed_200=100`, `rl_observed_429=1`, `rl_observed_retry_after=1` (`checks: 2/2`, `0.56s`) |
| `smoke.js` (`5` VUs, `20s`, probes sin `Authorization` rotando `X-Forwarded-For`) | **PASS** (`exit 0`) | `1,740` reqs, throughput agregado `86.12 RPS`, `P50=6.3 ms`, `P90=14.0 ms`, `P95=19.1 ms`, `P99=31.6 ms`, `Max=75.5 ms`, `0` `5xx`, `0` `429` |

> **Hallazgo operativo observado en `src/app.ts:274-295` (fuera del alcance de PR-6.4):** `checkPreAuthRateLimit` excluye `/health` y `/health/ready` cuando no llevan `Authorization`, pero el plugin global `@fastify/rate-limit` (`hook: 'preValidation'`) **no tiene `allowList` para esas dos sondas**. En un escenario real con una sola IP fija de sondeo superando `100 req/min` combinados entre `/health` y `/health/ready`, el backend respondería `429`. Se mantiene intacto `src/app.ts` en este PR; se recomienda evaluarlo en un PR correctivo separado.

---

## 4. Resultados completos de k6 — Run `50528981548`, artefacto `17326733572` (`14/14` con `exit code 0`)

### 4.1 Fases sostenidas (métricas etiquetadas de k6 — `calibration-summary.md` y `*.summary.json`)

> Métricas obtenidas directamente de las series etiquetadas `http_req_duration{scenario:...}` y `unexpected_errors{scenario:...}`:
> - **Lecturas (`sustained_50rps`):** `50 req/s` constantes durante **`60 s`** (excluye calentamiento de `15 s` de `10→50 req/s`).
> - **Escrituras (`sustained_writes`):** `25 pares/s` (`POST register` + `DELETE registration`), equivalentes a **`50 solicitudes HTTP/s`** constantes durante **`45 s`** (excluye la pausa de `5 s` y la ráfaga posterior `capacity_contention` de `100 → 20`).

| Corrida | Sub-escenario k6 | Réplicas | `connection_limit` | Worker | Ventana (s) | Reqs | HTTP RPS | Pares/s | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) |
| :--- | :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off_reads` | `sustained_50rps` | 1 | 8 | OFF | 60 | 3,000 | **50.00** | — | 7.0 | **12.1** | **16.6** | 37.1 | 0.00 |
| `r1_cl4_worker_on_reads` | `sustained_50rps` | 1 | 4 | ON | 60 | 3,001 | **50.02** | — | 6.9 | **11.7** | **16.1** | 36.3 | 0.00 |
| `r1_cl8_worker_on_reads` | `sustained_50rps` | 1 | 8 | ON | 60 | 3,001 | **50.02** | — | 6.8 | **11.8** | **16.3** | 36.4 | 0.00 |
| `r1_cl12_worker_on_reads` | `sustained_50rps` | 1 | 12 | ON | 60 | 3,001 | **50.02** | — | 7.0 | **12.1** | **16.9** | 33.5 | 0.00 |
| `r2_cl8_worker_on_reads` | `sustained_50rps` | **2** | 8 c/u | ON | 60 | 3,001 | **50.02** | — | 7.3 | **13.0** | **19.8** | 30.4 | 0.00 |
| `r1_cl8_worker_off_writes` | `sustained_writes` | 1 | 8 | OFF | 45 | 2,252 | **50.04** | **25.02** | 12.3 | **33.0** | **88.3** | 216.1 | 0.00 |
| `r1_cl4_worker_on_writes` | `sustained_writes` | 1 | 4 | ON | 45 | 2,252 | **50.04** | **25.02** | 15.1 | **174.8** | **265.9** | 392.9 | 0.00 |
| `r1_cl8_worker_on_writes` | `sustained_writes` | 1 | 8 | ON | 45 | 2,252 | **50.04** | **25.02** | 15.8 | **142.0** | **270.5** | 578.0 | 0.00 |
| `r1_cl12_worker_on_writes` | `sustained_writes` | 1 | 12 | ON | 45 | 2,250 | **50.00** | **25.00** | 13.6 | **73.1** | **149.3** | 265.0 | 0.00 |
| `r2_cl8_worker_on_writes` | `sustained_writes` | **2** | 8 c/u | ON | 45 | 2,250 | **50.00** | **25.00** | 19.1 | **165.2** | **489.5** | 982.6 | 0.00 |

### 4.2 Métricas agregadas por corrida (throughput agregado global)

> **Advertencia de lectura:** el throughput agregado de esta tabla mezcla calentamiento (`warmup`), fase sostenida y, en escrituras, la ráfaga posterior de contención de cupos (`capacity_contention`: `100` peticiones simultáneas sobre una única fila). **No debe interpretarse como throughput de fase sostenida.**

| Corrida | Réplicas | `connection_limit` | Worker | Duración (s) | Reqs (agregado) | Throughput agregado (RPS) | P50 (ms) | P90 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) | 5xx | 429 | Exit |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `smoke` | 1 | 8 | ON | 20.2 | 1,740 | 86.12 | 6.3 | 14.0 | 19.1 | 31.6 | 75.5 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_off_reads` | 1 | 8 | OFF | 75.0 | 3,450 | 46.00 | 7.1 | 10.4 | 12.2 | 16.9 | 41.2 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_off_writes` | 1 | 8 | OFF | 50.5 | 2,352 | 46.60 | 12.4 | 30.4 | 94.2 | 315.4 | 324.6 | 0.00 | 0 | 0 | 0 |
| `r1_cl4_worker_on_reads` | 1 | 4 | ON | 75.0 | 3,450 | 45.99 | 7.0 | 10.3 | 12.0 | 17.1 | 36.3 | 0.00 | 0 | 0 | 0 |
| `r1_cl4_worker_on_writes` | 1 | 4 | ON | 50.5 | 2,352 | 46.56 | 15.8 | 163.0 | 252.1 | 360.6 | 392.9 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_reads` | 1 | 8 | ON | 75.0 | 3,451 | 46.00 | 6.9 | 10.5 | 12.1 | 16.8 | 36.4 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_writes` | 1 | 8 | ON | 50.5 | 2,352 | 46.55 | 16.6 | 117.7 | 260.2 | 338.2 | 578.0 | 0.00 | 0 | 0 | 0 |
| `r1_cl8_worker_on_stress` | 1 | 8 | ON | 130.0 | 9,390 | 72.23 | 14.8 | 240.9 | **344.0** | **564.4** | 1,017.7 | 0.00 | 0 | 0 | 0 |
| `r1_cl12_worker_on_reads` | 1 | 12 | ON | 75.0 | 3,451 | 46.01 | 7.0 | 10.5 | 12.4 | 17.0 | 33.5 | 0.00 | 0 | 0 | 0 |
| `r1_cl12_worker_on_writes` | 1 | 12 | ON | 50.6 | 2,350 | 46.42 | 14.1 | 62.9 | 150.1 | 427.5 | 565.4 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_reads` | **2** | 8 c/u | ON | 75.0 | 3,450 | 45.99 | 7.4 | 11.2 | 13.3 | 20.4 | 33.8 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_writes` | **2** | 8 c/u | ON | 50.5 | 2,350 | 46.50 | 20.3 | 135.7 | 268.2 | 461.2 | 982.6 | 0.00 | 0 | 0 | 0 |
| `r2_cl8_worker_on_stress` | **2** | 8 c/u | ON | 130.0 | 9,391 | 72.23 | 16.9 | 215.5 | **354.7** | **857.1** | 1,983.4 | 0.00 | 0 | 0 | 0 |

### 4.3 Resultados de estrés (`stress.js`) e interpretación frente al SRS v3.0

El escenario `stress.js` (`stress_ramp`: `25 → 50 → 75 → 100 → 10 req/s` durante `130 s`, mezcla **`70 %` lecturas + `30 %` escrituras transaccionales `register + cancel`** con el worker in-process del Outbox activo) tiene como único threshold contractual propio `server_errors_5xx == 0`, dado que **excede deliberadamente** el perfil de carga piloto de `MC-RNF-05` (`50 req/s` de lecturas o `25 pares/s` de escrituras):

| Corrida de estrés | Reqs | Throughput agregado (RPS) | P50 (ms) | P90 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Err (%) | 5xx | Threshold `5xx==0` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `r1_cl8_worker_on_stress` | 9,390 | 72.23 | 14.8 | 240.9 | **344.0** | **564.4** | 1,017.7 | 0.00 | 0 | **PASS** |
| `r2_cl8_worker_on_stress` | 9,391 | 72.23 | 16.9 | 215.5 | **354.7** | **857.1** | 1,983.4 | 0.00 | 0 | **PASS** |

**Interpretación honesta frente a `MC-RNF-05` / `MC-RNF-03`:**

- Comparando los valores **agregados** de `stress` contra los umbrales de **lecturas** de `MC-RNF-05` (`P95 <= 350 ms`, `P99 <= 500 ms`):
  - En **1 réplica** (`r1_cl8_worker_on_stress`): `P95 = 344.0 ms` quedó justo bajo `350 ms`, pero **`P99 = 564.4 ms` superó `500 ms`**.
  - En **2 réplicas** (`r2_cl8_worker_on_stress`): **`P95 = 354.7 ms` superó `350 ms` y `P99 = 857.1 ms` superó `500 ms`** (con un pico `Max = 1,983.4 ms`).
- **Esto NO constituye un incumplimiento del SRS v3.0** porque `stress.js` mezcla `30 %` de escrituras transaccionales (más el drenaje paralelo del Outbox) y alcanza **hasta `100 req/s` (`2×` el objetivo contractual de `50 req/s`)**. En las fases sostenidas contractuales (`sustained_50rps` y `sustained_writes`), **todas las configuraciones cumplieron `MC-RNF-05` y `MC-RNF-03` con holgura**.
- **Causa principal de las colas en `stress`:** la ausencia total de encolamiento en PgBouncer (`cl_waiting = 0`, `maxwait_us = 0`) combinada con el aumento de `avg_xact_time` (`13,966 µs` en `r1` y `27,153 µs` en `r2`) apunta a **contención de CPU compartida** en el runner `AMD EPYC 9V74` de `4 vCPU` (al correr simultáneamente PostgreSQL, PgBouncer, 2 réplicas Node.js, Nginx y k6) y locks transaccionales durante la ráfaga de `100 req/s`, **no** a saturación del pool de conexiones.
- **Implicación operativa:** en el entorno de staging en Azure (con cómputo dedicado para PostgreSQL Flexible Server y cada réplica de Container Apps), es obligatorio repetir este perfil `stress` para confirmar el margen real de cola bajo carga `> 75–100 req/s`.

### 4.4 Integridad de contención de cupos (100 solicitudes simultáneas por 20 cupos)

| Caso | `contention_201` | `contention_409` | Registros activos en PostgreSQL (`integrity-checks.txt`) | Esperado | Sobrecupo |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `r1_cl8_worker_off` | 20 | 80 | 20 | 20 | NO |
| `r1_cl4_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r1_cl8_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r1_cl12_worker_on` | 20 | 80 | 20 | 20 | NO |
| `r2_cl8_worker_on` | 20 | 80 | 20 | 20 | NO |

---

## 5. Telemetría de PgBouncer (`SHOW POOLS` / `SHOW STATS`) y `pg_stat_activity`

| Caso | Muestras | `max cl_active` | `max cl_waiting` | `max sv_active` | `max sv_idle` | `maxwait_us` | `max PG app`¹ | Δ `total_xact` | Δ `total_query` | Δ `total_wait_time` (µs) | `avg_xact_time` (µs) | `avg_query_time` (µs) | `client/server parse` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off` | 43 | 8 | **0** | 2 | 8 | **0** | 8 | 14,777 | 179,767 | 3,051 | 3,880 | 181 | `0 / 0` |
| `r1_cl4_worker_on` | 44 | 4 | **0** | 4 | 8 | **0** | 8¹ | 18,247 | 217,828 | 0 | 9,125 | 379 | `0 / 0` |
| `r1_cl8_worker_on` | 83 | 8 | **0** | 8 | 8 | **0** | 8 | 43,816 | 561,235 | 992 | 13,966 | 809 | `0 / 0` |
| `r1_cl12_worker_on` | 44 | 12 | **0** | 12 | 12 | **0** | 12 | 18,531 | 221,058 | 31,670 | 6,129 | 316 | `0 / 0` |
| `r2_cl8_worker_on` | 82 | 16 | **0** | 16 | 16 | **0** | 16 | 48,839 | 611,696 | 43,299 | 27,153 | 1,793 | `0 / 0` |

¹ En `r1_cl4_worker_on`, `max sv_active` fue exactamente **`4`**; el valor `max PG app = 8` (en estado `idle`) proviene de conexiones servidor precalentadas conservadas por PgBouncer tras finalizar el caso previo (`r1_cl8_worker_off`) dentro de `server_idle_timeout` por defecto (`600 s`).

- **Cero prepared statements filtrados en modo transacción:** `total_client_parse_count = 0` y `total_server_parse_count = 0` durante más de `1,791,000` consultas acumuladas (`pgbouncer=true`, `MAX_PREPARED_STATEMENTS=0`).
- **Cero saturación de cola:** `cl_waiting = 0` y `maxwait_us = 0` en todas las muestras.

---

## 6. Impacto conjunto: HTTP + Worker in-process del Outbox (`worker_off` vs `worker_on`) y 1 vs 2 réplicas reales

Datos exactos de `outbox-impact.txt` y `*.summary.json` del artefacto `17326733572`:

| Caso | Réplicas | `connection_limit` | Worker | Outbox total | Outbox pendiente al cierre de `writes` | Procesadas en ~50 s | `sustained_writes` P50 / P95 / P99 (ms) | `agg_writes` P95 / P99 (ms) | `avg_xact_time` (µs) |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `r1_cl8_worker_off` | 1 | 8 | OFF | 2,272 | 2,272 | **0** (0.0 %) | 12.3 / 33.0 / 88.3 | 94.2 / 315.4 | 3,880 |
| `r1_cl4_worker_on` | 1 | 4 | ON | 2,272 | 812 | **1,460** (64.3 %) | 15.1 / 174.8 / 265.9 | 252.1 / 360.6 | 9,125 |
| `r1_cl8_worker_on` | 1 | 8 | ON | 2,272 | 788 | **1,484** (65.3 %) | 15.8 / 142.0 / 270.5 | 260.2 / 338.2 | 13,966 |
| `r1_cl12_worker_on` | 1 | 12 | ON | 2,270 | 712 | **1,558** (68.6 %) | 13.6 / 73.1 / 149.3 | 150.1 / 427.5 | 6,129 |
| `r2_cl8_worker_on` | **2** | 8 c/u | ON | 2,270 | **0** | **2,270** (100.0 %) | 19.1 / 165.2 / 489.5 | 268.2 / 461.2 | 27,153 |

**Conclusiones medidas en `50528981548`:**

1. **Impacto del Worker in-process compartiendo el mismo pool Prisma (`r1_cl8_worker_off` → `r1_cl8_worker_on`):**
   - El tráfico de lectura sostenido (`sustained_50rps`) no sufre degradación (`P95` `12.1` → `11.8 ms`; `P99` `16.6` → `16.3 ms`).
   - En escrituras sostenidas (`sustained_writes`), activar el worker in-process incrementa `P50` `+3.5 ms` (`12.3` → `15.8 ms`), `P95` `+109.0 ms` (`33.0` → `142.0 ms`) y `P99` `+182.2 ms` (`88.3` → `270.5 ms`), mientras drena **`1,484` notificaciones del Outbox (`65.3 %`)** en ~50 s — todavía por debajo de los `500 ms` de `MC-RNF-05` (`P95`).
2. **Sensibilidad a `connection_limit` en 1 réplica con worker activo:**
   - En esta corrida específica, **`connection_limit=12`** mostró la menor latencia en `sustained_writes` (`P95=73.1 ms`, `P99=149.3 ms`) y el mayor drenaje de 1 réplica (`1,558` notificaciones, `68.6 %`), aunque incrementó `max PG app` un `50 %` (`8` → `12`) y elevó `Δ total_wait_time` (`31,670 µs` vs `992 µs` con `cl=8`).
   - `connection_limit=4` presentó la mayor latencia `P95` (`174.8 ms`) y el menor drenaje (`1,460`, `64.3 %`), confirmando que un pool demasiado estrecho amplifica la competencia entre HTTP y worker.
3. **Escalado real con 2 réplicas detrás de Nginx (`r1_cl8_worker_on` → `r2_cl8_worker_on`):**
   - Las dos instancias independientes de Fastify comparten PgBouncer (`max_cl_active=16`, `max_sv_active=16`, `max PG app=16`, `0` errores de coordinación), drenan el **`100 %` (`2,270/2,270`)** del Outbox en paralelo mediante `FOR UPDATE SKIP LOCKED` y mantienen `contention=20/20` sin sobrecupos.
   - Sin embargo, compartir las mismas `4 vCPU` del runner entre PostgreSQL + Nginx + k6 + 2 procesos Node.js elevó `sustained_writes` (`P95=165.2 ms`, **`P99=489.5 ms`**, `Max=982.6 ms`), `avg_xact_time` (`27,153 µs`) y la cola de `stress` (`P95=354.7 ms`, `P99=857.1 ms`).

---

## 7. Contraste contra el SRS v3.0 (Run `50528981548`)

| Requisito SRS v3.0 | Umbral contractual | Rango medido en `50528981548` | Estado en entorno de pruebas |
| :--- | :--- | :--- | :---: |
| **MC-RNF-05** (`sustained_50rps`: 50 req/s × 60 s, 220 eventos activos) | `P95 <= 350 ms`, `P99 <= 500 ms` | `P95: 11.7–13.0 ms`, `P99: 16.1–19.8 ms` (`50.00–50.02 req/s`) | **PASS** (holgura > 25×) |
| **MC-RNF-05** (`sustained_writes`: 25 pares/s = 50 HTTP req/s × 45 s) | `P95 <= 500 ms` | `P95: 33.0–174.8 ms`, `P99: 88.3–489.5 ms` (`50.00–50.04 HTTP req/s`) | **PASS** (holgura > 2.8× en `P95`) |
| **MC-RNF-03** (≥ 300 usuarios lógicos, 5xx < 1 %) | `5xx < 1 %`, sin degradación en fase sostenida | `0` `5xx` (`0.00 %`), `320` estudiantes + `6` admins | **PASS** |
| **MC-RNF-05** (`ETag` en rutas públicas `/campus/*`) | Presente en `/api/v1/campus/buildings` | Verificado en `smoke` (`100 %` de respuestas) | **PASS** |
| *No contractual:* `stress` (`25→100→10 req/s`, 70 % lecturas + 30 % escrituras + worker) | Threshold propio: `5xx == 0` *(no comparable directamente al umbral de lecturas)* | `r1`: `P95=344.0 ms`, `P99=564.4 ms`; `r2`: `P95=354.7 ms`, `P99=857.1 ms`; `0` `5xx` | **PASS** en `5xx==0` (ver §4.3) |

---

## 8. Recomendaciones de calibración (sin modificar producción en PR-6.4)

1. **Mantener `PRISMA_CONNECTION_LIMIT=8` como base conservadora y validar `12` en staging dedicado:**
   - `4` penalizó la latencia de escrituras sostenidas con worker activo (`P95=174.8 ms`) y deja menor margen para jobs periódicos concurrentes.
   - `8` cumplió todos los umbrales sostenidos con `Δ total_wait_time = 992 µs` y `max PG app = 8` por réplica (`16` para 2 réplicas).
   - Dado que `12` redujo `sustained_writes` `P95` en `50528981548` (`73.1 ms` vs `142.0 ms`) a costa de `+50 %` conexiones PG y mayor `Δ total_wait_time` (`31,670 µs`), conviene comparar `8` vs `12` en staging de Azure con CPU no compartida antes de aumentar el límite productivo.
2. **Dimensionamiento de PgBouncer respecto a réplicas:** mantener `DEFAULT_POOL_SIZE` ≥ `N_replicas × connection_limit + margen` (p. ej. para 2 réplicas × `8` = `16` o × `12` = `24`, `DEFAULT_POOL_SIZE=40` ofrece margen holgado y permanece muy por debajo de `max_connections=100`, preservando cupo para `migrator` y `ops`).
3. **Seguimiento recomendado (fuera del alcance de PR-6.4):**
   - Evaluar `allowList` en el plugin global `@fastify/rate-limit` (`src/app.ts:274`) para `/health` y `/health/ready` sin `Authorization`, alineándolo con `checkPreAuthRateLimit`.
   - Ejecutar un soak test y el perfil `stress` en staging de Azure (PostgreSQL Flexible Server y CPU dedicada por réplica) para medir colas reales de `P95/P99` bajo `> 75–100 req/s` sin contención del runner compartido.
   - Añadir `SHOW STATS` / `SHOW POOLS` a alertas de observabilidad productiva (`cl_waiting > 0` sostenido, `maxwait > 1s`, `avg_xact_time` anómalo).

---

## 9. Archivos agregados o ajustados en PR-6.4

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
- `.gitleaksignore` (una única huella histórica del falso positivo de `key:` en `52bc135`, propiedad ya renombrada a `scenarioName` en `HEAD`)
- `docs/performance/PR-6.4_K6_PGBOUNCER_REPORT.md`

No se modificaron `src/`, `prisma/`, `package.json`, `docker-compose.yml` base, `.github/workflows/ci.yml`, `.github/workflows/security.yml`, `.gitleaks.toml` ni el frontend.
