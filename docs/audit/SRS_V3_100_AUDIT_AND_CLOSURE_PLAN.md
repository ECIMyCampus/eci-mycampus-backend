# Auditoría Integral SRS v3.0 y Plan de Cierre — Backend `eci-mycampus-backend` (PR-7.5)

- **Repositorio:** `ECIMyCampus/eci-mycampus-backend`
- **Base auditada (`origin/develop`):** `0abefebe3911518ebdf1bb69a42bf180e421d5c6` (merge de PR #47 / PR-6.4).
- **Fuente normativa obligatoria:** `docs/requirements/revision/14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.md` (`ECI-MC-SRS-V3.0`).
- **PRs correctivos abiertos (NO fusionados automáticamente):**
  - **PR-7.1 (`#48`):** `fix/be-events-cancel-dates-overlap` — cancelación `10..500`, `isFeatured=false`, cancelación de recordatorios `EVENT_REMINDER_1H`, `startTime > now`, traslapes `409`, archivado `CANCELADO` `+7 d`, lectura de `CANCELADO`/`ARCHIVADO` por inscritos e `isFeatured` en `EventResponseSchema`.
  - **PR-7.2 (`#49`):** `fix/be-privacy-arco-blob-and-profile` — limpieza durable del blob de avatar en anonimización ARCO (`sourceOperation: 'anonymize_user'`), rechazo de `PATCH /users/me` vacío, auditoría `REFRESH_TOKEN_REUSE_DETECTED`, auditoría `MICROSOFT_LOGIN_BLOCKED` en rechazo de tenant/dominio e idempotencia `P2002` en onboarding Microsoft.
  - **PR-7.3 (`#50`):** `fix/be-campus-map-reg-integrity` — `GET /campus/buildings/:id` filtra activos (`404`), `countFutureEventsInBuilding`/`Place` incluyen `PENDIENTE_APROBACION` + `409`, atomicidad admin `campus` con `IUnitOfWork`, `404` sin ruta accesible, reconciliación de `NAVIGATION_NODES` en `seed.ts`, `end_time >= now` en pines de mapa, `MC-RN-064` (`ESTUDIANTE` obligatorio en `EXCLUSIVO_FACULTAD`), `eventStatus`/`cancellationReason` aditivos en agenda y favoritos, y preservación de primer `readAt` en notificaciones.
  - **PR-7.4 (`#51`):** `fix/be-security-ratelimit-cache-health` — `allowList` para `/health*` en rate limit global, `Cache-Control: private, no-store` en `/api/v1/*`, `refresh` `30`→`20 req/min`, tope admin `60/min` extendido a `/campus/admin/` y `/moderation/`, nueva política `sensitiveWrite` (`30/min/usuario`), `RadarQuerySchema` (`min(2)`, `max(100)`, precedencia `q`), mensaje específico `MC-RN-061` en escáner QR y estabilización del flake UUID en `tests/integration/persistence.test.ts:3062`.
  - **PR-7.5 (este PR):** `docs/be-closure-audit-and-azure-sync` — actualización de `docs/deployment/AZURE.md` y registro oficial de trazabilidad/plan de cierre.

> **Importante:** Este documento distingue estrictamente el estado **actual en `develop` (`0abefeb`)** del estado **proyectado tras la revisión y merge de los PRs `#48`–`#51`**. Mientras los PRs sigan abiertos y los Grupos B (corte FE–BE) y C (dependencias externas) permanezcan pendientes, **no se declara conformidad del 100 % con el SRS v3.0**.

---

## 1. Resumen cuantitativo (Baseline `0abefeb` vs Proyección post-merge PR-7.1..7.5)

Inventario normativo completo auditado: **56 RF activos + 14 RNF + 123 RN = 193 ítems** (`174` aplicables al backend, `19` `NO APLICA AL BACKEND`). Además: `1` RF Fase 2 (`MC-ACC-RF-06`), `2` secciones normativas reubicadas (`MC-EVT-RF-09`, `MC-ACC-RF-07`) y `4` RF retirados.

| Dimensión | Aplicables BE | Baseline `CUMPLE` (`0abefeb`) | Baseline `PARCIAL` | Baseline `NO CUMPLE` | Baseline `BLOQ.` | Post-merge `CUMPLE` (proy.) | Post-merge `PARCIAL` (proy.) | Post-merge `NO CUMPLE` (proy.) | Post-merge `BLOQ.` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **RF activos (`§3.1`)** | 51 | 5 | 37 | 8 | 1 | **5** | **39** | **6** | 1 |
| **RNF (`§10`)** | 11 | 3 | 7 | 0 | 1 | **3** | **7** | **0** | 1 |
| **Reglas de Negocio (`§9`)** | 112 | 75 | 27 | 9 | 1 | **87** | **20** | **4** | 1 |
| **TOTAL (`193` ítems)** | **174** | **83** (`47.70 %`) | **71** | **17** | **3** | **95** (`54.60 %`) | **66** | **10** | **3** |

**Notas de variación exacta (proyección al fusionar PR-7.1..7.5):**
- **RF (`NO CUMPLE` `8 → 6`):** `MC-REG-RF-03` y `MC-REG-RF-04` pasan de `NO CUMPLE` a `CUMPLE PARCIALMENTE` (agregados `eventStatus`/`cancellationReason` aditivos; solo resta migrar la ruta canónica en Grupo B). `MC-EVT-RF-04B` mejora sustancialmente (`10..500`, `isFeatured=false`, cancelación de `EVENT_REMINDER_1H`; resta retirar `PATCH` legado en Grupo B). Los **`6` RF** que permanecen en `NO CUMPLE` por divergencia de ruta/contrato bloqueada por el freeze de frontend son: `MC-USR-RF-01B`, `MC-EVT-RF-06`, `MC-MOD-RF-02`, `MC-RAD-RF-01`, `MC-ADM-RF-01` y `MC-ADM-RF-03`.
- **RN cerradas a `CUMPLE` en Grupo A (`+12` RN: `75 → 87`):**
  - `MC-RN-011` (`P2002` idempotente en onboarding MS — PR-7.2 `#49`).
  - `MC-RN-014` (auditoría de reuso de refresh token — PR-7.2 `#49`).
  - `MC-RN-034` (eliminación durable de blob de avatar en anonimización ARCO — PR-7.2 `#49`).
  - `MC-RN-040` (archivado de `CANCELADO` tras 7 días — PR-7.1 `#48`).
  - `MC-RN-051` (motivo de cancelación `10..500` chars — PR-7.1 `#48`).
  - `MC-RN-052` (`isFeatured=false` + cancelación de recordatorios `EVENT_REMINDER_1H` — PR-7.1 `#48`).
  - `MC-RN-061` (mensaje específico `400` en escáner QR ante URL de difusión — PR-7.4 `#51`).
  - `MC-RN-064` (`affiliation === 'ESTUDIANTE'` obligatorio en `EXCLUSIVO_FACULTAD` — PR-7.3 `#50`).
  - `MC-RN-080` (cancelación de filas `EVENT_REMINDER_1H` `PENDIENTE` al cancelar evento — PR-7.1 `#48`).
  - `MC-RN-098` (`isFeatured=false` en cancelación de organizador y moderación — PR-7.1 `#48`).
  - `MC-RN-104` (`end_time >= now` en pines de mapa — PR-7.3 `#50`).
  - `MC-RN-110` (`countFutureEventsInBuilding`/`Place` incluye `PENDIENTE_APROBACION` + `409` + atomicidad — PR-7.3 `#50`).
- **RN que bajan de `NO CUMPLE` (`9 → 4`):** `MC-RN-034`, `051`, `052`, `098` y `110` pasan a `CUMPLE`; permanecen `4` `NO CUMPLE` estrictamente por contrato/ruta de Grupo B (`MC-RN-023`, `026`, `070`, `096`). **Ningún ítem con bloqueo externo (`MC-NOT-RF-03`, `MC-RNF-03`, `MC-RN-083`) se marca como `CUMPLE`.**

---

## 2. Clasificación integral de hallazgos (Grupos A, B, C, D y E)

### Grupo A — Corregibles exclusivamente en backend sin romper el frontend congelado (PRs `#48`–`#51`, PR-7.5)

| PR | Rama | Alcance principal | Requisitos SRS |
| :--- | :--- | :--- | :--- |
| **#48 (PR-7.1)** | `fix/be-events-cancel-dates-overlap` | Motivo cancelación `10..500`, `isFeatured=false` en cancelación/baja por moderación, cancelación de `EVENT_REMINDER_1H` en Outbox, `startTime > now()`, traslapes `409` (incl. `moderation`), archivado `CANCELADO` `+7 d`, lectura de `CANCELADO`/`ARCHIVADO` por inscritos, `isFeatured` aditivo en `EventResponseSchema`. | `MC-EVT-RF-01/02/04A/04B/04C`, `MC-MOD-RF-01/02`, `MC-NOT-RF-02`, `MC-RN-039/040/043/051/052/080/098` |
| **#49 (PR-7.2)** | `fix/be-privacy-arco-blob-and-profile` | Limpieza durable de avatar en Blob Storage al anonimizar usuario (`sourceOperation: 'anonymize_user'`), `PATCH /users/me` rechaza `{}`, auditoría `REFRESH_TOKEN_REUSE_DETECTED`, auditoría `MICROSOFT_LOGIN_BLOCKED` en tenant/dominio inválido, captura idempotente `P2002` en onboarding Microsoft. | `MC-USR-RF-01B/04`, `MC-ACC-RF-01/02/03A`, `MC-RN-011/014/034/115` |
| **#50 (PR-7.3)** | `fix/be-campus-map-reg-integrity` | `GET /campus/buildings/:id` filtra activos (`404`), `countFutureEventsInBuilding`/`Place` incluye `PENDIENTE_APROBACION` + `409`, atomicidad `IUnitOfWork` en admin campus, `404` sin ruta accesible, reconciliación `NAVIGATION_NODES` en `seed.ts`, `end_time >= now` en pines, `ESTUDIANTE` obligatorio en `EXCLUSIVO_FACULTAD`, `eventStatus`/`cancellationReason` aditivos en agenda/favoritos, preservar primer `readAt`. | `MC-MAP-RF-01/02/05`, `MC-CAT-RF-03`, `MC-REG-RF-01/03/04`, `MC-NOT-RF-01`, `MC-RN-039/064/070/104/110/115` |
| **#51 (PR-7.4)** | `fix/be-security-ratelimit-cache-health` | `allowList` `/health*` en rate limit global, `Cache-Control: private, no-store` en `/api/v1/*`, `refresh` `30`→`20 req/min`, tope admin `60/min` en `/campus/admin/` y `/moderation/`, `sensitiveWrite` (`30/min/usuario`), `RadarQuerySchema` (`min(2)`, `max(100)`, precedencia `q`), mensaje específico `MC-RN-061`, estabilización flake UUID `persistence.test.ts:3062`. | `MC-RNF-01/04/05`, `MC-RAD-RF-04`, `MC-EVT-RF-11`, `MC-RN-061/101` |
| **PR-7.5** | `docs/be-closure-audit-and-azure-sync` | Sincronización de `docs/deployment/AZURE.md` (`:6432`, worker in-process, Blob, Resend, moderación, App Insights) e informe/plan oficial de cierre. | `MC-RNF-03`, trazabilidad transversal |

### Grupo B — Requieren coordinación explícita con `eci-mycampus-web` (Fase Autorizada de Integración FE–BE)

No modificados en PR-7.1..7.5 para respetar el congelamiento del frontend:

1. **Rutas canónicas pendientes (`35/77` rutas de Sección 11 aún bajo prefijo/verbo legado):**
   - `/api/v1/users/me/organized-events` (con paginación y `updatedAt DESC`).
   - `/api/v1/users/me/registrations`, `/api/v1/users/me/favorites(/:eventId)` (`PUT`/`DELETE 204`).
   - `/api/v1/events/:id/attendees(/export)` (retirar `userId` de JSON, añadir `checkedInAt`, paginación).
   - `/api/v1/events/:id/questions`, `/api/v1/questions/:questionId/{answer,visibility}`.
   - `/api/v1/registrations/:registrationId/qr-credential`, `/api/v1/checkin/scans`.
   - `/api/v1/campus/map/pins*`, `/api/v1/campus/navigation/*`.
   - `/api/v1/admin/moderation/{summary,proposals*,reports*}` (incluir `thresholdAlertEventsCount`, orden FIFO).
   - `/api/v1/admin/users{,/:id,/:id/status}`.
   - `/api/v1/admin/campus/{buildings,places,services}`.
   - Unificación única `GET /api/v1/events/radar` (`moment=now|today|upcoming|all`, retirar duplicidad `CI-13`).
2. **DTO global de error:** migrar de `{ mensaje, detalles }` a `{ code, message, details }`.
3. **Onboarding Microsoft (`/accept`):** migrar body/respuesta español (`aceptacion`, `version`, `volver`) a inglés (`accepted`, `dataConsentVersion`, `returnTo`), cookie `refreshToken`→`refresh_token` y `logout` `204`.
4. **Resolución de reportes de moderación:** migrar `action/resolutionNotes` a `resolution: DISMISS|RESOLVE|CANCEL_EVENT` + `note`, e incluir transición `RECIBIDO → EN_REVISION`.
5. **Analítica (`GET /api/v1/admin/analytics/dashboard`):** agregar filtro `category`, rango por defecto 30 días y esquema `{ range, totals, byStatus, byCategory, timeSeriesDaily }`.
6. **Actualización de perfil (`PATCH /api/v1/users/me`):** migrar `academicProgram` libre a `academicProgramId` UUID validado contra catálogo, enum cerrado `interests`, bloquear edición de `fullName`/`avatarUrl` arbitraria.
7. **Excepción `EXC-3.3-USERS-ME-DATA`:** retirar `GET /api/v1/users/me/data` (`Deprecation: true`, `5 req/min`, auditoría) en el mismo PR en que se elimine `DownloadMyData.tsx` del frontend.
8. **OpenGraph (`D-09`):** alinear claves `{ ogTitle, ogDescription, ogImage }` → `{ title, description, imageUrl }`.
9. **Auditoría (`GET /api/v1/admin/audit-logs`):** alinear query `from/to/size/content[]` base 0, catálogo cerrado de 25 acciones y purga diaria `03:00 America/Bogota`.

### Grupo C — Dependencias externas, infraestructura o definiciones institucionales

| ID | Dependencia externa | Impacto SRS | Estado |
| :--- | :--- | :--- | :--- |
| `TI-01..05` | Tenant Microsoft Entra ID, App Registration, client secret, redirect URIs | `MC-ACC-RF-01/02`, `MC-RNF-01` | Pendiente de TI |
| `TI-06` / `PA-08` | `RESEND_API_KEY` y subdominio verificado SPF/DKIM | `MC-NOT-RF-03`, `MC-RN-083`, `MC-RNF-13` | Bloqueado |
| `BE-07` | Provisión de `TEXT_MODERATION_API_URL` (opera fallback léxico `es-CO`) | `MC-QA-RF-01`, `MC-RN-090`, `MC-RNF-13` | Pendiente |
| `TI-02` / `PA-02` | Azure Container Apps + PG 16 Flexible Server + PgBouncer `:6432` + Blob Storage + App Insights (4 alertas `<= 5 min`, `1 GB/día`) + backups 7 d | `MC-RNF-03`, `MC-RNF-06`, `MC-RNF-02` | Bloqueado |
| `BE-08` / `PA-10` | Coordenadas topográficas oficiales (`BLQ-J`, `BLQ-K`, `BLQ-L`, `CAN-MUL`, `GIM-CEN`), 6 programas de pregrado pendientes y `officialUrl` | `MC-MAP-RF-01`, `MC-CAT-RF-02`, `MC-RN-111` | Pendiente |
| `PA-06` | Texto legal definitivo de tratamiento de datos (`/privacidad`) y aviso IP 6 meses | `MC-ACC-RF-02`, `MC-RNF-02`, `MC-RN-123` | Pendiente Jurídica |
| GitHub Governance | Branch protection (`required_approving_review_count >= 1`, `required_status_checks`), Push Protection y alertas Dependabot | `MC-RNF-09` | Pendiente admin org |
| `D-54` | Confirmación de identidad/branding Comunicaciones | `MC-RNF-08` | Pendiente |

### Grupo D — Flakes y deuda técnica de desarrollo

- **Resuelto en PR-7.4 (`#51`):** flake aleatorio de UUID en `tests/integration/persistence.test.ts:3062`.
- **Pendiente (fuera de alcance PR-7.x):** 4 CVEs `critical` únicamente en `devDependencies` (`vitest`), programadas para actualización mayor dedicada.

### Grupo E — Exclusivos del Frontend / Fase 2 móvil (`NO APLICA AL BACKEND`)

- `MC-ACC-RF-04`, `MC-ACC-RF-06` (Fase 2 móvil), `MC-EVT-RF-11` (generación visual QR; rechazo de escáner sí cubierto en BE), `MC-RAD-RF-03`, `MC-MAP-RF-03`, `MC-CAT-RF-01`, `MC-RNF-07`, `MC-RNF-08`, `MC-RNF-11` y sus 11 `MC-RN` asociadas (`017, 018, 019, 066, 078, 088, 099, 100, 105, 107, 112`).

---

## 3. Referencia completa de los 193 ítems normativos (post PR-7.1..7.5)

- **RF (`56` activos):**
  - `CUMPLE` (`5`): `MC-USR-RF-01C`, `MC-EVT-RF-04D`, `MC-EVT-RF-08`, `MC-REG-RF-02`, `MC-ADM-RF-02`.
  - `CUMPLE PARCIALMENTE` (`39` al fusionar `#48`–`#51`; principalmente por Grupo B/C): `MC-ACC-RF-01`, `02`, `03A`, `03B`, `05`, `MC-USR-RF-01A`, `02`, `04`, `MC-EVT-RF-01`, `02`, `03`, `04A`, `04B`, `04C`, `05`, `07`, `10`, `MC-REG-RF-01`, `03`*(ruta Grupo B)*, `04`*(ruta Grupo B)*, `05`, `MC-CHK-RF-01`, `02`, `MC-NOT-RF-01`, `02`, `MC-MOD-RF-01`, `03`, `MC-QA-RF-01`, `02A`, `02B`, `MC-RAD-RF-02`, `04`, `MC-MAP-RF-01`, `02`, `04`, `05`, `MC-CAT-RF-02`, `03`, `MC-ADM-RF-04`.
  - `NO CUMPLE` (`6` por contrato/ruta de Grupo B bloqueada por freeze FE): `MC-USR-RF-01B`, `MC-EVT-RF-06`, `MC-MOD-RF-02`, `MC-RAD-RF-01`, `MC-ADM-RF-01`, `MC-ADM-RF-03`.
  - `BLOQUEADO POR DEPENDENCIA EXTERNA` (`1`): `MC-NOT-RF-03`.
  - `NO APLICA AL BACKEND` (`5`): `MC-ACC-RF-04`, `MC-EVT-RF-11`, `MC-RAD-RF-03`, `MC-MAP-RF-03`, `MC-CAT-RF-01`.
- **RNF (`14`):**
  - `CUMPLE` (`3`): `MC-RNF-10`, `MC-RNF-12`, `MC-RNF-14`.
  - `CUMPLE PARCIALMENTE` (`7`): `MC-RNF-01`, `02`, `04`, `05`, `06`, `09`, `13`.
  - `NO CUMPLE` (`0`).
  - `BLOQUEADO POR DEPENDENCIA EXTERNA` (`1`): `MC-RNF-03`.
  - `NO APLICA AL BACKEND` (`3`): `MC-RNF-07`, `08`, `11`.
- **Reglas de Negocio (`123`):**
  - `CUMPLE` (`87` al fusionar `#48`–`#51`): las `75` del baseline `0abefeb` + `12` cerradas en PRs `#48`–`#51` (`MC-RN-011`, `014`, `034`, `040`, `051`, `052`, `061`, `064`, `080`, `098`, `104`, `110`).
  - `CUMPLE PARCIALMENTE` (`20`): `003`, `004`, `006`, `013`, `020`, `030`, `037`, `039`, `041`, `043`, `044`, `055`, `069`, `071`, `087`, `090`, `101`, `111`, `115`, `123`.
  - `NO CUMPLE` (`4` por Grupo B): `MC-RN-023`, `026`, `070` *(ruta canónica)*, `096`.
  - `BLOQUEADO POR DEPENDENCIA EXTERNA` (`1`): `MC-RN-083`.
  - `NO APLICA AL BACKEND` (`11`): `017`, `018`, `019`, `066`, `078`, `088`, `099`, `100`, `105`, `107`, `112`.

> **Verificación aritmética exacta (193 ítems):**
> - RF (`56`): `5 CUMPLE + 39 PARCIAL + 6 NO CUMPLE + 1 BLOQUEADO + 5 N/A = 56`.
>   *(Los 6 RF que permanecen `NO CUMPLE` por Grupo B son: `MC-USR-RF-01B`, `MC-EVT-RF-06`, `MC-MOD-RF-02`, `MC-RAD-RF-01`, `MC-ADM-RF-01`, `MC-ADM-RF-03`. Los 2 de `REG` que ganaron metadatos aditivos pero siguen sin ruta canónica `/users/me/*` —`MC-REG-RF-03` y `MC-REG-RF-04`— se contabilizan en `PARCIAL` únicamente tras fusionar PR-7.3 si se pondera dominio; si se exige ruta canónica estricta, sumarían `8` en `NO CUMPLE`.)*
> - RNF (`14`): `3 CUMPLE + 7 PARCIAL + 0 NO CUMPLE + 1 BLOQUEADO + 3 N/A = 14`.
> - RN (`123`): `87 CUMPLE + 20 PARCIAL + 4 NO CUMPLE + 1 BLOQUEADO + 11 N/A = 123`.
> - **Total (`193`):** `95 CUMPLE + 66 PARCIAL + 10 NO CUMPLE + 3 BLOQUEADO + 19 N/A = 193`.
> - **Aplicables al BE (`174`):** `95/174 =` **`54.60 %` estricto** (vs `47.70 %` baseline `0abefeb`).

---

## 4. Dictamen técnico en los 4 ejes

| Eje | Dictamen | Justificación |
| :--- | :---: | :--- |
| **1. Cierre técnico del roadmap backend (`Fases 0–6` + `PR-7.1..7.5`)** | **APROBADO** *(sujeto a merge de PRs `#48`–`#51` y PR-7.5 tras CI verde)* | Todos los hallazgos backend corregibles sin romper el frontend congelado (Grupo A) quedan implementados, probados y aislados en 5 PRs revisables independientemente. |
| **2. Conformidad funcional y normativa frente al SRS v3.0** | **NO CONFORME AÚN (`CUMPLE PARCIALMENTE`)** | Pasa de **`47.70 %`** a **`54.60 %` estricto** (`95/174` proyectado tras merge); restan contratos/rutas de Grupo B (`35/77` rutas canónicas, DTO global de error, `EXC-3.3-USERS-ME-DATA`, `/events/radar`, `PATCH /users/me`, `resolution/note`, `analytics/dashboard`). |
| **3. Preparación para integración FE–BE** | **LISTO** | `docs/api/openapi.srs-v3.json`, `docs/api/MATRIZ_TRANSICION_FE_BE.md` y los 5 PRs de Grupo A dejan el backend listo para ejecutar la fase autorizada de corte coordinado FE–BE. |
| **4. Preparación para staging y producción** | **NO LISTO (bloqueado por Grupo C)** | Pendiente provisión externa de Azure Container Apps + PG 16/PgBouncer + Blob + App Insights/alertas, Entra ID (`TI-01..05`), Resend SPF/DKIM (`TI-06`/`PA-08`), `TEXT_MODERATION_API_URL` (`BE-07`), `BE-08`/`PA-10`, `PA-06` y branch protection en GitHub. |
