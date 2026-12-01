<#
.SYNOPSIS
    Instala y valida prerrequisitos del servidor DRAC en Windows Server 2022 / 2025 (OCI).
.DESCRIPTION
    Ejecutar en PowerShell como Administrador en Windows Server.
    Habilita IIS + WebSockets e instala Node.js LTS, PostgreSQL para Windows, Git, WinSW,
    IIS URL Rewrite, Application Request Routing (ARR) y OCI CLI.
#>
[CmdletBinding()]
param(
    [string]$AppRoot = "C:\DRAC\app",
    [string]$BackupRoot = "D:\DRAC_BACKUPS",
    [switch]$SkipInstalls
)

$ErrorActionPreference = "Stop"

function Assert-Admin {
    $currentPrincipal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Este script debe ejecutarse en PowerShell como Administrador."
    }
}

Assert-Admin
Write-Host "=== [1/5] Creando estructura de directorios DRAC en Windows Server ===" -ForegroundColor Cyan
$dirs = @($AppRoot, "C:\DRAC\winsw", "C:\DRAC\logs", "C:\DRAC\certs", $BackupRoot)
foreach ($d in $dirs) {
    if (-not (Test-Path $d)) {
        New-Item -Path $d -ItemType Directory -Force | Out-Null
        Write-Host "Creado: $d"
    }
}

Write-Host "=== [2/5] Configurando zona horaria Peru (SA Pacific Standard Time) ===" -ForegroundColor Cyan
tzutil /s "SA Pacific Standard Time"

Write-Host "=== [3/5] Habilitando IIS y WebSocket Protocol en Windows Server ===" -ForegroundColor Cyan
$features = @(
    "Web-Server",
    "Web-WebServer",
    "Web-Common-Http",
    "Web-Http-Redirect",
    "Web-Http-Logging",
    "Web-Security",
    "Web-Filtering",
    "Web-Performance",
    "Web-Stat-Compression",
    "Web-Dyn-Compression",
    "Web-WebSockets",
    "Web-Mgmt-Tools",
    "Web-Mgmt-Console"
)
Install-WindowsFeature -Name $features -IncludeManagementTools | Out-Null

if (-not $SkipInstalls) {
    Write-Host "=== [4/5] Verificando gestor de paquetes Chocolatey y herramientas base ===" -ForegroundColor Cyan
    if (-not (Get-Command choco -ErrorAction SilentlyContinue)) {
        Set-ExecutionPolicy Bypass -Scope Process -Force
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072
        Invoke-Expression ((New-Object System.Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))
    }

    choco install -y nodejs-lts git postgresql16 winsw oci-cli urlrewrite iis-arr win-acme --no-progress
}

Write-Host "=== [5/5] Verificacion de binarios instalados ===" -ForegroundColor Green
$checks = @(
    @{ Name = "Node.js"; Cmd = "node -v" },
    @{ Name = "NPM"; Cmd = "npm -v" },
    @{ Name = "Git"; Cmd = "git --version" },
    @{ Name = "psql"; Cmd = "Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' | Select-Object -First 1 -ExpandProperty FullName" }
)
foreach ($c in $checks) {
    try {
        $out = Invoke-Expression $c.Cmd
        Write-Host "[OK] $($c.Name): $out" -ForegroundColor Green
    } catch {
        Write-Warning "[PENDIENTE] $($c.Name) no detectado en PATH actual."
    }
}

Write-Host "Prerrequisitos completados. Reinicie la sesion PowerShell si instalo nuevos binarios antes del Paso 2." -ForegroundColor Yellow
