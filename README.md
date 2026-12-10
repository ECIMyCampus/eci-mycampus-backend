# ECI-MyCampus Backend

Monolito modular de ECI-MyCampus: identidad, catálogo del campus y eventos, en un solo proceso y una sola API para los clientes web y móvil.

- **Stack:** Node.js 22, TypeScript estricto, Fastify 5, Zod 4, Prisma 6, PostgreSQL 16.
- **Arquitectura:** [`docs/architecture/MODULAR_MONOLITH.md`](docs/architecture/MODULAR_MONOLITH.md)
- **Decisiones:** [`docs/architecture/ARCHITECTURE_DECISIONS.md`](docs/architecture/ARCHITECTURE_DECISIONS.md)
- **Cumplimiento de la guía de backend:** [`docs/architecture/GUIDE_COMPLIANCE.md`](docs/architecture/GUIDE_COMPLIANCE.md)
- **Despliegue en Azure:** [`docs/deployment/AZURE.md`](docs/deployment/AZURE.md)
- **Auditoría inicial:** [`docs/audit/PROJECT_AUDIT.md`](docs/audit/PROJECT_AUDIT.md)
- **Cliente web:** repo `eci-mycampus-web`.

## Ejecución local

Requiere Node.js 22 o superior y PostgreSQL 16 (o Docker para levantarlo).

```bash
cp .env.example .env
npm install
npx prisma generate
docker compose up -d db
npx prisma migrate deploy
npm run dev
```

La API queda en `http://localhost:4000`, y la documentación interactiva en `/docs`.

Si ya tienes PostgreSQL, omite el comando de Docker y ajusta `DATABASE_URL` en `.env`.

Para cargar el catálogo de demostración, ejecuta `npm run prisma:seed`. Es idempotente. Si defines `SEED_ADMIN_EMAIL` y `SEED_ADMIN_PASSWORD`, también crea un usuario `ADMIN`, porque aún no hay endpoint para gestionar roles. Otros roles se asignan en la base de datos.

## Variables de entorno

Solo `src/config/env.ts` las lee, y las valida al arrancar: si algo es inválido, el proceso no inicia. La versión vigente del texto de tratamiento de datos se controla con la constante `DATA_CONSENT_VERSION` en `src/config/env.ts`.

