#!/usr/bin/env bash
# ==============================================================================
# ECI MyCampus - Procedimiento de Recuperación ante Desastres (RNF-RES-01)
# RTO < 2 horas
# ==============================================================================
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Uso: $0 <ruta-al-archivo-de-respaldo.sql.gz>"
  exit 1
fi

BACKUP_FILE="$1"

if [ ! -f "${BACKUP_FILE}" ]; then
  echo "[ERROR] El archivo de respaldo especificado no existe: ${BACKUP_FILE}"
  exit 1
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "[ERROR] La variable DATABASE_URL no está definida."
  exit 1
fi

echo "[WARNING] Iniciando restauración de base de datos desde ${BACKUP_FILE}..."
echo "[WARNING] Esta operación sobreescribirá el contenido actual de la base de datos."

gunzip -c "${BACKUP_FILE}" | psql "${DATABASE_URL}"

echo "[SUCCESS] Base de datos restaurada exitosamente para ECI MyCampus."
