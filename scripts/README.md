# Estrategia de Respaldo y Recuperación ante Desastres (RNF-RES-01)

Este directorio contiene las herramientas y directrices operacionales para cumplir con el requerimiento no funcional **RNF-RES-01** de **ECI MyCampus**:
- **RPO (Recovery Point Objective):** < 24 horas (respaldo diario automatizado a las 02:00 AM).
- **RTO (Recovery Time Objective):** < 2 horas (tiempo de restauración de volcado).
- **Política de Retención:** 7 días de histórico local con rotación automática.

## 1. Respaldo Diario Programado (Linux / Cron)

Configuración recomendada en `crontab -e`:
```bash
0 2 * * * cd /opt/eci-mycampus-backend && ./scripts/backup-db.sh >> /var/log/eci-mycampus-backup.log 2>&1
```

## 2. Respaldo en Entornos Windows / PowerShell

```powershell
./scripts/backup-db.ps1 -BackupDir "./backups" -RetentionDays 7
```

## 3. Procedimiento de Restauración (Disaster Recovery)

En caso de fallo crítico de base de datos o corrupción de datos:
1. Asegurar que los servicios de aplicación se encuentren detenidos para evitar escrituras concurrentes.
2. Ejecutar la restauración indicando el archivo de volcado más reciente:
```bash
./scripts/restore-db.sh ./backups/eci_mycampus_backup_YYYYMMDD_HHMMSS.sql.gz
```
3. Ejecutar las migraciones de Prisma si se requiere sincronización de esquema:
```bash
npx prisma migrate deploy
```
4. Iniciar los servicios de backend y verificar el health check (`GET /health`).