| Variable | Obligatoria | Por defecto | Descripción |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Sí | | Conexión a PostgreSQL. Los esquemas están en `prisma/schema` |
| `JWT_SECRET` | Sí | | Mínimo 16 caracteres. El valor de `.env.example` solo se acepta con `NODE_ENV=development` o `test` |
| `QR_HMAC_SECRET` | En producción | Valor de ejemplo solo en dev/test | Mínimo 16 caracteres para firma HMAC de pases QR |
| `NODE_ENV` | No | `development` | `development`, `test` o `production` |
| `PORT` | No | `4000` | Puerto HTTP |
| `CORS_ORIGIN` | No | Ver abajo | Orígenes permitidos separados por coma (prohibido comodín `*`; en producción exige `https://`) |
| `TRUST_PROXY` | No | `false` | `true` solo detrás de un proxy que controle `X-Forwarded-For`, como el ingress de Azure |
| `EXPECTED_AZURE_FDID` | En producción | | Identificador esperado de Azure Front Door (`X-Azure-FDID`). Obligatorio en `NODE_ENV=production` (debe aprovisionarse antes del despliegue); en dev/test es opcional. Bloquea con `403` toda llamada directa a `/api/v1/*` sin cabecera válida (excluye `/health*`) |
| `ORIGIN_VERIFY_SECRET` | En producción | | Secreto compartido de mínimo 16 caracteres validado en tiempo constante sobre `X-Origin-Verify` en `/api/v1/*` (excluye `/health*`). Obligatorio en `NODE_ENV=production` y debe aprovisionarse antes del despliegue; en dev/test es opcional |
| `PUBLIC_WEB_URL` | No | | URL base pública del frontend (`https://` fuera de dev/test) para URLs absolutas OpenGraph; si falta, se omiten `ogUrl`/`ogImage` |
| `RESEND_API_KEY` | No | | Sin clave, los correos solo se escriben en el log |
| `EMAIL_FROM` | No | `ECI-MyCampus <no-reply@ecimycampus.dev>` | Remitente de correos |
| `GLOBAL_RATE_LIMIT_MAX`, `GLOBAL_RATE_LIMIT_WINDOW_SECONDS` | No | `100` / `60` s | Límite general por usuario autenticado o por IP |
| `AUTH_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_WINDOW_SECONDS` | No | `10` / `60` s | Intentos permitidos en autenticación. Superarlos responde 429 con `Retry-After` |
| `REFRESH_RATE_LIMIT_MAX`, `REFRESH_RATE_LIMIT_WINDOW_SECONDS` | No | `30` / `60` s | Límite de rotación de sesión en `/api/v1/auth/refresh` |
| `REGISTRATION_RATE_LIMIT_MAX`, `REGISTRATION_RATE_LIMIT_WINDOW_SECONDS` | No | `20` / `60` s | Límite para inscripciones en eventos |
| `REQUIRE_EMAIL_VERIFICATION` | No | `true` en producción; `false` en dev/test | Exige verificación de correo antes del login local |
| `ALLOW_LOCAL_REGISTRATION` | No | `false` en producción; `true` en dev/test | Habilita registro local en dev/test. En `NODE_ENV=production` queda apagado por defecto, falla *fail-fast* si se configura en `true` y responde `403 LOCAL_AUTH_DISABLED` |
| `ALLOW_LOCAL_LOGIN` | No | `false` en producción; `true` en dev/test | Habilita login y recuperación local en dev/test. En `NODE_ENV=production` queda apagado por defecto, falla *fail-fast* si se configura en `true` y responde `403 LOCAL_AUTH_DISABLED` (incluye `PATCH /users/me/password`) |
| `MICROSOFT_CLIENT_ID` | En producción (o todo o nada) | | ID de la aplicación en Microsoft Entra ID (obligatorio en producción). En dev/test puede quedar vacío; si se define una variable `MICROSOFT_*`, deben definirse las cuatro |
| `MICROSOFT_CLIENT_SECRET` | En producción (o todo o nada) | | Secreto de cliente en Microsoft Entra ID |
| `MICROSOFT_ALLOWED_TENANTS` | En producción (o todo o nada) | | Lista separada por comas de IDs de tenant permitidos |
| `MICROSOFT_REDIRECT_URI` | En producción (o todo o nada) | | URL exacta de retorno (en producción exige `https://`) |
| `BOOTSTRAP_ADMIN_EMAILS` | No | | Lista separada por comas de correos institucionales que reciben `['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR']` en su primer ingreso **únicamente mientras existan 0 cuentas `ADMINISTRADOR` activas en PostgreSQL** (reemplaza a las listas `.env` diarias `EVENT_APPROVER_EMAILS`, `EVENT_PUBLISHER_EMAILS` y `ADMIN_EMAILS`) |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` | No | | Solo para el seed. Las lee `prisma/seed.ts`, que no forma parte de la aplicación |

Sin `CORS_ORIGIN`, `NODE_ENV=development` o `test` reflejan el origen de la petición; cualquier otro caso no habilita CORS (`false`). Con `CORS_ORIGIN`, se prohíbe el comodín `*` y fuera de dev/test se exigen orígenes `https://`. La web llega por proxy same-origin en `/api/v1/*` y las apps móviles nativas no están sujetas a CORS, así que solo hace falta definirla si un navegador autorizado llama desde otro origen.

En despliegue productivo detrás de **Azure Front Door Premium** y el **BFF runtime en Vercel**, **ambas variables `EXPECTED_AZURE_FDID` y `ORIGIN_VERIFY_SECRET` (mínimo 16 caracteres) son obligatorias y deben aprovisionarse en el entorno antes del despliegue**, junto con `TRUST_PROXY=true`: el arranque falla *fail-fast* si falta cualquiera de las dos. Con ellas activas, el backend valida `X-Azure-FDID` y `X-Origin-Verify` en tiempo constante sobre `/api/v1/*` (`403 ORIGIN_VERIFICATION_FAILED` ante ausencia o discrepancia) y excluye `/health` y `/health/ready` para las sondas de Azure Container Apps. En `development` y `test`, ambas variables siguen siendo opcionales para conservar flexibilidad en pruebas locales.

## API

