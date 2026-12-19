# Gates DevSecOps — ECI MyCampus Backend (`PR-6.3`)

Este documento describe los controles automatizados de seguridad del repositorio `ECIMyCampus/eci-mycampus-backend`, sus políticas de bloqueo, la gestión de excepciones, la generación de SBOM y las configuraciones administrativas pendientes en GitHub.

## 1. Controles automatizados activos

| Control | Herramienta | Workflow | Política de bloqueo | Evidencia / Artefacto |
| :--- | :--- | :--- | :--- | :--- |
| **SAST** | CodeQL (`javascript-typescript`, `security-extended`) + `.github/scripts/check-codeql-sarif.mjs` | `.github/workflows/security.yml` | Bloqueante en `HIGH`/`CRITICAL` (`security-severity >= 7.0` o `level=error`), fail-closed si falta SARIF | `codeql-sarif` (30 d) + Code Scanning |
| **SAST complementario** | Semgrep (`1.190.0`, fijado por digest SHA256; `p/typescript`, `p/nodejs`, `p/owasp-top-ten`, `p/dockerfile`) | `.github/workflows/security.yml` | Bloqueante en severidad `ERROR` | `semgrep-sarif` (30 d) + Code Scanning |
| **Secret Scanning (PR/Historial)** | Gitleaks CLI (`v8.30.1`, MIT, verificado por SHA-256) + `.gitleaks.toml` (`condition = "AND"`, literales concretos) | `.github/workflows/security.yml` | Bloqueante ante cualquier secreto en el rango de commits del PR / historial completo (incluye autoprueba de políticas) | `gitleaks-pr-sarif` (30 d, redactado) |
| **Secret Scanning (Snapshot)** | Gitleaks CLI (`v8.30.1`, MIT, verificado por SHA-256) + `.gitleaks.toml` | `.github/workflows/security.yml` | Bloqueante ante cualquier secreto en el estado actual de `src/`, `prisma/` y `tests/` | `gitleaks-snapshot-sarif` (`gitleaks-src.sarif`, `gitleaks-prisma.sarif`, `gitleaks-tests.sarif`, 30 d, redactado) |
| **Vulnerabilidades de imagen** | Trivy `image` (`os,library`, **`ignore-unfixed: false`**) | `.github/workflows/security.yml` | Bloqueante en `HIGH` y `CRITICAL` (incluye CVEs sin parche) | `trivy-sarif-reports` (30 d) + Code Scanning |
| **Seguridad de Dockerfile y Compose** | Trivy `config` (`Dockerfile`, `docker-compose.yml`) | `.github/workflows/security.yml` | Bloqueante en `HIGH` y `CRITICAL` | `trivy-sarif-reports` (30 d) + Code Scanning |
| **SBOM** | Trivy `image --format cyclonedx` | `.github/workflows/security.yml` | Obligatorio (`if-no-files-found: error`) | `sbom-backend-cyclonedx` (`sbom-backend-cyclonedx.json`, 30 d) |
| **SCA de producción** | `npm audit --omit=dev --audit-level=high` | `.github/workflows/ci.yml` | Bloqueante en `HIGH` y `CRITICAL` *(sin duplicar en `security.yml`)* | Log del job `verify` |
| **Actualización / alertas de dependencias** | Dependabot en modo **monitorización** *(sin PRs automáticos de versión ni seguridad)* | Settings de GitHub *(sin `.github/dependabot.yml`)* | Notificaciones manuales cuando el administrador habilite *Dependabot alerts* | Alertas en *Security → Dependabot* |

### Fijación de cadena de suministro (supply-chain)

Todas las GitHub Actions de terceros en `.github/workflows/security.yml` están fijadas mediante **SHA de commit completo** (con comentario de versión correspondiente). El binario `gitleaks` (`v8.30.1`) se verifica con `sha256sum -c` antes de ejecutarse y la imagen de Semgrep se fija por digest SHA256. Se evita `gitleaks/gitleaks-action` porque la cuenta `ECIMyCampus` es una **Organización** y dicha acción exige `GITLEAKS_LICENSE`.

### Gate bloqueante explícito de CodeQL y allowlists estrictas de Gitleaks

