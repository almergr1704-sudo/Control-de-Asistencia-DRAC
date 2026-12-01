<#
.SYNOPSIS
    Compila el backend DRAC y lo instala como Servicio de Windows mediante WinSW.
#>
[CmdletBinding()]
param(
    [string]$AppRoot = "C:\DRAC\app",
    [string]$WinSwDir = "C:\DRAC\winsw",
    [string]$ServiceId = "DRAC-Asistencia-Backend"
)

$ErrorActionPreference = "Stop"

Write-Host "=== [1/4] Compilando artefactos Node.js en $AppRoot ===" -ForegroundColor Cyan
Push-Location $AppRoot
try {
    npm ci --omit=dev
    npm run build
    npm run build:server
} finally {
    Pop-Location
}

Write-Host "=== [2/4] Preparando binario y configuracion WinSW ===" -ForegroundColor Cyan
if (-not (Test-Path $WinSwDir)) { New-Item -Path $WinSwDir -ItemType Directory -Force | Out-Null }
$winswExe = (Get-Command winsw -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
if (-not $winswExe) {
    $winswExe = "C:\ProgramData\chocolatey\bin\winsw.exe"
}
if (-not (Test-Path $winswExe)) {
    throw "No se encontro winsw.exe. Ejecute 01-Prerrequisitos-WindowsServer.ps1 o copie winsw-x64.exe a $WinSwDir\$ServiceId.exe"
}

$targetExe = Join-Path $WinSwDir "$ServiceId.exe"
$targetXml = Join-Path $WinSwDir "$ServiceId.xml"
Copy-Item -Path $winswExe -Destination $targetExe -Force
Copy-Item -Path (Join-Path $AppRoot "infra\windows-server\drac-backend-winsw.xml") -Destination $targetXml -Force

Write-Host "=== [3/4] Instalando / Reinstalando Servicio Windows $ServiceId ===" -ForegroundColor Cyan
$existing = Get-Service -Name $ServiceId -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.Status -eq "Running") { Stop-Service -Name $ServiceId -Force }
    & $targetExe uninstall | Out-Null
}
& $targetExe install
Start-Service -Name $ServiceId

Write-Host "=== [4/4] Verificando estado del Servicio ===" -ForegroundColor Green
Get-Service -Name $ServiceId | Format-Table Name, Status, StartType -AutoSize
