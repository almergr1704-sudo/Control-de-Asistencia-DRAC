<#
.SYNOPSIS
    Configura Windows Defender Firewall para servidor OCI DRAC Cajamarca.
.DESCRIPTION
    - Permite HTTP (80) y HTTPS (443) hacia IIS
    - Restringe RDP (3389) unicamente a la IP publica del administrador Windows 11
    - Bloquea explicitamente PostgreSQL (5432) y Node backend interno (3000) desde el exterior
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$AdminRdpCidr # Ej: "190.237.45.12/32"
)

$ErrorActionPreference = "Stop"

Write-Host "=== Configurando Windows Defender Firewall DRAC ===" -ForegroundColor Cyan

# Limpiar reglas previas si existen
$ruleNames = @(
    "DRAC-IIS-HTTP-80-IN",
    "DRAC-IIS-HTTPS-443-IN",
    "DRAC-RDP-AdminOnly-3389-IN",
    "DRAC-PG-BlockExternal-5432-IN",
    "DRAC-Express-BlockExternal-3000-IN"
)
foreach ($rn in $ruleNames) {
    Get-NetFirewallRule -DisplayName $rn -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
}

New-NetFirewallRule -DisplayName "DRAC-IIS-HTTP-80-IN" -Direction Inbound -Protocol TCP -LocalPort 80 -Action Allow -Profile Any | Out-Null
New-NetFirewallRule -DisplayName "DRAC-IIS-HTTPS-443-IN" -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow -Profile Any | Out-Null

# Restringir RDP 3389 unicamente a la IP fija del administrador Windows 11
New-NetFirewallRule -DisplayName "DRAC-RDP-AdminOnly-3389-IN" -Direction Inbound -Protocol TCP -LocalPort 3389 -RemoteAddress $AdminRdpCidr -Action Allow -Profile Any | Out-Null

# Bloquear acceso externo directo a PostgreSQL (5432) y Express (3000)
New-NetFirewallRule -DisplayName "DRAC-PG-BlockExternal-5432-IN" -Direction Inbound -Protocol TCP -LocalPort 5432 -Action Block -Profile Any | Out-Null
New-NetFirewallRule -DisplayName "DRAC-Express-BlockExternal-3000-IN" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Block -Profile Any | Out-Null

Write-Host "Reglas de Windows Defender Firewall aplicadas." -ForegroundColor Green
Write-Warning "Verifique tambien en Oracle Cloud Console (VCN Security List / NSG) que el puerto 3389 solo permita $AdminRdpCidr y los puertos 5432 y 3000 no esten expuestos."
