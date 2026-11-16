#!/usr/bin/env bash
# ==============================================================================
# ECI MyCampus - Script de Respaldo Automatizado de Base de Datos (RNF-RES-01)
# RPO < 24 horas | Retención: 7 días
# ==============================================================================
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
BACKUP_FILE="${BACKUP_DIR}/eci_mycampus_backup_${TIMESTAMP}.sql.gz"
RETENTION_DAYS=7

mkdir -p "${BACKUP_DIR}"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "[ERROR] La variable DATABASE_URL no está definida."
  exit 1
fi

echo "[INFO] Iniciando respaldo de PostgreSQL para ECI MyCampus..."
echo "[INFO] Archivo de destino: ${BACKUP_FILE}"

pg_dump "${DATABASE_URL}" --format=plain --no-owner --no-privileges | gzip -9 > "${BACKUP_FILE}"

BACKUP_SIZE=$(du -h "${BACKUP_FILE}" | cut -f1)
echo "[SUCCESS] Respaldo completado exitosamente: ${BACKUP_FILE} (${BACKUP_SIZE})"

# Política de rotación y purga de respaldos con antigüedad mayor a 7 días
echo "[INFO] Purgando respaldos mayores a ${RETENTION_DAYS} días..."
find "${BACKUP_DIR}" -name "eci_mycampus_backup_*.sql.gz" -type f -mtime +${RETENTION_DAYS} -delete
echo "[SUCCESS] Política de retención aplicada."