| Módulo | Método y ruta | Acceso |
| :--- | :--- | :--- |
| Sistema | `GET /health` (proceso vivo), `GET /health/ready` (base de datos disponible), `GET /docs` | Público |
| Auth | `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout` | Público (las rutas locales dependen de `ALLOW_LOCAL_REGISTRATION` y `ALLOW_LOCAL_LOGIN`) |
| Auth | `GET /api/v1/auth/me` | Autenticado |
| Users | `GET /api/v1/users/me`, `PATCH /api/v1/users/me/profile`, `PATCH /api/v1/users/me/password`, `GET /api/v1/users/me/data` *(excepción transitoria §3.3, `Deprecation: true`; `DELETE /users/me` retirada)* | Autenticado |
| Admin Authz | `GET /api/v1/admin/users/:id/permissions`, `PUT /api/v1/admin/users/:id/permissions` | Capacidad `ADMINISTRADOR` (`<= 60 req/min`) |
| Admin ARCO | `GET /api/v1/admin/users/:id/data-export`, `DELETE /api/v1/admin/users/:id/anonymize` | Capacidad `ADMINISTRADOR` (`<= 60 req/min`) |
| Users Admin | `GET /api/v1/users/admin`, `/admin/:id`, `PATCH /api/v1/users/admin/:id/{role,status,organizer}` | Capacidad `ADMINISTRADOR` (`<= 60 req/min`) |
| Audit | `GET /api/v1/admin/audit-logs` | Capacidad `ADMINISTRADOR` |
| Analytics | `GET /api/v1/analytics/dashboard` | Capacidad `APROBADOR` o `ADMINISTRADOR` |
| Campus | `GET /api/v1/campus/buildings`, `/buildings/:id`, `/places`, `/services`, `/faculties`, `/programs`, `/sports` | Público |
| Campus Admin | `POST/PUT/PATCH /api/v1/campus/admin/{buildings,places,services}*`, `DELETE /api/v1/campus/admin/services/:id` | Capacidad `ADMINISTRADOR` |
| Events | `GET /api/v1/events/radar` | Público |
| Events | `GET /api/v1/events/:id` | Público; los no publicados, solo organizador y moderación |
| Events | `POST /api/v1/events` | `ESTUDIANTE`, `DOCENTE`, `ENTRENADOR`, `MODERADOR`, `ADMIN` |
| Events | `PATCH /api/v1/events/:id/approve`, `/reject` | `MODERADOR`, `ADMIN` |
| Events | `PATCH /api/v1/events/:id/cancel` | Organizador o moderación |
| Events | `POST /api/v1/events/:id/register`, `/reports` | Autenticado |

En Azure, usa `/health` para la sonda de liveness y `/health/ready` para la de readiness.

La autenticación usa `Authorization: Bearer <token>` con access token de vigencia corta (15 minutos) y cookie `refreshToken` (`HttpOnly`, `SameSite=Lax`, `Secure` en producción) rotativa en `/api/v1/auth/refresh` con **tope absoluto de 24 horas (86 400 s)** desde el inicio de sesión (`sessionStartedAt` / `absoluteExpiresAt`): ninguna cadena de renovaciones extiende la sesión más allá de esas 24 horas. Las cuentas vinculadas a Microsoft Entra ID no tienen contraseña local (`passwordHash = null`) y en producción todo intento sobre rutas locales devuelve `403 LOCAL_AUTH_DISABLED`. La comunicación con Microsoft Entra ID (`/token` y JWKS) aplica un timeout estricto `<= 5 000 ms` con `AbortSignal`.

### Acceso con Microsoft

Solo entra la gente de la Escuela: cuenta de Microsoft Entra ID en un tenant de `MICROSOFT_ALLOWED_TENANTS` y correo `@mail.escuelaing.edu.co` o `@escuelaing.edu.co`. Es un flujo de código con PKCE; el navegador nunca recibe tokens de Microsoft y el backend no guarda ninguno (solo el identificador `oid` de la cuenta).

