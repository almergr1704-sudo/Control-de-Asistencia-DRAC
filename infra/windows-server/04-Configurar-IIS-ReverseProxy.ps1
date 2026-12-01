<#
.SYNOPSIS
    Configura IIS como Reverse Proxy HTTPS + WebSockets hacia Express (127.0.0.1:3000).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$DomainName,
    [string]$SiteName = "DRAC-Asistencia-API",
    [string]$PhysicalPath = "C:\DRAC\iis-proxy",
    [string]$WebConfigSource = "C:\DRAC\app\infra\windows-server\web.config"
)

$ErrorActionPreference = "Stop"
Import-Module WebAdministration

if (-not (Test-Path $PhysicalPath)) {
    New-Item -Path $PhysicalPath -ItemType Directory -Force | Out-Null
}

Write-Host "=== [1/4] Habilitando Proxy ARR en IIS ===" -ForegroundColor Cyan
$appcmd = "$env:SystemRoot\System32\inetsrv\appcmd.exe"
& $appcmd set config -section:system.webServer/proxy /enabled:"True" /preserveHostHeader:"True" /reverseRewriteHostInResponseHeaders:"False" /commit:apphost

Write-Host "=== [2/4] Creando Sitio IIS '$SiteName' para $DomainName ===" -ForegroundColor Cyan
if (Test-Path "IIS:\Sites\$SiteName") {
    Remove-Website -Name $SiteName
}
New-Website -Name $SiteName -PhysicalPath $PhysicalPath -HostHeader $DomainName -Port 80 | Out-Null

Write-Host "=== [3/4] Copiando web.config de Reverse Proxy + WebSocket + Seguridad ===" -ForegroundColor Cyan
Copy-Item -Path $WebConfigSource -Destination (Join-Path $PhysicalPath "web.config") -Force

Write-Host "=== [4/4] Configuracion HTTPS (win-acme) ===" -ForegroundColor Cyan
Write-Host "Para emitir el certificado TLS Let's Encrypt automatico en Windows Server:" -ForegroundColor Yellow
Write-Host "  wacs.exe --target iis --siteid $((Get-Website -Name $SiteName).Id) --host $DomainName --installation iis --accepttos" -ForegroundColor Gray
Write-Host "Sitio IIS $SiteName listo y apuntando a http://127.0.0.1:3000." -ForegroundColor Green
