<#
.SYNOPSIS
    Restaura un respaldo verificado SHA-256 en PostgreSQL Windows Server.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$DumpFilePath,
    [string]$TargetDb = "drac_asistencia_restore_test",
    [string]$DbUser = "drac_app",
    [string]$DbHost = "127.0.0.1",
    [int]$DbPort = 5432
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path $DumpFilePath)) { throw "Archivo de respaldo no encontrado: $DumpFilePath" }

$shaFile = "$DumpFilePath.sha256"
if (Test-Path $shaFile) {
    $expected = (Get-Content $shaFile -First 1).Split(" ")[0].Trim()
    $actual = (Get-FileHash -Path $DumpFilePath -Algorithm SHA256).Hash
    if ($expected -ne $actual) {
        throw "FALLO DE INTEGRIDAD SHA-256. Esperado=$expected, Actual=$actual"
    }
    Write-Host "[OK] Checksum SHA-256 verificado ($actual)." -ForegroundColor Green
}

$pgBin = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin" -Directory | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
$psql = Join-Path $pgBin "psql.exe"
$pgRestore = Join-Path $pgBin "pg_restore.exe"

Write-Host "Creando base temporal de verificacion '$TargetDb' si no existe..." -ForegroundColor Cyan
& $psql -h $DbHost -p $DbPort -U $DbUser -d postgres -c "SELECT 'CREATE DATABASE $TargetDb' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$TargetDb')\gexec"
& $pgRestore -h $DbHost -p $DbPort -U $DbUser -d $TargetDb --clean --if-exists --no-owner --no-privileges $DumpFilePath
Write-Host "Restauracion completada en '$TargetDb'." -ForegroundColor Green