| Ruta | Qué hace |
| :--- | :--- |
| `GET /api/v1/auth/microsoft?volver=<ruta>` | Guarda `state`, `nonce` y el verificador PKCE en la cookie firmada `ms_flow` (10 min, solo bajo `/api/v1/auth/microsoft`) y redirige a Microsoft. `volver` solo admite rutas internas. |
| `GET /api/v1/auth/microsoft/callback` | Valida `state`, el token de identidad (firma RS256, emisor, audiencia, caducidad y nonce), el tenant y el dominio. Redirige a `volver`, a `/bienvenida` (primer ingreso) o a `/login?error=<motivo>`. |
| `POST /api/v1/auth/microsoft/aceptar` | Primer ingreso: con la aceptación expresa y la versión vigente del texto crea el perfil, registra versión y fecha, y abre la sesión (cookie `refreshToken` y token de acceso). Usa la cookie firmada `ms_pending` (15 min). |

Motivos de `/login?error=`: `dominio` (cuenta o tenant que no son de la Escuela), `cancelado`, `expirado` (intento vencido, state o nonce que no corresponden, firma o código inválidos), `servicio` (Microsoft no responde o falta la configuración) y `desactivada` (cuenta inactiva o correo vinculado a otra cuenta de Microsoft).

La afiliación institucional (`ESTUDIANTE` para `@mail.escuelaing.edu.co`, `PERSONAL` para `@escuelaing.edu.co` con correo verificado) se deriva exclusivamente del dominio verificado: Microsoft Entra ID v2.0 debe incluir evidencia positiva de verificación en el `id_token` (`email` + `xms_edov: true` como *optional claims* de Entra ID, o `email_verified: true`); si ambos atributos faltan o son `false`, el correo no se considera verificado y se rechaza el ingreso. Las capacidades (`PUBLICADOR`, `APROBADOR`, `ADMINISTRADOR`) se persisten en PostgreSQL (`user_capabilities`) tras la migración idempotente `PA-11` (con `BOOTSTRAP_ADMIN_EMAILS` activo solo cuando hay 0 administradores activos). Cada JWT incluye `tokenVersion`; las rutas protegidas verifican en tiempo real (`CI-08`) `isActive` y `tokenVersion` en base de datos, mientras `/auth/refresh` recalcula las capacidades vigentes y las respuestas de usuario exponen `affiliation` y `permissions[]` de forma aditiva junto con `role` e `isAuthorizedOrganizer` por compatibilidad. Las tres rutas llevan el límite estricto de intentos de autenticación.

Todo error responde con el mismo formato:

```json
{ "status": 422, "error": "Unprocessable Entity", "mensaje": "...", "path": "/api/v1/events/..", "timestamp": "..." }
```

Los errores 400 de validación incluyen además `detalles` con `campo` y `mensaje`.

### Protección de datos y derechos ARCO (Ley 1581)

