# ==============================================================================
# ECI MyCampus - Script de Respaldo Automatizado de Base de Datos (RNF-RES-01)
# PowerShell (Windows) | RPO < 24 horas | Retención: 7 días
# ==============================================================================
param(
  [string]$BackupDir = "./backups",
  [int]$RetentionDays = 7
)

$ErrorActionPreference = "Stop"

if (-not $env:DATABASE_URL) {
  Write-Error "[ERROR] La variable de entorno DATABASE_URL no está definida."
  exit 1
}

if (-not (Test-Path $BackupDir)) {
  New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
}

$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$BackupFile = Join-Path $BackupDir "eci_mycampus_backup_${Timestamp}.sql"

Write-Host "[INFO] Iniciando respaldo de PostgreSQL para ECI MyCampus..."
Write-Host "[INFO] Archivo de destino: $BackupFile"

pg_dump "$env:DATABASE_URL" --format=plain --no-owner --no-privileges -f "$BackupFile"

Write-Host "[SUCCESS] Respaldo completado exitosamente: $BackupFile"

# Rotación de respaldos
$CutoffDate = (Get-Date).AddDays(-$RetentionDays)
Get-ChildItem -Path $BackupDir -Filter "eci_mycampus_backup_*.sql" | Where-Object { $_.LastWriteTime -lt $CutoffDate } | Remove-Item -Force
Write-Host "[SUCCESS] Política de retención aplicada (eliminados archivos mayores a $RetentionDays días)."
