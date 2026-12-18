# Referencia Normativa ? SRS v3.0 Secci?n 11 (Contrato Maestro de Endpoints)

> **Origen normativo exacto:** `docs/requirements/revision/14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.md` (l?neas `5558?5641`) y `docs/requirements/revision/14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.pdf` (p?gs. `217?220` de `228`).
> **Desglose literal de la tabla (80 filas):** 77 operaciones REST can?nicas `/api/v1/*` del Piloto Web (incluyendo `GET /api/v1/admin/audit-logs`, fila 78 / p?g. 220, `MC-ADM-RF-04` / `PA-14`), 2 sondas de infraestructura (`infra`: `GET /health`, `GET /health/ready`, filas 79?80 / p?g. 220) y 1 operaci?n pendiente de Fase 2 (`auth (Fase 2)`: `POST /api/v1/auth/microsoft/mobile/exchange`, fila 6 / p?g. 217).
> **SHA-256 de la tabla extra?da:** `EE90C6668F72D8237D472C5D81BB3743971066E4DE07EDD320D503A9DACFC42C`
> **Prop?sito:** Garantizar que la validaci?n contra el SRS v3.0 se ejecute de forma obligatoria en CI incluso en checkouts aislados de `eci-mycampus-backend`; cuando existe el workspace padre, las pruebas exigen adem?s paridad exacta con `14_ESPECIFICACION_REQUISITOS_V3_ECI_MYCAMPUS.md`.

