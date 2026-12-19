# Despliegue en Azure

Guía técnica para desplegar `eci-mycampus-backend` y `eci-mycampus-web` en Azure conforme a la arquitectura aprobada del SRS v3.0 (`ECI-MC-SRS-V3.0`) y al estado real del código (`develop` tras PR #47 y mejoras documentales PR-7.5). **Todavía no se ha ejecutado contra una suscripción Azure productiva:** revisa costos, cuotas y disponibilidad regional antes de provisionar recursos.

## Arquitectura objetivo

```mermaid
flowchart LR
    N[Navegador] --> W[Container App: web Next.js 15]
    W -->|same-origin BFF| B[Container App: backend Fastify + worker in-process]
    M[App móvil Fase 2] --> B
    B -->|:6432 transaction mode| PB[PgBouncer]
    PB -->|:5432| P[(PostgreSQL 16 Flexible Server)]
    J[Container Apps Job: migrate] -->|DIRECT_URL :5432| P
    B --> S[(Azure Blob Storage privado)]
    B --> R[Resend HTTPS]
    B --> TM[API moderación Q&A]
    B --> AI[Application Insights]
    CR[Azure Container Registry] -.imágenes.-> W
    CR -.imágenes.-> B
    CR -.imágenes.-> J
```

| Pieza | Servicio / Rol | Motivo / Nota normativa |
| :--- | :--- | :--- |
| Backend + Worker | Azure Container Apps (`--min-replicas 1`) | Monolito modular Fastify con **worker in-process** (Outbox transaccional, recordatorios `-1 h`, archivado `+7 d`, limpieza ARCO/multimedia y purga de auditoría > 180 d). **No desplegar `aca-worker` ni `src/worker.ts` separados** (`D-48`, `MC-RNF-14`). |
| Pooling de BD | PgBouncer en modo `transaction` (`:6432`) | El rol de aplicación `ecimycampus_app` se conecta **exclusivamente por `:6432`** (`pgbouncer=true`). El acceso directo a `:5432` queda reservado a migraciones (`DIRECT_URL`). |
| Base de datos | Azure Database for PostgreSQL 16 Flexible Server | Persistencia ACID única para los esquemas de negocio, Outbox (`FOR UPDATE SKIP LOCKED`), locks de jobs periódicos y auditoría. |
| Almacenamiento multimedia | Azure Blob Storage (contenedores privados) | Afiches (máx. 5 MB) y fotos de perfil (máx. 2 MB) validados por magic bytes y reprocesados con `sharp` sin EXIF/GPS. |
| Correo transaccional | Resend | Despacho desde el worker in-process con timeout de 5 s, `Idempotency-Key` y backoff exponencial (`MC-NOT-RF-03`). |
| Moderación de texto Q&A | Proveedor externo + fallback léxico `es-CO` | Timeout máximo de 2 s, Circuit Breaker y política fail-closed de cero PII (`MC-QA-RF-01`, `MC-RNF-13`). |
| Observabilidad | Azure Monitor / Application Insights | OpenTelemetry opcional activado al definir `APPLICATIONINSIGHTS_CONNECTION_STRING`, correlación W3C `traceparent` / `requestId` y redacción de PII en Pino (`MC-RNF-06`). |
| Web | Azure Container Apps (`Next.js 15`) | Proxy/BFF same-origin hacia el backend. |
| Imágenes | Azure Container Registry | Registro privado integrado con Container Apps. |
| Secretos | Azure Key Vault / Secretos de Container Apps | Nunca dentro del repositorio ni de la imagen Docker. |

**Alternativa:** App Service para contenedores también es compatible si se define `WEBSITES_PORT=4000` y se ejecutan migraciones fuera del proceso web.

## Variables del backend

| Variable | Obligatoria en prod | Valor / comportamiento en Azure |
| :--- | :---: | :--- |
| `DATABASE_URL` | Sí | Secreto: conexión del rol `ecimycampus_app` hacia **PgBouncer `:6432`**: `postgresql://ecimycampus_app:<clave>@<pgbouncer>:6432/ecimycampus?pgbouncer=true&connection_limit=8&pool_timeout=10&sslmode=require` |
| `DIRECT_URL` | Solo Job `migrate` | Secreto: conexión directa `:5432` para `prisma migrate deploy` (no entregar al proceso runtime si no aplica). |
| `JWT_SECRET` | Sí | Secreto aleatorio (p. ej. `openssl rand -base64 48`). Con `NODE_ENV=production` se rechazan valores de ejemplo. |
| `QR_HMAC_SECRET` | Sí | Secreto HMAC-SHA256 independiente (`>= 16` caracteres) para credenciales QR de check-in. |
| `MICROSOFT_*` | Sí | Credenciales de Microsoft Entra ID (`TI-01..05`): tenant permitido, client ID, client secret y redirect URI. |
| `TRUST_PROXY` | Sí | `true`, para que rate limiting y auditoría registren la IP real del cliente detrás de Front Door / ingress. |
| `PORT` | No (def. `4000`) | `4000`, igual que el puerto de destino del ingress. |
| `CORS_ORIGIN` | Según dominio | Lista explícita de orígenes permitidos. Sin comodín `*`. |
| `STORAGE_PROVIDER` | Sí | `azure` (con `AZURE_STORAGE_CONNECTION_STRING` o identidad administrada y contenedores privados). |
| `RESEND_API_KEY`, `EMAIL_FROM` | Sí (para correo) | Secreto y remitente verificado con SPF/DKIM (`TI-06`/`PA-08`). En `NODE_ENV=production`, sin `RESEND_API_KEY` los envíos fallan explícitamente (**fail-closed**; nunca usa consola ni marca `ENVIADO`). |
| `TEXT_MODERATION_API_URL` | Opcional (`BE-07`) | Endpoint externo de moderación de Q&A. Sin definir, opera el fallback léxico `es-CO`. |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Recomendada | Habilita telemetría OpenTelemetry hacia Azure Monitor / App Insights (`MC-RNF-06`). |
| `CAMPUS_ADDRESS`, `PUBLIC_WEB_URL` | Recomendada | Se propagan al generador `.ics` RFC 5545 (`America/Bogota`) y enlaces de correo. |

> **Nota sobre límites HTTP:** `@fastify/rate-limit` protege globalmente (`100/min`), autenticación (`10/min`), refresh (`20/min` desde PR #51), escrituras sensibles (`30/min/usuario` alineadas al 100 % de las rutas reales registradas desde PR #51, incluyendo `/api/v1/qa/*`) y consola administrativa (`60/min`, incluyendo `/api/v1/campus/admin/*`, `/api/v1/moderation/*`, `/api/v1/analytics/*`, `/api/v1/users/admin*` y `PATCH /api/v1/events/:id/{approve,reject}`). Las sondas `GET`/`HEAD /health` y `GET`/`HEAD /health/ready` sin cabecera `Authorization` están exentas del límite global (`allowList`, PR #51). Las respuestas `/api/v1/*` sin `Cache-Control` explícito emiten `private, no-store` (PR #51).

## Variables de la web

`INTERNAL_API_URL` se resuelve **al construir la imagen** en Next.js (rewrites estáticos en tiempo de compilación). Cambiar la URL del backend exige reconstruir la imagen web.

## Primer despliegue

Sustituye los valores entre `<...>`.

1. Crear grupo de recursos, ACR y entorno de Container Apps:

   ```bash
   az group create --name <grupo> --location <region>
   az acr create --resource-group <grupo> --name <registro> --sku Basic
   az containerapp env create --resource-group <grupo> --name <entorno> --location <region>
   ```

2. Provisionar PostgreSQL 16 Flexible Server (con TLS >= 1.2, cifrado en reposo AES-256 y backups automáticos >= 7 días) y desplegar PgBouncer (`:6432`) en modo `transaction`, asegurando mediante `pg_hba.conf` que `ecimycampus_app` solo acceda vía PgBouncer.

3. Construir imágenes en `eci-mycampus-backend`:

   ```bash
   az acr build --registry <registro> --image backend:<version> .
   az acr build --registry <registro> --target builder --image backend-migrate:<version> .
   ```

4. Ejecutar migraciones usando un Container Apps Job con `backend-migrate:<version>`, el secreto `DIRECT_URL` (`:5432`) y `npx prisma migrate deploy`. La imagen de producción no incluye la CLI de Prisma.

5. Ejecutar el seed idempotente si corresponde (`npx prisma db seed`). Revisar las limitaciones institucionales documentadas en `BE-08` (coordenadas topográficas faltantes de `BLQ-J`, `BLQ-K`, `BLQ-L`, `CAN-MUL`, `GIM-CEN` y 6 programas de pregrado pendientes).

6. Desplegar el backend con `DATABASE_URL` apuntando a PgBouncer `:6432`, secretos desde Key Vault / Container Apps Secrets, `--min-replicas 1`, y sondas:
   - *Liveness*: `GET /health` en puerto `4000`.
   - *Readiness*: `GET /health/ready` en puerto `4000`.

7. Construir y desplegar `eci-mycampus-web` apuntando `INTERNAL_API_URL` a la URL privada/pública del backend.

## Actualizaciones

- Aplicar siempre migraciones **compatibles hacia atrás** (`expand/contract`) **antes** de actualizar las réplicas del backend.
- Verificar `GET /health/ready`, métricas de drenado del worker Outbox y tasa de errores 5xx/429 en Application Insights tras cada despliegue.

## Consideraciones operativas y dependencias pendientes

- **Varias réplicas:** el estado de sesión y las notificaciones son **persistentes en PostgreSQL** (no en memoria). El worker in-process coordina el Outbox mediante `FOR UPDATE SKIP LOCKED`, leases autoritativos en PostgreSQL, `claimToken` (fencing) y heartbeat fail-closed; los jobs periódicos usan tabla de locks persistentes con fencing.
- **Sin escalar a cero:** mantener `--min-replicas 1` para garantizar ejecución continua del worker in-process y evitar arranques en frío.
- **Bloqueos externos pendientes antes de producción:**
  - Provisión real de Entra ID (`TI-01..05`).
  - `RESEND_API_KEY` y verificación DNS SPF/DKIM (`TI-06`/`PA-08`).
  - Proveedor de moderación externa Q&A (`BE-07`).
  - Azure Container Apps, PostgreSQL 16 + PgBouncer, Azure Blob Storage y Application Insights con 4 alertas `<= 5 min` y tope `1 GB/día` (`TI-02`/`PA-02`, `MC-RNF-03`, `MC-RNF-06`).
  - Levantamiento oficial de coordenadas y catálogo académico restante (`BE-08`/`PA-10`).
  - Texto legal definitivo en `/privacidad` (`PA-06`).
