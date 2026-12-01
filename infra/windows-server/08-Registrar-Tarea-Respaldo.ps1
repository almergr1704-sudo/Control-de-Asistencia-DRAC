<#
.SYNOPSIS
    Registra una Tarea Programada de Windows Server para respaldos diarios a las 02:00 AM.
#>
[CmdletBinding()]
param(
    [string]$TaskName = "DRAC-Respaldo-PostgreSQL-OCI",
    [string]$ScriptPath = "C:\DRAC\app\infra\windows-server\07-Respaldo-PostgreSQL-OCI.ps1",
    [string]$RunAt = "02:00"
)

$ErrorActionPreference = "Stop"

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$ScriptPath`""
$trigger = New-ScheduledTaskTrigger -Daily -At $RunAt
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Tarea Programada '$TaskName' registrada correctamente (diaria a las $RunAt)." -ForegroundColor Green
Get-ScheduledTask -TaskName $TaskName | Format-Table TaskName, State -AutoSize
