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
| `CORS_ORIGIN` | No | Ver abajo | Orígenes separados por coma |
| `TRUST_PROXY` | No | `false` | `true` solo detrás de un proxy que controle `X-Forwarded-For`, como el ingress de Azure |
| `RESEND_API_KEY` | No | | Sin clave, los correos solo se escriben en el log |
| `EMAIL_FROM` | No | `ECI-MyCampus <no-reply@ecimycampus.dev>` | Remitente de correos |
| `GLOBAL_RATE_LIMIT_MAX`, `GLOBAL_RATE_LIMIT_WINDOW_SECONDS` | No | `100` / `60` s | Límite general por usuario autenticado o por IP |
| `AUTH_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_WINDOW_SECONDS` | No | `10` / `60` s | Intentos permitidos en autenticación. Superarlos responde 429 con `Retry-After` |
| `REFRESH_RATE_LIMIT_MAX`, `REFRESH_RATE_LIMIT_WINDOW_SECONDS` | No | `30` / `60` s | Límite de rotación de sesión en `/api/v1/auth/refresh` |
| `REGISTRATION_RATE_LIMIT_MAX`, `REGISTRATION_RATE_LIMIT_WINDOW_SECONDS` | No | `20` / `60` s | Límite para inscripciones en eventos |
| `REQUIRE_EMAIL_VERIFICATION` | No | `true` en producción; `false` en dev/test | Exige verificación de correo antes del login local |
| `ALLOW_LOCAL_REGISTRATION` | No | `true` | Habilita o deshabilita el registro por contraseña |
| `ALLOW_LOCAL_LOGIN` | No | `true` | Habilita o deshabilita el inicio de sesión local por contraseña y recuperación de clave |
| `MICROSOFT_CLIENT_ID` | No (todo o nada) | | ID de la aplicación en Microsoft Entra ID. En desarrollo puede quedar vacía; si se define una variable `MICROSOFT_*`, deben definirse las cuatro |
| `MICROSOFT_CLIENT_SECRET` | No (todo o nada) | | Secreto de cliente en Microsoft Entra ID |
| `MICROSOFT_ALLOWED_TENANTS` | No (todo o nada) | | Lista separada por comas de IDs de tenant permitidos |
| `MICROSOFT_REDIRECT_URI` | No (todo o nada) | | URL exacta de retorno (en producción exige `https://`) |
| `EVENT_APPROVER_EMAILS` | No | | Lista separada por comas de correos institucionales autorizados para aprobar solicitudes de eventos |
| `EVENT_PUBLISHER_EMAILS` | No | | Correos (separados por comas) que publican eventos directamente, sin que otra persona los apruebe |
| `ADMIN_EMAILS` | No | | Correos (separados por comas) con permisos de administración: usuarios, analítica y auditoría |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` | No | | Solo para el seed. Las lee `prisma/seed.ts`, que no forma parte de la aplicación |

Sin `CORS_ORIGIN`, `NODE_ENV=development` o `test` reflejan el origen de la petición; cualquier otro caso no habilita CORS. La web llega por rewrites del mismo origen y las apps móviles nativas no están sujetas a CORS, así que solo hace falta definirla si un navegador llama a la API desde otro dominio.

## API

| Módulo | Método y ruta | Acceso |
| :--- | :--- | :--- |
| Sistema | `GET /health` (proceso vivo), `GET /health/ready` (base de datos disponible), `GET /docs` | Público |
| Auth | `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout` | Público (las rutas locales dependen de `ALLOW_LOCAL_REGISTRATION` y `ALLOW_LOCAL_LOGIN`) |
| Auth | `GET /api/v1/auth/me` | Autenticado |
| Users | `GET /api/v1/users/me`, `PATCH /api/v1/users/me/profile`, `PATCH /api/v1/users/me/password`, `GET /api/v1/users/me/data`, `DELETE /api/v1/users/me` | Autenticado |
| Campus | `GET /api/v1/campus/buildings`, `/buildings/:id`, `/faculties`, `/sports` | Público |
| Events | `GET /api/v1/events/radar` | Público |
| Events | `GET /api/v1/events/:id` | Público; los no publicados, solo organizador y moderación |
| Events | `POST /api/v1/events` | `ESTUDIANTE`, `DOCENTE`, `ENTRENADOR`, `MODERADOR`, `ADMIN` |
| Events | `PATCH /api/v1/events/:id/approve`, `/reject` | `MODERADOR`, `ADMIN` |
| Events | `PATCH /api/v1/events/:id/cancel` | Organizador o moderación |
| Events | `POST /api/v1/events/:id/register`, `/reports` | Autenticado |

En Azure, usa `/health` para la sonda de liveness y `/health/ready` para la de readiness.

La autenticación usa `Authorization: Bearer <token>` con access token de vigencia corta (15 minutos) y cookie `refreshToken` (`HttpOnly`, `SameSite=Lax`, `Secure` en producción) rotativa por 7 días en `/api/v1/auth/refresh`. Las cuentas vinculadas a Microsoft Entra ID no tienen contraseña local (`passwordHash = null`) y no pueden usar `/login`, `/forgot-password`, `/reset-password` ni `/users/me/password`.

### Acceso con Microsoft

Solo entra la gente de la Escuela: cuenta de Microsoft Entra ID en un tenant de `MICROSOFT_ALLOWED_TENANTS` y correo `@mail.escuelaing.edu.co` o `@escuelaing.edu.co`. Es un flujo de código con PKCE; el navegador nunca recibe tokens de Microsoft y el backend no guarda ninguno (solo el identificador `oid` de la cuenta).

| Ruta | Qué hace |
| :--- | :--- |
| `GET /api/v1/auth/microsoft?volver=<ruta>` | Guarda `state`, `nonce` y el verificador PKCE en la cookie firmada `ms_flow` (10 min, solo bajo `/api/v1/auth/microsoft`) y redirige a Microsoft. `volver` solo admite rutas internas. |
| `GET /api/v1/auth/microsoft/callback` | Valida `state`, el token de identidad (firma RS256, emisor, audiencia, caducidad y nonce), el tenant y el dominio. Redirige a `volver`, a `/bienvenida` (primer ingreso) o a `/login?error=<motivo>`. |
| `POST /api/v1/auth/microsoft/aceptar` | Primer ingreso: con la aceptación expresa y la versión vigente del texto crea el perfil, registra versión y fecha, y abre la sesión (cookie `refreshToken` y token de acceso). Usa la cookie firmada `ms_pending` (15 min). |

Motivos de `/login?error=`: `dominio` (cuenta o tenant que no son de la Escuela), `cancelado`, `expirado` (intento vencido, state o nonce que no corresponden, firma o código inválidos), `servicio` (Microsoft no responde o falta la configuración) y `desactivada` (cuenta inactiva o correo vinculado a otra cuenta de Microsoft).

El rol y el permiso de publicar se recalculan en cada ingreso: `ADMIN_EMAILS` → administrador; `EVENT_APPROVER_EMAILS` → aprobador (rol `MODERADOR`); `EVENT_PUBLISHER_EMAILS` → publica directo; el resto, estudiante o docente según el dominio. Las tres rutas llevan el límite estricto de intentos de autenticación.

Todo error responde con el mismo formato:

```json
{ "status": 422, "error": "Unprocessable Entity", "mensaje": "...", "path": "/api/v1/events/..", "timestamp": "..." }
```

Los errores 400 de validación incluyen además `detalles` con `campo` y `mensaje`.

### Ciclo de vida de un evento

```mermaid
stateDiagram-v2
    [*] --> BORRADOR
    BORRADOR --> PUBLICADO: submit (organizador autorizado)
    BORRADOR --> PENDIENTE_APROBACION: submit
    PENDIENTE_APROBACION --> PUBLICADO: approve
    PENDIENTE_APROBACION --> RECHAZADO: reject
    BORRADOR --> CANCELADO: cancel
    PENDIENTE_APROBACION --> CANCELADO: cancel
    PUBLICADO --> CANCELADO: cancel
    REUBICACION_LOGISTICA_PENDIENTE --> CANCELADO: cancel
```

Cualquier otra transición responde `422`. `REUBICACION_LOGISTICA_PENDIENTE` y `ARCHIVADO` existen en el modelo, pero hoy ningún endpoint lleva a esos estados.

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