- **Exportación administrativa (`GET /api/v1/admin/users/:id/data-export`):** exclusiva de `ADMINISTRADOR` (`<= 60 req/min`), ejecutada junto con el registro atómico `DATA_EXPORT_ADMIN` en una transacción `REPEATABLE READ` (si falla la auditoría, no se entrega información). Omite secretos, `answeredBy`, `reviewedBy` y `resolutionNotes` de moderación, redacta correos, teléfonos, documentos etiquetados, UUIDs de terceros y parámetros URL sensibles en respuestas/notificaciones/rutas `linkUrl`, y sanea `ticketReference` en auditoría conservando intactos los datos propios del titular.
- **Autoservicio (`GET /api/v1/users/me/data` y `DELETE /api/v1/users/me`):** `DELETE /api/v1/users/me` está retirado (`404`). `GET /api/v1/users/me/data` permanece habilitado únicamente bajo la excepción transitoria formal `§3.3` (cabecera `Deprecation: true`, límite estricto y auditoría atómica `DATA_EXPORT_SELF_DEPRECATED`) hasta alinear el cliente web congelado.
- **Anonimización irreversible (`DELETE /api/v1/admin/users/:id/anonymize`):** exclusiva de `ADMINISTRADOR`, serializada con `pg_advisory_xact_lock` junto con `permissions`, `role`, `status` y `organizer` para proteger al último administrador activo e impedir reactivaciones posteriores. Bloquea eventos organizados (`FOR UPDATE`), cancela inscripciones futuras confirmadas liberando cupos en `PUBLICADO`/`PENDIENTE_APROBACION` con tope `LEAST(max_capacity, available_capacity + n)` (coordinado con cancelaciones idempotentes), transfiere o anonimiza eventos y revoca sesiones al instante (`CI-08`).
- **Trazabilidad y concurrencia en `notification_outbox` y `audit_logs`:** `audit_logs` se mantiene estrictamente *append-only* (`D-33`, retención 6 meses); `USER_ANONYMIZED` no guarda PII previa ni texto libre de `reason` y conserva `transferOrganizerToId` únicamente como UUID de trazabilidad de custodia de eventos transferidos (`MC-RN-032`, `MC-RN-036`). En `notification_outbox`, bajo `FOR UPDATE`, toda fila del usuario neutraliza `destination = null`, limpia `locked_until` y `claim_token` y purga PII/tokens/teléfonos/correos en `subject`, `content`, `lastError` y `payload` JSON anidado (`MC-RN-034`, `MC-RNF-02`); `PENDIENTE`/`EN_PROCESO` pasan a `FALLIDO` (`lastError = 'Canceled due to user anonymization'`), mientras `ENVIADO`/`FALLIDO` preservan su estado, `processedAt` y telemetría operativa no-PII.
- **Garantía real del Outbox (*at-least-once* externo, sin transacciones abiertas en I/O):** la persistencia e invalidación de reclamos en PostgreSQL es atómica con *fencing* por `claim_token`, mientras el despacho hacia proveedores externos es explícitamente ***at-least-once*** (no *exactly-once*). El trabajador reclama lotes con `FOR UPDATE SKIP LOCKED` estableciendo `locked_until` (`DEFAULT_OUTBOX_LEASE_MS = 30 s`) y `claim_token`, recupera registros `EN_PROCESO` cuyo reclamo expiró tras una caída previa (excluyendo `FALLIDO` definitivos y usuarios anonimizados/inactivos) y re-verifica estado y `claim_token` en `claimOutboxMessageForDelivery`; tanto `findPendingOutboxMessages` como `claimOutboxMessageForDelivery` cierran su transacción siempre antes de llamar `emailSender.send` para compatibilidad estricta con PgBouncer `:6432` y cero locks de fila durante I/O de red. Si una anonimización confirma después de cargar el snapshot en RAM o iniciar el I/O saliente, la llamada externa puede completar, pero PostgreSQL nunca recupera PII saneada ni revierte `FALLIDO`. Si Worker A excede el lease de `30 s` durante `emailSender.send`, Worker B puede recuperar la fila con un nuevo `claim_token` e iniciar un segundo envío externo simultáneo; el *fencing* impide que Worker A tardío sobrescriba el estado (`markOutboxProcessed` y `markOutboxFailed` retornan `false`). Ante fallos o timeouts externos ambiguos con reclamo vigente, `markOutboxFailed` ejecuta reintento explícito incrementando `retry_count` y devolviendo la fila a `PENDIENTE` hasta `max_retries` (pasando a `FALLIDO` definitivo sin recuperación automática). **Evaluación de mitigaciones contra duplicación:** `IOutboxEmailSender` (`send(to, subject, body)`) y el esquema actual de `notification_outbox` aún no soportan `idempotency_key` ni cabecera `Idempotency-Key` en `Resend` (`PR-3.3` y `PR-3.5`, fuera del alcance de este PR sin modificar otros módulos); ampliar estáticamente el lease (> 30 s) penalizaría la recuperación tras caídas reales sin evitar envíos colgados, y un *heartbeat* tampoco garantiza *exactly-once* ante pausas de proceso o fallos post-HTTP `200`, por lo que la solución proporcionada conserva el lease de `30 s` combinado en `PR-3.5` con timeout HTTP acotado (`<= 5 s`) e `Idempotency-Key` en el proveedor.

### Ciclo de vida de un evento

```mermaid
stateDiagram-v2
    [*] --> BORRADOR
    BORRADOR --> PUBLICADO: submit (PUBLICADOR o APROBADOR)
    BORRADOR --> PENDIENTE_APROBACION: submit
    PENDIENTE_APROBACION --> PUBLICADO: approve
    PENDIENTE_APROBACION --> RECHAZADO: reject
    PUBLICADO --> PENDIENTE_APROBACION: cambio horario o lugar D-03 (sin PUBLICADOR/APROBADOR)
    BORRADOR --> CANCELADO: cancel
    PENDIENTE_APROBACION --> CANCELADO: cancel
    PUBLICADO --> CANCELADO: cancel
```