- **CodeQL:** además de `upload: always` hacia GitHub Code Scanning y el artefacto `codeql-sarif` (30 d), el paso `Enforce CodeQL blocking policy (HIGH,CRITICAL)` evalúa directamente el SARIF generado mediante `.github/scripts/check-codeql-sarif.mjs` (resolviendo reglas tanto en `tool.driver.rules` como en `tool.extensions[].rules`). Falla con código `1` ante cualquier hallazgo con `security-severity >= 7.0` (`HIGH`/`CRITICAL`) o `level=error` sin score, y falla en modo *fail-closed* si el SARIF falta, está vacío o es inválido. Su lógica se valida en cada corrida mediante `node --test .github/scripts/check-codeql-sarif.test.mjs`.
- **Gitleaks (`.gitleaks.toml`):** todas las `[[allowlists]]` utilizan `condition = "AND"` y `regexTarget = "secret"`, exigiendo coincidencia simultánea entre la ruta exacta y cada literal sintético concreto anclado (`^...$`). Se eliminó el comodín `ci_only_[a-z0-9_]+` y **no existe exclusión global para `tests/`**. El workflow separa el escaneo del rango de commits (`Secret Scanning (Gitleaks - PR/History)`, con autopruebas negativas y positivas) del escaneo del árbol actual (`Secret Scanning (Gitleaks - Snapshot)` sobre `src/`, `prisma/` y `tests/`), cada uno con sus propios artefactos SARIF redactados. **Nota técnica (`v8.30.1`):** `gitleaks dir` omite archivos completos que coinciden con `paths` aunque exista `condition = "AND"` (`1.37 MB` vs `2.19 MB` reales en `tests/`); por ello el job de snapshot utiliza `gitleaks git` sobre repositorios temporales de un solo commit para garantizar la cobertura del **100 % de los bytes** sin omitir archivos con excepciones puntuales.

#### D. Auditoría de los 37 hallazgos sintéticos de Gitleaks en `tests/` (`0` secretos reales)
- **3 hallazgos con forma de token/credencial** (`stripe-access-token` en `tests/qa/unit/text-moderation.test.ts:85`, `jwt` en `tests/shared/observability.test.ts:187` y `AccountKey` base64 en `tests/shared/blob-storage.test.ts:202`): refactorizados para construirse dinámicamente en tiempo de ejecución preservando aserciones idénticas sin excepciones en `.gitleaks.toml`.
- **1 hallazgo de clave pública del emulador Azurite** (`tests/helpers/azurite-harness.ts:8`, credencial pública documentada de Microsoft para `devstoreaccount1`): excepción exacta con `condition = "AND"` y ruta anclada.
- **33 hallazgos sintéticos `generic-api-key`** (valores ficticios de pruebas unitarias e integración para `jwtSecret`/`qrHmacSecret`/`emailVerificationToken` en 12 archivos de pruebas, incluidos 21 en `tests/integration/pgbouncer-prisma.test.ts`): excepciones exactas por archivo y literal anclado con `condition = "AND"` y `regexTarget = "secret"`, **sin publicar ni registrar valores literales en logs ni documentación**.

#### E. Mitigación CodeQL `js/missing-rate-limiting` (`HIGH`, `7.5`)
- **Causa raíz:** `createAuthenticationPlugin` (`src/shared/security/auth.guard.ts:81`) ejecutaba `request.jwtVerify()` y `verifyActorSession(claims.id)` en `onRequest` antes de `@fastify/rate-limit`, que corre en `preValidation`.
- **Corrección mínima aplicada (sin supresiones ni exclusiones):** se añadió un límite previo de autenticación por IP (`preAuth`, `500 req/min/IP` por defecto o `max(global * 5, 500)`, eximiendo `/health` y `/health/ready`) ejecutado con `app.createRateLimit(...)` dentro del hook `onRequest` de `createAuthenticationPlugin` antes de `jwtVerify()` y `verifyActorSession()`, manteniendo intactos los límites por usuario en `preValidation` para no afectar campus NAT.

## 2. Política de severidades y excepciones