## 11. CONTRATO MAESTRO DE ENDPOINTS REST CANÓNICOS (`/api/v1/*`)
| Dominio | Método | Ruta Canónica Oficial | Acceso / Etiqueta Requerida | RF / RNF Asociado |
| :---: | :---: | :--- | :--- | :--- |
| auth | GET | /api/v1/auth/microsoft | Público (inicia flujo OIDC + PKCE) | MC-ACC-RF-01 |
| auth | GET | /api/v1/auth/microsoft/callback | Público (callback oficial Entra ID) | MC-ACC-RF-01 |
| auth | POST | /api/v1/auth/microsoft/accept | Cookie pending_onboarding (máx. 15 min) | MC-ACC-RF-02 |
| auth | POST | /api/v1/auth/refresh | Cookie HttpOnly refresh_token (máx. 24 h) | MC-ACC-RF-03A |
| auth | POST | /api/v1/auth/logout | Cookie refresh_token (opcional, idempotente) | MC-ACC-RF-03B |
| auth (Fase 2) | POST | /api/v1/auth/microsoft/mobile/exchange | Público app nativa (Fase 2) | MC-ACC-RF-06 (Sec. 6) |
| users | GET | /api/v1/users/me | Autenticado | MC-USR-RF-01A |
| users | PATCH | /api/v1/users/me | Autenticado | MC-USR-RF-01B |
| users | PUT | /api/v1/users/me/photo | Autenticado (multipart/form-data <= 2 MB) | MC-USR-RF-01C |
| users | DELETE | /api/v1/users/me/photo | Autenticado | MC-USR-RF-01C |
| users | GET | /api/v1/users/me/organized-events | Autenticado | MC-EVT-RF-06 |
| users | GET | /api/v1/users/me/registrations | Autenticado | MC-REG-RF-03 |
| users | GET | /api/v1/users/me/favorites | Autenticado | MC-REG-RF-04 |
| users | PUT | /api/v1/users/me/favorites/:eventId | Autenticado | MC-REG-RF-04 |
| users | DELETE | /api/v1/users/me/favorites/:eventId | Autenticado | MC-REG-RF-04 |
| events | GET | /api/v1/events/radar | Autenticado | MC-RAD-RF-01, 02, 04 |
| events | POST | /api/v1/events/poster-validations | Autenticado (multipart/form-data <= 5 MB) | MC-EVT-RF-05 |
| events | POST | /api/v1/events | Autenticado (auto-publica PUBLICADOR / APROBADOR) | MC-EVT-RF-02 |
| events | GET | /api/v1/events/:id | Autenticado (regla visibilidad por estado) | MC-EVT-RF-01 |
| events | PATCH | /api/v1/events/:id | Organizador propietario | MC-EVT-RF-03 |
| events | PATCH | /api/v1/events/:id/extend | Organizador propietario (+2 h máx.) | MC-EVT-RF-04A |
| events | POST | /api/v1/events/:id/cancel | Organizador propietario | MC-EVT-RF-04B |
| events | PATCH | /api/v1/events/:id/relocate | Organizador propietario | MC-EVT-RF-04C |
| events | POST | /api/v1/events/:id/duplicate | Organizador propietario | MC-EVT-RF-04D |
| events | GET | /api/v1/events/:id/calendar.ics | Autenticado | MC-EVT-RF-07 |
| events | GET | /api/v1/events/:id/opengraph | Público (metadatos genéricos sin PII, D-09) | MC-EVT-RF-10 |
| events | POST | /api/v1/events/:id/reports | Autenticado | MC-EVT-RF-08 |
| events | POST | /api/v1/events/:id/registrations | Autenticado (control atómico MC-RNF-12) | MC-REG-RF-01 |
| events | DELETE | /api/v1/events/:id/registrations/me | Autenticado (hasta 2 h antes de startsAt) | MC-REG-RF-02 |
| events | GET | /api/v1/events/:id/attendees | Únicamente organizador propietario | MC-REG-RF-05 |
| events | GET | /api/v1/events/:id/attendees/export | Únicamente organizador (CSV UTF-8 con BOM) | MC-REG-RF-05 |
| events | GET | /api/v1/events/:id/questions | Autenticado | MC-QA-RF-01 |
| events | POST | /api/v1/events/:id/questions | Autenticado (API moderación externa Q&A) | MC-QA-RF-01 |
| questions | POST | /api/v1/questions/:questionId/answer | Únicamente organizador del evento (CI-05) | MC-QA-RF-02A |
| questions | PATCH | /api/v1/questions/:questionId/answer | Únicamente organizador (notifica solo al autor, D-51) | MC-QA-RF-02A |
| questions | PATCH | /api/v1/questions/:questionId/visibility | Organizador del evento o APROBADOR | MC-QA-RF-02B |
| checkin | GET | /api/v1/registrations/:registrationId/qr-credential | Titular de la inscripción (HMAC) | MC-CHK-RF-01 |
| checkin | POST | /api/v1/checkin/scans | Organizador del evento o APROBADOR (modo online) | MC-CHK-RF-02 |
| notifications | GET | /api/v1/notifications | Autenticado (polling cada 30 s pestaña visible) | MC-NOT-RF-01 |
| notifications | PATCH | /api/v1/notifications/:id/read | Titular de la notificación | MC-NOT-RF-01 |
| notifications | PATCH | /api/v1/notifications/read-all | Autenticado | MC-NOT-RF-01 |
| campus | GET | /api/v1/campus/map/pins | Público (incluye eventos solo con JWT válido; 401 si vencido) | MC-MAP-RF-01 |
| campus | GET | /api/v1/campus/map/pins/:buildingId | Público (incluye eventos solo con JWT válido) | MC-MAP-RF-01 |
| campus | GET | /api/v1/campus/navigation/nodes | Público | MC-MAP-RF-02 |
| campus | GET | /api/v1/campus/navigation/route | Público (accessibleOnly sin escaleras) | MC-MAP-RF-02 |
| campus | GET | /api/v1/campus/places | Público | MC-MAP-RF-04 |
| campus | GET | /api/v1/campus/sports | Público | MC-MAP-RF-04 |
| campus | GET | /api/v1/campus/services | Público | MC-MAP-RF-04 |
| campus | GET | /api/v1/campus/faculties | Público (Fuente Única Verdad PA-10) | MC-CAT-RF-02 |
| campus | GET | /api/v1/campus/programs | Público (Fuente Única Verdad /carreras y /perfil) | MC-CAT-RF-01, 02 |
| campus | GET | /api/v1/campus/buildings | Público | MC-CAT-RF-03 |
| campus | GET | /api/v1/campus/buildings/:id | Público | MC-CAT-RF-03 |
| admin | GET | /api/v1/admin/moderation/summary | APROBADOR | MC-MOD-RF-03 |
| admin | GET | /api/v1/admin/moderation/proposals | APROBADOR | MC-MOD-RF-01 |
| admin | GET | /api/v1/admin/moderation/proposals/:id | APROBADOR | MC-MOD-RF-01 |
| admin | POST | /api/v1/admin/moderation/proposals/:id/approve | APROBADOR (prohíbe autoaprobación 403) | MC-MOD-RF-01 |
| admin | POST | /api/v1/admin/moderation/proposals/:id/reject | APROBADOR (motivo obligatorio) | MC-MOD-RF-01 |
| admin | GET | /api/v1/admin/moderation/reports | APROBADOR | MC-MOD-RF-02 |
| admin | GET | /api/v1/admin/moderation/reports/:id | APROBADOR | MC-MOD-RF-02 |
| admin | POST | /api/v1/admin/moderation/reports/:id/resolve | APROBADOR (note obligatoria en CANCEL_EVENT) | MC-MOD-RF-02 |
| admin | PATCH | /api/v1/admin/moderation/events/:id/featured | APROBADOR (destacar / quitar destacado) | MC-RAD-RF-02 |
| admin | GET | /api/v1/admin/analytics/dashboard | APROBADOR o ADMINISTRADOR (from/to, sin PII) | MC-ADM-RF-03 |
| admin | GET | /api/v1/admin/users | ADMINISTRADOR | MC-ADM-RF-01 |
| admin | GET | /api/v1/admin/users/:id | ADMINISTRADOR | MC-ADM-RF-01 |
| admin | PATCH | /api/v1/admin/users/:id/status | ADMINISTRADOR (cascada desactivación) | MC-ADM-RF-01 |
| admin | GET | /api/v1/admin/users/:id/permissions | ADMINISTRADOR | MC-ADM-RF-02 |
| admin | PUT | /api/v1/admin/users/:id/permissions | ADMINISTRADOR (revocación inmediata sesiones) | MC-ADM-RF-02 |
| admin | GET | /api/v1/admin/users/:id/data-export | ADMINISTRADOR (canal /privacidad, 10 días) | MC-USR-RF-02 |
| admin | DELETE | /api/v1/admin/users/:id/anonymize | ADMINISTRADOR (Ley 1581 Art. 15, 15 días) | MC-USR-RF-04 |
| admin | POST | /api/v1/admin/campus/buildings | ADMINISTRADOR (crear edificio) | MC-MAP-RF-05 |
| admin | PATCH | /api/v1/admin/campus/buildings/:id | ADMINISTRADOR (editar o activar/desactivar edificio) | MC-MAP-RF-05 |
| admin | POST | /api/v1/admin/campus/places | ADMINISTRADOR (crear lugar de interés) | MC-MAP-RF-05 |
| admin | PATCH | /api/v1/admin/campus/places/:id | ADMINISTRADOR (editar o activar/desactivar lugar) | MC-MAP-RF-05 |
| admin | POST | /api/v1/admin/campus/sports | ADMINISTRADOR (crear escenario deportivo) | MC-MAP-RF-05 |
| admin | PATCH | /api/v1/admin/campus/sports/:id | ADMINISTRADOR (editar o activar/desactivar escenario) | MC-MAP-RF-05 |
| admin | POST | /api/v1/admin/campus/services | ADMINISTRADOR (crear servicio universitario) | MC-MAP-RF-05 |
| admin | PATCH | /api/v1/admin/campus/services/:id | ADMINISTRADOR (editar o activar/desactivar servicio) | MC-MAP-RF-05 |
| admin | GET | /api/v1/admin/audit-logs | ADMINISTRADOR (inmutable, purga > 6 meses) | MC-ADM-RF-04 |
| infra | GET | /health | Público (liveness probe Azure, sin PII) | MC-RNF-03, MC-RNF-06 |
| infra | GET | /health/ready | Público (readiness probe PostgreSQL + entorno, sin PII) | MC-RNF-03, MC-RNF-06 |