- Estados vigentes del dominio (`events_schema.EventStatus`): `BORRADOR`, `PENDIENTE_APROBACION`, `PUBLICADO`, `RECHAZADO`, `CANCELADO` y `ARCHIVADO` (el estado obsoleto `REUBICACION_LOGISTICA_PENDIENTE` fue retirado). Cualquier transición inválida responde `422`.
- **Reglas operativas (`PR-2.1`):**
  - **Ampliación horaria (`PATCH /api/v1/events/:id/extend`):** tope máximo acumulado de **+2 horas** sobre `originalEndTime` (`MC-RN-049`), validando edificio activo y cero traslapes físicos; extiende dinámicamente la vigencia QR hasta `endTime + 4 h` (`MC-RN-050`) sin alterar `originalEndTime`.
  - **Edición y reubicación (`PATCH`/`PUT /api/v1/events/:id` y `PATCH /api/v1/events/:id/relocate`):** bajo `D-03`, cambios de fecha, hora, edificio, ubicación o modalidad en `PUBLICADO` regresan a `PENDIENTE_APROBACION` salvo si el organizador posee `PUBLICADOR` o `APROBADOR` (en cuyo caso permanece `PUBLICADO`). Impide reducir `maxCapacity` por debajo de inscritos confirmados/asistidos (`409 Conflict`, bloqueado con `FOR UPDATE`) y recalcula `availableCapacity` atómicamente.
  - **Protección transaccional contra traslapes físicos (PostgreSQL + PgBouncer `:6432`):** creación publicada, ampliación horaria, edición de horario/lugar, reubicación, duplicación y aprobación (`PATCH /events/:id/approve` y `POST /moderation/proposals/:id/approve`) adquieren dentro de su transacción `pg_advisory_xact_lock` por espacio `(buildingId, lower(trim(specificLocation)))` antes del bloqueo de fila (`FOR UPDATE`), validando en el servidor edificio activo y cero traslapes `PUBLICADO` sin bloqueos globales ni I/O externo dentro de la transacción.
  - **Denuncias (`POST /api/v1/events/:id/reports`):** catálogo cerrado (`INFORMACION_FALSA`, `CONTENIDO_INAPROPIADO`, `SPAM_O_DUPLICADO`, `SUPLANTACION`, `OTRO` con descripción obligatoria `>= 10` caracteres, máximo `500`). Tanto la inserción (`createWithThresholdCheck`) como la resolución (`PrismaModerationRepository.resolveReport` y `PrismaEventReportRepository.resolve`) adquieren primero `SELECT ... FOR UPDATE` sobre la fila del evento dentro de su transacción ACID antes de evaluar o mutar `event_reports`, manteniendo el evento **`PUBLICADO`** (`D-24`, `MC-RN-059`) y emitiendo fuera de la transacción una única alerta `ALERTA_PRIORITARIA` por `APROBADOR` activo al cruzar `activeBefore < 3 && activeAfter >= 3` (sin PII del denunciante). Los reportes 4.º y 5.º del mismo episodio no re-notifican; únicamente si moderación resuelve/desestima reportes activos por debajo de 3 y posteriormente nuevos reportes vuelven a cruzar el umbral se emite una nueva alerta sin pérdidas ni lecturas intermedias.
  - **Duplicación (`POST /api/v1/events/:id/duplicate`):** exige estrictamente `endsAt > startsAt > now` y edificio activo, generando una copia limpia en `BORRADOR` sin inscripciones, reportes, preguntas, destacado ni motivos previos (`MC-RN-053`).
  - **Conciliación de la migración `20261209200000_event_lifecycle_rules_pr21`:** antes de reconstruir `EventStatus`, la migración bloquea explícitamente el despliegue (`Migration blocked`) si detecta filas en `REUBICACION_LOGISTICA_PENDIENTE`. Ante ese bloqueo, identificar registros mediante `SELECT id, title, organizer_id, building_id, specific_location, start_time, end_time, updated_at FROM events_schema.events WHERE status::text = 'REUBICACION_LOGISTICA_PENDIENTE';`, conciliar manualmente cada caso con aprobación funcional hacia `PENDIENTE_APROBACION` (revisión logística `D-03`), `CANCELADO` (con `cancellation_reason`), `ARCHIVADO` o `RECHAZADO`, confirmar conteo `0` y re-ejecutar `npx prisma migrate deploy`.

