<#
.SYNOPSIS
    Ejecuta verificaciones de salud en Windows Server para el despliegue DRAC.
#>
[CmdletBinding()]
param(
    [string]$ServiceId = "DRAC-Asistencia-Backend",
    [string]$HealthUrl = "http://127.0.0.1:3000/api/health"
)

$ErrorActionPreference = "Continue"

Write-Host "=== [1/4] Estado del Servicio Windows Backend ===" -ForegroundColor Cyan
Get-Service -Name $ServiceId | Format-Table Name, Status, StartType -AutoSize

Write-Host "=== [2/4] Puertos en escucha (127.0.0.1:3000, 127.0.0.1:5432, IIS 80/443) ===" -ForegroundColor Cyan
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 80, 443, 3000, 5432 } |
    Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize

Write-Host "=== [3/4] Respuesta /api/health ===" -ForegroundColor Cyan
try {
    $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 5
    $resp | ConvertTo-Json -Depth 4
} catch {
    Write-Error "No responde $HealthUrl : $($_.Exception.Message)"
}

Write-Host "=== [4/4] Reglas de Firewall DRAC ===" -ForegroundColor Cyan
Get-NetFirewallRule -DisplayName "DRAC-*" | Select-Object DisplayName, Enabled, Direction, Action | Format-Table -AutoSize
