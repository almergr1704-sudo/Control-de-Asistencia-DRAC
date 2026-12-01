<#
.SYNOPSIS
    SCRIPT HISTÓRICO (TEMPORAL): Conservar únicamente hasta confirmar que migraste los datos hacia PostgreSQL en OCI; eliminar tras migración verificada.
    Migra datos desde Supabase PostgreSQL o desde JSON locales hacia PostgreSQL en Windows Server.
.DESCRIPTION
    Usa pg_dump.exe / pg_restore.exe / psql.exe nativos de Windows sin alterar el origen en Supabase.
#>
[CmdletBinding()]
param(
    [string]$SupabaseConnectionString = "",
    [Parameter(Mandatory = $true)]
    [string]$TargetConnectionString,
    [string]$WorkDir = "D:\DRAC_BACKUPS\migration"
)

$ErrorActionPreference = "Stop"

$pgBin = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin" -Directory | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $pgBin) { throw "No se encontro carpeta bin de PostgreSQL en Windows." }
$pgDump = Join-Path $pgBin "pg_dump.exe"
$pgRestore = Join-Path $pgBin "pg_restore.exe"
$psql = Join-Path $pgBin "psql.exe"

if (-not (Test-Path $WorkDir)) { New-Item -Path $WorkDir -ItemType Directory -Force | Out-Null }
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$dumpFile = Join-Path $WorkDir "supabase-export-$stamp.dump"

if ($SupabaseConnectionString) {
    Write-Host "=== [1/3] Exportando esquema public desde Supabase con pg_dump.exe ===" -ForegroundColor Cyan
    & $pgDump --dbname="$SupabaseConnectionString" --schema=public --data-only --format=custom --no-owner --no-privileges --file="$dumpFile"
    if ($LASTEXITCODE -ne 0) { throw "Error ejecutando pg_dump desde Supabase." }

    Write-Host "=== [2/3] Restaurando datos en PostgreSQL Windows Server (sin sobrescribir esquema limpio) ===" -ForegroundColor Cyan
    & $pgRestore --dbname="$TargetConnectionString" --data-only --disable-triggers --no-owner --no-privileges "$dumpFile"
    Write-Host "Export e import de pg_dump/pg_restore completado. Archivo preservado en: $dumpFile" -ForegroundColor Green
} else {
    Write-Warning "No se proporciono SupabaseConnectionString. Se omite extraccion remota; verifique conteos locales en la base destino."
}

Write-Host "=== [3/3] Validando conteo de registros y secuencias en PostgreSQL Windows ===" -ForegroundColor Cyan
$verifySql = @"
SELECT 'trabajadores' AS tabla, COUNT(*) AS registros FROM trabajadores
UNION ALL SELECT 'usuarios', COUNT(*) FROM usuarios
UNION ALL SELECT 'dispositivos_zkteco', COUNT(*) FROM dispositivos_zkteco
UNION ALL SELECT 'usuarios_reloj', COUNT(*) FROM usuarios_reloj
UNION ALL SELECT 'marcaciones_raw', COUNT(*) FROM marcaciones_raw
UNION ALL SELECT 'papeletas', COUNT(*) FROM papeletas
UNION ALL SELECT 'vacaciones', COUNT(*) FROM vacaciones
UNION ALL SELECT 'encargaturas', COUNT(*) FROM encargaturas
UNION ALL SELECT 'asistencias', COUNT(*) FROM asistencias
UNION ALL SELECT 'auditoria', COUNT(*) FROM auditoria;
SELECT generate_next_drac_code() AS siguiente_codigo_drac;
"@
$tmpVerify = Join-Path $WorkDir "verify-counts-$stamp.sql"
Set-Content -Path $tmpVerify -Value $verifySql -Encoding UTF8
& $psql "$TargetConnectionString" -f $tmpVerify