## Estructura

```text
├── .github/workflows/ci.yml
├── docs/                  # Auditoría, arquitectura y decisiones
├── prisma/seed.ts         # Datos de arranque idempotentes
├── prisma/schema/         # base.prisma, un archivo por módulo y migrations/
├── src/
│   ├── app.ts             # Plugins transversales y registro de módulos
│   ├── container.ts       # Composition root
│   ├── server.ts          # Arranque y apagado ordenado
│   ├── config/env.ts      # Variables de entorno
│   ├── shared/            # Errores, seguridad, base de datos y contrato de módulo
│   └── modules/           # auth, campus y events, con su index.ts como API pública
├── tests/
│   ├── architecture/      # Límites entre módulos y contrato de identidad
│   ├── integration/       # PostgreSQL real
│   ├── shared/
│   └── auth/, campus/, events/
├── Dockerfile
└── docker-compose.yml
```

## Base de datos

- Una base PostgreSQL con tres esquemas: `auth_schema`, `campus_schema` y `events_schema`.
- Crear una migración tras cambiar un `.prisma`: `npm run prisma:migrate`.
- Aplicar migraciones en un entorno: `npm run prisma:deploy`.
- **Base creada antes de existir las migraciones:** no apliques la inicial a ciegas. Revisa las diferencias y márcala como aplicada con `npx prisma migrate resolve --applied 20261104000000_init`. Esa migración hace opcional `audit_logs.actor_id`, un cambio que una base anterior aún no tendría.

## Pruebas

```bash
npm run typecheck
npm test
npm run test:coverage
npm run build
```

Las pruebas de integración se omiten sin `TEST_DATABASE_URL`. Para correrlas, usa una base desechable con las migraciones aplicadas. Su nombre debe contener `test`, porque estas pruebas borran datos:

```bash
DATABASE_URL=postgresql://postgres:postgrespassword@localhost:5432/ecimycampus_test npx prisma migrate deploy
TEST_DATABASE_URL=postgresql://postgres:postgrespassword@localhost:5432/ecimycampus_test npm test
```

## Despliegue

```bash
JWT_SECRET=<secreto-de-produccion> docker compose up --build
```

Compose levanta PostgreSQL, aplica migraciones y arranca el backend en el puerto 4000. PostgreSQL solo escucha en `127.0.0.1`. Fuera de tu máquina, define también `POSTGRES_PASSWORD`. Si falta `JWT_SECRET`, el backend no arranca.

## Historial

Este repo consolida los servicios de autenticación, campus y eventos, cuyos repos ya se retiraron. Para consultar su historial original, usa el último commit de cada servicio:

| Servicio | Comando |
| :--- | :--- |
| Autenticación | `git log 918ae87` |
| Campus | `git log d4e4787` |
| Eventos | `git log 9cc7db4` |

## Flujo Git

| Rama | Uso |
| :--- | :--- |
| `main` | Versión estable |
| `develop` | Integración |
| `feature/*`, `refactor/*`, `fix/*`, `docs/*` | Un objetivo por rama, con PR hacia `develop` |

Los commits son atómicos y siguen Conventional Commits, por ejemplo `fix: require JWT secret`. Nada experimental entra directamente a `main`.

## Convenciones

- **Límites:** un módulo solo importa `shared` y el `index.ts` de otro módulo. `tests/architecture/module-boundaries.test.ts` lo verifica.
- **Módulo nuevo:** crea `src/modules/<nombre>` con su `index.ts`, conéctalo en `container.ts` y añade su archivo Prisma con su propio esquema.
- **Capas:** `DTO <-> Domain <-> Entity` con mappers explícitos. El dominio no importa Fastify, Prisma ni Zod.
- **Controladores:** delgados y sin `try/catch`. Las excepciones de `shared/errors` se traducen en un solo punto.
- **Dependencias:** por constructor, conectadas solo en `module.ts` y `container.ts`.
- **Entorno:** nunca leas `process.env` fuera de `config/env.ts`, ni versiones secretos.
