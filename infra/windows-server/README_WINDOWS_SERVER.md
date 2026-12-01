# Despliegue en Windows Server 2022 / 2025 (Oracle Cloud Infrastructure)

Todos los scripts en esta carpeta son **100% nativos para Windows Server** y están diseñados para ser administrados desde **Windows 11 vía Escritorio Remoto (RDP) y PowerShell como Administrador**.

## Orden de Ejecución en Windows Server

1. **`01-Prerrequisitos-WindowsServer.ps1`**: Habilita roles IIS (`Web-Server`, `Web-WebSockets`), instala herramientas necesarias vía `winget`/Chocolatey (Node.js 22 LTS, PostgreSQL 16/17 para Windows, Git, WinSW, ARR, URL Rewrite, OCI CLI).
2. **`02-Configurar-PostgreSQL-Windows.ps1`**: Asegura `listen_addresses = '127.0.0.1'` y `scram-sha-256`, crea el usuario `drac_app` y la base `drac_asistencia`, y aplica `..\..\database\postgres_windows_schema.sql`.
3. **`03-Configurar-Firewall-y-Seguridad.ps1`**: Configura Windows Defender Firewall bloqueando el puerto `5432` y restringiendo RDP (`3389`) a la IP del administrador Windows 11.
4. **`04-Configurar-IIS-ReverseProxy.ps1`**: Crea el sitio IIS con proxy inverso ARR hacia `http://127.0.0.1:3000`, soporte WebSocket (`wss://`), headers de seguridad y redirección HTTPS.
5. **`05-Instalar-Servicio-WinSW.ps1`**: Compila el proyecto (`npm run build` y `npm run build:server`) y registra el servicio nativo de Windows `DRAC-Asistencia-Backend` usando `drac-backend-winsw.xml`.
6. **`06-Migrar-Supabase-a-PostgreSQL.ps1`**: Migra datos desde Supabase (`pg_dump.exe` + `pg_restore.exe`) o desde `/data/*.json` locales hacia PostgreSQL Windows sin pérdida de registros.
7. **`07-Respaldo-PostgreSQL-OCI.ps1` y `08-Registrar-Tarea-Respaldo.ps1`**: Genera respaldos comprimidos + SHA-256 en `D:\DRAC_BACKUPS`, los sube a OCI Object Storage y registra una Tarea Programada diaria a las `02:00 AM`.
8. **`09-Restaurar-Respaldo.ps1`**: Verifica checksum SHA-256 y ejecuta `pg_restore.exe` controlado.
9. **`10-Verificar-Despliegue-Windows.ps1`**: Ejecuta pruebas integrales de servicio Windows, PostgreSQL, Firewall, IIS y `/api/health`.