- **`HIGH` y `CRITICAL` en producción, imagen Docker, configuración IaC, SAST o secretos:** **bloqueantes**. No se utiliza `ignore-unfixed: true` ni `--exit-code 0` para silenciar el gate final.
- **Excepciones:** solo se admiten si están:
  1. Acotadas a un identificador concreto (ej. CVE o regla específica, nunca directorios completos de `src/` o `prisma/`).
  2. Justificadas técnicamente (impacto real y mitigación compensatoria).
  3. Registradas en este documento con fecha de revisión y plan de remediación.

### Vulnerabilidades conocidas en seguimiento (línea base de auditoría `PR-6.3`)

#### A. Dependencias de producción (`npm audit --omit=dev` y `Trivy image`)
- **`0` vulnerabilidades `HIGH` / `CRITICAL`** (cumple gates bloqueantes de `ci.yml` y `security.yml`).
- **`2` alertas `MODERATE` / `MEDIUM` (upstream, mismo paquete raíz):**
  - `@opentelemetry/instrumentation-http@0.221.0` (`GHSA-3v2p-hm54-8qcq` / `CVE-2026-128080`, corregida en `0.222.0`), dependencia transitiva fijada por `@azure/monitor-opentelemetry@1.21.0`.
  - **Impacto / mitigación:** severidad moderada; no se fuerza override incompatible entre `@opentelemetry/core` `2.10.0` y `2.11.0`/`0.303.0`.
  - **Seguimiento:** actualizar cuando `@azure/monitor-opentelemetry` publique una versión que incluya `@opentelemetry/instrumentation-http >= 0.222.0` (vía Dependabot semanal o PR dedicado).

#### B. Endurecimiento aplicado en la imagen Docker `runner` tras el primer escaneo Trivy
- El primer escaneo de `PR-6.3` (`50440393031`) detectó **`3` CVEs `HIGH` OS** (`CVE-2026-124747` en `busybox`, `busybox-binsh` y `ssl_client` `1.38.0-r9`, corregido en `1.38.0-r12`) y **`35` CVEs `HIGH`/`CRITICAL` (`1 CRITICAL` + `34 HIGH`)** exclusivamente dentro de `/usr/local/lib/node_modules/npm/` (CLI global no utilizado en runtime `node dist/server.js`).
- **Remediación aplicada en `Dockerfile` (etapa `runner`):** `apk upgrade --no-cache` y eliminación de `npm`, `npx` y `corepack` globales únicamente en la imagen final `runner` (la etapa `builder` / `migrate` conserva `npm`/`npx` para `prisma migrate deploy`).
- **`DS-0026` (`LOW`/note en `trivy-config.sarif`):** ausencia de directiva `HEALTHCHECK` en `Dockerfile`. No bloqueante; Azure Container Apps gestiona sondas HTTP activas contra `/health` y `/health/ready`.

#### C. Dependencias de desarrollo (`npm audit`, excluidas de la imagen Docker mediante `npm prune --omit=dev`)
Las siguientes **4 vulnerabilidades `CRITICAL`** detectadas en la auditoría de `PR-6.3` afectan exclusivamente a `devDependencies` de pruebas locales/CI y **no se incluyen en la imagen runner de producción**:

| Paquete | Severidad | Directa | Remediación reportada | Estado en `PR-6.3` |
| :--- | :---: | :---: | :--- | :--- |
| `vitest` | `critical` | Sí | `vitest@5.1.2` *(semver major)* | Documentada; fuera de alcance de `PR-6.3` |
| `tinypool` | `critical` | No (vía `vitest`) | `vitest@5.1.2` *(semver major)* | Documentada; fuera de alcance de `PR-6.3` |
| `vite` | `critical` | No (vía `vitest`) | `fix` disponible | Documentada; pendiente de PR de tooling |
| `cross-spawn` | `critical` | No | `fix` disponible | Documentada; pendiente de PR de tooling |

*No se ejecutan actualizaciones mayores (`vitest 3 → 5`) dentro de `PR-6.3` para evitar riesgo de regresión en la suite de 1.000 pruebas.*

#### F. Hallazgos históricos auditados en `.gitleaksignore` (`4` fixtures sintéticos, `0` credenciales reales)
Tras el merge del PR #34, el escaneo completo de historial (`292` commits) detectó exactamente 4 coincidencias históricas, todas auditadas individualmente como **fixtures sintéticos de pruebas** (sin credenciales reales ni necesidad de rotación) y registradas por fingerprint exacto (`<commit>:<ruta>:<regla>:<línea>`) en `.gitleaksignore` sin debilitar `.gitleaks.toml` ni almacenar valores:

