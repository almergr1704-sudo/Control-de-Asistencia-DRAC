<#
.SYNOPSIS
    Configura PostgreSQL para Windows en modo local seguro y aplica el esquema DRAC.
.DESCRIPTION
    - Restringe listen_addresses exclusivamente a '127.0.0.1'
    - Exige autenticacion scram-sha-256 en pg_hba.conf
    - Crea el rol institucional drac_app y la base DRAC-ASISTENCIA
    - Ejecuta database\postgres_windows_schema.sql
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [SecureString]$DbAppPassword,
    [string]$PostgresSuperUser = "postgres",
    [string]$DbName = "DRAC-ASISTENCIA",
    [string]$DbUser = "drac_app",
    [string]$SchemaPath = "C:\DRAC\app\database\postgres_windows_schema.sql"
)

$ErrorActionPreference = "Stop"

$psqlExe = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\psql.exe" | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $psqlExe) {
    throw "No se encontro psql.exe en C:\Program Files\PostgreSQL\*\bin\. Ejecute primero 01-Prerrequisitos-WindowsServer.ps1."
}

$pgDataDir = Split-Path (Split-Path $psqlExe -Parent) -Parent | Join-Path -ChildPath "data"
if (-not (Test-Path $pgDataDir)) {
    throw "No se encontro directorio data de PostgreSQL en $pgDataDir."
}

Write-Host "=== [1/4] Endureciendo postgresql.conf (solo loopback 127.0.0.1) ===" -ForegroundColor Cyan
$pgConf = Join-Path $pgDataDir "postgresql.conf"
$confContent = Get-Content $pgConf -Raw
if ($confContent -match "(?m)^#?\s*listen_addresses\s*=") {
    $confContent = [regex]::Replace($confContent, "(?m)^#?\s*listen_addresses\s*=.*$", "listen_addresses = '127.0.0.1'")
} else {
    $confContent += "`r`nlisten_addresses = '127.0.0.1'`r`n"
}
if ($confContent -match "(?m)^#?\s*password_encryption\s*=") {
    $confContent = [regex]::Replace($confContent, "(?m)^#?\s*password_encryption\s*=.*$", "password_encryption = scram-sha-256")
} else {
    $confContent += "password_encryption = scram-sha-256`r`n"
}
Set-Content -Path $pgConf -Value $confContent -Encoding UTF8

Write-Host "=== [2/4] Endureciendo pg_hba.conf (scram-sha-256 local) ===" -ForegroundColor Cyan
$pgHba = Join-Path $pgDataDir "pg_hba.conf"
$hbaRules = @"
# DRAC Cajamarca - Solo acceso local autenticado scram-sha-256
host    all             all             127.0.0.1/32            scram-sha-256
host    all             all             ::1/128                 scram-sha-256
"@
Set-Content -Path $pgHba -Value $hbaRules -Encoding UTF8

$pgService = Get-Service | Where-Object { $_.Name -like "postgresql*" } | Select-Object -First 1
if ($pgService) {
    Write-Host "Reiniciando servicio $($pgService.Name)..." -ForegroundColor Cyan
    Restart-Service -Name $pgService.Name -Force
}

Write-Host "=== [3/4] Creando rol $DbUser y base de datos $DbName ===" -ForegroundColor Cyan
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($DbAppPassword)
$plainPwd = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
[System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)

$escapedPwd = $plainPwd.Replace("'", "''")
$initSql = @"
DO `$`$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '$DbUser') THEN
        CREATE ROLE $DbUser WITH LOGIN PASSWORD '$escapedPwd';
    ELSE
        ALTER ROLE $DbUser WITH LOGIN PASSWORD '$escapedPwd';
    END IF;
END
`$`$;
SELECT 'CREATE DATABASE "$DbName" OWNER $DbUser ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$DbName')\gexec
"@

$tmpSql = Join-Path $env:TEMP "drac_pg_init.sql"
Set-Content -Path $tmpSql -Value $initSql -Encoding UTF8
& $psqlExe -U $PostgresSuperUser -h 127.0.0.1 -v ON_ERROR_STOP=1 -f $tmpSql
Remove-Item $tmpSql -Force -ErrorAction SilentlyContinue

Write-Host "=== [4/4] Aplicando esquema limpio DRAC ($SchemaPath) ===" -ForegroundColor Cyan
if (-not (Test-Path $SchemaPath)) {
    throw "No se encontro $SchemaPath"
}
$env:PGPASSWORD = $plainPwd
& $psqlExe -U $DbUser -d $DbName -h 127.0.0.1 -v ON_ERROR_STOP=1 -f $SchemaPath
$env:PGPASSWORD = ""

Write-Host "PostgreSQL configurado y esquema DRAC aplicado correctamente." -ForegroundColor Green
