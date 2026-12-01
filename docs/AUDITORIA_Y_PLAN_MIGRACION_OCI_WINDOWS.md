# Auditoría Técnica Integral y Plan de Migración a Oracle Cloud Infrastructure (OCI) + Windows Server + PostgreSQL

**Entidad:** Dirección Regional de Agricultura Cajamarca (DRAC)  
**Sistema:** Sistema de Control de Asistencia Institucional y Marcadores Biométricos ZKTeco  
**Plataforma Objetivo del Servidor:** **100% Windows Server (2022 o 2025 Datacenter/Standard x86_64)** en Oracle Cloud Infrastructure (OCI) — **Cero Linux/Ubuntu/Debian/`.sh`**.  
**Administración:** Computadora del administrador con **Windows 11** vía Escritorio Remoto (RDP) y PowerShell.  
**Estado Actual de Ejecución:** **Etapa A (Auditoría, Inventario, Esquema Limpio y Scripts Base)** — sin destrucción de Supabase ni alteración de `/data/*.json`.

---

## 1. Arquitectura Actual Auditada

| Capa | Tecnología Actual | Ubicación / Archivos Clave | Hallazgos Técnicos |
| :--- | :--- | :--- | :--- |
| **Frontend Web** | React `19.0.0`, TypeScript `5.7.2`, Vite `6.0.3`, Tailwind CSS `4.0.0` | `src/`, `src/App.tsx`, `src/components/app/*` (19 módulos) | Realiza llamadas directas desde navegador a Supabase (`@supabase/supabase-js` v2.118.0) además de endpoints `/api/*`. |
| **Desktop Electron** | Electron `33.2.1` + `electron-builder` `26.0.1` (Windows x64 NSIS / Portable / ZIP) | `electron/main.cjs`, `electron/preload.cjs`, `electron/zktecoDriver.cjs`, `electron/firewallManager.cjs`, `electron-builder.json` | Embebe `dist/server.cjs` al iniciar en producción y guarda datos en `%APPDATA%\DRAC Control de Asistencia\` (`data/`, `database/`, `backups/`, `sync/`, `config/`, `logs/`). |
| **Backend API** | Express `4.21.2`, Node.js `22` (`tsx` en dev, `esbuild` -> `dist/server.cjs`) | `server.ts` (7,550 líneas), `server/storageManager.ts`, `server/syncOutbox.ts`, `server/employeeProfileEnricher.ts` | Persistencia local en 17 JSON en `data/` + replicación asíncrona hacia Supabase vía `drac_sync_records` y tablas relacionales. |
| **Comunicación Biométrica** | Protocolo TCP/UDP ZKTeco (`node-zklib` + socket TCP puro `zktecoDriver.cjs`) y BioTime PRO HTTP/PG | `electron/zktecoDriver.cjs`, `server.ts` (`/iclock/cdata`, `/api/zkteco/*`, `/api/zkteco/biotime/*`) | Puerto TCP biométrico configurable (7496/4370) y soporte ADMS Push + BioTime PRO REST/PostgreSQL. |
| **Base de Datos Remota** | Supabase PostgreSQL + PostgREST + GoTrue Auth + Supabase Realtime | `supabase/drac_full_schema.sql`, `supabase/usuarios_reloj.sql`, `src/data/ddlSql.ts` | Aún sin credenciales reales configuradas en `.env` (usa URL placeholder `rfqgmoremevypexrrsyf.supabase.co` cuando no se ingresa proyecto real). |

---

## 2. Inventario Completo de Dependencias de Supabase

### 2.1 Cliente / Frontend (`src/`)
1. `src/lib/supabaseClient.ts`: Inicializa `createClient(url, anonKey)` con `persistSession: true`, gestiona `drac_supabase_config` y `drac_supabase_offline_queue` en `localStorage`, implementa `subscribeToDracRealtime()` vía `postgres_changes` en 12 tablas.
2. `src/services/authService.ts`: Invoca `supabase.auth.signInWithPassword()`, `signUp()`, `updateUser()`, `getSession()`, `onAuthStateChange()`, `signOut()`, consultas directas `supabase.from('usuarios'|'trabajadores')`, y tiene fallback hacia `/api/auth/login` y `/api/auth/change-password`.
3. `src/services/permitsService.ts`: Ejecuta `select/upsert/delete` directo desde navegador sobre `encargaturas`, `vacaciones` y `papeletas` con fallback a `/api/*`.
4. `src/services/attendanceService.ts`: Consulta `supabase.from('marcaciones_raw'|'asistencias'|'drac_sync_records')` además de IPC Electron y `/api/attendance/*`.
5. `src/components/auth/ForcePasswordChangeModal.tsx`: Importa `supabase` y delega actualización en `authService`.
6. `src/components/app/SupabaseSyncSection.tsx`: Interfaz para configurar URL/Anon Key, probar conexión y lanzar `/api/sync/full-sync` y `/api/sync/pull`.
7. `src/data/ddlSql.ts`: Copia embebida del DDL de Supabase para copiar/descargar desde la UI.

### 2.2 Backend (`server.ts`, `server/syncOutbox.ts`)
1. `server.ts`: Instancia `supabaseServer = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)`, lee/escribe `dispositivos_zkteco`, `papeletas`, `trabajadores`, `usuarios_reloj`, `vinculaciones_usuario_reloj`, `marcaciones_raw`, y expone `/api/supabase/*` y `/api/sync/*`.
2. `server/syncOutbox.ts`: Cola outbox persistente en `sync/sync-outbox.json` y cursor `sync/sync-state.json`; sincroniza hacia `drac_sync_records`, `sync_outbox_audit` y espejos relacionales en Supabase.

---

## 3. Inventario de Base de Datos, Tablas, Funciones, Triggers y Políticas

### 3.1 Inventario de Tablas DDL (`supabase/drac_full_schema.sql` + `usuarios_reloj.sql` + `src/data/ddlSql.ts`)
| Tabla | Clave Primaria | Claves Foráneas / Índices / Unicidad Clave | Estado en Esquema Limpio Windows (`postgres_windows_schema.sql`) |
| :--- | :--- | :--- | :--- |
| `dependencias` | `id` | `UNIQUE(codigo)` | Conservada + `record_version`, `updated_at` |
| `direcciones` | `id` | `UNIQUE(codigo)`, `FK(dependencia_id)` | Conservada |
| `areas_oficinas` | `id` | `UNIQUE(codigo)`, `FK(direccion_id, dependencia_id)` | Conservada + `parent_area_id`, `jefe_actual_id` |
| `cargos` | `id` | `UNIQUE(codigo)`, `FK(area_id)` | Conservada + `nivel_jerarquico` |
| `regimenes_laborales` | `id` | `UNIQUE(codigo)` | Conservada |
| `trabajadores` | `id` | `UNIQUE(codigo_drac)`, `UNIQUE(dni)`, índices `dni/codigo_drac/area/dependencia` | Conservada + índice `zkteco_pin` |
| `usuarios` | `id (UUID)` | `UNIQUE(username)`, `UNIQUE(email)`, `UNIQUE(trabajador_id)` | **Migrada**: se elimina `supabase_uid`; se añaden `password_algo`, `password_salt`, `failed_attempts`, `locked_until`, `token_version` |
| `turnos` | `id` | `UNIQUE(codigo)` | Conservada + ventanas `window_entry_start/exit_limit` |
| `horarios` | `id` | `UNIQUE(codigo)`, `FK(turno1_id, turno2_id)`, `CHECK(total_turnos IN (1,2))` | Conservada |
| `asignacion_horarios` | `id` | `FK(trabajador_id, horario_id)` | Conservada |
| `encargaturas` | `id` | `FK(jefe_titular_id, encargado_id)`, `CHECK(fecha_fin >= fecha_inicio)`, `CHECK(jefe_titular_id <> encargado_id)` | Conservada |
| `papeletas` | `id` | `UNIQUE(codigo)`, `FK(trabajador_id, aprobador_id, security_guard_id)` | Conservada + `signature_file_id` (referencia a OCI Object Storage) |
| `vacaciones` | `id` | `FK(trabajador_id, aprobado_por_rrhh_id)` | Conservada |
| `dispositivos_zkteco` / `marcadores_zkteco` | `id` | `UNIQUE(serial_number)` | Conservada en `dispositivos_zkteco` |
| `usuarios_reloj` | `id` | `UNIQUE(device_sn, pin)`, índices `sn/pin/present` | Conservada |
| `vinculaciones_usuario_reloj` | `id` | `FK(device_user_id, trabajador_id)`, `UNIQUE(device_user_id)`, `UNIQUE(device_sn, pin)` | Conservada |
| `historial_usuarios_reloj` | `id` | `FK(device_user_id)`, índice `(device_user_id, created_at DESC)` | Conservada |
| `consultas_usuarios_reloj` | `id` | Índice `created_at DESC` | Conservada |
| `marcaciones_raw` | `id` | `UNIQUE(device_sn, employee_code, timestamp)` | Conservada |
| `asistencias` | `id` | `UNIQUE(trabajador_id, fecha)`, `FK(trabajador_id, horario_id, papeleta_id)` | Conservada |
| `closed_periods` | `period` | PK `period (YYYY-MM)` | Conservada |
| `auditoria` | `id` | Índices `timestamp DESC`, `modulo` | **Reforzada**: trigger `trg_auditoria_immutable` prohíbe `UPDATE`/`DELETE` |
| `drac_sync_records` | `(entity_type, entity_id)` | Índice `(entity_type, updated_at DESC)` | Conservada |
| `sync_outbox_audit` | `id (UUID)` | `UNIQUE(idempotency_key)` | Conservada |
| `schema_migrations` | `id` | PK `id` | Conservada |
| *(Nuevas)* `user_sessions`, `password_history`, `archivos_institucionales` | `id (UUID)` | FKs a `usuarios(id)`, índice entidad para OCI Object Storage | Agregadas en `postgres_windows_schema.sql` |

### 3.2 Funciones, Triggers y Políticas Existentes
- **Funciones PL/pgSQL existentes:** `generate_next_drac_code()` (con `pg_advisory_xact_lock(74291845)` para correlativo sin huecos) y `fn_obtener_jefe_activo_unidad(p_unidad_id, p_fecha)` (resuelve encargaturas vigentes sobre jefe titular). Ambas preservadas íntegramente.
- **Publicaciones / RLS Supabase a retirar en Windows PostgreSQL:** `ALTER PUBLICATION supabase_realtime ADD TABLE drac_sync_records` y políticas RLS permisivas (`TO authenticated, anon USING (true)`). En la arquitectura OCI + Windows Server, la seguridad se aplica mediante:
  1. Red privada: PostgreSQL escucha **exclusivamente** en `127.0.0.1:5432` (inaccesible desde Internet).
  2. Backend Express verifica JWT/sesión y matriz RBAC en servidor antes de ejecutar consultas SQL parametrizadas con `pg.Pool`.
  3. Trigger `fn_notify_drac_change()` + `LISTEN drac_changes` reemplaza `supabase_realtime` hacia WebSockets seguros (`wss://`).

---

## 4. Inventario Real de Datos Locales, Usuarios y Almacenamiento de Archivos

### 4.1 Estado Actual en `/data/*.json` (Lectura Auditada)
| Archivo Local | Registros Actuales | Observaciones |
| :--- | :---: | :--- |
| `dependencias.json` | 1 | Sede Central DRAC Cajamarca |
| `direcciones.json` | 8 | Órganos de dirección y apoyo |
| `areas.json` | 28 | Áreas y oficinas orgánicas |
| `cargos.json` | 4 | Catálogo inicial de cargos |
| `employees.json` | 7 | **0 registros tienen `password_hash` aún** (`withPwdHash: 0`, `withAccess: 7`, `active: 7`) |
| `devices.json` | 1 | ZKTeco configurado |
| `papeletas.json` | 2 | Con campos de flujo y firma |
| `vacaciones.json` | 3 | Solicitudes registradas |
| `push-logs.json` | 1 | Log de recepción biométrica |
| `audit-logs.json` | 15 | Trazabilidad local |
| `raw-punches.json`, `attendance.json`, `turnos.json`, `horarios.json`, `asignacion-horarios.json`, `encargaturas.json`, `closed-periods.json` | 0 | Inicializados limpios listos para operación |

### 4.2 Autenticación Actual vs Objetivo
- **Actual:** `authService.ts` intenta Supabase GoTrue (`signInWithPassword`), luego tabla `usuarios`, luego `/api/auth/login` (**endpoint inexistente antes de esta auditoría**), y finalmente fallback local en `userAuthUtils.ts` con SHA-256 en navegador y claves temporales hardcoded (`Drac2026`, `Drac2026!`, `dni`, `123456`).
- **Riesgo Crítico Detectado:** La validación en navegador + políticas RLS `USING (true)` en Supabase permiten que cualquier cliente manipule estado o lea tablas sin autorización real del servidor.
- **Solución Implementada / Objetivo:** Endpoints reales `/api/auth/login`, `/api/auth/change-password`, `/api/auth/me`, `/api/auth/logout` en el backend Express con hashing servidor (`scrypt` / `argon2id`), bloqueo por intentos fallidos (`failed_attempts`, `locked_until`), invalidación de sesiones (`user_sessions`, `token_version`), y middleware RBAC obligatorio en todas las rutas `/api/*`.

### 4.3 Inventario de Archivos y Adjuntos
- **No existe uso de `supabase.storage` en el código fuente.**
- `papeletas.digital_signature_data` guarda actualmente imagen/vector Base64 dentro del payload JSON.
- `encargaturas.document_file_name` y `AutorizacionMarcacionTemporal.document_file_name` almacenan únicamente el nombre de archivo como metadato de texto.
- **Diseño Destino OCI Object Storage:** La tabla `archivos_institucionales` guarda únicamente metadatos (`object_key`, `oci_bucket`, `sha256_checksum`, `size_bytes`, `mime_type`), y los binarios/PDFs/firmas se almacenan en un bucket privado de **Oracle Cloud Object Storage** accesibles vía URL prefirmada o proxy autenticado en Express.

---

## 5. Riesgos Técnicos Detectados y Mitigación

| Riesgo | Severidad | Impacto | Mitigación Definida |
| :--- | :---: | :--- | :--- |
| **RLS Supabase `USING (true)` + claves en frontend** | Crítica | Cualquier cliente con `anonKey` puede leer/alterar datos directos en PostgREST. | Mover toda consulta a Express HTTPS con JWT verificado y middleware RBAC; cerrar acceso directo desde frontend al completar Etapa I. |
| **Dependencias C++ nativas (`argon2`, `better-sqlite3`) en `esbuild` + `electron-builder` Windows** | Alta | `esbuild` no empaqueta `.node` binarios nativos dentro de `dist/server.cjs`, y `electron-builder` requiere ABI compilado para Electron 33 x64 en Windows. | 1) En servidor Windows usar `crypto.scrypt` nativo de Node 22 (sin compilación C++) o instalar `argon2` externo fuera del bundle `.cjs`; 2) Para SQLite en Electron empaquetar prebuilt exacto para Electron 33 Win64 o `node:sqlite` (disponible experimentalmente en Node 22.5+ / Electron 33+) validado en `build-desktop.yml`. |
| **Exposición de PostgreSQL (5432) o Express (3000) a Internet** | Crítica | Ataques directos a BD o bypass de HTTPS. | `postgresql.conf` ligado solo a `127.0.0.1`; Security List/NSG OCI bloquea `5432` y `3000`; solo `443` (y `80` -> redirect `443`) + `3389` restringido a IP pública del administrador Windows 11. |
| **CORS abierto (`app.use(cors())`)** | Alta | Cualquier origen web puede invocar cookies/credenciales si se usan. | Configurar `CORS_ALLOWED_ORIGINS` con whitelist estricta (dominio Vercel institucional + `app://` / `file://` Desktop + `http://127.0.0.1:3000`), y usar tokens `Authorization: Bearer` en memoria. |
| **Relojes ZKTeco en LAN local vs Servidor en OCI** | Media | Los relojes biométricos `192.168.1.x` de Cajamarca/Agencias no son alcanzables directamente por IP privada desde OCI. | Se mantiene la aplicación de escritorio **Electron Desktop en la LAN** actuando como colector biométrico (`zktecoDriver.cjs` TCP 4370/7496 + BioTime PRO) que sincroniza vía HTTPS (`443`) + WebSocket (`wss://`) hacia el servidor OCI. |

---

## 6. Plan de Migración por Etapas (A – I)

- **Etapa A — Auditoría, Inventario y Preparación (ACTUAL):** Inventario completo, `postgres_windows_schema.sql`, scripts PowerShell/IIS/WinSW, actualización no destructiva de `.env.example` y rutas servidor base compatibles.
- **Etapa B — Aprovisionamiento en Oracle Cloud (Windows Server 2022/2025):** Crear VCN, Subred Pública, Internet Gateway, NSG/Security List (80, 443, 3389 restringido), instancia Compute Windows Server x86_64, Block Volume para respaldos y Bucket privado OCI Object Storage.
- **Etapa C — Instalación Base en Windows Server vía RDP:** Ejecutar `01-Prerrequisitos-WindowsServer.ps1` (Node.js 22 LTS, PostgreSQL 16/17 Windows, IIS + ARR + URL Rewrite + WebSocket, WinSW, OCI CLI Windows, win-acme/Certificado TLS).
- **Etapa D — Configuración de Seguridad, Firewall y Proxy IIS:** Ejecutar `02-Configurar-PostgreSQL-Windows.ps1`, `03-Configurar-Firewall-y-Seguridad.ps1`, `04-Configurar-IIS-ReverseProxy.ps1`, `05-Instalar-Servicio-WinSW.ps1`.
- **Etapa E — Migración de Datos desde Supabase / JSON a PostgreSQL Windows:** Ejecutar `06-Migrar-Supabase-a-PostgreSQL.ps1` y validar conteo de filas, secuencias (`generate_next_drac_code`) e integridad referencial.
- **Etapa F — Adaptación Completa de Backend (Express + `pg.Pool` + Auth + RBAC + WebSockets + OCI Object Storage):** Conectar todos los endpoints CRUD de `server.ts` a PostgreSQL transaccional, activar middleware RBAC obligatorio y servidor WebSocket (`ws`) alimentado por `LISTEN drac_changes`.
- **Etapa G — Adaptación Frontend Web (Vercel) y Escritorio (Electron + SQLite Offline):** Reemplazar llamadas directas `supabase.from()` por endpoints REST autenticados (`/api/*`) + cliente WebSocket `wss://` + cola offline SQLite en Electron.
- **Etapa H — Pruebas Integrales, Respaldo OCI y Validación de Restore:** Ejecutar `07-Respaldo-PostgreSQL-OCI.ps1`, `08-Registrar-Tarea-Respaldo.ps1`, `09-Restaurar-Respaldo.ps1` y `10-Verificar-Despliegue-Windows.ps1`.
- **Etapa I — Puesta en Producción Controlada (Cutover):** Redirigir DNS/Vercel y Electron hacia `https://api.<dominio-drac>`, monitoreo de 7 días con Supabase en solo lectura de respaldo y posterior retiro definitivo de dependencias Supabase.

---

## 7. Requisitos de Infraestructura en Oracle Cloud (OCI) para Windows Server

| Componente OCI | Especificación Recomendada (Producción Inicial DRAC) | Reglas de Red / Seguridad |
| :--- | :--- | :--- |
| **Imagen SO** | **Windows Server 2022 Datacenter** o **Windows Server 2025** (x86_64) | Actualizaciones Windows Update activas; idioma/zona horaria `SA Pacific Standard Time` (UTC-5 Perú). |
| **Shape Compute** | `VM.Standard.E5.Flex` o `VM.Standard.E4.Flex` — **2 OCPU (4 vCPU)** y **8–16 GB RAM** | Windows Server en OCI requiere shapes x86_64 flexibles (no ARM Ampere). |
| **Boot Volume** | **100 GB** (OCI requiere mínimo ~50–256 GB según imagen Windows; 100–128 GB óptimo para SO + PostgreSQL + logs) | Performance Balanceado (10 VPU). |
| **Block Volume Adicional** | **100 GB** (unidad `D:\DRAC_BACKUPS` para `pg_dump` local antes de subir a Object Storage) | Snapshot automático semanal opcional. |
| **VCN + Security List / NSG** | Subred pública con IP pública reservada | **Entrada permitida:** `TCP 443` (`0.0.0.0/0`), `TCP 80` (`0.0.0.0/0`, solo redirect HTTPS), `TCP 3389` (**ÚNICAMENTE IP pública/VPN del admin Windows 11**). **Bloqueado externamente:** `5432` (PostgreSQL), `3000` (Express), `135-139/445` (SMB). |
| **OCI Object Storage** | Bucket privado `drac-asistencia-archivos` + `drac-pg-backups` (Standard + Infrequent/Archive lifecycle) | Acceso mediante API Key/Instance Principal e IAM Policy de mínimo privilegio. |

---

## 8. Presupuesto Estimado Real en Oracle Cloud Infrastructure (USD / Mes)

> **Nota Crítica sobre OCI Always Free:** El nivel gratuito (*Always Free*) de Oracle Cloud **NO incluye licencias de Microsoft Windows Server** (solo Linux/Ubuntu/Oracle Linux). Toda VM Windows Server en OCI factura Compute + Licencia Windows (salvo esquema BYOL elegible).

| Concepto OCI (Región referencial US East / Ashburn / Sao Paulo) | Tarifa Unitaria Referencial | Escenario A: Licencia Incluida (OCI License Included) | Escenario B: BYOL (Si DRAC cuenta con licencia Microsoft elegible + SA) |
| :--- | :--- | :---: | :---: |
| **Compute x86 (`VM.Standard.E5.Flex`, 2 OCPU = 4 vCPU, 12 GB RAM, 744 h/mes)** | ~$0.030/OCPU-hr + ~$0.002/GB-hr | ~$62.50 | ~$62.50 |
| **Licencia Windows Server OCI** (`$0.092 / OCPU-hora` × 2 OCPU × 744 h) | $0.092 / OCPU-hr | **~$136.90** | $0.00 (Licencia propia) |
| **Boot Volume 100 GB + Block Volume Backups 100 GB** | ~$0.0255/GB-mes + ~$0.017/GB perf | ~$8.50 | ~$8.50 |
| **OCI Object Storage (50 GB adjuntos + backups mensuales)** | $0.0255/GB-mes Standard | ~$1.30 | ~$1.30 |
| **Tráfico saliente (Egress) Internet** | **Primeros 10 TB/mes GRATIS** | $0.00 | $0.00 |
| **IP Pública Reservada + Dominio DNS + TLS Let's Encrypt (`win-acme`)** | IP incluida / Let's Encrypt gratis | ~$0.00 (Dominio `.gob.pe`/`.pe` aparte) | ~$0.00 |
| **TOTAL ESTIMADO MENSUAL** | — | **~$209.20 USD / mes** *(o ~$120 USD con 1 OCPU / 8 GB RAM)* | **~$72.30 USD / mes** |

> **Alternativa de menor costo (1 OCPU / 2 vCPU, 8 GB RAM, Windows Server License Included):** Compute (~$34.20) + Licencia 1 OCPU (~$68.45) + Discos (~$8.50) ≈ **~$111.15 USD / mes** (suficiente para arranque piloto con <= 300 trabajadores; escalable en caliente a 2 OCPU cuando crezca la carga).

---

## 9. Variables de Entorno Requeridas

Definidas sin secretos en `.env.example` y configuradas únicamente en el servidor Windows (`C:\DRAC\app\.env`) y variables de entorno de Vercel (`VITE_API_BASE_URL`):
- **Servidor & Red:** `NODE_ENV`, `PORT`, `HOST=127.0.0.1`, `PUBLIC_API_URL`, `CORS_ALLOWED_ORIGINS`
- **PostgreSQL Windows:** `DATABASE_URL` o `PGHOST=127.0.0.1`, `PGPORT=5432`, `PGDATABASE=drac_asistencia`, `PGUSER=drac_app`, `PGPASSWORD`, `PGSSLMODE=disable` (loopback local)
- **Autenticación & Seguridad:** `AUTH_JWT_TTL_SECONDS`, `AUTH_REFRESH_TTL_DAYS`, `AUTH_LOCKOUT_MAX_ATTEMPTS`, `AUTH_LOCKOUT_MINUTES` *(y `AUTH_JWT_SECRET` configurado como variable de sistema/servicio en Windows Server, con fallback seguro en memoria en dev)*
- **OCI Object Storage:** `OCI_REGION`, `OCI_NAMESPACE`, `OCI_BUCKET_FILES`, `OCI_BUCKET_BACKUPS`, `OCI_S3_ENDPOINT`, `OCI_ACCESS_KEY_ID`, `OCI_SECRET_ACCESS_KEY`
- **Frontend Web (Vercel):** `VITE_API_BASE_URL=https://api.<dominio-drac>`, `VITE_WS_URL=wss://api.<dominio-drac>/ws`
- **Transición Temporal (hasta Etapa I):** `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`

---

## 10. Procedimiento Paso a Paso en Windows 11 (Admin) y Windows Server (OCI)

### Desde PC del Administrador (Windows 11)
1. Abrir **Conexión a Escritorio Remoto (`mstsc.exe`)** hacia la IP Pública reservada en OCI (puerto `3389`, permitido únicamente desde la IP del administrador).
2. Copiar el repositorio DRAC y los scripts de `infra/windows-server/` hacia `C:\DRAC\app` en el servidor Windows Server (mediante carpeta compartida RDP o `git clone` en PowerShell).
3. En Windows Server, abrir **PowerShell como Administrador** en `C:\DRAC\app\infra\windows-server`:
   - Paso 1: `.\01-Prerrequisitos-WindowsServer.ps1` (instala IIS, WebSocket, ARR, URL Rewrite, verifica Node.js 22 LTS, PostgreSQL 16/17 Windows, WinSW y OCI CLI).
   - Paso 2: `.\02-Configurar-PostgreSQL-Windows.ps1` (crea rol `drac_app`, base `drac_asistencia`, aplica `..\..\database\postgres_windows_schema.sql`, configura `scram-sha-256` y `listen_addresses = '127.0.0.1'`).
   - Paso 3: `.\03-Configurar-Firewall-y-Seguridad.ps1 -AdminIp "<IP_PUBLICA_WIN11>/32"` (reglas Windows Defender Firewall).
   - Paso 4: `.\04-Configurar-IIS-ReverseProxy.ps1 -Domain "<api.tu-dominio.gob.pe>"` (sitio IIS + ARR proxy a `127.0.0.1:3000` + WebSocket + headers de seguridad + preparación TLS `win-acme`).
   - Paso 5: `.\05-Instalar-Servicio-WinSW.ps1` (compila `npm run build` + `npm run build:server` y registra servicio Windows `DRAC-Asistencia-Backend`).
   - Paso 6: `.\06-Migrar-Supabase-a-PostgreSQL.ps1` (migra esquema/datos verificando conteos e idempotencia).
   - Paso 7 y 8: `.\08-Registrar-Tarea-Respaldo.ps1` (programa respaldo diario `pg_dump.exe` + SHA-256 + OCI Object Storage a las 02:00 AM).
   - Paso 9: `.\10-Verificar-Despliegue-Windows.ps1` (auditoría automatizada final en PowerShell).

---

## 11. Solicitud de Credenciales y Parámetros al Administrador (Para Etapas B–I)

Antes de ejecutar el aprovisionamiento en la nube y la migración de datos reales (Etapas B–I), proporcione:
1. **Dominio institucional / subdominio API** (ej. `asistencia-api.drac-cajamarca.gob.pe`) y correo técnico para certificado TLS (`win-acme`).
2. **IP pública fija de la PC Windows 11 del administrador** (para restringir puerto RDP `3389`).
3. **Preferencia de licencia en OCI:** *Windows Server License Included* (~$111–$209/mes) o *BYOL* (si la entidad posee licencias Microsoft con Software Assurance).
4. **Datos de OCI Object Storage:** Región OCI, Namespace, nombre de buckets y credenciales Customer Secret Key (S3-compatible) o perfil OCI CLI.
5. **Credenciales Supabase actuales** *(solo si ya existen datos productivos cargados en Supabase que deban exportarse con `pg_dump.exe` durante la Etapa E)*.