- `d8a0762193c50b45e9b40cf5f919d0dc7433ef59:tests/shared/observability.test.ts:jwt:187` (`jwt`, fixture sintético de redacción Pino; ya refactorizado en HEAD).
- `dba6753fd19c8bc5a357f6e9ec672cb85c1cb431:tests/qa/unit/text-moderation.test.ts:stripe-access-token:85` (`stripe-access-token`, fixture sintético de sanitización Q&A; ya refactorizado en HEAD).
- `709e3309f6f74c6a32f008ef37e56a5a764ba81e:tests/shared/blob-storage.test.ts:generic-api-key:120` (`generic-api-key`, clave base64 sintética para pruebas de errores seguros; ya refactorizada en HEAD).
- `b4650399cc6fb6714a02e1b588f3a1309ecfe8da:tests/web/auth.routes.test.ts:generic-api-key:14` (`generic-api-key`, secreto JWT sintético en ruta histórica previa a la reorganización de pruebas).

### Estrategia de Dependabot (solo monitorización)
- **Dependabot Version Updates:** **desactivado** mediante la eliminación de `.github/dependabot.yml` para evitar PRs automáticos programados.
- **Dependabot Security Updates:** confirmado en estado **`disabled`** vía API (`security_and_analysis.dependabot_security_updates.status`).
- **Dependabot Alerts:** actualmente **`disabled`** (`HTTP 403` en API); requiere activación manual por un administrador en *Settings → Code security and analysis* (ver Sección 4).

## 3. Cómo descargar e inspeccionar el SBOM CycloneDX

1. Abrir la corrida correspondiente del workflow **Security (DevSecOps)** en GitHub Actions.
2. Descargar el artefacto **`sbom-backend-cyclonedx`** (`sbom-backend-cyclonedx.json`, retención 30 días).
3. Validar que contiene formato `CycloneDX` JSON (`bomFormat: "CycloneDX"`) con el inventario real de paquetes OS (`alpine`/`openssl`) y paquetes `npm` de producción (`node_modules` tras `npm prune --omit=dev`).

## 4. Configuraciones administrativas pendientes en GitHub

> **Importante:** la creación de archivos en este PR **no activa automáticamente** estas protecciones de plataforma. Requieren permisos de administrador del repositorio `ECIMyCampus/eci-mycampus-backend`.

1. **Activar GitHub Secret Scanning y Push Protection** en *Settings → Code security and analysis*:
   - `secret_scanning: enabled`
   - `secret_scanning_push_protection: enabled`
   - `secret_scanning_validity_checks: enabled`
2. **Configurar Dependabot en modo monitorización** en *Settings → Code security and analysis*:
   - Verificar **Dependency graph**: `enabled`.
   - **Activar Dependabot alerts** (`enabled`; actualmente deshabilitadas, HTTP `403`).
   - Mantener **Dependabot security updates**: `disabled` (ya confirmado en `disabled` vía API) para no recibir PRs automáticos.
3. **Endurecer el ruleset `28851556` (`main-protection`)** sobre `main` y `develop`:
   - Configurar `required_approving_review_count >= 1` (actualmente `0`).
   - Declarar `required_status_checks` obligatorios:
     - `verify` (`CI`)
     - `SAST (CodeQL)`
     - `SAST (Semgrep)`
     - `Secret Scanning (Gitleaks - PR/History)`
     - `Secret Scanning (Gitleaks - Snapshot)`
     - `Container, IaC & SBOM (Trivy)`
4. **Estrategia de rama `main`:** confirmar promoción controlada desde `develop` una vez cerrados los gates requeridos.

## 5. Alcance no incluido en `PR-6.3`

- No incluye pruebas de carga `k6` ni calibración de `connection_limit` en PgBouncer (corresponde a **`PR-6.4`**).
- No modifica código productivo, contratos HTTP, DTOs, frontend, OpenTelemetry (`PR-6.1`) ni la arquitectura del Worker in-process (`D-48`).
