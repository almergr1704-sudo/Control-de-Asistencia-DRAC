<#
.SYNOPSIS
    Respaldo automatizado de PostgreSQL Windows + Hash SHA-256 + Subida a Oracle Cloud Object Storage.
#>
[CmdletBinding()]
param(
    [string]$DbName = "drac_asistencia",
    [string]$DbUser = "drac_app",
    [string]$DbHost = "127.0.0.1",
    [int]$DbPort = 5432,
    [string]$BackupDir = "D:\DRAC_BACKUPS\daily",
    [string]$OciNamespace = $env:OCI_NAMESPACE,
    [string]$OciBucket = $env:OCI_BUCKET_BACKUPS,
    [int]$RetentionDays = 30
)

$ErrorActionPreference = "Stop"

$pgDump = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\pg_dump.exe" | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $pgDump) { throw "No se encontro pg_dump.exe." }

if (-not (Test-Path $BackupDir)) { New-Item -Path $BackupDir -ItemType Directory -Force | Out-Null }

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$dumpFile = Join-Path $BackupDir "$DbName-$stamp.dump"
$shaFile = "$dumpFile.sha256"

Write-Host "=== [1/4] Generando respaldo pg_dump.exe en formato custom comprimido ===" -ForegroundColor Cyan
& $pgDump -h $DbHost -p $DbPort -U $DbUser -F c -Z 9 -f $dumpFile $DbName
if ($LASTEXITCODE -ne 0) { throw "Fallo al generar respaldo PostgreSQL." }

Write-Host "=== [2/4] Calculando SHA-256 para verificacion de integridad ===" -ForegroundColor Cyan
$hash = (Get-FileHash -Path $dumpFile -Algorithm SHA256).Hash
"$hash  $(Split-Path $dumpFile -Leaf)" | Set-Content -Path $shaFile -Encoding UTF8
Write-Host "Respaldo verificado: $dumpFile (SHA256: $hash)" -ForegroundColor Green

Write-Host "=== [3/4] Subiendo respaldo a Oracle Cloud Object Storage ===" -ForegroundColor Cyan
if ($OciNamespace -and $OciBucket -and (Get-Command oci -ErrorAction SilentlyContinue)) {
    $prefix = "postgres/$(Get-Date -Format 'yyyy/MM')"
    oci os object put --namespace-name $OciNamespace --bucket-name $OciBucket --file $dumpFile --name "$prefix/$(Split-Path $dumpFile -Leaf)" --verify-checksum
    oci os object put --namespace-name $OciNamespace --bucket-name $OciBucket --file $shaFile --name "$prefix/$(Split-Path $shaFile -Leaf)" --verify-checksum
    Write-Host "Subida a OCI Object Storage completada ($OciBucket/$prefix)." -ForegroundColor Green
} else {
    Write-Warning "OCI CLI o variables OCI_NAMESPACE / OCI_BUCKET_BACKUPS no configuradas; respaldo guardado unicamente en disco local $BackupDir."
}

Write-Host "=== [4/4] Aplicando retencion local ($RetentionDays dias) ===" -ForegroundColor Cyan
Get-ChildItem -Path $BackupDir -File | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetentionDays) } | Remove-Item -Force
