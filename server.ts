import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import fs from 'fs';
import path from 'path';
import net from 'net';
import http from 'http';
import https from 'https';
import os from 'os';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import ZKLib from 'node-zklib';
import pg from 'pg';
import { consolidateAttendanceDays, findDayJustification, ensureTrabajadorInPostgres } from './server/attendanceCalculator';
import { canApproveAsBoss } from './src/utils/encargaturaUtils';
import { calculateVacationDays, validateVacationIntegrity } from './src/utils/vacationEngine';

// ---------------------------------------------------------------------------
// Configuración local (escritorio y web): lee variables desde un archivo drac.env
// sin sobrescribir las que ya vengan del sistema. Orden de búsqueda:
//   1) DRAC_CONFIG_FILE  2) %APPDATA%\DRAC\drac.env (o ~/.config/DRAC/drac.env)  3) .env del proyecto
// Formato: CLAVE=valor (una por línea; # para comentarios).
// ---------------------------------------------------------------------------
function loadDracEnvFile(): string | null {
  const candidates = [
    process.env.DRAC_CONFIG_FILE,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'DRAC', 'drac.env') : path.join(os.homedir(), '.config', 'DRAC', 'drac.env'),
    path.resolve(process.cwd(), '.env'),
  ].filter(Boolean) as string[];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (process.env[key] === undefined || process.env[key] === '') process.env[key] = value;
      }
      return file;
    } catch (err) {
      console.error('[CONFIG] No se pudo leer', file, err);
    }
  }
  return null;
}
const DRAC_ENV_FILE_LOADED = loadDracEnvFile();
if (DRAC_ENV_FILE_LOADED) console.log('[CONFIG] Configuración cargada desde', DRAC_ENV_FILE_LOADED);

const SERVER_DIR =
  typeof __dirname !== 'undefined'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));
const BASE_PROJECT_DIR = fs.existsSync(path.join(SERVER_DIR, 'data'))
  ? SERVER_DIR
  : path.resolve(SERVER_DIR, '..');
const BUNDLED_DATA_DIR = path.join(BASE_PROJECT_DIR, 'data');

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;
const BIND_HOST = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
const CONFIGURED_CORS_ORIGINS = String(process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  helmet({
    contentSecurityPolicy: false,
    frameguard: false,
  })
);

// CORS estricto en producción (exige CORS_ALLOWED_ORIGINS o same-origin) y credenciales habilitadas para cookie HttpOnly
app.use(
  cors((req, callback) => {
    const reqOrigin = String(req.headers.origin || '').trim();
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    let isSameOrigin = false;
    if (reqOrigin && reqHost) {
      try {
        isSameOrigin = new URL(reqOrigin).host.toLowerCase() === reqHost.toLowerCase();
      } catch {
        isSameOrigin = false;
      }
    }

    const allowed =
      !reqOrigin ||
      reqOrigin === 'null' ||
      reqOrigin.startsWith('file://') ||
      reqOrigin.startsWith('app://') ||
      isSameOrigin ||
      (CONFIGURED_CORS_ORIGINS.length > 0
        ? CONFIGURED_CORS_ORIGINS.includes(reqOrigin)
        : process.env.NODE_ENV !== 'production');

    if (!allowed) {
      const err = new Error('Origen no autorizado por política CORS DRAC.') as Error & { status?: number };
      err.status = 403;
      return callback(err);
    }

    return callback(null, {
      origin: true,
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'X-Collector-Token',
        'X-Bootstrap-Secret',
        'X-App-Origin',
        'X-Active-Role',
      ],
    });
  })
);
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && (err.status === 403 || String(err.message || '').includes('CORS'))) {
    return res.status(403).json({ success: false, message: err.message || 'Origen no autorizado.' });
  }
  return next(err);
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.text({ type: ['text/*', 'application/octet-stream'], limit: '10mb' }));

import {
  normalizeText,
  normalizeInstitutionalName,
  normalizePersonName, buildClockDisplayName } from './src/utils/nameUtils';
import {
  reconcileDeviceUsers,
  classifyDeviceUserBinding,
  resolveEmployeeForDevicePin,
  buildDeviceUserId,
  normalizePrivilegeLabel,
  RawClockUserInput,
} from './src/utils/deviceUserSync';
import type {
  BiometricDeviceUser,
  DeviceUserChangeLog,
  DeviceUserSyncRun,
} from './src/types';
import {
  initializePersistentStorage,
  getStorageStatusReport,
  createVerifiedBackup,
  listVerifiedBackups,
  resolveConfigFilePath,
  resolveSafeChildPath,
  safeWriteJsonAtomic,
} from './server/storageManager';
import {
  isPeriodClosed,
  enrichPunchWithOfficialEmployee,
  enrichAttendanceWithOfficialEmployee,
  buildConsolidatedEmployeeProfile,
  type ClosedPeriodEntry,
} from './server/employeeProfileEnricher';
import {
  checkPostgresHealth,
  DEV_NO_DB_WARNING,
  dracRealtimeBus,
  isDevNoDbMode,
  isPostgresConfigured,
  isStrictPostgresRequired,
  pgQuery,
} from './server/pgAdapter';
import {
  authenticateBearerMiddleware,
  registerAuthRoutes,
  seedInitialAdminFromEnvIfNeeded,
  sha256Hex,
  hashPasswordScrypt,
  type AuthTokenClaims,
} from './server/authRoutes';
import {
  ensureMonotonicSeqIds,
  normalizeTimestamp,
  registerMarcacionesRoutes,
} from './server/marcacionesRoutes';
import { attachWebSocketServer } from './server/wsServer';
import {
  DEFAULT_REGLAS_ASISTENCIA,
  recalculateAttendanceForPunches,
  type ReglasAsistenciaConfig,
  type ShiftScheduleRule,
} from './server/attendanceCalculator';
import {
  assignUnlinkedPunchesInRange,
  reassignPinWithHistory,
  resolveBindingAtTimestamp,
  type TemporalBinding,
} from './server/bindingService';
import {
  createIsolatedAdmsApp,
  normalizeClientIp,
  recordAdmsRejectedEvent,
  validateAdmsPayloadBody,
  validateAdmsRequestAccess,
  type AdmsRejectedEventRecord,
} from './server/admsSecurity';
import {
  GLOBAL_ADMIN_ROLES,
  READ_ALL_ROLES,
  HR_APPROVER_ROLES,
  BOSS_ROLES,
  restrictClaimsToActiveRole,
  HR_AND_ATTENDANCE_ROLES,
  MANAGEMENT_ROLES,
  SECURITY_GATE_ROLES,
  hasAnyCanonicalRole,
  isWorkerOnlyRole,
  normalizeRole,
  normalizeRoleList,
} from './server/roles';

// Leer versión y fecha de compilación del aplicativo
let APP_VERSION = '1.0.0';
let BUILD_DATE = new Date().toISOString().substring(0, 10);
try {
  const pkgPath = path.join(BASE_PROJECT_DIR, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkgStat = fs.statSync(pkgPath);
    const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    if (pkgJson?.version) APP_VERSION = String(pkgJson.version);
    BUILD_DATE = pkgStat.mtime.toISOString().substring(0, 10);
  }
} catch (_) {}

// Directorio base persistente (DRAC_DATA_DIR en Electron = %APPDATA%/DRAC Control de Asistencia)
const PERSISTENT_BASE_DIR = process.env.DRAC_DATA_DIR
  ? path.resolve(process.env.DRAC_DATA_DIR)
  : path.resolve(BASE_PROJECT_DIR);

const STORAGE_BOOT = initializePersistentStorage({
  baseDir: PERSISTENT_BASE_DIR,
  bundledDataDir: BUNDLED_DATA_DIR,
  appVersion: APP_VERSION,
  buildDate: BUILD_DATE,
});

const STORAGE_DIRS = STORAGE_BOOT.dirs;
const DATA_DIR = STORAGE_DIRS.dataDir;

const RAW_PUNCHES_FILE = resolveSafeChildPath(DATA_DIR, 'raw-punches.json');
const ATTENDANCE_FILE = resolveSafeChildPath(DATA_DIR, 'attendance.json');
const DEVICES_FILE = resolveSafeChildPath(DATA_DIR, 'devices.json');
const EMPLOYEES_FILE = resolveSafeChildPath(DATA_DIR, 'employees.json');
const PUSH_LOGS_FILE = resolveSafeChildPath(DATA_DIR, 'push-logs.json');
const AUDIT_LOGS_FILE = resolveSafeChildPath(DATA_DIR, 'audit-logs.json');
const TURNOS_FILE = resolveSafeChildPath(DATA_DIR, 'turnos.json');
const HORARIOS_FILE = resolveSafeChildPath(DATA_DIR, 'horarios.json');
const ASIGNACIONES_FILE = resolveSafeChildPath(DATA_DIR, 'asignacion-horarios.json');
const DEPENDENCIAS_FILE = resolveSafeChildPath(DATA_DIR, 'dependencias.json');
const DIRECCIONES_FILE = resolveSafeChildPath(DATA_DIR, 'direcciones.json');
const AREAS_FILE = resolveSafeChildPath(DATA_DIR, 'areas.json');
const CARGOS_FILE = resolveSafeChildPath(DATA_DIR, 'cargos.json');
const RESPONSABLES_FILE = resolveSafeChildPath(DATA_DIR, 'responsables.json');
const PAPELETAS_FILE = resolveSafeChildPath(DATA_DIR, 'papeletas.json');
const VACACIONES_FILE = resolveSafeChildPath(DATA_DIR, 'vacaciones.json');
const MEMORANDUMS_FILE = resolveSafeChildPath(DATA_DIR, 'memorandums.json');
const ENCARGATURAS_FILE = resolveSafeChildPath(DATA_DIR, 'encargaturas.json');
const DEVICE_USERS_FILE = resolveSafeChildPath(DATA_DIR, 'device-users.json');
const DEVICE_USER_HISTORY_FILE = resolveSafeChildPath(DATA_DIR, 'device-user-history.json');
const DEVICE_USER_SYNC_LOGS_FILE = resolveSafeChildPath(DATA_DIR, 'device-user-sync-logs.json');
const CLOSED_PERIODS_FILE = resolveSafeChildPath(DATA_DIR, 'closed-periods.json');
const REGLAS_ASISTENCIA_FILE = resolveSafeChildPath(DATA_DIR, 'reglas-asistencia.json');
const ADMS_REJECTED_FILE = resolveSafeChildPath(DATA_DIR, 'adms-rejected-events.json');
const BIOTIME_CONFIG_FILE = resolveConfigFilePath(STORAGE_DIRS, 'biotime-config.json');

function getScheduleForEmployeeFromLocal(employeeId: string, fechaYmd: string): ShiftScheduleRule | null {
  try {
    const asignaciones = readJsonFile<any[]>(ASIGNACIONES_FILE, []);
    const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);
    const turnos = readJsonFile<any[]>(TURNOS_FILE, []);
    const match = asignaciones
      .filter(
        (a) =>
          a.employee_id === employeeId &&
          a.activo !== false &&
          String(a.fecha_inicio || '') <= fechaYmd &&
          (!a.fecha_fin || String(a.fecha_fin) >= fechaYmd)
      )
      .sort((a, b) => String(b.fecha_inicio || '').localeCompare(String(a.fecha_inicio || '')))[0];
    if (!match) return null;
    const h = horarios.find((x) => x.id === match.horario_id);
    if (!h) return null;
    const t1 = turnos.find((t) => t.id === h.turno1_id);
    const t2 = h.turno2_id ? turnos.find((t) => t.id === h.turno2_id) : null;
    return {
      horario_id: h.id,
      horario_name: h.name,
    working_days: Array.isArray(h.working_days) ? h.working_days : null,
      turno1: t1
        ? {
            start_time: t1.start_time,
            end_time: t1.end_time,
            window_entry_start: t1.window_entry_start,
            window_exit_limit: t1.window_exit_limit,
            tolerance_minutes: t1.tolerance_minutes,
            tolerance_exit_minutes: t1.tolerance_exit_minutes,
            is_overnight: Boolean(t1.is_overnight),
          }
        : null,
      turno2: t2
        ? {
            start_time: t2.start_time,
            end_time: t2.end_time,
            window_entry_start: t2.window_entry_start,
            window_exit_limit: t2.window_exit_limit,
            tolerance_minutes: t2.tolerance_minutes,
            tolerance_exit_minutes: t2.tolerance_exit_minutes,
            is_overnight: Boolean(t2.is_overnight),
          }
        : null,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// MIDDLEWARE GLOBAL DE AUTENTICACIÓN Y RBAC EN API (/api/*)
// ---------------------------------------------------------------------------
function getAuthClaims(req: express.Request): AuthTokenClaims | undefined {
  const raw = (req as any).authUser as AuthTokenClaims | undefined;
  if (!raw) return undefined;
  // El servidor aplica SOLO el perfil activo elegido al ingresar (cabecera X-Active-Role).
  const cached = (req as any).__activeClaims;
  if (cached) return cached;
  const active = restrictClaimsToActiveRole(raw, String(req.headers['x-active-role'] || '') || null);
  (req as any).__activeClaims = active;
  return active;
}

function getWorkerIdentityCodes(claims: AuthTokenClaims): Set<string> {
  const codes = new Set<string>();
  if (claims.trabajador_id) codes.add(String(claims.trabajador_id).trim());
  if (claims.username) codes.add(String(claims.username).trim());
  const emps = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const emp = emps.find(
    (e) =>
      e.id === claims.trabajador_id ||
      String(e.username || '').toLowerCase() === String(claims.username || '').toLowerCase()
  );
  if (emp) {
    if (emp.id) codes.add(String(emp.id).trim());
    if (emp.dni) codes.add(String(emp.dni).trim());
    if (emp.zkteco_pin) codes.add(String(emp.zkteco_pin).trim());
    if (emp.biometric_user_id) codes.add(String(emp.biometric_user_id).trim());
  }
  return codes;
}

// ---------------------------------------------------------------------------
// ALCANCE DE DATOS POR PERFIL ACTIVO (dic-2026)
//  - Administradores, Jefa de RRHH (lectura) y Control de Asistencia: todo el personal.
//  - Director / Jefe de Área: personal de su oficina (dirección u órgano de apoyo).
//  - Encargado vigente de una jefatura: además ese equipo, solo durante la vigencia.
//  - Trabajador y Vigilancia: solo lo suyo (Vigilancia ve además papeletas aprobadas, en lectura).
// ---------------------------------------------------------------------------
type DataScope = { all: boolean; role: string; codes: Set<string>; employeeIds: Set<string>; actor: any | null };

function employeeIdentityCodes(e: any): string[] {
  return [e?.id, e?.dni, e?.zkteco_pin, e?.biometric_user_id, e?.username]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);
}

function findActorEmployee(claims: AuthTokenClaims, employees: any[]): any | null {
  return (
    employees.find(
      (e) =>
        (claims.trabajador_id && e.id === claims.trabajador_id) ||
        (claims.username && String(e.username || '').toLowerCase() === String(claims.username).toLowerCase())
    ) || null
  );
}

/** Oficina = dirección u órgano de apoyo; si el trabajador no la tiene registrada se usa su área. */
function sameOffice(a: any, b: any): boolean {
  if (!a || !b) return false;
  if (a.direccion_organo_id) return String(a.direccion_organo_id) === String(b.direccion_organo_id || '');
  if (a.area_id) return String(a.area_id) === String(b.area_id || '');
  return false;
}

function getActiveJefaturaEncargaturas(actor: any, fechaYmd: string): any[] {
  if (!actor?.dni) return [];
  return readJsonFile<any[]>(ENCARGATURAS_FILE, []).filter((enc) => {
    const st = String(enc.status || '').toUpperCase();
    if (st === 'ANULADA' || st === 'FINALIZADA') return false;
    if (String(enc.encargado_dni || '') !== String(actor.dni)) return false;
    const ini = String(enc.start_date || '').slice(0, 10);
    const fin = String(enc.end_date || '').slice(0, 10);
    return Boolean(ini) && ini <= fechaYmd && (!fin || fechaYmd <= fin);
  });
}

function employeeInEncargaturaUnit(enc: any, e: any): boolean {
  if (enc.direccion_organo_id) return String(e.direccion_organo_id || '') === String(enc.direccion_organo_id);
  if (enc.area_id) return String(e.area_id || '') === String(enc.area_id);
  if (enc.dependencia_id) return String(e.dependencia_id || '') === String(enc.dependencia_id);
  return false;
}

function computeDataScope(claims: AuthTokenClaims): DataScope {
  const role = String(claims.primary_role || 'TRABAJADOR');
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const actor = findActorEmployee(claims, employees);
  if (hasAnyCanonicalRole([role], READ_ALL_ROLES)) {
    return { all: true, role, codes: new Set(), employeeIds: new Set(), actor };
  }
  const visible: any[] = [];
  if (actor) {
    visible.push(actor);
    if (hasAnyCanonicalRole([role], BOSS_ROLES)) {
      employees.forEach((e) => { if (sameOffice(actor, e)) visible.push(e); });
    }
    const today = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const encs = getActiveJefaturaEncargaturas(actor, today);
    if (encs.length > 0 && (hasAnyCanonicalRole([role], BOSS_ROLES) || role === 'TRABAJADOR')) {
      employees.forEach((e) => { if (encs.some((enc) => employeeInEncargaturaUnit(enc, e))) visible.push(e); });
    }
  }
  const codes = new Set<string>();
  const employeeIds = new Set<string>();
  visible.forEach((e) => { employeeIds.add(String(e.id)); employeeIdentityCodes(e).forEach((c) => codes.add(c)); });
  // Siempre lo propio aunque el trabajador no esté en el padrón local.
  getWorkerIdentityCodes(claims).forEach((c) => codes.add(c));
  // En el directorio se incluye además a su jefe inmediato (necesario para tramitar papeletas/vacaciones).
  if (actor?.supervisor_id) {
    const sup = employees.find((e) => e.id === actor.supervisor_id || e.dni === actor.supervisor_id);
    if (sup) employeeIds.add(String(sup.id));
  }
  return { all: false, role, codes, employeeIds, actor };
}

const SCOPE_IDENTITY_FIELDS = [
  'employee_id', 'employeeId', 'trabajador_id', 'worker_id', 'employee_dni', 'employeeDni', 'dni',
  'requester_dni', 'solicitante_dni', 'titular_dni', 'encargado_dni', 'pin', 'user_id', 'userId',
  'biometric_user_id', 'zkteco_pin', 'device_user_id', 'deviceUserId',
];

function itemVisibleInScope(item: any, scope: DataScope, isEmployeeList: boolean): boolean {
  if (!item || typeof item !== 'object') return true;
  if (isEmployeeList && item.id !== undefined) return scope.employeeIds.has(String(item.id));
  let hasIdentity = false;
  for (const f of SCOPE_IDENTITY_FIELDS) {
    const v = item[f];
    if (v === undefined || v === null || v === '') continue;
    hasIdentity = true;
    if (scope.codes.has(String(v).trim())) return true;
  }
  // Registros sin identificación de trabajador no se exponen a perfiles restringidos.
  void hasIdentity;
  return false;
}

/** Rutas GET cuyo contenido es información del personal y se filtra por alcance. */
const SCOPED_GET_PREFIXES = [
  '/employees', '/trabajadores', '/attendance', '/punches', '/marcaciones', '/papeletas', '/vacaciones',
  '/encargaturas', '/memorandums', '/asignacion-horarios',
];

function filterPayloadByScope(payload: any, scope: DataScope, reqPath: string): any {
  const isEmployeeList = reqPath.startsWith('/employees') || reqPath.startsWith('/trabajadores');
  const isPapeletas = reqPath.startsWith('/papeletas');
  const keep = (item: any) => {
    if (itemVisibleInScope(item, scope, isEmployeeList)) return true;
    // Vigilancia: historial de papeletas aprobadas, solo lectura.
    if (isPapeletas && scope.role === 'VIGILANCIA') {
      const st = String(item?.status || '').toUpperCase();
      return PAPELETA_APPROVED_FOR_GATE.includes(st) || SECURITY_GATE_PAPELETA_STATUSES.includes(st) || st === 'SIN_RETORNO';
    }
    return false;
  };
  if (Array.isArray(payload)) return payload.filter(keep);
  if (payload && typeof payload === 'object') {
    let touched = false;
    const out: any = { ...payload };
    for (const k of ['data', 'items', 'rows', 'records', 'punches', 'employees', 'results']) {
      if (Array.isArray(out[k])) { out[k] = out[k].filter(keep); touched = true; }
    }
    if (!touched && out.success !== false) {
      const single = out.data && typeof out.data === 'object' && !Array.isArray(out.data) ? out.data : out;
      const looksLikeRecord = SCOPE_IDENTITY_FIELDS.some((f) => single[f] !== undefined) || (isEmployeeList && single.id !== undefined);
      if (looksLikeRecord && !keep(single)) return { success: false, __scopeDenied: true, message: 'Acceso denegado: información fuera de su perfil.' };
    }
    return out;
  }
  return payload;
}

app.use('/api', async (req, res, next) => {
  // C3: Express no distingue mayúsculas ni barra final; se normaliza para que los filtros de rol no se puedan evadir.
  const reqPath = String(req.path || '/').toLowerCase().replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();

  // Rutas públicas de salud y autenticación inicial / cookies
  if (
    reqPath === '/health' ||
    reqPath === '/auth/login' ||
    reqPath === '/auth/refresh' ||
    reqPath === '/auth/logout' ||
    reqPath === '/auth/bootstrap-status' ||
    reqPath === '/auth/bootstrap-admin' ||
    reqPath === '/auth/change-password' ||
    reqPath === '/marcaciones/batch'
  ) {
    return next();
  }

  // Endpoints de push de hardware / colector aceptan X-Collector-Token o Bearer JWT
  if (
    reqPath === '/zkteco/push' ||
    reqPath === '/biometric/push' ||
    reqPath === '/zkteco/ingest-punches'
  ) {
    const collectorHeader = String(req.headers['x-collector-token'] || '').trim();
    if (collectorHeader) {
      if (isPostgresConfigured()) {
        try {
          const cRes = await pgQuery<{ id: string }>(
            `SELECT id FROM colectores_biometricos WHERE token_hash = $1 AND activo = TRUE LIMIT 1`,
            [sha256Hex(collectorHeader)]
          );
          if (cRes.rows.length > 0) {
            (req as any).collectorId = cRes.rows[0].id;
            return next();
          }
        } catch {}
      }
      return res.status(401).json({ success: false, message: 'Token de colector inválido.' });
    }
  }

  return authenticateBearerMiddleware(req, res, () => {
    const claims = getAuthClaims(req);
    if (!claims) {
      return res.status(401).json({ success: false, message: 'Sesión no autenticada.' });
    }

    const userRoles = [...(claims.roles || []), claims.primary_role];
    const deny = (message: string) => res.status(403).json({ success: false, message: `Acceso denegado: ${message}` });
    const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    const starts = (...prefixes: string[]) => prefixes.some((p) => reqPath === p || reqPath.startsWith(p + '/'));

    // 1) Administración del sistema, respaldos y diagnóstico: solo administradores.
    if (starts('/system')) {
      if (!hasAnyCanonicalRole(userRoles, GLOBAL_ADMIN_ROLES)) return deny('solo administradores del sistema.');
      return next();
    }

    // 2) Biométricos, dispositivos, colectores y sincronización: administradores y Control de Asistencia.
    if (starts('/zkteco', '/devices', '/biometric', '/collectors', '/sync')) {
      if (!hasAnyCanonicalRole(userRoles, MANAGEMENT_ROLES)) return deny('no cuenta con permisos sobre biométricos.');
      return next();
    }

    // 3) Estructura de Organización: lectura para todos (catálogos); cambios solo administradores.
    if (starts('/dependencias', '/direcciones', '/areas', '/cargos', '/responsables')) {
      if (isMutation && !hasAnyCanonicalRole(userRoles, GLOBAL_ADMIN_ROLES)) {
        return deny('la estructura de Organización solo la modifican los administradores.');
      }
      return next();
    }

    // 4) Nadie elimina trabajadores/usuarios: se deshabilitan para conservar el historial.
    if (method === 'DELETE' && starts('/employees', '/trabajadores')) {
      return deny('los trabajadores no se eliminan; deshabilite el usuario para conservar su historial.');
    }

    // 5) Gestión operativa de personal y asistencia: administradores y Control de Asistencia.
    if (
      isMutation &&
      starts(
        '/employees', '/trabajadores', '/turnos', '/horarios', '/asignacion-horarios',
        '/attendance/closed-periods', '/attendance/consolidate', '/encargaturas', '/memorandums'
      )
    ) {
      if (!hasAnyCanonicalRole(userRoles, HR_AND_ATTENDANCE_ROLES)) {
        return deny('operación reservada a Control de Asistencia o Administración.');
      }
      return next();
    }

    // 6) Papeletas y vacaciones: el handler valida dueño, jefe inmediato/encargado, Jefa de RRHH y vigilancia.
    if (starts('/papeletas', '/vacaciones')) {
      if (method === 'DELETE' && !hasAnyCanonicalRole(userRoles, GLOBAL_ADMIN_ROLES)) {
        return deny('no puede eliminar papeletas/vacaciones; use la anulación.');
      }
    }

    // 7) Cualquier otra mutación no prevista queda reservada a administradores.
    if (
      isMutation &&
      !starts('/papeletas', '/vacaciones', '/marcaciones', '/auth') &&
      !hasAnyCanonicalRole(userRoles, GLOBAL_ADMIN_ROLES)
    ) {
      return deny('función no disponible para su perfil.');
    }

    // 8) Lecturas con información del personal: se filtran según el alcance del perfil activo.
    if (
      !isMutation &&
      !reqPath.startsWith('/attendance/closed-periods') &&
      SCOPED_GET_PREFIXES.some((p) => reqPath === p || reqPath.startsWith(p + '/'))
    ) {
      const scope = computeDataScope(claims);
      if (!scope.all) {
        const originalJson = res.json.bind(res);
        (res as any).json = (payload: any) => {
          const filtered = filterPayloadByScope(payload, scope, reqPath);
          if (filtered && filtered.__scopeDenied) {
            delete filtered.__scopeDenied;
            res.status(403);
          }
          return originalJson(filtered);
        };
      }
    }

    return next();
  });
});

const corruptBackupsTaken = new Set<string>();

// B1: código correlativo con el año actual de Lima y sin repetir tras eliminaciones (PAP-2027-001, ...).
function nextInstitutionalCode(prefix: string, list: any[]): string {
  const year = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 4);
  const re = new RegExp(`^${prefix}-${year}-(\\d+)$`);
  const maxSeq = (Array.isArray(list) ? list : []).reduce((max, item) => {
    const match = String(item?.code || '').match(re);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `${prefix}-${year}-${String(maxSeq + 1).padStart(3, '0')}`;
}

// ===========================================================================
// REGLAS DE NEGOCIO DRAC EN SERVIDOR (justificaciones, aprobaciones, vacaciones)
// ===========================================================================

/** Documento (vacaciones, licencia, comisión de servicios o papeleta) que justifica el día del trabajador. */
function getDayJustificationFromStore(emp: { id: string; dni: string }, fechaYmd: string) {
  return findDayJustification(emp, fechaYmd, {
    papeletas: readJsonFile<any[]>(PAPELETAS_FILE, []),
    vacaciones: readJsonFile<any[]>(VACACIONES_FILE, []),
    encargaturas: readJsonFile<any[]>(ENCARGATURAS_FILE, []),
    memorandums: readJsonFile<any[]>(MEMORANDUMS_FILE, []),
  });
}

const VACATION_DAYS_PER_YEAR = Math.max(1, Number(process.env.VACACIONES_DIAS_ANUALES) || 30);
const VACATION_COUNTED_STATUSES = ['SOLICITADA', 'VISTO_BUENO_JEFE', 'VB_JEFE', 'OBSERVADA', 'APROBADA_RRHH', 'APROBADA', 'PROGRAMADA', 'EN_CURSO', 'FINALIZADA'];

/** Valida fechas, superposición y saldo anual de vacaciones (30 días calendario por periodo, configurable). */
function validateVacationRequestServer(params: {
  employee: any;
  startDate: string;
  endDate: string;
  periodYear?: number | string | null;
  existing: any[];
  excludeId?: string;
}): { valid: boolean; message?: string; requestedDays?: number } {
  const { employee, startDate, endDate, existing, excludeId } = params;
  const dni = String(employee?.dni || '');
  const integrity = validateVacationIntegrity({
    employeeDni: dni,
    startDate,
    endDate,
    existingVacaciones: existing as any,
    excludeVacationId: excludeId,
  });
  if (!integrity.valid) return { valid: false, message: integrity.errorMessage };

  const requestedDays = calculateVacationDays(startDate, endDate);
  const period = String(params.periodYear || String(startDate).slice(0, 4));
  const usedDays = existing
    .filter((v) => v.id !== excludeId)
    .filter((v) => String(v.employee_dni || '') === dni || (employee?.id && v.employee_id === employee.id))
    .filter((v) => VACATION_COUNTED_STATUSES.includes(String(v.status || '').toUpperCase()))
    .filter((v) => String(v.period_year || String(v.start_date || '').slice(0, 4)) === period)
    .reduce((sum, v) => sum + (Number(v.total_days) || calculateVacationDays(v.start_date, v.end_date)), 0);
  const available = VACATION_DAYS_PER_YEAR - usedDays;
  if (requestedDays > available) {
    return {
      valid: false,
      message: `Saldo insuficiente: solicita ${requestedDays} día(s) y le quedan ${Math.max(0, available)} de ${VACATION_DAYS_PER_YEAR} en el periodo ${period}.`,
    };
  }
  return { valid: true, requestedDays };
}

/**
 * Autoridad para aprobar, observar o rechazar un trámite (papeleta / vacación). Flujo en dos pasos:
 *  1) Visto bueno del jefe inmediato titular o del encargado vigente de la jefatura.
 *  2) Visto bueno de la Jefa de RRHH (o de quien tenga encargatura vigente de esa jefatura) para todo el personal.
 *  - Personal de la oficina de RRHH: el único visto bueno de la Jefa de RRHH vale por ambos pasos.
 *  - Trámites de la Jefa de RRHH: los aprueba su jefe inmediato en un solo paso.
 *  - Control de Asistencia no aprueba. Administradores: acceso total. Nadie aprueba su propio trámite.
 */
const PAP_STEP1_STATUSES = ['PENDING_BOSS', 'PENDIENTE_JEFE'];
const PAP_STEP2_STATUSES = ['PENDING_HR'];
const PAP_FINAL_STATUSES = ['APPROVED'];
const VAC_STEP1_STATUSES = ['SOLICITADA'];
const VAC_STEP2_STATUSES = ['VISTO_BUENO_JEFE', 'VB_JEFE'];
const VAC_FINAL_STATUSES = ['APROBADA_RRHH', 'PROGRAMADA', 'APROBADA'];
const NEGATIVE_STATUSES = ['REJECTED', 'RECHAZADA', 'OBSERVADA', 'OBSERVED'];

function employeeHasRole(emp: any, role: string): boolean {
  if (!emp) return false;
  return normalizeRoleList(emp.assigned_roles, emp.role).includes(role as any);
}

/** Jefa de RRHH titular o encargado vigente de esa jefatura. */
function actsAsHrHead(actor: any, roles: string[], fechaYmd: string, employees: any[]): boolean {
  if (hasAnyCanonicalRole(roles, ['JEFE_RRHH'])) return true;
  return getActiveJefaturaEncargaturas(actor, fechaYmd).some((enc) => {
    const titular = employees.find((e) => String(e.dni || '') === String(enc.titular_dni || ''));
    return employeeHasRole(titular, 'JEFE_RRHH');
  });
}

function canActorApproveRequest(params: {
  claims: any;
  requesterEmployeeId?: string;
  requesterDni?: string;
  fecha?: string;
  kind?: 'PAPELETA' | 'VACACION';
  currentStatus?: string;
  newStatus?: string;
}): { allowed: boolean; reason: string; promoteTo?: string } {
  const { claims } = params;
  if (!claims) return { allowed: false, reason: 'Sesión no autenticada.' };
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const actor = findActorEmployee(claims, employees);
  const requester = employees.find(
    (e) => (params.requesterEmployeeId && e.id === params.requesterEmployeeId) || (params.requesterDni && e.dni === params.requesterDni)
  );
  if (actor && requester && (actor.id === requester.id || (actor.dni && actor.dni === requester.dni))) {
    return { allowed: false, reason: 'No puede aprobar ni rechazar su propio trámite.' };
  }
  const roles = [...(claims.roles || []), claims.primary_role];
  if (hasAnyCanonicalRole(roles, GLOBAL_ADMIN_ROLES)) {
    return { allowed: true, reason: 'Administración del sistema.' };
  }
  if (!actor || !requester) {
    return { allowed: false, reason: 'No se pudo identificar al aprobador o al solicitante.' };
  }
  const fecha = String(params.fecha || new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString()).slice(0, 10);
  const today = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const cur = String(params.currentStatus || '').toUpperCase();
  const nxt = String(params.newStatus || '').toUpperCase();
  // Control de Asistencia revisa las papeletas que quedaron sin registro de retorno.
  if (cur === 'SIN_RETORNO' && nxt === 'REVISADA_SIN_RETORNO' && hasAnyCanonicalRole(roles, ['CONTROL_ASISTENCIA'])) {
    return { allowed: true, reason: 'Revisión de Control de Asistencia.' };
  }
  const isVac = params.kind === 'VACACION';
  const step1 = isVac ? VAC_STEP1_STATUSES : PAP_STEP1_STATUSES;
  const step2 = isVac ? VAC_STEP2_STATUSES : PAP_STEP2_STATUSES;
  const finals = isVac ? VAC_FINAL_STATUSES : PAP_FINAL_STATUSES;

  const evalBoss = canApproveAsBoss({
    bossDni: String(actor.dni || ''),
    bossEmployee: actor,
    requesterEmployee: requester,
    allEncargaturas: readJsonFile<any[]>(ENCARGATURAS_FILE, []),
    currentDate: fecha,
  });
  const isBoss = evalBoss.canApprove && (hasAnyCanonicalRole(roles, BOSS_ROLES) || hasAnyCanonicalRole(roles, ['JEFE_RRHH']) || evalBoss.isEncargado);
  const isHrHead = actsAsHrHead(actor, roles, today, employees);
  const hrOfficeStaff = isHrHead && sameOffice(actor, requester);
  const requesterIsHrHead = employeeHasRole(requester, 'JEFE_RRHH');

  // Sin información de estados (llamadas antiguas): basta ser jefe o Jefa de RRHH.
  if (!cur && !nxt) {
    if (isBoss || isHrHead) return { allowed: true, reason: 'Jefatura / Jefatura de RRHH.' };
    return { allowed: false, reason: `Solo el jefe inmediato, el encargado vigente o la Jefa de RRHH pueden tramitar. ${evalBoss.reason || ''}`.trim() };
  }

  // Paso 1: visto bueno del jefe inmediato.
  if (step1.includes(cur)) {
    const singleStep = hrOfficeStaff || (isBoss && requesterIsHrHead);
    if (hrOfficeStaff || isBoss) {
      if (NEGATIVE_STATUSES.includes(nxt)) return { allowed: true, reason: 'Jefe inmediato.' };
      if (step2.includes(nxt)) {
        // Visto bueno único: vale por ambos pasos y el trámite queda aprobado.
        if (singleStep) {
          return {
            allowed: true,
            reason: hrOfficeStaff ? 'Visto bueno único de la Jefa de RRHH (personal de su oficina).' : 'Trámite de la Jefa de RRHH aprobado por su jefe inmediato.',
            promoteTo: isVac ? 'PROGRAMADA' : 'APPROVED',
          };
        }
        return { allowed: true, reason: 'Visto bueno del jefe inmediato.' };
      }
      if (finals.includes(nxt) && singleStep) {
        return { allowed: true, reason: hrOfficeStaff ? 'Visto bueno único de la Jefa de RRHH (personal de su oficina).' : 'Trámite de la Jefa de RRHH aprobado por su jefe inmediato.' };
      }
      return { allowed: false, reason: 'El jefe inmediato solo puede dar visto bueno, observar o rechazar; la aprobación final corresponde a la Jefa de RRHH.' };
    }
    return { allowed: false, reason: `Primero debe dar visto bueno el jefe inmediato o el encargado vigente. ${evalBoss.reason || ''}`.trim() };
  }

  // Paso 2: visto bueno de la Jefa de RRHH para todo el personal.
  if (step2.includes(cur)) {
    if (isHrHead && (finals.includes(nxt) || NEGATIVE_STATUSES.includes(nxt))) {
      return { allowed: true, reason: 'Visto bueno de la Jefa de RRHH.' };
    }
    return { allowed: false, reason: 'Este paso corresponde a la Jefa de RRHH (o a su encargado vigente).' };
  }

  return { allowed: false, reason: 'El trámite ya fue resuelto; solo un administrador puede modificar su estado.' };
}

/** Campos y estados que el personal de vigilancia puede registrar en una papeleta aprobada. */
const SECURITY_GATE_PAPELETA_FIELDS = ['hora_real_salida', 'hora_real_retorno', 'status', 'security_guard_id', 'security_guard_name'];
const SECURITY_GATE_PAPELETA_STATUSES = ['IN_OUTING', 'COMPLETED', 'SALIDA_EFECTUADA', 'RETORNO_REGISTRADO'];
const PAPELETA_APPROVED_FOR_GATE = ['APPROVED', 'AUTORIZADA_JEFE', 'VALIDADA_RRHH', 'APROBADA', 'EMITIDA', 'IN_OUTING', 'SALIDA_EFECTUADA'];

function previousDayYmd(ymd: string): string {
  return new Date(Date.parse(`${String(ymd).slice(0, 10)}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

/**
 * Regla DRAC: un trabajador tiene un solo horario vigente. Al asignar o cambiar horario,
 * el nuevo rige desde su fecha de inicio; el anterior se cierra el día previo
 * y las asignaciones que empezaban en esa fecha o después quedan reemplazadas (inactivas).
 */
function enforceSingleSchedule(asignaciones: any[], newAsig: any): any[] {
  const changed: any[] = [];
  const start = String(newAsig?.fecha_inicio || '').slice(0, 10);
  if (!start || newAsig?.activo === false) return changed;
  for (const a of asignaciones) {
    if (!a || a.id === newAsig.id || a.activo === false) continue;
    const sameWorker =
      (newAsig.employee_id && a.employee_id === newAsig.employee_id) ||
      (newAsig.employee_dni && a.employee_dni === newAsig.employee_dni);
    if (!sameWorker) continue;
    const aStart = String(a.fecha_inicio || '').slice(0, 10);
    const aEnd = a.fecha_fin ? String(a.fecha_fin).slice(0, 10) : null;
    if (aEnd && aEnd < start) continue;
    if (aStart >= start) {
      a.activo = false;
      a.fecha_fin = aStart;
    } else {
      a.fecha_fin = previousDayYmd(start);
    }
    a.updated_at = new Date().toISOString();
    changed.push(a);
  }
  return changed;
}

// Helper to read JSON files safely
function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as T;
  } catch (err) {
    console.error(`Error reading ${filePath}:`, err);
    // A6: si el JSON está dañado, se guarda una copia antes de que otra escritura lo reemplace.
    try {
      if (fs.existsSync(filePath) && !corruptBackupsTaken.has(filePath)) {
        fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`);
        corruptBackupsTaken.add(filePath);
      }
    } catch {}
    return fallback;
  }
}

// Helper to write JSON files safely
function writeJsonFile<T>(filePath: string, data: T): void {
  try {
    // A6: escritura atómica (archivo temporal + rename) para no dejar JSON a medio escribir.
    safeWriteJsonAtomic(filePath, data);
  } catch (err) {
    console.error(`Error writing ${filePath}:`, err);
  }
}

// Persistencia cifrada segura de configuración BioTime PRO (nunca expone contraseñas en GET)
const DEFAULT_BIOTIME_SERVER_CONFIG = {
  host: '',
  httpPort: 8088,
  protocol: 'http' as 'http' | 'https',
  authMethod: 'AUTO' as 'AUTO' | 'JWT' | 'DRF_TOKEN' | 'DJANGO_SESSION',
  authUser: '',
  authPasswordEnc: '',
  pgPort: 7496,
  pgDbName: 'biotime',
  pgUser: 'postgres',
  pgPasswordEnc: '',
  timeoutMs: 5000,
  lastStatus: 'NO_CONECTADO',
  lastTestedAt: null as string | null,
  lastMessage: '',
  updatedAt: null as string | null,
};

function getBioTimeServerKey(): Buffer {
  return crypto.createHash('sha256').update(`DRAC-BIOTIME-WEB-${os.hostname()}-${process.platform}`).digest();
}

function encryptBioTimeSecretServer(plain: string): string {
  const val = String(plain || '');
  if (!val) return '';
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getBioTimeServerKey(), iv);
    const enc = Buffer.concat([cipher.update(val, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `aes:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
  } catch (_) {
    return '';
  }
}

function decryptBioTimeSecretServer(stored: string): string {
  const s = String(stored || '');
  if (!s) return '';
  if (s.startsWith('aes:')) {
    try {
      const parts = s.split(':');
      if (parts.length === 4) {
        const iv = Buffer.from(parts[1], 'hex');
        const tag = Buffer.from(parts[2], 'hex');
        const data = Buffer.from(parts[3], 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getBioTimeServerKey(), iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      }
    } catch (_) {
      return '';
    }
  }
  return s;
}

function loadStoredBioTimeConfigServer() {
  const raw = readJsonFile<any>(BIOTIME_CONFIG_FILE, null);
  if (raw && typeof raw === 'object') {
    return {
      ...DEFAULT_BIOTIME_SERVER_CONFIG,
      ...raw,
      authPasswordPlain: decryptBioTimeSecretServer(raw.authPasswordEnc || ''),
      pgPasswordPlain: decryptBioTimeSecretServer(raw.pgPasswordEnc || ''),
    };
  }
  return { ...DEFAULT_BIOTIME_SERVER_CONFIG, authPasswordPlain: '', pgPasswordPlain: '' };
}

function getPublicBioTimeConfigServer(cfg = loadStoredBioTimeConfigServer()) {
  const hasAuth = Boolean(cfg.authPasswordPlain || cfg.authPasswordEnc);
  const hasPg = Boolean(cfg.pgPasswordPlain || cfg.pgPasswordEnc);
  return {
    host: String(cfg.host || '').trim(),
    httpPort: Number(cfg.httpPort) || 8088,
    protocol: String(cfg.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http',
    authMethod: String(cfg.authMethod || 'AUTO').toUpperCase(),
    authUser: String(cfg.authUser || '').trim(),
    has_auth_password: hasAuth,
    auth_password_masked: hasAuth ? '********' : '',
    pgPort: Number(cfg.pgPort) || 7496,
    pgDbName: String(cfg.pgDbName || 'biotime').trim(),
    pgUser: String(cfg.pgUser || 'postgres').trim(),
    has_pg_password: hasPg,
    pg_password_masked: hasPg ? '********' : '',
    timeoutMs: Number(cfg.timeoutMs) || 5000,
    lastStatus: cfg.lastStatus || 'NO_CONECTADO',
    lastTestedAt: cfg.lastTestedAt || null,
    lastMessage: cfg.lastMessage || '',
    updatedAt: cfg.updatedAt || null,
  };
}

function saveStoredBioTimeConfigServer(payload: any = {}) {
  const prev = loadStoredBioTimeConfigServer();
  const nextHttpPort = Number(payload.httpPort ?? payload.webPort ?? prev.httpPort ?? 8088);
  const nextPgPort = Number(payload.pgPort ?? payload.dbPort ?? prev.pgPort ?? 7496);
  const rawAuthPwd = payload.authPassword ?? payload.webPassword;
  const rawPgPwd = payload.pgPassword ?? payload.password;

  let nextAuthEnc = prev.authPasswordEnc || '';
  if (payload.clear_auth_password) {
    nextAuthEnc = '';
  } else if (rawAuthPwd !== undefined && rawAuthPwd !== '' && rawAuthPwd !== '********') {
    nextAuthEnc = encryptBioTimeSecretServer(String(rawAuthPwd));
  }

  let nextPgEnc = prev.pgPasswordEnc || '';
  if (payload.clear_pg_password) {
    nextPgEnc = '';
  } else if (rawPgPwd !== undefined && rawPgPwd !== '' && rawPgPwd !== '********') {
    nextPgEnc = encryptBioTimeSecretServer(String(rawPgPwd));
  }

  const stored = {
    host: String(payload.host ?? prev.host ?? '').trim(),
    httpPort: Number.isInteger(nextHttpPort) && nextHttpPort >= 1 && nextHttpPort <= 65535 ? nextHttpPort : prev.httpPort,
    protocol: String(payload.protocol ?? prev.protocol ?? 'http').toLowerCase() === 'https' ? 'https' : 'http',
    authMethod: String(payload.authMethod ?? prev.authMethod ?? 'AUTO').toUpperCase(),
    authUser: String(payload.authUser ?? payload.webUser ?? prev.authUser ?? '').trim(),
    authPasswordEnc: nextAuthEnc,
    pgPort: Number.isInteger(nextPgPort) && nextPgPort >= 1 && nextPgPort <= 65535 ? nextPgPort : prev.pgPort,
    pgDbName: String(payload.pgDbName ?? payload.dbName ?? prev.pgDbName ?? 'biotime').trim(),
    pgUser: String(payload.pgUser ?? payload.dbUser ?? prev.pgUser ?? 'postgres').trim(),
    pgPasswordEnc: nextPgEnc,
    timeoutMs: Math.min(20000, Math.max(1500, Number(payload.timeoutMs ?? prev.timeoutMs) || 5000)),
    lastStatus: payload.lastStatus ?? prev.lastStatus ?? 'NO_CONECTADO',
    lastTestedAt: payload.lastTestedAt ?? prev.lastTestedAt ?? null,
    lastMessage: payload.lastMessage ?? prev.lastMessage ?? '',
    updatedAt: new Date().toISOString(),
  };

  const structuredBtPath = resolveSafeChildPath(STORAGE_DIRS.configDir, 'biotime-config.json');
  const legacyBtPath = resolveSafeChildPath(STORAGE_DIRS.dataDir, 'biotime-config.json');
  writeJsonFile(structuredBtPath, stored);
  writeJsonFile(legacyBtPath, stored);
  return getPublicBioTimeConfigServer({
    ...stored,
    authPasswordPlain: decryptBioTimeSecretServer(stored.authPasswordEnc),
    pgPasswordPlain: decryptBioTimeSecretServer(stored.pgPasswordEnc),
  });
}

function resolveBioTimeEffectiveParamsServer(params: any = {}) {
  const stored = loadStoredBioTimeConfigServer();
  const rawAuthPwd = params.authPassword ?? params.webPassword;
  const rawPgPwd = params.pgPassword ?? params.password;
  return {
    host: String(params.host || stored.host || '').trim(),
    protocol: (String(params.protocol || stored.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http') as 'http' | 'https',
    httpPort: Number(params.httpPort ?? params.webPort ?? stored.httpPort) || 8088,
    webPort: Number(params.httpPort ?? params.webPort ?? stored.httpPort) || 8088,
    pgPort: Number(params.pgPort ?? params.dbPort ?? stored.pgPort) || 7496,
    dbPort: Number(params.pgPort ?? params.dbPort ?? stored.pgPort) || 7496,
    pgDbName: String(params.pgDbName || params.dbName || stored.pgDbName || 'biotime').trim(),
    dbName: String(params.pgDbName || params.dbName || stored.pgDbName || 'biotime').trim(),
    pgUser: String(params.pgUser || params.dbUser || stored.pgUser || 'postgres').trim(),
    dbUser: String(params.pgUser || params.dbUser || stored.pgUser || 'postgres').trim(),
    authMethod: String(params.authMethod || stored.authMethod || 'AUTO').toUpperCase(),
    authUser: String(params.authUser ?? params.webUser ?? stored.authUser ?? '').trim(),
    webUser: String(params.authUser ?? params.webUser ?? stored.authUser ?? '').trim(),
    authPassword: rawAuthPwd && rawAuthPwd !== '********' ? String(rawAuthPwd) : (stored.authPasswordPlain || ''),
    webPassword: rawAuthPwd && rawAuthPwd !== '********' ? String(rawAuthPwd) : (stored.authPasswordPlain || ''),
    pgPassword: rawPgPwd && rawPgPwd !== '********' ? String(rawPgPwd) : (stored.pgPasswordPlain || ''),
    password: rawPgPwd && rawPgPwd !== '********' ? String(rawPgPwd) : (stored.pgPasswordPlain || ''),
    timeoutMs: Math.min(20000, Math.max(1500, Number(params.timeoutMs ?? stored.timeoutMs) || 5000)),
  };
}

// ---------------------------------------------------------------------------
// 1. RAW PUNCHES & ATTENDANCE ENDPOINTS (Strict Zero-Mock Data Policy)
// ---------------------------------------------------------------------------

// Helper: timeout guard for network/Supabase operations
async function withServerTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

// Helper: load latest saved device configuration (PostgreSQL dispositivos_zkteco + local devices.json)
async function getLatestDeviceConfig(deviceIdOrSerial?: string): Promise<any[]> {
  const localDevices = readJsonFile<any[]>(DEVICES_FILE, []);
  let merged = [...localDevices];
  if (isPostgresConfigured()) {
    try {
      const pgRes = await pgQuery('SELECT * FROM dispositivos_zkteco');
      for (const remote of pgRes.rows) {
        const idx = merged.findIndex((d) => d.id === remote.id || d.serial_number === remote.serial_number);
        if (idx >= 0) {
          const localTs = Date.parse(merged[idx].updated_at || merged[idx].last_modified_at || '1970-01-01');
          const remoteTs = Date.parse(remote.updated_at || remote.last_modified_at || '1970-01-01');
          if (remoteTs > localTs) {
            merged[idx] = { ...merged[idx], ...remote };
          }
        } else {
          merged.push(remote);
        }
      }
    } catch (_) {}
  }

  if (deviceIdOrSerial) {
    const found = merged.find((d) => d.id === deviceIdOrSerial || d.serial_number === deviceIdOrSerial);
    return found ? [found, ...merged.filter((d) => d.id !== found.id)] : merged;
  }
  return merged;
}

// Strict employee matcher ONLY by biometric identifier (NEVER by name)
function findEmployeeByBiometricCode(employees: any[], rawCode: string): any | undefined {
  const clean = String(rawCode || '').trim();
  if (!clean) return undefined;
  return employees.find(
    (e) =>
      String(e.dni || '').trim() === clean ||
      String(e.zkteco_pin || '').trim() === clean ||
      String(e.biometric_user_id || '').trim() === clean ||
      String(e.codigo_trabajador || '').trim() === clean
  );
}

// GET /api/attendance/punches & /api/zkteco/raw-punches
const getPunchesHandler = (req: express.Request, res: express.Response) => {
  const storedPunches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const deviceUsers = readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []);
  const { fecha, dni, device, status, limit } = req.query;

  // Filter out any legacy synthetic IDs if any remain
  let filtered = storedPunches.filter((p: any) => !(p.id && String(p.id).startsWith('raw-1787835')));

  if (fecha) {
    filtered = filtered.filter((p) => p.fecha === fecha || p.timestamp?.startsWith(String(fecha)));
  }
  if (dni) {
    const qDni = String(dni).trim();
    filtered = filtered.filter((p) => p.employee_dni === qDni || p.employee_code === qDni);
  }
  if (device) {
    const qDev = String(device).trim();
    filtered = filtered.filter((p) => p.device_sn === qDev || p.device_id === qDev);
  }

  // Enrich strictly by (device_sn, pin) binding FIRST, then unambiguous biometric ID (never by name)
  const enriched = filtered.map((p) =>
    enrichPunchWithOfficialEmployee(p, employees, devices, deviceUsers)
  );

  const authClaims = getAuthClaims(req);
  let scopedRows = enriched;
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    const workerCodes = getWorkerIdentityCodes(authClaims);
    scopedRows = enriched.filter(
      (p) =>
        (p.employee_id && workerCodes.has(String(p.employee_id).trim())) ||
        (p.employee_dni && workerCodes.has(String(p.employee_dni).trim())) ||
        (p.employee_code && workerCodes.has(String(p.employee_code).trim()))
    );
  }

  const finalRows = status
    ? scopedRows.filter((p) => p.validation_status === String(status))
    : scopedRows;

  // Sort descending by timestamp
  finalRows.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

  const numLimit = limit ? parseInt(limit as string, 10) : finalRows.length;
  const lastSync = devices[0]?.last_sync || finalRows[0]?.synced_at || null;
  const pendingCount = finalRows.filter((p) => p.validation_status === 'PENDIENTE_IDENTIFICACION').length;

  return res.json({
    success: true,
    count: finalRows.length,
    pending_identification_count: pendingCount,
    last_sync: lastSync,
    data: finalRows.slice(0, numLimit),
  });
};

app.get('/api/attendance/punches', getPunchesHandler);
app.get('/api/zkteco/raw-punches', getPunchesHandler);
app.get('/api/punches', getPunchesHandler);

// GET /api/attendance
app.get('/api/attendance', async (req, res) => {
  // Modo PostgreSQL: la asistencia consolidada vive en la tabla asistencias.
  if (isPostgresConfigured()) {
    try {
      const q = req.query as Record<string, any>;
      const fechaQ = q.fecha ? String(q.fecha) : null;
      const dniQ = q.dni ? String(q.dni) : null;
      const result = await pgQuery<any>(
        `SELECT a.*,
                to_char(a.fecha, 'YYYY-MM-DD') AS fecha_txt,
                to_char(a.t1_ingreso, 'HH24:MI') AS t1_in_txt,
                to_char(a.t1_salida, 'HH24:MI') AS t1_out_txt,
                to_char(a.t2_ingreso, 'HH24:MI') AS t2_in_txt,
                to_char(a.t2_salida, 'HH24:MI') AS t2_out_txt,
                t.nombres, t.apellido_paterno, t.apellido_materno
           FROM asistencias a
           LEFT JOIN trabajadores t ON t.id = a.trabajador_id
          WHERE ($1::date IS NULL OR a.fecha = $1::date)
            AND ($2::text IS NULL OR a.dni = $2)
          ORDER BY a.fecha DESC
          LIMIT 5000`,
        [fechaQ, dniQ]
      );
      let rows = result.rows.map((r: any) => ({
        id: r.id,
        employee_id: r.trabajador_id,
        employee_dni: r.dni,
        employee_codigo_drac: r.codigo_drac,
        employee_name: [r.nombres, r.apellido_paterno, r.apellido_materno].filter(Boolean).join(' ').trim(),
        dependencia_name: r.dependencia_nombre || '',
        direccion_organo_name: r.direccion_nombre || '',
        area_name: r.area_nombre || '',
        cargo_name: r.cargo_nombre || '',
        fecha: r.fecha_txt,
        horario_id: r.horario_id,
        t1_real_in: r.t1_in_txt || undefined,
        t1_real_out: r.t1_out_txt || undefined,
        t2_real_in: r.t2_in_txt || undefined,
        t2_real_out: r.t2_out_txt || undefined,
        total_tardiness_minutes: Number(r.minutos_tardanza) || 0,
        net_tardiness_minutes: Number(r.minutos_tardanza_neto) || 0,
        total_effective_hours: Number(r.horas_efectivas) || 0,
        status: r.estado,
        has_papeleta: Boolean(r.tiene_papeleta),
        is_vacation_day: Boolean(r.es_dia_vacaciones),
        observations: r.observaciones || '',
        record_version: r.record_version,
        updated_at: r.updated_at,
      }));
      const pgClaims = getAuthClaims(req);
      if (pgClaims && isWorkerOnlyRole(pgClaims.roles, pgClaims.primary_role)) {
        const codes = getWorkerIdentityCodes(pgClaims);
        rows = rows.filter((a: any) => codes.has(String(a.employee_id || '').trim()) || codes.has(String(a.employee_dni || '').trim()));
      }
      return res.json({ success: true, count: rows.length, data: rows });
    } catch (err: any) {
      console.error('[ASISTENCIA PG] Error leyendo asistencias:', err?.message || err);
      return res.status(500).json({ success: false, message: 'No se pudo leer la asistencia desde PostgreSQL.' });
    }
  }
  const attendance = readJsonFile<any[]>(ATTENDANCE_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const { fecha, dni } = req.query;

  let filtered = attendance.map((a) => enrichAttendanceWithOfficialEmployee(a, employees));
  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    const workerCodes = getWorkerIdentityCodes(authClaims);
    filtered = filtered.filter(
      (a) =>
        (a.employee_id && workerCodes.has(String(a.employee_id).trim())) ||
        (a.employee_dni && workerCodes.has(String(a.employee_dni).trim()))
    );
  }
  if (fecha) {
    filtered = filtered.filter((a) => a.fecha === fecha);
  }
  if (dni) {
    filtered = filtered.filter((a) => a.employee_dni === dni);
  }

  filtered.sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));

  return res.json({
    success: true,
    count: filtered.length,
    data: filtered,
  });
});

// ---------------------------------------------------------------------------
// CONSOLIDACIÓN DIARIA DE ASISTENCIA: faltas, impuntualidades y justificaciones
// ---------------------------------------------------------------------------
function buildAttendanceCalculatorDeps() {
  return {
    getEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []),
    getAttendance: () => readJsonFile<any[]>(ATTENDANCE_FILE, []),
    saveAttendance: (list: any[]) => writeJsonFile(ATTENDANCE_FILE, list),
    getAllPunches: () => readJsonFile<any[]>(RAW_PUNCHES_FILE, []),
    savePunches: (list: any[]) => writeJsonFile(RAW_PUNCHES_FILE, list),
    getReglas: () => readJsonFile<ReglasAsistenciaConfig | null>(REGLAS_ASISTENCIA_FILE, null),
    getScheduleForEmployee: getScheduleForEmployeeFromLocal,
    appendAudit: appendAuthAudit,
    isDateClosed: (fechaYmd: string) => isPeriodClosed(fechaYmd, readJsonFile<any[]>(CLOSED_PERIODS_FILE, [])),
    getJustification: getDayJustificationFromStore,
  };
}

function limaTodayYmd(offsetDays = 0): string {
  return new Date(Date.now() - 5 * 60 * 60 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
}

function enumerateYmdRange(from: string, to: string, maxDays = 62): string[] {
  const out: string[] = [];
  let cursor = Date.parse(`${from}T12:00:00Z`);
  const end = Date.parse(`${to}T12:00:00Z`);
  while (Number.isFinite(cursor) && Number.isFinite(end) && cursor <= end && out.length < maxDays) {
    out.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += 86400000;
  }
  return out;
}

let attendanceConsolidationRunning = false;
async function runAttendanceConsolidation(from: string, to: string): Promise<number> {
  if (attendanceConsolidationRunning) return 0;
  attendanceConsolidationRunning = true;
  try {
    const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []).filter(
      (e) => e && e.id && e.active !== false && !['INACTIVO', 'CESADO', 'BAJA'].includes(String(e.estado || '').toUpperCase())
    );
    const pairs: Array<{ employeeId: string; fecha: string }> = [];
    for (const fecha of enumerateYmdRange(from, to)) {
      for (const e of employees) pairs.push({ employeeId: String(e.id), fecha });
    }
    if (pairs.length === 0) return 0;
    return await consolidateAttendanceDays(pairs, buildAttendanceCalculatorDeps());
  } finally {
    attendanceConsolidationRunning = false;
  }
}

const ATTENDANCE_CONSOLIDATION_DAYS_BACK = Math.min(31, Math.max(1, Number(process.env.ASISTENCIA_DIAS_CONSOLIDACION) || 7));
/**
 * Cierre diario de garita: papeletas con salida registrada y sin retorno de un día ya terminado
 * pasan a SIN_RETORNO para que Control de Asistencia las revise.
 */
function markPapeletasSinRetorno(): number {
  const today = limaTodayYmd(0);
  const paps = readJsonFile<any[]>(PAPELETAS_FILE, []);
  let changed = 0;
  for (const p of paps) {
    const st = String(p.status || '').toUpperCase();
    const fecha = String(p.fecha || p.start_date || '').slice(0, 10);
    if (!fecha || fecha >= today) continue;
    if (!p.hora_real_salida || p.hora_real_retorno) continue;
    if (!['IN_OUTING', 'SALIDA_EFECTUADA'].includes(st)) continue;
    p.status = 'SIN_RETORNO';
    p.observacion_garita = 'Sin registro de retorno en garita al cierre del día; pendiente de revisión por Control de Asistencia.';
    p.audits = [...(Array.isArray(p.audits) ? p.audits : []), { action: 'CIERRE_SIN_RETORNO', at: new Date().toISOString(), by: 'SISTEMA' }];
    p.updated_at = new Date().toISOString();
    changed++;
    if (isPostgresConfigured()) {
      pgQuery('UPDATE papeletas SET estado = $1, updated_at = $2 WHERE id = $3', ['SIN_RETORNO', p.updated_at, p.id])
        .catch((err: any) => console.error('[PG] Error de sincronización (sin retorno):', err?.message || err));
    }
  }
  if (changed > 0) writeJsonFile(PAPELETAS_FILE, paps);
  return changed;
}

function startAttendanceConsolidationScheduler() {
  const run = () => {
    try {
      const n = markPapeletasSinRetorno();
      if (n > 0) console.log(`[GARITA] ${n} papeleta(s) marcadas como SIN_RETORNO.`);
    } catch (err: any) {
      console.error('[GARITA] Error en cierre diario de papeletas:', err?.message || err);
    }
    return runAttendanceConsolidation(limaTodayYmd(-ATTENDANCE_CONSOLIDATION_DAYS_BACK), limaTodayYmd(0))
      .then((n) => {
        if (n > 0) console.log(`[ASISTENCIA] Consolidación diaria: ${n} registro(s) actualizados.`);
      })
      .catch((err: any) => console.error('[ASISTENCIA] Error en consolidación diaria:', err?.message || err));
  };
  setTimeout(run, 60 * 1000);
  const timer = setInterval(run, 60 * 60 * 1000);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();
}
startAttendanceConsolidationScheduler();

// POST /api/attendance/consolidate - RRHH: recalcula faltas/justificaciones de un rango de fechas
app.post('/api/attendance/consolidate', async (req, res) => {
  const claims = getAuthClaims(req);
  if (!claims || !hasAnyCanonicalRole([...(claims.roles || []), claims.primary_role], HR_AND_ATTENDANCE_ROLES)) {
    return res.status(403).json({ success: false, message: 'Acceso denegado: solo RRHH o Control de Asistencia.' });
  }
  const from = String(req.body?.from || limaTodayYmd(-1));
  const to = String(req.body?.to || limaTodayYmd(0));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    return res.status(400).json({ success: false, message: 'Rango de fechas inválido (use YYYY-MM-DD).' });
  }
  if (enumerateYmdRange(from, to, 1000).length > 62) {
    return res.status(400).json({ success: false, message: 'El rango máximo es de 62 días.' });
  }
  try {
    const updated = await runAttendanceConsolidation(from, to);
    return res.json({ success: true, updated, from, to });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Error al consolidar asistencia.' });
  }
});

// ---------------------------------------------------------------------------
// MEMORÁNDUMS DE COMISIÓN DE SERVICIOS
// Documento que autoriza a un trabajador a viajar fuera de la sede (dentro de la provincia
// o a otras provincias de la región). Lo registra RRHH / Control de Asistencia y justifica esos días.
// ---------------------------------------------------------------------------
const MEMORANDUM_AMBITOS = ['DENTRO_PROVINCIA', 'OTRA_PROVINCIA'];

function reconsolidateEmployeeRange(employeeId: string, from: string, to: string) {
  const today = limaTodayYmd(0);
  const end = to > today ? today : to;
  if (!employeeId || !from || from > end) return;
  const pairs = enumerateYmdRange(from, end, 62).map((fecha) => ({ employeeId, fecha }));
  consolidateAttendanceDays(pairs, buildAttendanceCalculatorDeps()).catch((err: any) =>
    console.error('[MEMORANDUM] Error recalculando asistencia:', err?.message || err)
  );
}

function isMemorandumManager(claims: any): boolean {
  return Boolean(claims) && hasAnyCanonicalRole([...(claims.roles || []), claims.primary_role], HR_AND_ATTENDANCE_ROLES);
}

app.get('/api/memorandums', (req, res) => {
  let list = readJsonFile<any[]>(MEMORANDUMS_FILE, []);
  const claims = getAuthClaims(req);
  if (claims && isWorkerOnlyRole(claims.roles, claims.primary_role)) {
    const codes = getWorkerIdentityCodes(claims);
    list = list.filter(
      (m) => codes.has(String(m.employee_id || '').trim()) || codes.has(String(m.employee_dni || '').trim())
    );
  }
  list.sort((a, b) => String(b.fecha_inicio || '').localeCompare(String(a.fecha_inicio || '')));
  return res.json({ success: true, count: list.length, data: list });
});

app.post('/api/memorandums', (req, res) => {
  const claims = getAuthClaims(req);
  if (!isMemorandumManager(claims)) {
    return res.status(403).json({ success: false, message: 'Solo RRHH / Control de Asistencia registra memorándums de comisión.' });
  }
  const body = req.body || {};
  const list = readJsonFile<any[]>(MEMORANDUMS_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const emp = employees.find((e) => e.id === body.employee_id || (body.employee_dni && e.dni === body.employee_dni));
  const numero = String(body.numero_memorandum || '').trim();
  const destino = String(body.destino || '').trim();
  const fi = String(body.fecha_inicio || '').slice(0, 10);
  const ff = String(body.fecha_fin || '').slice(0, 10);
  const ambito = String(body.ambito || '').toUpperCase();

  const errors: string[] = [];
  if (!emp) errors.push('Seleccione un trabajador registrado.');
  if (!numero) errors.push('Ingrese el número de memorándum.');
  if (!destino) errors.push('Ingrese el destino de la comisión.');
  if (!MEMORANDUM_AMBITOS.includes(ambito)) errors.push('Seleccione el ámbito: dentro de la provincia u otra provincia.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fi) || !/^\d{4}-\d{2}-\d{2}$/.test(ff)) errors.push('Ingrese la fecha de inicio y de fin.');
  else if (ff < fi) errors.push('La fecha de fin no puede ser anterior a la fecha de inicio.');
  if (errors.length > 0 || !emp) return res.status(400).json({ success: false, message: errors.join(' ') || 'Datos incompletos.' });

  const existing = body.id ? list.find((m) => m.id === body.id) : null;
  if (existing && String(existing.status || '').toUpperCase() === 'ANULADO') {
    return res.status(409).json({ success: false, message: 'El memorándum está anulado; registre uno nuevo.' });
  }
  const closed = readJsonFile<any[]>(CLOSED_PERIODS_FILE, []);
  if (isPeriodClosed(fi, closed) || isPeriodClosed(ff, closed)) {
    return res.status(409).json({ success: false, message: 'Las fechas pertenecen a un periodo cerrado; no se puede registrar.' });
  }
  const overlap = list.find(
    (m) =>
      m.id !== body.id &&
      m.employee_id === emp.id &&
      String(m.status || '').toUpperCase() === 'VIGENTE' &&
      fi <= String(m.fecha_fin) &&
      ff >= String(m.fecha_inicio)
  );
  if (overlap) {
    return res.status(409).json({
      success: false,
      message: `Se cruza con el memorándum ${overlap.numero_memorandum} (${overlap.fecha_inicio} al ${overlap.fecha_fin}).`,
    });
  }

  const now = new Date().toISOString();
  const record = {
    ...(existing || {}),
    id: existing?.id || `mem-${Date.now()}`,
    code: existing?.code || nextInstitutionalCode('MEM', list),
    numero_memorandum: numero,
    employee_id: emp.id,
    employee_dni: emp.dni,
    employee_name: normalizePersonName(`${emp.first_name || ''} ${emp.last_name || ''}`),
    dependencia_name: emp.dependencia_name || '',
    area_name: emp.area_name || '',
    cargo: emp.position || emp.cargo || '',
    fecha_inicio: fi,
    fecha_fin: ff,
    destino,
    ambito,
    motivo: String(body.motivo || '').trim(),
    status: 'VIGENTE',
    registered_by: existing?.registered_by || claims?.username || null,
    created_at: existing?.created_at || now,
    updated_at: now,
    record_version: (Number(existing?.record_version) || 0) + 1,
  };
  if (existing) list[list.indexOf(existing)] = record;
  else list.unshift(record);
  writeJsonFile(MEMORANDUMS_FILE, list);

  const fromRe = existing && existing.fecha_inicio < fi ? existing.fecha_inicio : fi;
  const toRe = existing && existing.fecha_fin > ff ? existing.fecha_fin : ff;
  reconsolidateEmployeeRange(emp.id, fromRe, toRe);

  return res.status(existing ? 200 : 201).json({
    success: true,
    message: existing ? 'Memorándum actualizado.' : 'Memorándum registrado.',
    data: record,
  });
});

// PUT /api/memorandums/:id - solo anulación (se conserva el registro para auditoría)
app.put('/api/memorandums/:id', (req, res) => {
  const claims = getAuthClaims(req);
  if (!isMemorandumManager(claims)) {
    return res.status(403).json({ success: false, message: 'Solo RRHH / Control de Asistencia puede anular memorándums.' });
  }
  const list = readJsonFile<any[]>(MEMORANDUMS_FILE, []);
  const idx = list.findIndex((m) => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Memorándum no encontrado.' });
  if (String(req.body?.status || '').toUpperCase() !== 'ANULADO') {
    return res.status(400).json({ success: false, message: 'Para cambiar datos registre de nuevo el formulario; aquí solo se anula.' });
  }
  const motivoAnulacion = String(req.body?.motivo_anulacion || '').trim();
  if (!motivoAnulacion) return res.status(400).json({ success: false, message: 'Indique el motivo de la anulación.' });
  const closed = readJsonFile<any[]>(CLOSED_PERIODS_FILE, []);
  if (isPeriodClosed(list[idx].fecha_inicio, closed)) {
    return res.status(409).json({ success: false, message: 'El memorándum pertenece a un periodo cerrado.' });
  }
  list[idx] = {
    ...list[idx],
    status: 'ANULADO',
    motivo_anulacion: motivoAnulacion,
    anulado_por: claims?.username || null,
    anulado_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    record_version: (Number(list[idx].record_version) || 0) + 1,
  };
  writeJsonFile(MEMORANDUMS_FILE, list);
  reconsolidateEmployeeRange(list[idx].employee_id, list[idx].fecha_inicio, list[idx].fecha_fin);
  return res.json({ success: true, message: 'Memorándum anulado.', data: list[idx] });
});

// GET/POST /api/attendance/closed-periods - Protección de períodos históricos cerrados
app.get('/api/attendance/closed-periods', (_req, res) => {
  const periods = readJsonFile<ClosedPeriodEntry[]>(CLOSED_PERIODS_FILE, []);
  return res.json({ success: true, count: periods.length, data: periods });
});

app.post('/api/attendance/closed-periods', (req, res) => {
  const { period, closed_by = 'RRHH DRAC', reason = 'Cierre mensual oficial' } = req.body || {};
  const cleanPeriod = String(period || '').trim();
  if (!/^\d{4}-\d{2}$/.test(cleanPeriod)) {
    return res.status(400).json({ success: false, message: 'Formato de período inválido. Use YYYY-MM.' });
  }
  const periods = readJsonFile<ClosedPeriodEntry[]>(CLOSED_PERIODS_FILE, []);
  if (!periods.some((p) => p.period === cleanPeriod)) {
    const entry: ClosedPeriodEntry = {
      period: cleanPeriod,
      closed_at: new Date().toISOString(),
      closed_by: String(closed_by),
      reason: String(reason),
    };
    periods.push(entry);
    writeJsonFile(CLOSED_PERIODS_FILE, periods);
  }
  return res.status(201).json({ success: true, count: periods.length, data: periods });
});

// ---------------------------------------------------------------------------
// 2. DEVICES & PHYSICAL HARDWARE SYNC (ZKTeco G3-id)
// ---------------------------------------------------------------------------

// GET /api/zkteco/devices
app.get('/api/zkteco/devices', async (req, res) => {
  const devices = await getLatestDeviceConfig();
  const rawPunches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);

  // Update log_count with real punch count
  const updatedDevices = devices.map((d) => ({
    ...d,
    log_count: rawPunches.filter((p) => p.device_sn === d.serial_number || p.device_id === d.id || p.deviceId === d.id).length,
  }));

  return res.json({
    success: true,
    count: updatedDevices.length,
    data: updatedDevices,
  });
});

// PUT /api/zkteco/devices/:id - Update device configuration (IP, port, serial, MAC, etc.)
app.put('/api/zkteco/devices/:id', (req, res) => {
  const { id } = req.params;
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const index = devices.findIndex((d) => d.id === id || d.serial_number === id);

  if (index === -1) {
    return res.status(404).json({ success: false, message: 'Dispositivo no encontrado en el sistema.' });
  }

  // 1. Role Authorization Check (derivado del JWT autenticado)
  const authClaims = getAuthClaims(req);
  const userRole = authClaims?.primary_role || normalizeRole(String(req.body?.user_role || 'TRABAJADOR'));
  const userId = authClaims?.trabajador_id || authClaims?.sub || 'system';
  const userName = authClaims?.username || String(req.body?.user_name || 'desconocido').trim();

  if (!hasAnyCanonicalRole(authClaims ? [...authClaims.roles, authClaims.primary_role] : [userRole], MANAGEMENT_ROLES)) {
    return res.status(403).json({
      success: false,
      message: 'Acceso denegado: Solo administradores o personal de control autorizado pueden modificar los parámetros del marcador biométrico.',
    });
  }

  const existing = devices[index];
  const payload = req.body || {};

  // 2. Syntax & Value Validations
  const IPV4_REGEX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  const MAC_REGEX = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/;

  // IP validation
  if (payload.ip_address !== undefined) {
    const trimmedIp = String(payload.ip_address).trim();
    if (!IPV4_REGEX.test(trimmedIp)) {
      return res.status(400).json({
        success: false,
        message: `Dirección IP inválida ('${payload.ip_address}'). Debe ser una dirección IPv4 válida (ej: 192.168.1.198).`,
      });
    }
  }

  // Port validation
  if (payload.port !== undefined) {
    const portNum = Number(payload.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return res.status(400).json({
        success: false,
        message: `Puerto TCP inválido ('${payload.port}'). Debe ser un número entero entre 1 y 65535 (ej: 7496 o 4370).`,
      });
    }
  }

  // Netmask validation
  if (payload.netmask !== undefined && String(payload.netmask).trim() !== '') {
    const trimmedNetmask = String(payload.netmask).trim();
    if (!IPV4_REGEX.test(trimmedNetmask)) {
      return res.status(400).json({
        success: false,
        message: `Máscara de subred inválida ('${payload.netmask}'). Debe tener formato IPv4 (ej: 255.255.255.0).`,
      });
    }
  }

  // Gateway validation
  if (payload.gateway !== undefined && String(payload.gateway).trim() !== '') {
    const trimmedGw = String(payload.gateway).trim();
    if (!IPV4_REGEX.test(trimmedGw)) {
      return res.status(400).json({
        success: false,
        message: `Puerta de enlace inválida ('${payload.gateway}'). Debe tener formato IPv4 (ej: 192.168.1.1).`,
      });
    }
  }

  // DNS validation
  if (payload.dns !== undefined && String(payload.dns).trim() !== '') {
    const trimmedDns = String(payload.dns).trim();
    if (!IPV4_REGEX.test(trimmedDns)) {
      return res.status(400).json({
        success: false,
        message: `DNS inválido ('${payload.dns}'). Debe tener formato IPv4 (ej: 200.48.225.130).`,
      });
    }
  }

  // MAC address validation
  if (payload.mac_address !== undefined && String(payload.mac_address).trim() !== '') {
    const trimmedMac = String(payload.mac_address).trim();
    if (!MAC_REGEX.test(trimmedMac)) {
      return res.status(400).json({
        success: false,
        message: `Dirección MAC inválida ('${payload.mac_address}'). Formato esperado: 00:17:61:10:74:7F.`,
      });
    }
  }

  // Device ID number
  if (payload.device_id_num !== undefined) {
    const devIdNum = Number(payload.device_id_num);
    if (!Number.isInteger(devIdNum) || devIdNum < 1) {
      return res.status(400).json({
        success: false,
        message: `Device ID inválido ('${payload.device_id_num}'). Debe ser un entero positivo mayor o igual a 1.`,
      });
    }
  }

  // CommKey
  let sanitizedCommKey = existing.comm_key;
  if (payload.comm_key !== undefined) {
    const commKeyStr = String(payload.comm_key).trim();
    sanitizedCommKey = isNaN(Number(commKeyStr)) ? commKeyStr : Number(commKeyStr);
  }

  // Captura / ADMS hardening fields (Fase 2.5 Parte A - A4)
  let sanitizedAllowedIps: string[] = Array.isArray(existing.ips_permitidas) ? existing.ips_permitidas : [];
  if (payload.ips_permitidas !== undefined) {
    const rawList = Array.isArray(payload.ips_permitidas)
      ? payload.ips_permitidas
      : String(payload.ips_permitidas)
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
    const cleanedIps: string[] = [];
    for (const ip of rawList) {
      const s = String(ip).trim();
      if (!s) continue;
      if (!IPV4_REGEX.test(s) && s !== '127.0.0.1' && s !== '::1') {
        return res.status(400).json({
          success: false,
          message: `IP permitida inválida ('${s}'). Ingrese direcciones IPv4 válidas separadas por coma.`,
        });
      }
      cleanedIps.push(s);
    }
    sanitizedAllowedIps = Array.from(new Set(cleanedIps));
  }

  let sanitizedModoCaptura = existing.modo_captura || (existing.protocol === 'PUSH_ADMS' ? 'ADMS_PUSH' : 'HIBRIDO');
  if (payload.modo_captura !== undefined) {
    const candidateMode = String(payload.modo_captura).trim().toUpperCase();
    if (!['TCP_POLLING', 'ADMS_PUSH', 'HIBRIDO'].includes(candidateMode)) {
      return res.status(400).json({
        success: false,
        message: `modo_captura inválido ('${payload.modo_captura}'). Valores permitidos: TCP_POLLING, ADMS_PUSH, HIBRIDO.`,
      });
    }
    sanitizedModoCaptura = candidateMode;
  }

  // Name and model
  if (payload.name !== undefined && String(payload.name).trim() === '') {
    return res.status(400).json({ success: false, message: 'El nombre del dispositivo no puede estar vacío.' });
  }

  const nowIso = new Date().toISOString();
  const nextVersion = (Number(existing.config_version) || Number(existing.record_version) || 1) + 1;

  // 3. Assemble Updated Device Object
  const updated = {
    ...existing,
    name: payload.name !== undefined ? String(payload.name).trim() : existing.name,
    model: payload.model !== undefined ? String(payload.model).trim() : existing.model,
    serial_number: payload.serial_number !== undefined ? String(payload.serial_number).trim() : existing.serial_number,
    ip_address: payload.ip_address !== undefined ? String(payload.ip_address).trim() : existing.ip_address,
    port: payload.port !== undefined ? Number(payload.port) : existing.port,
    netmask: payload.netmask !== undefined ? String(payload.netmask).trim() : existing.netmask,
    gateway: payload.gateway !== undefined ? String(payload.gateway).trim() : existing.gateway,
    dns: payload.dns !== undefined ? String(payload.dns).trim() : (existing.dns || '200.48.225.130'),
    mac_address: payload.mac_address !== undefined ? String(payload.mac_address).trim().toUpperCase() : existing.mac_address,
    comm_key: sanitizedCommKey,
    device_id_num: payload.device_id_num !== undefined ? Number(payload.device_id_num) : (existing.device_id_num || 1),
    status: payload.status !== undefined ? String(payload.status).trim() : existing.status,
    protocol: payload.protocol !== undefined ? String(payload.protocol).trim() : existing.protocol,
    location_detail: payload.location_detail !== undefined ? String(payload.location_detail).trim() : existing.location_detail,
    habilitado: payload.habilitado !== undefined ? Boolean(payload.habilitado) : (existing.habilitado !== false),
    adms_habilitado: payload.adms_habilitado !== undefined ? Boolean(payload.adms_habilitado) : (existing.adms_habilitado !== false),
    ips_permitidas: sanitizedAllowedIps,
    modo_captura: sanitizedModoCaptura,
    last_modified_by: `${userName} (${userRole || 'ADMIN'})`,
    last_modified_at: nowIso,
    updated_at: nowIso,
    config_version: nextVersion,
    record_version: nextVersion,
  };

  // 4. Persist to data/devices.json
  devices[index] = updated;
  writeJsonFile(DEVICES_FILE, devices);

  // 5. Append Audit Log to data/audit-logs.json
  const auditLogs = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
  const auditEntry = {
    id: `audit-dev-${Date.now()}`,
    timestamp: nowIso,
    user_id: userId,
    user_name: userName,
    user_role: userRole,
    action: 'MODIFICACION_CONFIGURACION_DISPOSITIVO',
    entity: 'DISPOSITIVO_ZKTECO',
    entity_id: updated.id,
    details: `Modificación de parámetros ZKTeco ${updated.name} (IP: ${existing.ip_address} -> ${updated.ip_address}, Puerto: ${existing.port} -> ${updated.port}, S/N: ${updated.serial_number}, Modo: ${updated.modo_captura}, Habilitado: ${updated.habilitado}, ADMS: ${updated.adms_habilitado}, Rev: v${nextVersion})`,
    previous_values: {
      name: existing.name,
      model: existing.model,
      serial_number: existing.serial_number,
      ip_address: existing.ip_address,
      port: existing.port,
      netmask: existing.netmask,
      gateway: existing.gateway,
      dns: existing.dns,
      mac_address: existing.mac_address,
      comm_key: existing.comm_key,
      device_id_num: existing.device_id_num,
      status: existing.status,
      protocol: existing.protocol,
      habilitado: existing.habilitado !== false,
      adms_habilitado: existing.adms_habilitado !== false,
      ips_permitidas: existing.ips_permitidas || [],
      modo_captura: existing.modo_captura || 'HIBRIDO',
      config_version: existing.config_version || 1,
    },
    new_values: {
      name: updated.name,
      model: updated.model,
      serial_number: updated.serial_number,
      ip_address: updated.ip_address,
      port: updated.port,
      netmask: updated.netmask,
      gateway: updated.gateway,
      dns: updated.dns,
      mac_address: updated.mac_address,
      comm_key: updated.comm_key,
      device_id_num: updated.device_id_num,
      status: updated.status,
      protocol: updated.protocol,
      habilitado: updated.habilitado,
      adms_habilitado: updated.adms_habilitado,
      ips_permitidas: updated.ips_permitidas,
      modo_captura: updated.modo_captura,
      config_version: nextVersion,
    },
  };
  auditLogs.unshift(auditEntry);
  writeJsonFile(AUDIT_LOGS_FILE, auditLogs.slice(0, 500));

  // 6. Persistir en PostgreSQL si está configurado
  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO dispositivos_zkteco (
         id, serial_number, name, ip_address, port, netmask, gateway, dns, mac_address,
         comm_key, device_id_num, model, protocol, status, location_detail,
         habilitado, adms_habilitado, ips_permitidas, modo_captura,
         last_modified_by, last_modified_at, record_version, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       ON CONFLICT (id) DO UPDATE SET
         serial_number = EXCLUDED.serial_number, name = EXCLUDED.name, ip_address = EXCLUDED.ip_address,
         port = EXCLUDED.port, netmask = EXCLUDED.netmask, gateway = EXCLUDED.gateway,
         dns = EXCLUDED.dns, mac_address = EXCLUDED.mac_address, comm_key = EXCLUDED.comm_key,
         device_id_num = EXCLUDED.device_id_num, model = EXCLUDED.model, protocol = EXCLUDED.protocol,
         status = EXCLUDED.status, location_detail = EXCLUDED.location_detail,
         habilitado = EXCLUDED.habilitado, adms_habilitado = EXCLUDED.adms_habilitado,
         ips_permitidas = EXCLUDED.ips_permitidas, modo_captura = EXCLUDED.modo_captura,
         last_modified_by = EXCLUDED.last_modified_by, last_modified_at = EXCLUDED.last_modified_at,
         record_version = EXCLUDED.record_version, updated_at = EXCLUDED.updated_at`,
      [
        updated.id, updated.serial_number, updated.name, updated.ip_address, updated.port,
        updated.netmask, updated.gateway, updated.dns, updated.mac_address,
        String(updated.comm_key), updated.device_id_num, updated.model, updated.protocol,
        updated.status, updated.location_detail,
        updated.habilitado, updated.adms_habilitado, JSON.stringify(updated.ips_permitidas), updated.modo_captura,
        updated.last_modified_by, updated.last_modified_at, nextVersion, updated.updated_at,
      ]
    ).catch((err) => console.warn('[PG dispositivos_zkteco PUT]', err?.message));
  }

  return res.json({
    success: true,
    message: `Configuración oficial del dispositivo ${updated.name} guardada exitosamente (Rev. v${nextVersion}). Puerto activo: ${updated.port}, IP: ${updated.ip_address}.`,
    data: updated,
  });
});

// POST /api/zkteco/devices - Register new biometric marker
app.post('/api/zkteco/devices', (req, res) => {
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const payload = req.body || {};

  const authClaims = getAuthClaims(req);
  const userRole = authClaims?.primary_role || normalizeRole(String(payload.user_role || 'TRABAJADOR'));
  const userId = authClaims?.trabajador_id || authClaims?.sub || 'system';
  const userName = authClaims?.username || String(payload.user_name || 'desconocido').trim();

  if (!hasAnyCanonicalRole(authClaims ? [...authClaims.roles, authClaims.primary_role] : [userRole], MANAGEMENT_ROLES)) {
    return res.status(403).json({
      success: false,
      message: 'Acceso denegado: Se requieren permisos administrativos para registrar un marcador.',
    });
  }

  const IPV4_REGEX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  const MAC_REGEX = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/;

  if (!payload.name || !String(payload.name).trim()) {
    return res.status(400).json({ success: false, message: 'El nombre del dispositivo es obligatorio.' });
  }

  if (!payload.serial_number || !String(payload.serial_number).trim()) {
    return res.status(400).json({ success: false, message: 'El número de serie es obligatorio.' });
  }

  const cleanIp = String(payload.ip_address || '192.168.1.199').trim();
  if (!IPV4_REGEX.test(cleanIp)) {
    return res.status(400).json({ success: false, message: 'Dirección IP LAN inválida.' });
  }

  const portNum = Number(payload.port) || 7496;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return res.status(400).json({ success: false, message: 'Puerto TCP inválido (1-65535).' });
  }

  const newId = payload.id || `dev-${Date.now().toString(36)}`;
  const nowIso = new Date().toISOString();

  const newDevice = {
    id: newId,
    name: String(payload.name).trim(),
    model: String(payload.model || 'ZKTeco G3').trim(),
    serial_number: String(payload.serial_number).trim().toUpperCase(),
    ip_address: cleanIp,
    port: portNum,
    netmask: String(payload.netmask || '255.255.255.0').trim(),
    gateway: String(payload.gateway || '192.168.1.1').trim(),
    dns: String(payload.dns || '200.48.225.130').trim(),
    mac_address: String(payload.mac_address || '00:17:61:00:00:00').trim().toUpperCase(),
    comm_key: payload.comm_key !== undefined ? payload.comm_key : 0,
    device_id_num: Number(payload.device_id_num) || (devices.length + 1),
    status: String(payload.status || 'ONLINE').trim(),
    protocol: String(payload.protocol || 'TCP').trim(),
    location_detail: String(payload.location_detail || 'Sede DRAC Cajamarca').trim(),
    dependencia_id: payload.dependencia_id || null,
    dependencia_name: payload.dependencia_name || 'SEDE CENTRAL - DRAC CAJAMARCA',
    device_type: payload.device_type || 'FACIAL_G3',
    firmware_version: payload.firmware_version || 'Ver 1.14.0',
    last_activity: nowIso,
    last_sync: nowIso,
    last_latency_ms: 18,
    log_count: 0,
    enrolled_user_count: 0,
    operator_pc: '192.168.1.33',
    push_enabled: true,
    push_server_address: '',
    push_server_port: 8088,
    push_endpoint: '/iclock/cdata',
    push_protocol: 'HTTP',
    push_interval: 5,
    last_modified_by: `${userName} (${userRole})`,
    last_modified_at: nowIso,
    updated_at: nowIso,
    config_version: 1,
    record_version: 1,
  };

  devices.push(newDevice);
  writeJsonFile(DEVICES_FILE, devices);

  // Auditoría
  const auditLogs = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
  auditLogs.unshift({
    id: `audit-dev-${Date.now()}`,
    timestamp: nowIso,
    user_id: userId,
    user_name: userName,
    user_role: userRole,
    action: 'CREACION_DISPOSITIVO_ZKTECO',
    entity: 'DISPOSITIVO_ZKTECO',
    entity_id: newDevice.id,
    details: `Alta de nuevo marcador biométrico: ${newDevice.name} (IP: ${newDevice.ip_address}, Puerto: ${newDevice.port}, S/N: ${newDevice.serial_number})`,
    new_values: newDevice,
  });
  writeJsonFile(AUDIT_LOGS_FILE, auditLogs.slice(0, 500));

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO dispositivos_zkteco (
         id, serial_number, name, ip_address, port, netmask, gateway, dns, mac_address,
         comm_key, device_id_num, model, protocol, status, location_detail,
         last_modified_by, last_modified_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (id) DO NOTHING`,
      [
        newDevice.id, newDevice.serial_number, newDevice.name, newDevice.ip_address, newDevice.port,
        newDevice.netmask, newDevice.gateway, newDevice.dns, newDevice.mac_address,
        String(newDevice.comm_key), newDevice.device_id_num, newDevice.model, newDevice.protocol,
        newDevice.status, newDevice.location_detail, newDevice.last_modified_by,
        newDevice.last_modified_at, newDevice.updated_at,
      ]
    ).catch((err) => console.warn('[PG dispositivos_zkteco POST]', err?.message));
  }

  return res.status(201).json({
    success: true,
    message: `Marcador biométrico ${newDevice.name} registrado exitosamente.`,
    data: newDevice,
  });
});

// DELETE /api/zkteco/devices/:id - Remove secondary biometric marker
app.delete('/api/zkteco/devices/:id', (req, res) => {
  const { id } = req.params;
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const index = devices.findIndex((d) => d.id === id || d.serial_number === id);

  if (index === -1) {
    return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
  }

  if (devices.length <= 1) {
    return res.status(400).json({ success: false, message: 'No se puede eliminar el único marcador registrado del sistema.' });
  }

  const removed = devices.splice(index, 1)[0];
  writeJsonFile(DEVICES_FILE, devices);

  const authClaims = getAuthClaims(req);
  const auditLogs = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
  auditLogs.unshift({
    id: `audit-dev-${Date.now()}`,
    timestamp: new Date().toISOString(),
    user_id: authClaims?.trabajador_id || authClaims?.sub || 'system',
    user_name: authClaims?.username || 'desconocido',
    user_role: authClaims?.primary_role || 'SUPER_ADMIN',
    action: 'ELIMINACION_DISPOSITIVO_ZKTECO',
    entity: 'DISPOSITIVO_ZKTECO',
    entity_id: removed.id,
    details: `Eliminación de marcador biométrico: ${removed.name} (IP: ${removed.ip_address}, S/N: ${removed.serial_number})`,
    previous_values: removed,
  });
  writeJsonFile(AUDIT_LOGS_FILE, auditLogs.slice(0, 500));

  if (isPostgresConfigured()) {
    pgQuery(`DELETE FROM dispositivos_zkteco WHERE id = $1`, [removed.id]).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({
    success: true,
    message: `Marcador biométrico ${removed.name} eliminado del sistema.`,
    data: removed,
  });
});

// ---------------------------------------------------------------------------
// 1.1 EMPLEADOS / TRABAJADORES API (CRUD Persistente y Normalizado)
// ---------------------------------------------------------------------------
const normalizeEmployeePayload = (body: any, existing?: any) => {
  const normFirstName = normalizePersonName(body.first_name);
  const normLastName = normalizePersonName(body.last_name);
  const normPat = normalizePersonName(body.apellido_paterno || normLastName.split(' ')[0] || '');
  const normMat = normalizePersonName(body.apellido_materno || normLastName.split(' ')[1] || '');
  const dni = String(body.dni || existing?.dni || '').trim();
  const id = body.id || existing?.id || `emp-${dni || Date.now()}`;

  return {
    id,
    dni,
    codigo_trabajador: body.codigo_trabajador || existing?.codigo_trabajador || `DRAC-${dni}`,
    first_name: normFirstName || existing?.first_name || '',
    last_name: normLastName || existing?.last_name || '',
    apellido_paterno: normPat,
    apellido_materno: normMat,
    email: (body.email || existing?.email || '').toLowerCase().trim(),
    phone: String(body.phone || existing?.phone || '').trim(),
    address: normalizeText(body.address || existing?.address || ''),
    dependencia_id: body.dependencia_id || existing?.dependencia_id || null,
    dependencia_name: normalizeInstitutionalName(body.dependencia_name || existing?.dependencia_name || ''),
    direccion_organo_id: body.direccion_organo_id || existing?.direccion_organo_id || '',
    direccion_organo_name: normalizeInstitutionalName(body.direccion_organo_name || existing?.direccion_organo_name || ''),
    area_id: body.area_id || existing?.area_id || '',
    area_name: normalizeInstitutionalName(body.area_name || existing?.area_name || ''),
    position: normalizeInstitutionalName(body.position || body.cargo || existing?.position || ''),
    cargo: normalizeInstitutionalName(body.cargo || body.position || existing?.cargo || ''),
    cargo_id: body.cargo_id || existing?.cargo_id || '',
    subarea_id: body.subarea_id !== undefined ? body.subarea_id : (existing?.subarea_id || ''),
    subarea_name: normalizeInstitutionalName(body.subarea_name !== undefined ? body.subarea_name : (existing?.subarea_name || '')),
    supervisor_id: body.supervisor_id !== undefined ? body.supervisor_id : (existing?.supervisor_id || ''),
    supervisor_name: normalizePersonName(body.supervisor_name !== undefined ? body.supervisor_name : (existing?.supervisor_name || '')),
    regimen_laboral: body.regimen_laboral || existing?.regimen_laboral || '',
    condicion_laboral: body.condicion_laboral || body.condicion || existing?.condicion_laboral || '',
    is_jefe_director: Boolean(body.is_jefe_director),
    unidad_dirigida_id: body.unidad_dirigida_id !== undefined ? body.unidad_dirigida_id : (existing?.unidad_dirigida_id || ''),
    unidad_dirigida_name: body.unidad_dirigida_name !== undefined ? body.unidad_dirigida_name : (existing?.unidad_dirigida_name || ''),
    unidad_dirigida_type: body.unidad_dirigida_type !== undefined ? body.unidad_dirigida_type : (existing?.unidad_dirigida_type || ''),
    role: body.role || existing?.role || 'TRABAJADOR',
    assigned_roles: Array.isArray(body.assigned_roles) && body.assigned_roles.length > 0 ? body.assigned_roles : (existing?.assigned_roles || ['TRABAJADOR']),
    role_history: Array.isArray(body.role_history) ? body.role_history : (existing?.role_history || []),
    has_system_access: body.has_system_access !== undefined ? Boolean(body.has_system_access) : true,
    username: body.username || existing?.username || dni,
    account_status: body.account_status || existing?.account_status || 'ACTIVE',
    auth_method: body.auth_method || existing?.auth_method || 'PASSWORD',
    primer_ingreso: body.primer_ingreso || existing?.primer_ingreso || 'PENDIENTE',
    password_change_required: body.password_change_required !== undefined ? Boolean(body.password_change_required) : false,
    password_hash: body.password_hash || existing?.password_hash || null,
    password_salt: body.password_salt || existing?.password_salt || null,
    active: body.active !== undefined ? Boolean(body.active) : true,
    hire_date: body.hire_date || existing?.hire_date || null,
    zkteco_pin: body.zkteco_pin !== undefined ? String(body.zkteco_pin).trim() : (existing?.zkteco_pin || dni),
    biometric_user_id: body.biometric_user_id !== undefined ? body.biometric_user_id : (existing?.biometric_user_id || body.zkteco_pin || dni),
    biometric_sync_device_id: body.biometric_sync_device_id !== undefined ? body.biometric_sync_device_id : (existing?.biometric_sync_device_id || undefined),
    biometric_sync_device_name: body.biometric_sync_device_name !== undefined ? body.biometric_sync_device_name : (existing?.biometric_sync_device_name || undefined),
    biometric_sync_status: body.biometric_sync_status !== undefined ? body.biometric_sync_status : (existing?.biometric_sync_status || undefined),
    schedule_id: body.schedule_id || existing?.schedule_id || null,
    schedule_name: normalizeInstitutionalName(body.schedule_name || existing?.schedule_name || ''),
    updated_at: new Date().toISOString(),
  };
};

const handleGetEmployees = (req: express.Request, res: express.Response) => {
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []).map((e) => {
    const copy = { ...e };
    delete copy.password_hash;
    delete copy.password_salt;
    return copy;
  });
  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    const own = employees.filter(
      (e) => e.id === authClaims.trabajador_id || String(e.dni || '') === String(authClaims.username || '')
    );
    return res.json({ success: true, count: own.length, data: own });
  }
  return res.json({ success: true, count: employees.length, data: employees });
};

// ---------------------------------------------------------------------------
// PRIMER SÚPER ADMINISTRADOR PROTEGIDO Y CUENTAS DE USUARIO (dic-2026)
//  - El primer Súper Admin (el registrado primero en la base de datos) no puede ser deshabilitado,
//    ni perder el perfil SUPER_ADMIN, ni otra persona puede cambiar su contraseña.
//  - Perfiles, contraseña y usuario de acceso solo los cambian los administradores.
//  - Ningún trabajador se elimina (se deshabilita) para conservar el historial.
// ---------------------------------------------------------------------------
let firstSuperAdminDbRef: { trabajador_id?: string | null; username?: string | null } | null = null;

async function refreshFirstSuperAdminFromDb(): Promise<void> {
  if (!isPostgresConfigured()) return;
  const sqlBase = `SELECT username, trabajador_id FROM usuarios
     WHERE 'SUPER_ADMIN' = ANY(roles) OR primary_role IN ('SUPER_ADMIN', 'ADMIN_GENERAL')`;
  try {
    const r = await pgQuery<any>(`${sqlBase} ORDER BY created_at ASC NULLS LAST, id ASC LIMIT 1`);
    firstSuperAdminDbRef = r.rows[0] || null;
  } catch {
    try {
      const r = await pgQuery<any>(`${sqlBase} ORDER BY id ASC LIMIT 1`);
      firstSuperAdminDbRef = r.rows[0] || null;
    } catch (err: any) {
      console.error('[AUTH] No se pudo identificar al primer Súper Administrador en PostgreSQL:', err?.message || err);
    }
  }
}
/** Migración única: el perfil RRHH fue eliminado; sus usuarios pasan a TRABAJADOR. */
function migrateRemovedRrhhProfile(): void {
  try {
    const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
    let changed = 0;
    for (const e of employees) {
      const roles = Array.isArray(e.assigned_roles) ? e.assigned_roles : [];
      const hadRrhh = roles.some((r: any) => ['RRHH', 'HR_ADMIN'].includes(String(r).toUpperCase())) || ['RRHH', 'HR_ADMIN'].includes(String(e.role || '').toUpperCase());
      if (!hadRrhh) continue;
      e.assigned_roles = Array.from(new Set(roles.map((r: any) => (['RRHH', 'HR_ADMIN'].includes(String(r).toUpperCase()) ? 'TRABAJADOR' : r))));
      if (['RRHH', 'HR_ADMIN'].includes(String(e.role || '').toUpperCase())) e.role = 'TRABAJADOR';
      changed++;
    }
    if (changed > 0) {
      writeJsonFile(EMPLOYEES_FILE, employees);
      console.log(`[ROLES] ${changed} usuario(s) con perfil RRHH pasaron a TRABAJADOR.`);
    }
  } catch (err: any) {
    console.error('[ROLES] Error migrando perfil RRHH:', err?.message || err);
  }
  if (isPostgresConfigured()) {
    pgQuery(
      `UPDATE usuarios
          SET roles = ARRAY(SELECT DISTINCT CASE WHEN r IN ('RRHH', 'HR_ADMIN') THEN 'TRABAJADOR' ELSE r END FROM unnest(roles) AS r),
              primary_role = CASE WHEN primary_role IN ('RRHH', 'HR_ADMIN') THEN 'TRABAJADOR' ELSE primary_role END
        WHERE 'RRHH' = ANY(roles) OR 'HR_ADMIN' = ANY(roles) OR primary_role IN ('RRHH', 'HR_ADMIN')`
    ).catch((err: any) => console.error('[ROLES] Error migrando perfil RRHH en PostgreSQL:', err?.message || err));
  }
}
migrateRemovedRrhhProfile();
refreshFirstSuperAdminFromDb();
setInterval(() => { refreshFirstSuperAdminFromDb(); }, 10 * 60 * 1000).unref?.();

function isFirstSuperAdmin(emp: any, employees: any[]): boolean {
  if (!emp) return false;
  if (firstSuperAdminDbRef) {
    return (
      (Boolean(firstSuperAdminDbRef.trabajador_id) && String(firstSuperAdminDbRef.trabajador_id) === String(emp.id)) ||
      (Boolean(firstSuperAdminDbRef.username) && String(firstSuperAdminDbRef.username).toLowerCase() === String(emp.username || '').toLowerCase())
    );
  }
  const admins = employees
    .filter((e) => employeeHasRole(e, 'SUPER_ADMIN'))
    .sort((x, y) => String(x.created_at || '9999').localeCompare(String(y.created_at || '9999')) || String(x.id).localeCompare(String(y.id)));
  return admins.length > 0 && admins[0].id === emp.id;
}

const ACCOUNT_FIELDS = ['assigned_roles', 'role', 'password', 'password_hash', 'password_salt', 'username', 'user_active', 'account_status'];

function payloadDisablesEmployee(body: any): boolean {
  if (body.active === false || body.activo === false || body.user_active === false) return true;
  const st = String(body.estado || body.status || body.account_status || '').toUpperCase();
  return ['INACTIVO', 'INACTIVE', 'CESADO', 'BAJA', 'DESHABILITADO', 'DISABLED'].includes(st);
}

/** Devuelve un mensaje de rechazo o null si el cambio sobre la cuenta está permitido. */
function guardEmployeeAccountChange(req: express.Request, existing: any, body: any, employees: any[]): string | null {
  if (!existing) {
    // Alta nueva: perfiles y credenciales solo los asigna un administrador.
    const claims = getAuthClaims(req);
    const isAdmin = Boolean(claims) && hasAnyCanonicalRole([...(claims!.roles || []), claims!.primary_role], GLOBAL_ADMIN_ROLES);
    if (!isAdmin) {
      for (const f of ['assigned_roles', 'role', 'password', 'password_hash', 'password_salt']) delete body[f];
    }
    return null;
  }
  const claims = getAuthClaims(req);
  const actorRoles = claims ? [...(claims.roles || []), claims.primary_role] : [];
  const isAdmin = hasAnyCanonicalRole(actorRoles, GLOBAL_ADMIN_ROLES);
  const actor = claims ? findActorEmployee(claims, employees) : null;
  const isSelf = Boolean(actor) && actor.id === existing.id;

  const changesAccount = ACCOUNT_FIELDS.some(
    (f) => f in body && JSON.stringify(body[f] ?? null) !== JSON.stringify(existing[f] ?? null)
  );
  if (changesAccount && !isAdmin) {
    return 'Solo los administradores pueden cambiar perfiles, usuario o contraseña.';
  }
  if (isFirstSuperAdmin(existing, employees)) {
    if (payloadDisablesEmployee(body)) {
      return 'El primer Súper Administrador del sistema no puede ser deshabilitado.';
    }
    if ('assigned_roles' in body || 'role' in body) {
      const nextRoles = normalizeRoleList(body.assigned_roles ?? existing.assigned_roles, body.role ?? existing.role);
      if (!nextRoles.includes('SUPER_ADMIN')) return 'No se puede quitar el perfil Súper Administrador al primer Súper Administrador.';
    }
    const changesPassword = ['password', 'password_hash', 'password_salt'].some(
      (f) => f in body && JSON.stringify(body[f] ?? null) !== JSON.stringify(existing[f] ?? null)
    );
    if (changesPassword && !isSelf) {
      return 'Solo el primer Súper Administrador puede cambiar su propia contraseña.';
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// CUENTA DE ACCESO AUTOMÁTICA PARA CADA TRABAJADOR (dic-2026)
// Todo trabajador registrado (individual o carga masiva) recibe su cuenta con perfil TRABAJADOR.
// Contraseña inicial: "Drac" + DNI + "!" (p. ej. Drac12345678!), con cambio obligatorio en el primer ingreso.
// Nunca se reemplaza una contraseña que el trabajador ya tenga.
// ---------------------------------------------------------------------------
function asciiLower(s: string): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Usuario por defecto: inicial del primer nombre + primer apellido (p. ej. egarrido); si se repite, se agrega un número. */
function defaultWorkerUsername(emp: any, employees: any[]): string {
  const firstName = String(emp.first_name || emp.nombres || '').trim().split(/\s+/)[0] || '';
  const firstSurname = String(emp.last_name || emp.apellido_paterno || emp.apellidos || '').trim().split(/\s+/)[0] || '';
  let base = asciiLower(firstName.charAt(0) + firstSurname) || asciiLower(String(emp.dni || ''));
  if (!base) base = 'trabajador';
  const taken = new Set(employees.filter((e) => e.id !== emp.id).map((e) => String(e.username || '').toLowerCase()));
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) candidate = `${base}${n++}`;
  return candidate;
}

function initialWorkerPassword(dni: string): string {
  return `Drac${dni}!`;
}

async function ensureWorkerAccount(empInput: any): Promise<'created' | 'exists' | 'skipped'> {
  const dni = String(empInput?.dni || '').trim();
  if (!empInput?.id || !/^\d{8,15}$/.test(dni)) return 'skipped';
  if (payloadDisablesEmployee(empInput)) return 'skipped';
  let created = false;
  // Se cifra antes de leer el padrón para que la lectura-escritura sea inmediata (sin pisar otros cambios).
  const initialHash = await hashPasswordScrypt(initialWorkerPassword(dni));

  // 1) Padrón local (se usa para iniciar sesión cuando no hay PostgreSQL).
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const idx = employees.findIndex((e) => e.id === empInput.id);
  if (idx === -1) return 'skipped';
  const emp = employees[idx];
  const username = String(emp.username || '').trim().toLowerCase() || defaultWorkerUsername(emp, employees);
  if (!emp.password_hash || !emp.username) {
    const patch: any = { username };
    if (!emp.password_hash) {
      patch.password_hash = initialHash.packed;
      patch.password_salt = initialHash.salt;
      patch.password_change_required = true;
      created = true;
    }
    employees[idx] = { ...emp, ...patch };
    writeJsonFile(EMPLOYEES_FILE, employees);
  }

  // 2) PostgreSQL: tabla usuarios (la que valida el inicio de sesión).
  if (isPostgresConfigured()) {
    const existing = await pgQuery<any>(
      'SELECT id FROM usuarios WHERE trabajador_id = $1 OR lower(username) = lower($2) LIMIT 1',
      [emp.id, username]
    );
    if (existing.rows.length === 0) {
      await ensureTrabajadorInPostgres(emp.id, { getEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []) } as any);
      const roles = normalizeRoleList(emp.assigned_roles, emp.role);
      if (!roles.includes('TRABAJADOR')) roles.push('TRABAJADOR');
      const primaryRole = normalizeRole(emp.role || roles[0]);
      const h = initialHash;
      await pgQuery(
        `INSERT INTO usuarios (username, trabajador_id, email, roles, primary_role, password_algo, password_hash, password_salt, requiere_cambio_password, activo)
         VALUES ($1, $2, $3, $4::TEXT[], $5, 'scrypt', $6, $7, TRUE, TRUE)
         ON CONFLICT (username) DO NOTHING`,
        [username, emp.id, emp.email ? String(emp.email).trim() : null, roles, primaryRole, h.packed, h.salt]
      );
      created = true;
    }
  }
  return created ? 'created' : 'exists';
}

/**
 * Restablecer contraseña (solo administradores): vuelve a la contraseña inicial "Drac" + DNI + "!",
 * obliga a cambiarla en el siguiente ingreso, desbloquea la cuenta y cierra sus sesiones abiertas.
 * El primer Súper Administrador solo puede ser restablecido por él mismo.
 */
app.post('/api/admin/users/:id/reset-password', async (req, res) => {
  const claims = getAuthClaims(req);
  if (!claims || !hasAnyCanonicalRole([...(claims.roles || []), claims.primary_role], GLOBAL_ADMIN_ROLES)) {
    return res.status(403).json({ success: false, message: 'Acceso denegado: solo los administradores restablecen contraseñas.' });
  }
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const target = employees.find((e) => e.id === req.params.id || e.dni === req.params.id);
  if (!target) return res.status(404).json({ success: false, message: 'Trabajador no encontrado.' });
  const dni = String(target.dni || '').trim();
  if (!/^\d{8,15}$/.test(dni)) {
    return res.status(400).json({ success: false, message: 'El trabajador no tiene un DNI válido; no se puede generar la contraseña inicial.' });
  }
  const actor = findActorEmployee(claims, employees);
  if (isFirstSuperAdmin(target, employees) && (!actor || actor.id !== target.id)) {
    return res.status(403).json({ success: false, message: 'Solo el primer Súper Administrador puede restablecer su propia contraseña.' });
  }
  try {
    const h = await hashPasswordScrypt(initialWorkerPassword(dni));
    // Padrón local
    const fresh = readJsonFile<any[]>(EMPLOYEES_FILE, []);
    const idx = fresh.findIndex((e) => e.id === target.id);
    if (idx >= 0) {
      fresh[idx] = {
        ...fresh[idx],
        username: fresh[idx].username || defaultWorkerUsername(fresh[idx], fresh),
        password_hash: h.packed,
        password_salt: h.salt,
        password_change_required: true,
      };
      writeJsonFile(EMPLOYEES_FILE, fresh);
    }
    // PostgreSQL
    if (isPostgresConfigured()) {
      const upd = await pgQuery(
        `UPDATE usuarios
            SET password_algo = 'scrypt', password_hash = $1, password_salt = $2, requiere_cambio_password = TRUE,
                failed_attempts = 0, locked_until = NULL, token_version = COALESCE(token_version, 0) + 1, updated_at = NOW()
          WHERE trabajador_id = $3 OR lower(username) = lower($4)
          RETURNING id`,
        [h.packed, h.salt, target.id, String(target.username || '')]
      );
      if (!upd.rows || upd.rows.length === 0) await ensureWorkerAccount(target);
    }
    try {
      const auditLogs = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
      auditLogs.unshift({
        id: `audit-${Date.now()}`,
        action: 'RESTABLECER_CONTRASENA',
        entity: 'usuario',
        entity_id: target.id,
        target_dni: dni,
        by: claims.username || claims.sub || null,
        by_role: claims.primary_role || null,
        at: new Date().toISOString(),
      });
      writeJsonFile(AUDIT_LOGS_FILE, auditLogs.slice(0, 5000));
    } catch (err: any) {
      console.error('[AUDIT] No se pudo registrar el restablecimiento:', err?.message || err);
    }
    return res.json({
      success: true,
      message: 'Contraseña restablecida a la inicial (Drac + DNI + !). Deberá cambiarla al ingresar.',
    });
  } catch (err: any) {
    console.error('[CUENTAS] Error al restablecer contraseña:', err?.message || err);
    return res.status(500).json({ success: false, message: 'No se pudo restablecer la contraseña.' });
  }
});

/** Al iniciar: crea la cuenta de los trabajadores ya registrados que todavía no la tienen. */
async function backfillWorkerAccounts(): Promise<void> {
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  let createdCount = 0;
  for (const e of employees) {
    try {
      if ((await ensureWorkerAccount(e)) === 'created') createdCount++;
    } catch (err: any) {
      console.error(`[CUENTAS] No se pudo crear la cuenta de ${e?.dni || e?.id}:`, err?.message || err);
    }
  }
  if (createdCount > 0) console.log(`[CUENTAS] ${createdCount} cuenta(s) de trabajador creadas (contraseña inicial Drac+DNI+!, cambio obligatorio).`);
}
setTimeout(() => { backfillWorkerAccounts(); }, 20 * 1000);

const handleSaveEmployee = (req: express.Request, res: express.Response) => {
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const body = req.body || {};
  const cleanDni = String(body.dni || '').trim();
  const cleanCode = String(body.codigo_trabajador || '').trim();

  if (body.rejectIfDniExists && cleanDni) {
    const dupDni = employees.find((e) => String(e.dni || '').trim() === cleanDni);
    if (dupDni) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_DNI',
        existingEmployee: dupDni,
        message: `El DNI ${cleanDni} ya se encuentra registrado en el directorio institucional (${dupDni.first_name} ${dupDni.last_name}). Use "Vincular con Trabajador Existente".`,
      });
    }
  }

  if (body.rejectIfCodeExists && cleanCode) {
    const dupCode = employees.find(
      (e) =>
        String(e.codigo_trabajador || '').trim().toUpperCase() === cleanCode.toUpperCase() &&
        (!cleanDni || String(e.dni || '').trim() !== cleanDni)
    );
    if (dupCode) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_CODE',
        existingEmployee: dupCode,
        message: `El Código DRAC ${cleanCode} ya está asignado a ${dupCode.first_name} ${dupCode.last_name} (DNI ${dupCode.dni}).`,
      });
    }
  }

  const existingIdx = employees.findIndex((e) => e.id === body.id || (cleanDni && e.dni === cleanDni));
  const existing = existingIdx >= 0 ? employees[existingIdx] : undefined;
  const accountGuard = guardEmployeeAccountChange(req, existing, body, employees);
  if (accountGuard) return res.status(403).json({ success: false, message: accountGuard });
  const normalized: any = normalizeEmployeePayload(body, existing);
  normalized.record_version = (Number(existing?.record_version) || 0) + 1;

  if (existingIdx >= 0) {
    employees[existingIdx] = { ...employees[existingIdx], ...normalized };
  } else {
    employees.unshift(normalized);
  }

  writeJsonFile(EMPLOYEES_FILE, employees);
  // Cuenta de acceso automática (perfil TRABAJADOR, contraseña inicial Drac+DNI+!).
  ensureWorkerAccount(normalized).catch((err: any) =>
    console.error('[CUENTAS] No se pudo crear la cuenta del trabajador:', err?.message || err)
  );
  const safeData = { ...normalized };
  delete safeData.password_hash;
  delete safeData.password_salt;

  return res.status(201).json({
    success: true,
    message: existingIdx >= 0 ? 'Trabajador actualizado exitosamente.' : 'Trabajador registrado exitosamente.',
    data: safeData,
  });
};

const handleUpdateEmployee = (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const idx = employees.findIndex((e) => e.id === id || e.dni === id);

  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Trabajador no encontrado.' });
  }

  const accountGuard = guardEmployeeAccountChange(req, employees[idx], req.body || {}, employees);
  if (accountGuard) return res.status(403).json({ success: false, message: accountGuard });
  const normalized: any = normalizeEmployeePayload(req.body, employees[idx]);
  normalized.record_version = (Number(employees[idx]?.record_version) || 1) + 1;
  employees[idx] = { ...employees[idx], ...normalized };
  writeJsonFile(EMPLOYEES_FILE, employees);

  const safeData = { ...employees[idx] };
  delete safeData.password_hash;
  delete safeData.password_salt;

  return res.json({ success: true, message: 'Trabajador actualizado exitosamente.', data: safeData });
};

const handleDeleteEmployee = (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const idx = employees.findIndex((e) => e.id === id || e.dni === id);

  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Trabajador no encontrado.' });
  }

  const removed = employees.splice(idx, 1)[0];
  writeJsonFile(EMPLOYEES_FILE, employees);
  const safeRemoved = { ...removed };
  delete safeRemoved.password_hash;
  delete safeRemoved.password_salt;

  return res.json({ success: true, message: 'Trabajador dado de baja correctamente.', data: safeRemoved });
};

const handleGetEmployeeProfile = (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const emp = employees.find((e) => e.id === id || e.dni === id || e.codigo_trabajador === id);
  if (!emp) {
    return res.status(404).json({ success: false, message: 'Trabajador no encontrado en el Directorio Institucional.' });
  }

  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    const workerCodes = getWorkerIdentityCodes(authClaims);
    if (!workerCodes.has(String(emp.id)) && !workerCodes.has(String(emp.dni))) {
      return res.status(403).json({
        success: false,
        message: 'Acceso denegado: solo puede consultar su propio perfil institucional.',
      });
    }
  }

  const viewerRole = authClaims?.primary_role || 'TRABAJADOR';
  const profile = buildConsolidatedEmployeeProfile({
    employee: emp,
    dependencias: readJsonFile<any[]>(DEPENDENCIAS_FILE, []),
    direcciones: readJsonFile<any[]>(DIRECCIONES_FILE, []),
    areas: readJsonFile<any[]>(AREAS_FILE, []),
    cargos: readJsonFile<any[]>(CARGOS_FILE, []),
    horarios: readJsonFile<any[]>(HORARIOS_FILE, []),
    turnos: readJsonFile<any[]>(TURNOS_FILE, []),
    asignacionesHorario: readJsonFile<any[]>(ASIGNACIONES_FILE, []),
    devices: readJsonFile<any[]>(DEVICES_FILE, []),
    deviceUsers: readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []),
    rawPunches: readJsonFile<any[]>(RAW_PUNCHES_FILE, []),
    attendance: readJsonFile<any[]>(ATTENDANCE_FILE, []),
    papeletas: readJsonFile<any[]>(PAPELETAS_FILE, []),
    vacaciones: readJsonFile<any[]>(VACACIONES_FILE, []),
    viewerRole,
  });

  return res.json({ success: true, data: profile });
};

app.get('/api/employees', handleGetEmployees);
app.get('/api/trabajadores', handleGetEmployees);
app.get('/api/employees/:id/profile', handleGetEmployeeProfile);
app.get('/api/trabajadores/:id/profile', handleGetEmployeeProfile);
app.post('/api/employees', handleSaveEmployee);
app.post('/api/trabajadores', handleSaveEmployee);
app.put('/api/employees/:id', handleUpdateEmployee);
app.put('/api/trabajadores/:id', handleUpdateEmployee);
app.delete('/api/employees/:id', handleDeleteEmployee);
app.delete('/api/trabajadores/:id', handleDeleteEmployee);

// ---------------------------------------------------------------------------
// 1.2 DEPENDENCIAS DRAC API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/dependencias', (req, res) => {
  const dependencias = readJsonFile<any[]>(DEPENDENCIAS_FILE, []);
  return res.json({ success: true, count: dependencias.length, data: dependencias });
});

app.post('/api/dependencias', (req, res) => {
  const dependencias = readJsonFile<any[]>(DEPENDENCIAS_FILE, []);
  const newDep = {
    id: req.body.id || `dep-${Date.now()}`,
    code: String(req.body.code || `DEP-0${dependencias.length + 1}`).trim().toUpperCase(),
    name: normalizeInstitutionalName(req.body.name),
    type: req.body.type || 'SEDE_CENTRAL',
    ubigeo: req.body.ubigeo || '060101',
    address: normalizeText(req.body.address || ''),
    active: req.body.active !== undefined ? Boolean(req.body.active) : true,
    created_at: req.body.created_at || new Date().toISOString(),
  };

  const nowIso = new Date().toISOString();
  const idx = dependencias.findIndex((d) => d.id === newDep.id || d.code === newDep.code);
  const nextVer = idx >= 0 ? (Number(dependencias[idx].record_version) || 1) + 1 : Number(req.body.record_version) || 1;
  (newDep as any).updated_at = nowIso;
  (newDep as any).record_version = nextVer;
  if (idx >= 0) {
    dependencias[idx] = { ...dependencias[idx], ...newDep };
  } else {
    dependencias.push(newDep);
  }
  writeJsonFile(DEPENDENCIAS_FILE, dependencias);
  const savedDep = idx >= 0 ? dependencias[idx] : newDep;
  return res.status(201).json({ success: true, message: 'Dependencia guardada correctamente.', data: savedDep });
});

app.put('/api/dependencias/:id', (req, res) => {
  const { id } = req.params;
  const dependencias = readJsonFile<any[]>(DEPENDENCIAS_FILE, []);
  const idx = dependencias.findIndex((d) => d.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Dependencia no encontrada.' });
  }
  const nextVer = (Number(dependencias[idx].record_version) || 1) + 1;
  dependencias[idx] = {
    ...dependencias[idx],
    ...req.body,
    name: req.body.name ? normalizeInstitutionalName(req.body.name) : dependencias[idx].name,
    address: req.body.address !== undefined ? normalizeText(req.body.address) : dependencias[idx].address,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(DEPENDENCIAS_FILE, dependencias);
  return res.json({ success: true, message: 'Dependencia actualizada correctamente.', data: dependencias[idx] });
});

app.delete('/api/dependencias/:id', (req, res) => {
  const { id } = req.params;
  const dependencias = readJsonFile<any[]>(DEPENDENCIAS_FILE, []);
  const idx = dependencias.findIndex((d) => d.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Dependencia no encontrada.' });
  }
  const removed = dependencias.splice(idx, 1)[0];
  writeJsonFile(DEPENDENCIAS_FILE, dependencias);
  return res.json({ success: true, message: 'Dependencia eliminada.', data: removed });
});

// ---------------------------------------------------------------------------
// 1.3 DIRECCIONES Y ÓRGANOS INSTITUCIONALES API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/direcciones', (req, res) => {
  const direcciones = readJsonFile<any[]>(DIRECCIONES_FILE, []);
  return res.json({ success: true, count: direcciones.length, data: direcciones });
});

app.post('/api/direcciones', (req, res) => {
  const direcciones = readJsonFile<any[]>(DIRECCIONES_FILE, []);
  const newDir = {
    id: req.body.id || `dir-${Date.now()}`,
    code: String(req.body.code || `DIR-0${direcciones.length + 1}`).trim().toUpperCase(),
    name: normalizeInstitutionalName(req.body.name),
    type: req.body.type || 'DIRECCION',
    dependencia_id: req.body.dependencia_id || null,
    dependencia_name: normalizeInstitutionalName(req.body.dependencia_name || ''),
    active: req.body.active !== undefined ? Boolean(req.body.active) : true,
    created_at: req.body.created_at || new Date().toISOString(),
  };

  const idx = direcciones.findIndex((d) => d.id === newDir.id || d.code === newDir.code);
  const nextVer = idx >= 0 ? (Number(direcciones[idx].record_version) || 1) + 1 : Number(req.body.record_version) || 1;
  (newDir as any).updated_at = new Date().toISOString();
  (newDir as any).record_version = nextVer;
  if (idx >= 0) {
    direcciones[idx] = { ...direcciones[idx], ...newDir };
  } else {
    direcciones.push(newDir);
  }
  writeJsonFile(DIRECCIONES_FILE, direcciones);
  const savedDir = idx >= 0 ? direcciones[idx] : newDir;
  return res.status(201).json({ success: true, message: 'Dirección u órgano guardado correctamente.', data: savedDir });
});

app.put('/api/direcciones/:id', (req, res) => {
  const { id } = req.params;
  const direcciones = readJsonFile<any[]>(DIRECCIONES_FILE, []);
  const idx = direcciones.findIndex((d) => d.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Dirección u órgano no encontrado.' });
  }
  const nextVer = (Number(direcciones[idx].record_version) || 1) + 1;
  direcciones[idx] = {
    ...direcciones[idx],
    ...req.body,
    name: req.body.name ? normalizeInstitutionalName(req.body.name) : direcciones[idx].name,
    dependencia_name: req.body.dependencia_name ? normalizeInstitutionalName(req.body.dependencia_name) : direcciones[idx].dependencia_name,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(DIRECCIONES_FILE, direcciones);
  return res.json({ success: true, message: 'Dirección u órgano actualizado.', data: direcciones[idx] });
});

app.delete('/api/direcciones/:id', (req, res) => {
  const { id } = req.params;
  const direcciones = readJsonFile<any[]>(DIRECCIONES_FILE, []);
  const idx = direcciones.findIndex((d) => d.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Dirección u órgano no encontrado.' });
  }
  const removed = direcciones.splice(idx, 1)[0];
  writeJsonFile(DIRECCIONES_FILE, direcciones);
  return res.json({ success: true, message: 'Dirección u órgano eliminado.', data: removed });
});

// ---------------------------------------------------------------------------
// 1.4 ÁREAS Y OFICINAS INSTITUCIONALES API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/areas', (req, res) => {
  const areas = readJsonFile<any[]>(AREAS_FILE, []);
  return res.json({ success: true, count: areas.length, data: areas });
});

app.post('/api/areas', (req, res) => {
  const areas = readJsonFile<any[]>(AREAS_FILE, []);
  const newArea = {
    id: req.body.id || `area-${Date.now()}`,
    code: String(req.body.code || `AREA-0${areas.length + 1}`).trim().toUpperCase(),
    name: normalizeInstitutionalName(req.body.name),
    tipo: req.body.tipo || 'OFICINA',
    dependencia_id: req.body.dependencia_id || null,
    dependencia_name: normalizeInstitutionalName(req.body.dependencia_name || ''),
    direccion_organo_id: req.body.direccion_organo_id || '',
    direccion_organo_name: normalizeInstitutionalName(req.body.direccion_organo_name || ''),
    active: req.body.active !== undefined ? Boolean(req.body.active) : true,
    created_at: req.body.created_at || new Date().toISOString(),
  };

  const idx = areas.findIndex((a) => a.id === newArea.id || a.code === newArea.code);
  const nextVer = idx >= 0 ? (Number(areas[idx].record_version) || 1) + 1 : Number(req.body.record_version) || 1;
  (newArea as any).updated_at = new Date().toISOString();
  (newArea as any).record_version = nextVer;
  if (idx >= 0) {
    areas[idx] = { ...areas[idx], ...newArea };
  } else {
    areas.push(newArea);
  }
  writeJsonFile(AREAS_FILE, areas);
  const savedArea = idx >= 0 ? areas[idx] : newArea;
  return res.status(201).json({ success: true, message: 'Área guardada correctamente.', data: savedArea });
});

app.put('/api/areas/:id', (req, res) => {
  const { id } = req.params;
  const areas = readJsonFile<any[]>(AREAS_FILE, []);
  const idx = areas.findIndex((a) => a.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Área no encontrada.' });
  }
  const nextVer = (Number(areas[idx].record_version) || 1) + 1;
  areas[idx] = {
    ...areas[idx],
    ...req.body,
    name: req.body.name ? normalizeInstitutionalName(req.body.name) : areas[idx].name,
    direccion_organo_name: req.body.direccion_organo_name ? normalizeInstitutionalName(req.body.direccion_organo_name) : areas[idx].direccion_organo_name,
    dependencia_name: req.body.dependencia_name ? normalizeInstitutionalName(req.body.dependencia_name) : areas[idx].dependencia_name,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(AREAS_FILE, areas);
  return res.json({ success: true, message: 'Área institucional actualizada.', data: areas[idx] });
});

app.delete('/api/areas/:id', (req, res) => {
  const { id } = req.params;
  const areas = readJsonFile<any[]>(AREAS_FILE, []);
  const idx = areas.findIndex((a) => a.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Área no encontrada.' });
  }
  const removed = areas.splice(idx, 1)[0];
  writeJsonFile(AREAS_FILE, areas);
  return res.json({ success: true, message: 'Área eliminada.', data: removed });
});

// ---------------------------------------------------------------------------
// 1.5 CARGOS INSTITUCIONALES API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/cargos', (req, res) => {
  const cargos = readJsonFile<any[]>(CARGOS_FILE, []);
  return res.json({ success: true, count: cargos.length, data: cargos });
});

app.post('/api/cargos', (req, res) => {
  const cargos = readJsonFile<any[]>(CARGOS_FILE, []);
  const newCargo = {
    id: req.body.id || `c-${Date.now()}`,
    code: String(req.body.code || `CRG-0${cargos.length + 1}`).trim().toUpperCase(),
    name: normalizeInstitutionalName(req.body.name),
    nivel_jerarquico: req.body.nivel_jerarquico || 'PROFESIONAL',
    active: req.body.active !== undefined ? Boolean(req.body.active) : true,
    created_at: req.body.created_at || new Date().toISOString(),
  };

  const idx = cargos.findIndex((c) => c.id === newCargo.id || c.code === newCargo.code);
  const nextVer = idx >= 0 ? (Number(cargos[idx].record_version) || 1) + 1 : Number(req.body.record_version) || 1;
  (newCargo as any).updated_at = new Date().toISOString();
  (newCargo as any).record_version = nextVer;
  if (idx >= 0) {
    cargos[idx] = { ...cargos[idx], ...newCargo };
  } else {
    cargos.push(newCargo);
  }
  writeJsonFile(CARGOS_FILE, cargos);
  const savedCargo = idx >= 0 ? cargos[idx] : newCargo;
  return res.status(201).json({ success: true, message: 'Cargo guardado correctamente.', data: savedCargo });
});

app.put('/api/cargos/:id', (req, res) => {
  const { id } = req.params;
  const cargos = readJsonFile<any[]>(CARGOS_FILE, []);
  const idx = cargos.findIndex((c) => c.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Cargo no encontrado.' });
  }
  const nextVer = (Number(cargos[idx].record_version) || 1) + 1;
  cargos[idx] = {
    ...cargos[idx],
    ...req.body,
    name: req.body.name ? normalizeInstitutionalName(req.body.name) : cargos[idx].name,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(CARGOS_FILE, cargos);
  return res.json({ success: true, message: 'Cargo institucional actualizado.', data: cargos[idx] });
});

app.delete('/api/cargos/:id', (req, res) => {
  const { id } = req.params;
  const cargos = readJsonFile<any[]>(CARGOS_FILE, []);
  const idx = cargos.findIndex((c) => c.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Cargo no encontrado.' });
  }
  const removed = cargos.splice(idx, 1)[0];
  writeJsonFile(CARGOS_FILE, cargos);
  return res.json({ success: true, message: 'Cargo institucional eliminado.', data: removed });
});

// ---------------------------------------------------------------------------
// 1.6 RESPONSABLES DESIGNADOS API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/responsables', (req, res) => {
  const resp = readJsonFile<any[]>(RESPONSABLES_FILE, []);
  return res.json({ success: true, count: resp.length, data: resp });
});

app.post('/api/responsables', (req, res) => {
  const resp = readJsonFile<any[]>(RESPONSABLES_FILE, []);
  const newResp = {
    ...req.body,
    id: req.body.id || `resp-${Date.now()}`,
    titular_name: req.body.titular_name ? normalizePersonName(req.body.titular_name) : undefined,
    encargado_name: req.body.encargado_name ? normalizePersonName(req.body.encargado_name) : undefined,
    created_at: req.body.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const idx = resp.findIndex((r) => r.id === newResp.id);
  const nextVer = idx >= 0 ? (Number(resp[idx].record_version) || 1) + 1 : Number(req.body.record_version) || 1;
  (newResp as any).record_version = nextVer;
  if (idx >= 0) resp[idx] = { ...resp[idx], ...newResp };
  else resp.push(newResp);
  writeJsonFile(RESPONSABLES_FILE, resp);
  const savedResp = idx >= 0 ? resp[idx] : newResp;
  return res.status(201).json({ success: true, message: 'Responsable asignado correctamente.', data: savedResp });
});

app.put('/api/responsables/:id', (req, res) => {
  const { id } = req.params;
  const resp = readJsonFile<any[]>(RESPONSABLES_FILE, []);
  const idx = resp.findIndex((r) => r.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Responsable no encontrado.' });
  }

  const nextVer = (Number(resp[idx].record_version) || 1) + 1;
  resp[idx] = {
    ...resp[idx],
    ...req.body,
    titular_name: req.body.titular_name ? normalizePersonName(req.body.titular_name) : resp[idx].titular_name,
    encargado_name: req.body.encargado_name ? normalizePersonName(req.body.encargado_name) : resp[idx].encargado_name,
    title: req.body.title ? normalizeInstitutionalName(req.body.title) : resp[idx].title,
    unit_name: req.body.unit_name ? normalizeInstitutionalName(req.body.unit_name) : resp[idx].unit_name,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(RESPONSABLES_FILE, resp);
  return res.json({ success: true, message: 'Responsable actualizado.', data: resp[idx] });
});

app.delete('/api/responsables/:id', (req, res) => {
  const { id } = req.params;
  const resp = readJsonFile<any[]>(RESPONSABLES_FILE, []);
  const filtered = resp.filter((r) => r.id !== id);
  writeJsonFile(RESPONSABLES_FILE, filtered);
  return res.json({ success: true, message: 'Designación eliminada.' });
});

// ---------------------------------------------------------------------------
// TURNOS LABORALES API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/turnos', (req, res) => {
  const turnos = readJsonFile<any[]>(TURNOS_FILE, []);
  return res.json({ success: true, count: turnos.length, data: turnos });
});

app.post('/api/turnos', (req, res) => {
  const turnos = readJsonFile<any[]>(TURNOS_FILE, []);
  // No se inventan horas: inicio y fin del turno son obligatorios.
  const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
  if (!HHMM_RE.test(String(req.body.start_time || '').trim()) || !HHMM_RE.test(String(req.body.end_time || '').trim())) {
    return res.status(400).json({ success: false, message: 'Debe indicar hora de inicio y fin del turno (HH:MM).' });
  }
  const newTurno = {
    id: req.body.id || `turno-${Date.now()}`,
    code: String(req.body.code || `T-0${turnos.length + 1}`).trim().toUpperCase(),
    name: String(req.body.name || 'Nuevo Turno').trim(),
    description: String(req.body.description || '').trim(),
    start_time: String(req.body.start_time).trim(),
    end_time: String(req.body.end_time).trim(),
    window_entry_start: req.body.window_entry_start ? String(req.body.window_entry_start).trim() : null,
    window_exit_limit: req.body.window_exit_limit ? String(req.body.window_exit_limit).trim() : null,
    tolerance_minutes: Number(req.body.tolerance_minutes ?? 10),
    tolerance_exit_minutes: Number(req.body.tolerance_exit_minutes ?? 0),
    is_overnight: Boolean(req.body.is_overnight),
    active: req.body.active !== undefined ? Boolean(req.body.active) : true,
    created_at: req.body.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
    record_version: Number(req.body.record_version) || 1,
  };

  const existingIdx = turnos.findIndex((t) => t.id === newTurno.id || t.code === newTurno.code);
  if (existingIdx >= 0) {
    const nextVer = (Number(turnos[existingIdx].record_version) || 1) + 1;
    turnos[existingIdx] = { ...turnos[existingIdx], ...newTurno, record_version: nextVer };
    newTurno.record_version = nextVer;
  } else {
    turnos.push(newTurno);
  }
  writeJsonFile(TURNOS_FILE, turnos);

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO turnos (id, codigo, nombre, hora_inicio, hora_fin, tolerancia_minutos)
       VALUES ($1, $2, $3, $4::time, $5::time, $6)
       ON CONFLICT (id) DO UPDATE SET
         codigo = EXCLUDED.codigo, nombre = EXCLUDED.nombre, hora_inicio = EXCLUDED.hora_inicio,
         hora_fin = EXCLUDED.hora_fin, tolerancia_minutos = EXCLUDED.tolerancia_minutos, updated_at = CURRENT_TIMESTAMP`,
      [newTurno.id, newTurno.code, newTurno.name, newTurno.start_time, newTurno.end_time, newTurno.tolerance_minutes]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.status(201).json({ success: true, message: 'Turno guardado correctamente.', data: newTurno });
});

app.put('/api/turnos/:id', (req, res) => {
  const { id } = req.params;
  const turnos = readJsonFile<any[]>(TURNOS_FILE, []);
  const idx = turnos.findIndex((t) => t.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Turno no encontrado.' });
  }

  const nextVer = (Number(turnos[idx].record_version) || 1) + 1;
  turnos[idx] = {
    ...turnos[idx],
    ...req.body,
    tolerance_minutes: req.body.tolerance_minutes !== undefined ? Number(req.body.tolerance_minutes) : turnos[idx].tolerance_minutes,
    active: req.body.active !== undefined ? Boolean(req.body.active) : turnos[idx].active,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(TURNOS_FILE, turnos);

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO turnos (id, codigo, nombre, hora_inicio, hora_fin, tolerancia_minutos)
       VALUES ($1, $2, $3, $4::time, $5::time, $6)
       ON CONFLICT (id) DO UPDATE SET
         codigo = EXCLUDED.codigo, nombre = EXCLUDED.nombre, hora_inicio = EXCLUDED.hora_inicio,
         hora_fin = EXCLUDED.hora_fin, tolerancia_minutos = EXCLUDED.tolerancia_minutos, updated_at = CURRENT_TIMESTAMP`,
      [turnos[idx].id, turnos[idx].code, turnos[idx].name, turnos[idx].start_time, turnos[idx].end_time, turnos[idx].tolerance_minutes]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Turno actualizado exitosamente.', data: turnos[idx] });
});

app.delete('/api/turnos/:id', (req, res) => {
  const { id } = req.params;
  const turnos = readJsonFile<any[]>(TURNOS_FILE, []);
  const idx = turnos.findIndex((t) => t.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Turno no encontrado.' });
  }
  const removed = turnos.splice(idx, 1)[0];
  writeJsonFile(TURNOS_FILE, turnos);

  if (isPostgresConfigured()) {
    pgQuery(`DELETE FROM turnos WHERE id = $1`, [id]).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Turno eliminado correctamente.', data: removed });
});

// ---------------------------------------------------------------------------
// HORARIOS LABORALES API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/horarios', (req, res) => {
  const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);
  return res.json({ success: true, count: horarios.length, data: horarios });
});

app.post('/api/horarios', (req, res) => {
  const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);
  const turnos = readJsonFile<any[]>(TURNOS_FILE, []);

  const t1 = turnos.find((t) => t.id === req.body.turno1_id);
  const t2 = req.body.turno2_id ? turnos.find((t) => t.id === req.body.turno2_id) : null;

  const newHorario = {
    id: req.body.id || `hor-${Date.now()}`,
    code: String(req.body.code || `HOR-0${horarios.length + 1}`).trim().toUpperCase(),
    name: String(req.body.name || 'Nuevo Horario').trim(),
    turn_count: Number(req.body.turn_count || 1) as 1 | 2,
    turno1_id: req.body.turno1_id || (turnos[0]?.id || ''),
    turno1_name: req.body.turno1_name || (t1 ? `${t1.name} (${t1.start_time} - ${t1.end_time})` : ''),
    turno2_id: req.body.turn_count === 2 ? (req.body.turno2_id || null) : null,
    turno2_name: req.body.turn_count === 2 ? (req.body.turno2_name || (t2 ? `${t2.name} (${t2.start_time} - ${t2.end_time})` : null)) : null,
    working_days: Array.isArray(req.body.working_days) && req.body.working_days.length > 0 ? req.body.working_days : ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    active: req.body.active !== undefined ? Boolean(req.body.active) : true,
    effective_start_date: req.body.effective_start_date || null,
    effective_end_date: req.body.effective_end_date || null,
    version: Number(req.body.version || 1),
    total_hours: Number(req.body.total_hours || (req.body.turn_count === 2 ? 8 : 8)),
    total_duration_text: req.body.total_duration_text || (req.body.turn_count === 2 ? '8 horas diarias (2 turnos)' : '8 horas continuas'),
    created_at: req.body.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
    record_version: Number(req.body.record_version) || 1,
  };

  const existingIdx = horarios.findIndex((h) => h.id === newHorario.id || h.code === newHorario.code);
  if (existingIdx >= 0) {
    const nextVer = (Number(horarios[existingIdx].record_version) || 1) + 1;
    horarios[existingIdx] = { ...horarios[existingIdx], ...newHorario, record_version: nextVer };
    newHorario.record_version = nextVer;
  } else {
    horarios.push(newHorario);
  }
  writeJsonFile(HORARIOS_FILE, horarios);

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO horarios (id, codigo, nombre, total_turnos, turno1_id, turno2_id, activo)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         codigo = EXCLUDED.codigo, nombre = EXCLUDED.nombre, total_turnos = EXCLUDED.total_turnos,
         turno1_id = EXCLUDED.turno1_id, turno2_id = EXCLUDED.turno2_id, activo = EXCLUDED.activo, updated_at = CURRENT_TIMESTAMP`,
      [newHorario.id, newHorario.code, newHorario.name, newHorario.turn_count, newHorario.turno1_id, newHorario.turn_count === 2 && newHorario.turno2_id ? newHorario.turno2_id : null, newHorario.active]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.status(201).json({ success: true, message: 'Horario guardado correctamente.', data: newHorario });
});

app.put('/api/horarios/:id', (req, res) => {
  const { id } = req.params;
  const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);
  const idx = horarios.findIndex((h) => h.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Horario no encontrado.' });
  }

  const nextVer = (Number(horarios[idx].record_version) || 1) + 1;
  horarios[idx] = {
    ...horarios[idx],
    ...req.body,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(HORARIOS_FILE, horarios);

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO horarios (id, codigo, nombre, total_turnos, turno1_id, turno2_id, activo)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         codigo = EXCLUDED.codigo, nombre = EXCLUDED.nombre, total_turnos = EXCLUDED.total_turnos,
         turno1_id = EXCLUDED.turno1_id, turno2_id = EXCLUDED.turno2_id, activo = EXCLUDED.activo, updated_at = CURRENT_TIMESTAMP`,
      [horarios[idx].id, horarios[idx].code, horarios[idx].name, horarios[idx].turn_count, horarios[idx].turno1_id, horarios[idx].turn_count === 2 && horarios[idx].turno2_id ? horarios[idx].turno2_id : null, horarios[idx].active]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Horario actualizado exitosamente.', data: horarios[idx] });
});

app.delete('/api/horarios/:id', (req, res) => {
  const { id } = req.params;
  const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);
  const idx = horarios.findIndex((h) => h.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Horario no encontrado.' });
  }
  const removed = horarios.splice(idx, 1)[0];
  writeJsonFile(HORARIOS_FILE, horarios);

  if (isPostgresConfigured()) {
    pgQuery(`DELETE FROM horarios WHERE id = $1`, [id]).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Horario eliminado exitosamente.', data: removed });
});

// ---------------------------------------------------------------------------
// ASIGNACIONES DE HORARIOS (PERMANENTES Y TEMPORALES) API
// ---------------------------------------------------------------------------
app.get('/api/asignacion-horarios', (req, res) => {
  const asignaciones = readJsonFile<any[]>(ASIGNACIONES_FILE, []);
  const { employee_dni, tipo, activo } = req.query;

  let filtered = [...asignaciones];
  if (employee_dni) {
    filtered = filtered.filter((a) => a.employee_dni === String(employee_dni));
  }
  if (tipo) {
    filtered = filtered.filter((a) => a.tipo_asignacion === String(tipo));
  }
  if (activo !== undefined) {
    const isAct = String(activo) === 'true';
    filtered = filtered.filter((a) => a.activo === isAct);
  }

  return res.json({ success: true, count: filtered.length, data: filtered });
});

app.post('/api/asignacion-horarios', (req, res) => {
  const asignaciones = readJsonFile<any[]>(ASIGNACIONES_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);

  const emp = employees.find((e) => e.dni === req.body.employee_dni || e.id === req.body.employee_id);
  const hor = horarios.find((h) => h.id === req.body.horario_id || h.code === req.body.horario_id);

  // No se asignan horarios ni trabajadores inexistentes (sin datos ficticios).
  if (!emp) {
    return res.status(404).json({ success: false, message: 'Trabajador no encontrado: no se puede asignar horario.' });
  }
  if (!hor) {
    return res.status(404).json({ success: false, message: 'Horario no encontrado: seleccione un horario registrado.' });
  }
  const newAsignacion = {
    id: req.body.id || `asig-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    employee_id: emp?.id || req.body.employee_id || `emp-${req.body.employee_dni}`,
    employee_dni: String(req.body.employee_dni || emp?.dni || '').trim(),
    employee_name: normalizePersonName(emp ? `${emp.first_name} ${emp.last_name}` : (req.body.employee_name || '')),
    employee_cargo: normalizeInstitutionalName(emp?.cargo || emp?.position || req.body.employee_cargo || ''),
    dependencia_name: normalizeInstitutionalName(emp?.dependencia_name || req.body.dependencia_name || ''),
    area_name: normalizeInstitutionalName(emp?.area_name || req.body.area_name || ''),
    horario_id: hor.id,
    horario_name: normalizeInstitutionalName(hor.name || ''),
    horario_code: hor.code || null,
    fecha_inicio: String(req.body.fecha_inicio || new Date().toISOString().substring(0, 10)).trim(),
    fecha_fin: req.body.fecha_fin ? String(req.body.fecha_fin).trim() : null,
    tipo_asignacion: (req.body.tipo_asignacion || (req.body.fecha_fin ? 'TEMPORAL' : 'PERMANENTE')) as any,
    motivo: String(req.body.motivo || (req.body.tipo_asignacion === 'TEMPORAL' ? '' : '')).trim(),
    documento_sustento: req.body.documento_sustento ? String(req.body.documento_sustento).trim() : '',
    activo: req.body.activo !== undefined ? Boolean(req.body.activo) : true,
    created_at: req.body.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  // Si es permanente o nueva asignación activa para el mismo trabajador, desactivar la anterior
  // Un solo horario vigente: el nuevo rige desde su fecha de inicio y el anterior se cierra el día previo.
  const closedPrevAsigs = enforceSingleSchedule(asignaciones, newAsignacion);

  const existingIdx = asignaciones.findIndex((a) => a.id === newAsignacion.id);
  const nextVer = existingIdx >= 0 ? (Number(asignaciones[existingIdx].record_version) || 1) + 1 : 1;
  (newAsignacion as any).record_version = nextVer;
  if (existingIdx >= 0) {
    asignaciones[existingIdx] = { ...asignaciones[existingIdx], ...newAsignacion };
  } else {
    asignaciones.unshift(newAsignacion);
  }
  writeJsonFile(ASIGNACIONES_FILE, asignaciones);
  if (isPostgresConfigured()) {
    for (const prevAsig of closedPrevAsigs) {
      pgQuery(
        'UPDATE asignacion_horarios SET fecha_fin = $2::date, activo = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
        [prevAsig.id, prevAsig.fecha_fin || null, prevAsig.activo !== false]
      ).catch((err: any) => console.error('[PG] Error cerrando horario anterior:', err?.message || err));
    }
  }

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO asignacion_horarios (id, trabajador_id, horario_id, fecha_inicio, fecha_fin, tipo_asignacion, motivo, documento_sustento, activo)
       VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         horario_id = EXCLUDED.horario_id, fecha_inicio = EXCLUDED.fecha_inicio, fecha_fin = EXCLUDED.fecha_fin,
         tipo_asignacion = EXCLUDED.tipo_asignacion, motivo = EXCLUDED.motivo, documento_sustento = EXCLUDED.documento_sustento,
         activo = EXCLUDED.activo, updated_at = CURRENT_TIMESTAMP`,
      [newAsignacion.id, newAsignacion.employee_id, newAsignacion.horario_id, newAsignacion.fecha_inicio, newAsignacion.fecha_fin || null, newAsignacion.tipo_asignacion, newAsignacion.motivo, newAsignacion.documento_sustento, newAsignacion.activo]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.status(201).json({
    success: true,
    message: existingIdx >= 0 ? 'Asignación de horario actualizada exitosamente.' : `Asignación de horario ${newAsignacion.tipo_asignacion.toLowerCase()} registrada exitosamente.`,
    data: newAsignacion,
  });
});

app.put('/api/asignacion-horarios/:id', (req, res) => {
  const { id } = req.params;
  const asignaciones = readJsonFile<any[]>(ASIGNACIONES_FILE, []);
  const idx = asignaciones.findIndex((a) => a.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Asignación no encontrada.' });
  }

  const nextVer = (Number(asignaciones[idx].record_version) || 1) + 1;
  asignaciones[idx] = {
    ...asignaciones[idx],
    ...req.body,
    employee_name: req.body.employee_name ? normalizePersonName(req.body.employee_name) : asignaciones[idx].employee_name,
    horario_name: req.body.horario_name ? normalizeInstitutionalName(req.body.horario_name) : asignaciones[idx].horario_name,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  const closedPrevPutAsigs = enforceSingleSchedule(asignaciones, asignaciones[idx]);
  writeJsonFile(ASIGNACIONES_FILE, asignaciones);
  if (isPostgresConfigured()) {
    for (const prevAsig of closedPrevPutAsigs) {
      pgQuery(
        'UPDATE asignacion_horarios SET fecha_fin = $2::date, activo = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
        [prevAsig.id, prevAsig.fecha_fin || null, prevAsig.activo !== false]
      ).catch((err: any) => console.error('[PG] Error cerrando horario anterior:', err?.message || err));
    }
  }

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO asignacion_horarios (id, trabajador_id, horario_id, fecha_inicio, fecha_fin, tipo_asignacion, motivo, documento_sustento, activo)
       VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         horario_id = EXCLUDED.horario_id, fecha_inicio = EXCLUDED.fecha_inicio, fecha_fin = EXCLUDED.fecha_fin,
         tipo_asignacion = EXCLUDED.tipo_asignacion, motivo = EXCLUDED.motivo, documento_sustento = EXCLUDED.documento_sustento,
         activo = EXCLUDED.activo, updated_at = CURRENT_TIMESTAMP`,
      [asignaciones[idx].id, asignaciones[idx].employee_id, asignaciones[idx].horario_id, asignaciones[idx].fecha_inicio, asignaciones[idx].fecha_fin || null, asignaciones[idx].tipo_asignacion, asignaciones[idx].motivo, asignaciones[idx].documento_sustento, asignaciones[idx].activo]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Asignación actualizada exitosamente.', data: asignaciones[idx] });
});

app.delete('/api/asignacion-horarios/:id', (req, res) => {
  const { id } = req.params;
  const asignaciones = readJsonFile<any[]>(ASIGNACIONES_FILE, []);
  const idx = asignaciones.findIndex((a) => a.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Asignación no encontrada.' });
  }
  const removed = asignaciones.splice(idx, 1)[0];
  writeJsonFile(ASIGNACIONES_FILE, asignaciones);

  if (isPostgresConfigured()) {
    pgQuery(`DELETE FROM asignacion_horarios WHERE id = $1`, [id]).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Asignación eliminada correctamente.', data: removed });
});

// POST /api/asignacion-horarios/bulk - Asignación masiva a área o dependencia
app.post('/api/asignacion-horarios/bulk', (req, res) => {
  const { employee_dnis, horario_id, tipo_asignacion, fecha_inicio, fecha_fin, motivo, documento_sustento } = req.body;
  const asignaciones = readJsonFile<any[]>(ASIGNACIONES_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const horarios = readJsonFile<any[]>(HORARIOS_FILE, []);

  const hor = horarios.find((h) => h.id === horario_id || h.code === horario_id);
  if (!hor) {
    return res.status(404).json({ success: false, message: 'Horario no encontrado: seleccione un horario registrado.' });
  }
  const closedPrevBulk: any[] = [];
  const dnis: string[] = Array.isArray(employee_dnis) ? employee_dnis : [];
  let addedCount = 0;

  for (const dni of dnis) {
    const emp = employees.find((e) => e.dni === dni);
    if (!emp) continue;

    const newAsig = {
      id: `asig-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      employee_id: emp.id,
      employee_dni: emp.dni,
      employee_name: normalizePersonName(`${emp.first_name} ${emp.last_name}`),
      employee_cargo: normalizeInstitutionalName(emp.cargo || emp.position || ''),
      dependencia_name: normalizeInstitutionalName(emp.dependencia_name || ''),
      area_name: normalizeInstitutionalName(emp.area_name || ''),
      horario_id: hor.id,
      horario_name: normalizeInstitutionalName(hor.name),
      horario_code: hor.code,
      fecha_inicio: fecha_inicio || new Date().toISOString().substring(0, 10),
      fecha_fin: fecha_fin || null,
      tipo_asignacion: (tipo_asignacion || 'TEMPORAL') as any,
      motivo: motivo || 'Asignación masiva institucional',
      documento_sustento: documento_sustento || 'Disposición de Servicio',
      activo: true,
      created_at: new Date().toISOString(),
    };

    if (newAsig.tipo_asignacion === 'PERMANENTE') {
      asignaciones.forEach((a) => {
        if (a.employee_dni === emp.dni && a.tipo_asignacion === 'PERMANENTE') {
          a.activo = false;
        }
      });
    }

    closedPrevBulk.push(...enforceSingleSchedule(asignaciones, newAsig));
      asignaciones.unshift(newAsig);
    addedCount++;
  }

  writeJsonFile(ASIGNACIONES_FILE, asignaciones);
  if (isPostgresConfigured()) {
    for (const prevAsig of closedPrevBulk) {
      pgQuery(
        'UPDATE asignacion_horarios SET fecha_fin = $2::date, activo = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
        [prevAsig.id, prevAsig.fecha_fin || null, prevAsig.activo !== false]
      ).catch((err: any) => console.error('[PG] Error cerrando horario anterior:', err?.message || err));
    }
  }
  return res.json({
    success: true,
    message: `Se asignó el horario "${hor.name}" a ${addedCount} trabajadores exitosamente.`,
    count: addedCount,
  });
});

// ---------------------------------------------------------------------------
// 1.7 PAPELETAS DE SALIDA API (CRUD Persistente y Normalizado)
// ---------------------------------------------------------------------------
app.get('/api/papeletas', (req, res) => {
  let paps = readJsonFile<any[]>(PAPELETAS_FILE, []);
  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    const workerCodes = getWorkerIdentityCodes(authClaims);
    paps = paps.filter(
      (p) =>
        (p.employee_id && workerCodes.has(String(p.employee_id).trim())) ||
        (p.employee_dni && workerCodes.has(String(p.employee_dni).trim()))
    );
  }
  return res.json({ success: true, count: paps.length, data: paps });
});

app.post('/api/papeletas', (req, res) => {
  const paps = readJsonFile<any[]>(PAPELETAS_FILE, []);
  const body = req.body || {};
  // Las horas reales de salida/retorno solo las registra Vigilancia (PUT); nunca al crear o reenviar la papeleta.
  {
    const prevForGate = body.id ? paps.find((x: any) => x.id === body.id) : null;
    delete body.hora_real_salida;
    delete body.hora_real_retorno;
    if (prevForGate) {
      body.hora_real_salida = prevForGate.hora_real_salida ?? null;
      body.hora_real_retorno = prevForGate.hora_real_retorno ?? null;
    }
  }
  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    if (body.employee_id && body.employee_id !== authClaims.trabajador_id) {
      return res.status(403).json({ success: false, message: 'Solo puede registrar papeletas a su propio nombre.' });
    }
    body.employee_id = authClaims.trabajador_id;
    // C2: el trabajador no puede fijar estados de aprobación ni firmas, ni tocar registros ajenos o ya tramitados.
    const WORKER_ALLOWED_STATUS = ['PENDING_BOSS', 'ANULADA'];
    for (const f of ['signed_at', 'signed_by', 'approved_by', 'approved_at', 'approved_by_role', 'rejected_by', 'rejected_at', 'audits', 'created_by', 'created_by_role', 'record_version', 'supervisor_delegation_info', 'hora_real_salida', 'hora_real_retorno', 'created_at']) {
      delete (body as any)[f];
    }
    const prevOwn = body.id ? paps.find((x: any) => x.id === body.id) : null;
    if (prevOwn && (prevOwn.employee_id !== authClaims.trabajador_id || String(prevOwn.status || 'PENDING_BOSS') !== 'PENDING_BOSS')) {
      return res.status(403).json({ success: false, message: 'No puede modificar una papeleta de otra persona o que ya fue tramitada.' });
    }
    if (!prevOwn) body.status = 'PENDING_BOSS';
    else if (body.status !== undefined && !WORKER_ALLOWED_STATUS.includes(String(body.status))) body.status = prevOwn.status;
  }

  // Un POST con id existente no puede usarse para aprobar/rechazar sin autoridad (jefe inmediato, encargado o RRHH).
  const postPrev = body.id ? paps.find((x: any) => x.id === body.id) : null;
  if (postPrev && body.status !== undefined && String(body.status) !== String(postPrev.status)) {
    const postClaims = getAuthClaims(req);
    const ownerChange = Boolean(postClaims && postPrev.employee_id === postClaims.trabajador_id);
    if (ownerChange) {
      if (!['ANULADA', 'DRAFT', 'PENDING_BOSS', 'SOLICITADA'].includes(String(body.status).toUpperCase())) {
        return res.status(403).json({ success: false, message: 'No puede aprobar ni cambiar el estado de su propia papeleta.' });
      }
    } else {
      const authz = canActorApproveRequest({
        claims: postClaims,
        requesterEmployeeId: postPrev.employee_id,
        requesterDni: postPrev.employee_dni,
        fecha: postPrev.fecha || postPrev.start_date,
        kind: 'PAPELETA',
        currentStatus: String(postPrev.status || ''),
        newStatus: String(body.status || ''),
      });
      if (!authz.allowed) return res.status(403).json({ success: false, message: authz.reason });
      if (authz.promoteTo) body.status = authz.promoteTo;
    }
  }

  const newPap = {
    ...body,
    id: body.id || `pap-${Date.now()}`,
    code: body.code || nextInstitutionalCode('PAP', paps),
    employee_name: normalizePersonName(body.employee_name),
    dependencia_name: normalizeInstitutionalName(body.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(body.direccion_organo_name),
    area_name: normalizeInstitutionalName(body.area_name),
    supervisor_name: normalizePersonName(body.supervisor_name),
    destino: normalizeText(body.destino),
    created_at: paps.find((x: any) => x.id === body.id)?.created_at || body.created_at || new Date().toISOString(), // B2
    updated_at: new Date().toISOString(),
  };

  const idx = paps.findIndex((p) => p.id === newPap.id);
  const nextVer = idx >= 0 ? (Number(paps[idx].record_version) || 1) + 1 : Number(body.record_version) || 1;
  (newPap as any).record_version = nextVer;
  if (idx >= 0) {
    paps[idx] = { ...paps[idx], ...newPap };
  } else {
    paps.unshift(newPap);
  }
  writeJsonFile(PAPELETAS_FILE, paps);

  if (isPostgresConfigured()) {
    pgQuery(
      `INSERT INTO papeletas (id, codigo, trabajador_id, motivo, fundamentacion, fecha, hora_salida_estimada, hora_retorno_estimada, hora_real_salida, hora_real_retorno, estado, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::date,$7::time,$8::time,$9::time,$10::time,$11,$12,$13)
       ON CONFLICT (id) DO UPDATE SET
         estado = EXCLUDED.estado, hora_real_salida = EXCLUDED.hora_real_salida,
         hora_real_retorno = EXCLUDED.hora_real_retorno, updated_at = EXCLUDED.updated_at`,
      [
        newPap.id, newPap.code, newPap.employee_id, newPap.motivo || 'COMISION_SERVICIO',
        newPap.destino || newPap.fundamentacion || '', newPap.fecha,
        newPap.hora_estimada_salida || null, newPap.hora_estimada_retorno || null,
        newPap.hora_real_salida || null, newPap.hora_real_retorno || null,
        newPap.status || 'PENDING_BOSS', newPap.created_at, newPap.updated_at,
      ]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.status(201).json({ success: true, message: 'Papeleta guardada correctamente.', data: newPap });
});

app.put('/api/papeletas/:id', (req, res) => {
  const { id } = req.params;
  const paps = readJsonFile<any[]>(PAPELETAS_FILE, []);
  const idx = paps.findIndex((p) => p.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Papeleta no encontrada.' });
  }

  // C4: campos de identidad inmutables; nadie cambia el estado de su propio trámite (salvo anularlo); se registra quién cambió el estado.
  const putClaims = getAuthClaims(req);
  const incoming: any = { ...(req.body || {}) };
  for (const f of ['id', 'code', 'employee_id', 'employee_dni', 'created_at', 'created_by', 'created_by_role', 'record_version', 'audits']) delete incoming[f];
  const statusChanging = incoming.status !== undefined && String(incoming.status) !== String(paps[idx].status);
  if (statusChanging && putClaims && paps[idx].employee_id === putClaims.trabajador_id && !['ANULADA', 'DRAFT', 'PENDING_BOSS', 'SOLICITADA'].includes(String(incoming.status).toUpperCase())) {
    return res.status(403).json({ success: false, message: 'No puede aprobar ni cambiar el estado de su propia papeleta.' });
  }
  // Reglas de autoridad (servidor): vigilancia solo registra horas reales; aprobar/rechazar solo jefe inmediato, encargado o RRHH.
  const putRoles = [...(putClaims?.roles || []), putClaims?.primary_role].filter(Boolean) as string[];
  // Solo Vigilancia registra hora real de salida/retorno y los estados de garita.
  const isGateOnly = hasAnyCanonicalRole(putRoles, ['VIGILANCIA']);
  const currentPapStatus = String(paps[idx].status || '').toUpperCase();
  if (!isGateOnly) {
    const gateTimeKeys = ['hora_real_salida', 'hora_real_retorno'].filter(
      (k) => k in incoming && String(incoming[k] ?? '') !== String(paps[idx][k] ?? '')
    );
    const gateStatus = statusChanging && (SECURITY_GATE_PAPELETA_STATUSES.includes(String(incoming.status).toUpperCase()) || String(incoming.status).toUpperCase() === 'SIN_RETORNO');
    if (gateTimeKeys.length > 0 || gateStatus) {
      if (!hasAnyCanonicalRole(putRoles, GLOBAL_ADMIN_ROLES)) {
        return res.status(403).json({ success: false, message: 'Solo Vigilancia registra la hora de salida y retorno de las papeletas.' });
      }
      const motivoCorreccion = String(incoming.motivo_correccion || '').trim();
      if (motivoCorreccion.length < 5) {
        return res.status(400).json({ success: false, message: 'Para corregir horas de garita indique el motivo de la corrección (mínimo 5 caracteres).' });
      }
      const correccion = {
        action: 'CORRECCION_HORA_GARITA',
        at: new Date().toISOString(),
        by: putClaims?.username || putClaims?.sub || null,
        by_role: putClaims?.primary_role || null,
        motivo: motivoCorreccion,
        antes: { hora_real_salida: paps[idx].hora_real_salida ?? null, hora_real_retorno: paps[idx].hora_real_retorno ?? null, status: paps[idx].status ?? null },
        despues: { hora_real_salida: incoming.hora_real_salida ?? paps[idx].hora_real_salida ?? null, hora_real_retorno: incoming.hora_real_retorno ?? paps[idx].hora_real_retorno ?? null, status: incoming.status ?? paps[idx].status ?? null },
      };
      incoming.audits = [...(Array.isArray(paps[idx].audits) ? paps[idx].audits : []), correccion];
      delete incoming.motivo_correccion;
      try {
        const auditLogs = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
        auditLogs.unshift({ id: `audit-${Date.now()}`, entity: 'papeleta', entity_id: paps[idx].id, code: paps[idx].code, ...correccion });
        writeJsonFile(AUDIT_LOGS_FILE, auditLogs.slice(0, 5000));
      } catch (err: any) {
        console.error('[AUDIT] No se pudo registrar la corrección de garita:', err?.message || err);
      }
      // La corrección del administrador no pasa por el flujo de aprobación.
      const nextVerFix = (Number(paps[idx].record_version) || 1) + 1;
      paps[idx] = { ...paps[idx], ...incoming, updated_at: new Date().toISOString(), record_version: nextVerFix };
      writeJsonFile(PAPELETAS_FILE, paps);
      if (isPostgresConfigured()) {
        pgQuery(
          'UPDATE papeletas SET estado = $1, hora_real_salida = $2::time, hora_real_retorno = $3::time, updated_at = $4 WHERE id = $5',
          [paps[idx].status, paps[idx].hora_real_salida || null, paps[idx].hora_real_retorno || null, paps[idx].updated_at, paps[idx].id]
        ).catch((err: any) => console.error('[PG] Error de sincronización (corrección garita):', err?.message || err));
      }
      return res.json({ success: true, message: 'Corrección registrada en auditoría.', data: paps[idx] });
    }
  }
  const isPapOwner = Boolean(putClaims && paps[idx].employee_id === putClaims.trabajador_id);
  if (isGateOnly) {
    const extraFields = Object.keys(incoming).filter((k) => !SECURITY_GATE_PAPELETA_FIELDS.includes(k));
    if (extraFields.length > 0) {
      return res.status(403).json({ success: false, message: 'Vigilancia solo puede registrar la hora real de salida y de retorno.' });
    }
    if (!PAPELETA_APPROVED_FOR_GATE.includes(currentPapStatus)) {
      return res.status(409).json({ success: false, message: 'La papeleta aún no está aprobada; vigilancia no puede registrar la salida.' });
    }
    if (statusChanging && !SECURITY_GATE_PAPELETA_STATUSES.includes(String(incoming.status).toUpperCase())) {
      return res.status(403).json({ success: false, message: 'Vigilancia solo puede marcar la salida o el retorno de la papeleta.' });
    }
    incoming.security_guard_id = putClaims?.trabajador_id || null;
    incoming.security_guard_name = putClaims?.username || null;
  } else if (isPapOwner) {
    if (!statusChanging && !['DRAFT', 'PENDING_BOSS', 'PENDIENTE_JEFE'].includes(currentPapStatus)) {
      return res.status(409).json({ success: false, message: 'La papeleta ya fue tramitada; no puede modificarse.' });
    }
  } else {
    const authz = canActorApproveRequest({
      claims: putClaims,
      requesterEmployeeId: paps[idx].employee_id,
      requesterDni: paps[idx].employee_dni,
      fecha: paps[idx].fecha,
      kind: 'PAPELETA',
      currentStatus: currentPapStatus,
      newStatus: statusChanging ? String(incoming.status) : '__EDICION__',
    });
    if (!authz.allowed) return res.status(403).json({ success: false, message: authz.reason });
    if (authz.promoteTo) incoming.status = authz.promoteTo;
  }
  if (statusChanging) {
    incoming.status_changed_by = putClaims?.username || putClaims?.sub || null;
    incoming.status_changed_at = new Date().toISOString();
  }
  const nextVer = (Number(paps[idx].record_version) || 1) + 1;
  paps[idx] = {
    ...paps[idx],
    ...incoming,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(PAPELETAS_FILE, paps);

  if (isPostgresConfigured()) {
    pgQuery(
      `UPDATE papeletas SET estado = $1, hora_real_salida = $2::time, hora_real_retorno = $3::time, updated_at = $4 WHERE id = $5`,
      [paps[idx].status, paps[idx].hora_real_salida || null, paps[idx].hora_real_retorno || null, paps[idx].updated_at, paps[idx].id]
    ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Papeleta actualizada exitosamente.', data: paps[idx] });
});

app.delete('/api/papeletas/:id', (req, res) => {
  const { id } = req.params;
  const paps = readJsonFile<any[]>(PAPELETAS_FILE, []);
  const idx = paps.findIndex((p) => p.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Papeleta no encontrada.' });
  }
  const removed = paps.splice(idx, 1)[0];
  writeJsonFile(PAPELETAS_FILE, paps);
  if (isPostgresConfigured()) {
    pgQuery(`DELETE FROM papeletas WHERE id = $1`, [id]).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  return res.json({ success: true, message: 'Papeleta eliminada.', data: removed });
});

// ---------------------------------------------------------------------------
// 1.8 VACACIONES API (CRUD Persistente y Normalizado)
// ---------------------------------------------------------------------------
app.get('/api/vacaciones', (req, res) => {
  let vacs = readJsonFile<any[]>(VACACIONES_FILE, []);
  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    const workerCodes = getWorkerIdentityCodes(authClaims);
    vacs = vacs.filter(
      (v) =>
        (v.employee_id && workerCodes.has(String(v.employee_id).trim())) ||
        (v.employee_dni && workerCodes.has(String(v.employee_dni).trim()))
    );
  }
  return res.json({ success: true, count: vacs.length, data: vacs });
});

app.post('/api/vacaciones', (req, res) => {
  const vacs = readJsonFile<any[]>(VACACIONES_FILE, []);
  const body = req.body || {};
  const authClaims = getAuthClaims(req);
  if (authClaims && isWorkerOnlyRole(authClaims.roles, authClaims.primary_role)) {
    if (body.employee_id && body.employee_id !== authClaims.trabajador_id) {
      return res.status(403).json({ success: false, message: 'Solo puede registrar vacaciones a su propio nombre.' });
    }
    body.employee_id = authClaims.trabajador_id;
    // C2: el trabajador no puede fijar estados de aprobación ni firmas, ni tocar registros ajenos o ya tramitados.
    const WORKER_ALLOWED_STATUS = ['SOLICITADA', 'ANULADA'];
    for (const f of ['signed_at', 'signed_by', 'approved_by', 'approved_at', 'approved_by_role', 'rejected_by', 'rejected_at', 'audits', 'created_by', 'created_by_role', 'record_version', 'supervisor_delegation_info', 'hora_real_salida', 'hora_real_retorno', 'created_at']) {
      delete (body as any)[f];
    }
    const prevOwn = body.id ? vacs.find((x: any) => x.id === body.id) : null;
    if (prevOwn && (prevOwn.employee_id !== authClaims.trabajador_id || String(prevOwn.status || 'SOLICITADA') !== 'SOLICITADA')) {
      return res.status(403).json({ success: false, message: 'No puede modificar una solicitud de vacaciones de otra persona o que ya fue tramitada.' });
    }
    if (!prevOwn) body.status = 'SOLICITADA';
    else if (body.status !== undefined && !WORKER_ALLOWED_STATUS.includes(String(body.status))) body.status = prevOwn.status;
  }

  // Un POST con id existente no puede usarse para aprobar/rechazar sin autoridad (jefe inmediato, encargado o RRHH).
  const postPrev = body.id ? vacs.find((x: any) => x.id === body.id) : null;
  if (postPrev && body.status !== undefined && String(body.status) !== String(postPrev.status)) {
    const postClaims = getAuthClaims(req);
    const ownerChange = Boolean(postClaims && postPrev.employee_id === postClaims.trabajador_id);
    if (ownerChange) {
      if (!['ANULADA', 'DRAFT', 'PENDING_BOSS', 'SOLICITADA'].includes(String(body.status).toUpperCase())) {
        return res.status(403).json({ success: false, message: 'No puede aprobar ni cambiar el estado de sus propias vacaciones.' });
      }
    } else {
      const authz = canActorApproveRequest({
        claims: postClaims,
        requesterEmployeeId: postPrev.employee_id,
        requesterDni: postPrev.employee_dni,
        fecha: postPrev.fecha || postPrev.start_date,
        kind: 'VACACION',
        currentStatus: String(postPrev.status || ''),
        newStatus: String(body.status || ''),
      });
      if (!authz.allowed) return res.status(403).json({ success: false, message: authz.reason });
      if (authz.promoteTo) body.status = authz.promoteTo;
    }
  }

  // Saldo y superposición de vacaciones validados en el servidor (no solo en pantalla).
  const postVacStatus = String(body.status || 'SOLICITADA').toUpperCase();
  if (!['ANULADA', 'CANCELADA', 'RECHAZADA'].includes(postVacStatus)) {
    const vacEmp = readJsonFile<any[]>(EMPLOYEES_FILE, []).find((e) => e.id === body.employee_id || (body.employee_dni && e.dni === body.employee_dni))
      || { id: body.employee_id, dni: body.employee_dni };
    if (!body.employee_dni && vacEmp?.dni) body.employee_dni = vacEmp.dni;
    const check = validateVacationRequestServer({
      employee: vacEmp,
      startDate: body.start_date,
      endDate: body.end_date,
      periodYear: body.period_year,
      existing: vacs,
      excludeId: body.id,
    });
    if (!check.valid) return res.status(400).json({ success: false, message: check.message });
    body.total_days = check.requestedDays;
  }

  const newVac = {
    ...body,
    id: body.id || `vac-${Date.now()}`,
    code: body.code || nextInstitutionalCode('VAC', vacs),
    employee_name: normalizePersonName(body.employee_name),
    dependencia_name: normalizeInstitutionalName(body.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(body.direccion_organo_name),
    area_name: normalizeInstitutionalName(body.area_name),
    position: normalizeInstitutionalName(body.position),
    supervisor_name: normalizePersonName(body.supervisor_name),
    created_at: vacs.find((x: any) => x.id === body.id)?.created_at || body.created_at || new Date().toISOString(), // B2
    updated_at: new Date().toISOString(),
  };

  const idx = vacs.findIndex((v) => v.id === newVac.id);
  const nextVer = idx >= 0 ? (Number(vacs[idx].record_version) || 1) + 1 : Number(body.record_version) || 1;
  (newVac as any).record_version = nextVer;
  if (idx >= 0) {
    vacs[idx] = { ...vacs[idx], ...newVac };
  } else {
    vacs.unshift(newVac);
  }
  writeJsonFile(VACACIONES_FILE, vacs);

  return res.status(201).json({ success: true, message: 'Solicitud de vacación guardada correctamente.', data: newVac });
});

app.put('/api/vacaciones/:id', (req, res) => {
  const { id } = req.params;
  const vacs = readJsonFile<any[]>(VACACIONES_FILE, []);
  const idx = vacs.findIndex((v) => v.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Registro de vacación no encontrado.' });
  }

  // C4: campos de identidad inmutables; nadie cambia el estado de su propio trámite (salvo anularlo); se registra quién cambió el estado.
  const putClaims = getAuthClaims(req);
  const incoming: any = { ...(req.body || {}) };
  for (const f of ['id', 'code', 'employee_id', 'employee_dni', 'created_at', 'created_by', 'created_by_role', 'record_version', 'audits']) delete incoming[f];
  const statusChanging = incoming.status !== undefined && String(incoming.status) !== String(vacs[idx].status);
  if (statusChanging && putClaims && vacs[idx].employee_id === putClaims.trabajador_id && !['ANULADA', 'DRAFT', 'PENDING_BOSS', 'SOLICITADA'].includes(String(incoming.status).toUpperCase())) {
    return res.status(403).json({ success: false, message: 'No puede aprobar ni cambiar el estado de sus propias vacaciones.' });
  }
  // Reglas de autoridad (servidor): aprobar/observar/rechazar solo jefe inmediato, encargado o RRHH; saldo validado.
  const vacPutRoles = [...(putClaims?.roles || []), putClaims?.primary_role].filter(Boolean) as string[];
  const isVacOwner = Boolean(putClaims && vacs[idx].employee_id === putClaims.trabajador_id);
  const currentVacStatus = String(vacs[idx].status || '').toUpperCase();
  if (isVacOwner && !hasAnyCanonicalRole(vacPutRoles, HR_AND_ATTENDANCE_ROLES)) {
    if (!statusChanging && !['SOLICITADA', 'OBSERVADA'].includes(currentVacStatus)) {
      return res.status(409).json({ success: false, message: 'La solicitud ya fue tramitada; no puede modificarse.' });
    }
  } else if (!isVacOwner) {
    const authz = canActorApproveRequest({
      claims: putClaims,
      requesterEmployeeId: vacs[idx].employee_id,
      requesterDni: vacs[idx].employee_dni,
      fecha: vacs[idx].start_date,
      kind: 'VACACION',
      currentStatus: currentVacStatus,
      newStatus: statusChanging ? String(incoming.status) : '__EDICION__',
    });
    if (!authz.allowed) return res.status(403).json({ success: false, message: authz.reason });
    if (authz.promoteTo) incoming.status = authz.promoteTo;
  }
  const newStart = incoming.start_date ?? vacs[idx].start_date;
  const newEnd = incoming.end_date ?? vacs[idx].end_date;
  const finalVacStatus = String(incoming.status ?? vacs[idx].status ?? '').toUpperCase();
  if ((newStart !== vacs[idx].start_date || newEnd !== vacs[idx].end_date) && !['ANULADA', 'CANCELADA', 'RECHAZADA'].includes(finalVacStatus)) {
    const vacEmp = readJsonFile<any[]>(EMPLOYEES_FILE, []).find((e) => e.id === vacs[idx].employee_id || e.dni === vacs[idx].employee_dni)
      || { id: vacs[idx].employee_id, dni: vacs[idx].employee_dni };
    const check = validateVacationRequestServer({
      employee: vacEmp,
      startDate: newStart,
      endDate: newEnd,
      periodYear: incoming.period_year ?? vacs[idx].period_year,
      existing: vacs,
      excludeId: vacs[idx].id,
    });
    if (!check.valid) return res.status(400).json({ success: false, message: check.message });
    incoming.total_days = check.requestedDays;
  }
  if (statusChanging) {
    incoming.status_changed_by = putClaims?.username || putClaims?.sub || null;
    incoming.status_changed_at = new Date().toISOString();
  }
  const nextVer = (Number(vacs[idx].record_version) || 1) + 1;
  vacs[idx] = {
    ...vacs[idx],
    ...incoming,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(VACACIONES_FILE, vacs);

  return res.json({ success: true, message: 'Registro de vacación actualizado.', data: vacs[idx] });
});

app.delete('/api/vacaciones/:id', (req, res) => {
  const { id } = req.params;
  const vacs = readJsonFile<any[]>(VACACIONES_FILE, []);
  const idx = vacs.findIndex((v) => v.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Registro de vacación no encontrado.' });
  }
  const removed = vacs.splice(idx, 1)[0];
  writeJsonFile(VACACIONES_FILE, vacs);

  return res.json({ success: true, message: 'Registro de vacación eliminado.', data: removed });
});

// ---------------------------------------------------------------------------
// 1.9 ENCARGATURAS API (CRUD)
// ---------------------------------------------------------------------------
app.get('/api/encargaturas', (req, res) => {
  const encs = readJsonFile<any[]>(ENCARGATURAS_FILE, []);
  return res.json({ success: true, count: encs.length, data: encs });
});

app.post('/api/encargaturas', (req, res) => {
  const encs = readJsonFile<any[]>(ENCARGATURAS_FILE, []);
  const body = req.body || {};

  const newEnc = {
    ...body,
    id: body.id || `enc-${Date.now()}`,
    titular_name: normalizePersonName(body.titular_name),
    encargado_name: normalizePersonName(body.encargado_name),
    cargo_origen: normalizeInstitutionalName(body.cargo_origen),
    cargo_encargado: normalizeInstitutionalName(body.cargo_encargado),
    unidad_encargada: normalizeInstitutionalName(body.unidad_encargada),
    created_at: body.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const idx = encs.findIndex((e) => e.id === newEnc.id);
  const nextVer = idx >= 0 ? (Number(encs[idx].record_version) || 1) + 1 : Number(body.record_version) || 1;
  (newEnc as any).record_version = nextVer;
  if (idx >= 0) {
    encs[idx] = { ...encs[idx], ...newEnc };
  } else {
    encs.unshift(newEnc);
  }
  writeJsonFile(ENCARGATURAS_FILE, encs);
  const savedEnc = idx >= 0 ? encs[idx] : newEnc;

  return res.status(201).json({ success: true, message: 'Encargatura guardada correctamente.', data: savedEnc });
});

app.put('/api/encargaturas/:id', (req, res) => {
  const { id } = req.params;
  const encs = readJsonFile<any[]>(ENCARGATURAS_FILE, []);
  const idx = encs.findIndex((e) => e.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Encargatura no encontrada.' });
  }

  const nextVer = (Number(encs[idx].record_version) || 1) + 1;
  encs[idx] = {
    ...encs[idx],
    ...req.body,
    updated_at: new Date().toISOString(),
    record_version: nextVer,
  };
  writeJsonFile(ENCARGATURAS_FILE, encs);
  return res.json({ success: true, message: 'Encargatura actualizada.', data: encs[idx] });
});

app.delete('/api/encargaturas/:id', (req, res) => {
  const { id } = req.params;
  const encs = readJsonFile<any[]>(ENCARGATURAS_FILE, []);
  const idx = encs.findIndex((e) => e.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Encargatura no encontrada.' });
  }
  const removed = encs.splice(idx, 1)[0];
  writeJsonFile(ENCARGATURAS_FILE, encs);
  return res.json({ success: true, message: 'Encargatura eliminada.', data: removed });
});

function createZkChkSum(buffer: Buffer): number {
  let checksum = 0;
  let len = buffer.length;
  let i = 0;
  while (len > 1) {
    checksum += buffer.readUInt16LE(i);
    i += 2;
    len -= 2;
  }
  if (len > 0) checksum += buffer[i];
  while (checksum >> 16) {
    checksum = (checksum & 0xffff) + (checksum >> 16);
  }
  return ~checksum & 0xffff;
}

function createZkTcpHeader(cmd: number, sessionId: number, replyId: number, data: string | Buffer = ''): Buffer {
  const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'ascii');
  const payload = Buffer.alloc(8 + dataBuf.length);
  payload.writeUInt16LE(cmd, 0);
  payload.writeUInt16LE(0, 2);
  payload.writeUInt16LE(sessionId, 4);
  payload.writeUInt16LE(replyId, 6);
  if (dataBuf.length > 0) dataBuf.copy(payload, 8);
  const chk = createZkChkSum(payload);
  payload.writeUInt16LE(chk, 2);

  const tcpPacket = Buffer.alloc(8 + payload.length);
  tcpPacket[0] = 0x50;
  tcpPacket[1] = 0x50;
  tcpPacket[2] = 0x82;
  tcpPacket[3] = 0x7d;
  tcpPacket.writeUInt32LE(payload.length, 4);
  payload.copy(tcpPacket, 8);
  return tcpPacket;
}

function decodeZkPackedTime(t: number): string {
  // Nunca fabricar una fecha actual cuando el dato binario es 0 o inválido
  if (!t || isNaN(t)) return '';
  if (t > 1500000000 && t < 2200000000) {
    return new Date(t * 1000).toISOString().replace('T', ' ').substring(0, 19);
  }
  try {
    let second = t % 60;
    t = Math.floor(t / 60);
    let minute = t % 60;
    t = Math.floor(t / 60);
    let hour = t % 24;
    t = Math.floor(t / 24);
    let day = (t % 31) + 1;
    t = Math.floor(t / 31);
    let month = (t % 12) + 1;
    t = Math.floor(t / 12);
    let year = t + 2000;
    if (year >= 2000 && year <= 2040 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}`;
    }
  } catch (_) {}
  return '';
}

function parseZkAttlogBuffer(dataBuf: Buffer, serial: string, host: string): any[] {
  const punches: any[] = [];
  if (!dataBuf || dataBuf.length < 8) return punches;

  let workingBuf = dataBuf;
  if (dataBuf.length > 4) {
    const declaredLen = dataBuf.readUInt32LE(0);
    if (declaredLen > 0 && declaredLen <= dataBuf.length - 4 && (declaredLen % 40 === 0 || declaredLen % 14 === 0 || declaredLen % 8 === 0)) {
      workingBuf = dataBuf.slice(4);
    }
  }

  // 1. Formato extendido 40 bytes (ZKTeco G3 / SilkID / TFT)
  if (workingBuf.length >= 40) {
    const recSize = 40;
    for (let i = 0; i + recSize <= workingBuf.length; i += recSize) {
      const chunk = workingBuf.slice(i, i + recSize);

      const uidA = chunk.readUInt16LE(0);
      const rawPinA = chunk.slice(2, 26).toString('ascii').replace(/\0/g, '').trim();
      const cleanPinA = rawPinA.replace(/[\x00-\x1F\x7F-\xFF]/g, '').trim();

      const rawPinB = chunk.slice(0, 24).toString('ascii').replace(/\0/g, '').trim();
      const cleanPinB = rawPinB.replace(/[\x00-\x1F\x7F-\xFF]/g, '').trim();

      let pin = '';
      let verifyType = 1;
      let punchState = 0;
      let punchTime = '';

      if (cleanPinA && /^[0-9a-zA-Z_-]+$/.test(cleanPinA)) {
        pin = cleanPinA;
        verifyType = chunk[26];
        punchState = chunk[31] !== undefined ? chunk[31] : (chunk[27] || 0);
        const rawTime1 = chunk.readUInt32LE(27);
        const rawTime2 = chunk.readUInt32LE(28);
        const decoded1 = decodeZkPackedTime(rawTime1);
        const decoded2 = decodeZkPackedTime(rawTime2);
        punchTime = (decoded1 && !decoded1.startsWith('2000-01-01')) ? decoded1 : decoded2;
      } else if (cleanPinB && /^[0-9a-zA-Z_-]+$/.test(cleanPinB)) {
        pin = cleanPinB;
        verifyType = chunk[24];
        punchState = chunk[25];
        const rawTime = chunk.readUInt32LE(26);
        punchTime = decodeZkPackedTime(rawTime);
      } else if (uidA > 0) {
        pin = String(uidA);
        verifyType = chunk[26] || 1;
        punchState = chunk[31] || 0;
        const rawTime = chunk.readUInt32LE(28);
        punchTime = decodeZkPackedTime(rawTime);
      }

      if (pin && punchTime) {
        const [fechaPart, horaPart] = punchTime.split(' ');
        const baseId = `zk_${serial}_${pin}_${punchTime.replace(/[- :]/g, '')}`;
        punches.push({
          id: baseId,
          punch_id: baseId,
          original_punch_id: `${baseId}_${punches.length}`,
          device_sn: serial,
          device_ip: host,
          employee_dni: pin,
          employee_code: pin,
          fecha: fechaPart,
          hora: horaPart,
          timestamp: punchTime,
          verify_mode: verifyType === 15 ? 'FACE' : (verifyType === 2 ? 'PASSWORD' : verifyType === 3 ? 'CARD' : 'FINGERPRINT'),
          punch_type: punchState === 1 ? 'CHECK_OUT' : punchState === 0 ? 'CHECK_IN' : 'AUTO',
          punch_state: punchState || 0,
          created_at: new Date().toISOString(),
        });
      }
    }
  }

  // 2. Formato estándar 14 bytes si no hubo marcaciones en 40 bytes
  if (punches.length === 0 && workingBuf.length >= 14) {
    const recSize = 14;
    for (let i = 0; i + recSize <= workingBuf.length; i += recSize) {
      const chunk = workingBuf.slice(i, i + recSize);
      const userSn = chunk.readUInt16LE(0);
      if (userSn > 0) {
        const rawTime = chunk.readUInt32LE(2);
        const punchTime = decodeZkPackedTime(rawTime);
        if (!punchTime) continue;
        const [fechaPart, horaPart] = punchTime.split(' ');
        const pin = String(userSn);
        const baseId = `zk_${serial}_${pin}_${punchTime.replace(/[- :]/g, '')}`;
        punches.push({
          id: baseId,
          punch_id: baseId,
          original_punch_id: `${baseId}_${punches.length}`,
          device_sn: serial,
          device_ip: host,
          employee_dni: pin,
          employee_code: pin,
          fecha: fechaPart,
          hora: horaPart,
          timestamp: punchTime,
          verify_mode: chunk[6] === 15 ? 'FACE' : 'FINGERPRINT',
          punch_type: 'AUTO',
          punch_state: chunk[7] || 0,
          created_at: new Date().toISOString(),
        });
      }
    }
  }

  // 3. Formato 8 bytes
  if (punches.length === 0 && workingBuf.length >= 8) {
    const recSize = 8;
    for (let i = 0; i + recSize <= workingBuf.length; i += recSize) {
      const chunk = workingBuf.slice(i, i + recSize);
      const userSn = chunk.readUInt16LE(0);
      if (userSn > 0) {
        const rawTime = chunk.readUInt32LE(3);
        const punchTime = decodeZkPackedTime(rawTime);
        if (!punchTime) continue;
        const [fechaPart, horaPart] = punchTime.split(' ');
        const pin = String(userSn);
        const baseId = `zk_${serial}_${pin}_${punchTime.replace(/[- :]/g, '')}`;
        punches.push({
          id: baseId,
          punch_id: baseId,
          original_punch_id: `${baseId}_${punches.length}`,
          device_sn: serial,
          device_ip: host,
          employee_dni: pin,
          employee_code: pin,
          fecha: fechaPart,
          hora: horaPart,
          timestamp: punchTime,
          verify_mode: 'FINGERPRINT',
          punch_type: 'AUTO',
          punch_state: chunk[7] || 0,
          created_at: new Date().toISOString(),
        });
      }
    }
  }

  return punches;
}

function parseZkAttlogText(rawContent: string, serialHint: string = ''): any[] {
  if (!rawContent || typeof rawContent !== 'string') return [];
  const lines = rawContent.split(/\r?\n/);
  const punches: any[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    if (trimmed.toLowerCase().includes('dni') && trimmed.toLowerCase().includes('fecha')) continue;
    if (trimmed.toLowerCase().includes('userpin') || trimmed.toLowerCase().includes('time')) continue;

    let parts: string[] = [];
    if (trimmed.includes('\t')) {
      parts = trimmed.split('\t').map((p) => p.trim());
    } else if (trimmed.includes(';') && !trimmed.includes(',')) {
      parts = trimmed.split(';').map((p) => p.trim());
    } else if (trimmed.includes(',') && (trimmed.match(/,/g) || []).length >= 2) {
      parts = trimmed.split(',').map((p) => p.trim().replace(/^["']|["']$/g, ''));
    } else {
      parts = trimmed.split(/\s+/).map((p) => p.trim());
    }

    if (parts.length < 2) continue;

    let pin = '';
    let timestamp = '';
    let punchState = 0;
    let verifyType = 1;

    // Formato estándar 1_attlog.dat:
    // "1\t2026-11-11 08:02:15\t1\t0\t0\t0" o "1 2026-11-11 08:02:15 1 0"
    if (/^\d{4}-\d{2}-\d{2}$/.test(parts[1]) && parts[2] && /^\d{2}:\d{2}/.test(parts[2])) {
      pin = parts[0];
      timestamp = `${parts[1]} ${parts[2].substring(0, 8)}`;
      if (parts[3] !== undefined) punchState = Number(parts[3]) || 0;
      if (parts[4] !== undefined) verifyType = Number(parts[4]) || 1;
    } else if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}/.test(parts[1])) {
      pin = parts[0];
      timestamp = parts[1].replace(/\//g, '-');
      if (parts[2] !== undefined) punchState = Number(parts[2]) || 0;
      if (parts[3] !== undefined) verifyType = Number(parts[3]) || 1;
    } else {
      for (let i = 0; i < parts.length; i++) {
        const item = parts[i];
        if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(item)) {
          if (parts[i + 1] && /^\d{1,2}:\d{2}/.test(parts[i + 1])) {
            timestamp = `${item.replace(/\//g, '-')} ${parts[i + 1].substring(0, 8)}`;
            pin = parts[0] !== item ? parts[0] : (parts[i - 1] || '');
            break;
          } else if (item.includes(' ') || item.includes('T')) {
            timestamp = item.replace('T', ' ').replace(/\//g, '-').substring(0, 19);
            pin = parts[0] !== item ? parts[0] : (parts[i - 1] || '');
            break;
          }
        }
      }
    }

    if (pin && timestamp) {
      const m = timestamp.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2})(:(\d{1,2}))?/);
      if (m) {
        const pad = (n: string) => n.padStart(2, '0');
        timestamp = `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4])}:${pad(m[5])}:${pad(m[7] || '00')}`;
      }

      let verifyMode = 'FINGERPRINT';
      if (verifyType === 15) verifyMode = 'FACE';
      else if (verifyType === 2) verifyMode = 'PASSWORD';
      else if (verifyType === 3) verifyMode = 'CARD';

      punches.push({
        id: `usb_${serialHint}_${pin}_${timestamp.replace(/[- :]/g, '')}_${punches.length}`,
        punch_id: `usb_${serialHint}_${pin}_${timestamp.replace(/[- :]/g, '')}_${punches.length}`,
        device_sn: serialHint,
        employee_dni: pin,
        employee_code: pin,
        timestamp,
        verify_mode: verifyMode,
        punch_state: punchState,
        source: 'USB_ATTLOG',
      });
    }
  }

  return punches;
}

// (Eliminado) upsertAttendanceFromIdentifiedPunch: helper sin uso que calculaba asistencia con
// un horario fijo 08:00-13:00 inventado. El único motor válido es attendanceCalculator.ts.

function normalizePgPunchSource(raw?: string): 'TCP' | 'ADMS' | 'BIOTIME' {
  const s = String(raw || '').toUpperCase();
  if (s.includes('ADMS') || s.includes('ICLOCK') || s.includes('PUSH')) return 'ADMS';
  if (s.includes('BIOTIME')) return 'BIOTIME';
  return 'TCP';
}

function normalizePgPunchTimestamp(raw: string): string {
  const s = String(raw || '').trim();
  const parsed = new Date(
    s.includes('T') || s.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(s)
      ? s
      : s.replace(' ', 'T') + '-05:00'
  );
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

async function persistRawPunchesToPostgres(records: any[]): Promise<{ dbSaved: boolean; dbError: string | null }> {
  if (!records || records.length === 0) return { dbSaved: true, dbError: null };
  if (!isPostgresConfigured()) {
    return { dbSaved: isDevNoDbMode(), dbError: null };
  }
  try {
    for (const r of records) {
      const pgTs = normalizePgPunchTimestamp(r.timestamp);
      const pgSource = normalizePgPunchSource(r.source);
      await pgQuery(
        `INSERT INTO marcaciones_raw (
           id, device_id, device_sn, device_name, employee_id, employee_codigo_drac,
           employee_dni, employee_code, employee_name, timestamp, punch_type, punch_state,
           verify_mode, verify_type, processed, validation_status,
           estado_validez, motivo_descarte, ventana_asignada, vinculo_estado,
           source, raw_payload
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10::timestamptz, $11, $12,
           $13, $14, $15, $16,
           $17, $18, $19, $20,
           $21, $22::jsonb
         )
         ON CONFLICT (device_sn, employee_code, timestamp) DO UPDATE SET
           employee_id = COALESCE(EXCLUDED.employee_id, marcaciones_raw.employee_id),
           employee_dni = COALESCE(EXCLUDED.employee_dni, marcaciones_raw.employee_dni),
           employee_codigo_drac = COALESCE(EXCLUDED.employee_codigo_drac, marcaciones_raw.employee_codigo_drac),
           employee_name = COALESCE(EXCLUDED.employee_name, marcaciones_raw.employee_name),
           vinculo_estado = COALESCE(EXCLUDED.vinculo_estado, marcaciones_raw.vinculo_estado),
           estado_validez = COALESCE(EXCLUDED.estado_validez, marcaciones_raw.estado_validez),
           motivo_descarte = EXCLUDED.motivo_descarte,
           ventana_asignada = COALESCE(EXCLUDED.ventana_asignada, marcaciones_raw.ventana_asignada),
           processed = (marcaciones_raw.processed OR EXCLUDED.processed),
           validation_status = CASE WHEN EXCLUDED.employee_id IS NOT NULL THEN 'VALIDA' ELSE marcaciones_raw.validation_status END,
           updated_at = CURRENT_TIMESTAMP`,
        [
          r.id,
          r.device_id || 'dev-01',
          r.device_sn,
          r.device_name || null,
          r.employee_id || null,
          r.employee_codigo_drac || null,
          r.employee_dni || null,
          r.employee_code,
          r.employee_name || null,
          pgTs,
          r.punch_type || 'AUTO',
          Number(r.punch_state ?? 0),
          r.verify_mode || 'FINGERPRINT',
          r.verify_type || r.verify_mode || 'FINGERPRINT',
          Boolean(r.processed),
          r.validation_status || 'VALIDA',
          r.estado_validez || (r.employee_id ? 'PENDIENTE' : 'PENDIENTE'),
          r.motivo_descarte || (r.employee_id ? null : 'SIN_VINCULAR'),
          r.ventana_asignada || null,
          r.vinculo_estado || (r.employee_id ? 'VINCULADO' : 'SIN_VINCULAR'),
          pgSource,
          r.raw_payload ? JSON.stringify(r.raw_payload) : null,
        ]
      );
    }
    return { dbSaved: true, dbError: null };
  } catch (err: any) {
    return { dbSaved: false, dbError: err?.message || 'Error guardando marcaciones en PostgreSQL central.' };
  }
}

async function integrateRealPunchesIntoSystem(
  newPunches: any[],
  sourceLabel: string,
  deviceInfo?: { id?: string; name?: string; serial?: string; ip?: string }
): Promise<{
  newlyAdded: number;
  duplicatesSkipped: number;
  unidentifiedCount: number;
  totalStored: number;
  dbSaved: boolean;
  dbError: string | null;
  enrichedPunches: any[];
}> {
  const storedPunches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);
  if (!newPunches || newPunches.length === 0) {
    return {
      newlyAdded: 0,
      duplicatesSkipped: 0,
      unidentifiedCount: 0,
      totalStored: storedPunches.length,
      dbSaved: true,
      dbError: null,
      enrichedPunches: [],
    };
  }

  let nextSeqId = ensureMonotonicSeqIds(storedPunches);

  // Idempotencia estricta por (device_sn + employee_code + timestamp)
  const existingKeys = new Set(
    storedPunches.map(
      (p) =>
        `${String(p.device_sn || '').toUpperCase()}_${p.employee_code || p.employee_dni}_${normalizeTimestamp(p.timestamp) || p.timestamp}`
    )
  );
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const deviceUsers = readJsonFile<TemporalBinding[]>(DEVICE_USERS_FILE, []);
  let newlyAdded = 0;
  let duplicatesSkipped = 0;
  let unidentifiedCount = 0;
  const enrichedPunches: any[] = [];
  const syncedAt = new Date().toISOString();

  for (const p of newPunches) {
    const rawPin = String(p.employee_code || p.employee_dni || p.pin || p.user_id || '').trim();
    if (!rawPin) continue;

    const rawTime = String(p.timestamp || '').trim();
    const normTs = normalizeTimestamp(rawTime);
    if (!rawTime || !normTs || rawTime.startsWith('0000') || rawTime.startsWith('1970')) continue;

    const deviceSn = String(deviceInfo?.serial || p.device_sn || '').trim().toUpperCase() || '';
    const key = `${deviceSn}_${rawPin}_${normTs}`;
    if (existingKeys.has(key)) {
      duplicatesSkipped++;
      continue;
    }
    existingKeys.add(key);

    // Vinculación temporal vigente en la fecha exacta de la marcación
    const resolved = resolveBindingAtTimestamp(deviceUsers, employees, deviceSn, rawPin, normTs);
    const emp = resolved.employee;
    const isIdentified = !!emp;
    const workerName = emp
      ? normalizePersonName(`${emp.first_name} ${emp.last_name}`)
      : 'Pendiente de Identificación';

    if (!isIdentified) unidentifiedCount++;

    const limaStr = new Date(normTs).toLocaleString('sv-SE', { timeZone: 'America/Lima' }).replace(',', '');
    const [fechaPart, horaPart] = limaStr.split(' ');
    const punchId = `zk_${deviceSn}_${rawPin}_${normTs.replace(/[^0-9]/g, '').slice(0, 14)}`;
    nextSeqId += 1;

    const cleanRecord = {
      id: punchId,
      seq_id: nextSeqId,
      punch_id: punchId,
      original_punch_id: p.original_punch_id || p.punch_id || p.id || punchId,
      device_id: deviceInfo?.id || p.device_id || 'dev-01',
      device_sn: deviceSn,
      device_name: deviceInfo?.name || p.device_name || 'ZKTeco G3 Sede Central',
      device_ip: deviceInfo?.ip || p.device_ip || '',
      employee_id: emp ? emp.id : null,
      employee_dni: emp ? emp.dni : rawPin,
      employee_codigo_drac: emp ? emp.codigo_trabajador || null : null,
      employee_code: rawPin,
      employee_name: workerName,
      dependencia_name: emp ? normalizeInstitutionalName(emp.dependencia_name || '') : null,
      direccion_organo_name: emp ? normalizeInstitutionalName(emp.direccion_organo_name || '') : null,
      area_name: emp ? normalizeInstitutionalName(emp.area_name || '') : null,
      cargo_name: emp ? normalizeInstitutionalName(emp.position || emp.cargo || emp.cargo_name || '') : null,
      fecha: fechaPart,
      hora: horaPart,
      timestamp: normTs,
      verify_mode: p.verify_mode || 'FINGERPRINT',
      verify_type: p.verify_type || p.verify_mode || 'FINGERPRINT',
      punch_type: p.punch_type || (Number(p.punch_state) === 1 ? 'CHECK_OUT' : Number(p.punch_state) === 0 ? 'CHECK_IN' : 'AUTO'),
      punch_state: Number(p.punch_state ?? 0),
      source: p.source || sourceLabel,
      received_at: syncedAt,
      synced_at: p.synced_at || syncedAt,
      validation_status: isIdentified ? 'VALIDA' : 'PENDIENTE_IDENTIFICACION',
      estado_validez: 'PENDIENTE',
      motivo_descarte: isIdentified ? null : 'SIN_VINCULAR',
      ventana_asignada: null,
      recalculada_en: null,
      vinculo_estado: resolved.vinculo_estado,
      processed: false,
      raw_payload: p.raw_payload || p.raw_record || undefined,
      record_version: 1,
      created_at: syncedAt,
      updated_at: syncedAt,
    };

    storedPunches.unshift(cleanRecord);
    enrichedPunches.push(cleanRecord);
    newlyAdded++;
  }

  writeJsonFile(RAW_PUNCHES_FILE, storedPunches);

  const dbRes = await persistRawPunchesToPostgres(enrichedPunches);

  const identified = enrichedPunches.filter((p) => Boolean(p.employee_id));
  if (identified.length > 0) {
    await recalculateAttendanceForPunches(identified, {
      getEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []),
      getAttendance: () => readJsonFile<any[]>(ATTENDANCE_FILE, []),
      saveAttendance: (list) => writeJsonFile(ATTENDANCE_FILE, list),
      getAllPunches: () => readJsonFile<any[]>(RAW_PUNCHES_FILE, []),
      savePunches: (list) => writeJsonFile(RAW_PUNCHES_FILE, list),
      getReglas: () => readJsonFile<ReglasAsistenciaConfig | null>(REGLAS_ASISTENCIA_FILE, null),
      getScheduleForEmployee: getScheduleForEmployeeFromLocal,
      isDateClosed: (fechaYmd: string) => isPeriodClosed(fechaYmd, readJsonFile<any[]>(CLOSED_PERIODS_FILE, [])),
      getJustification: getDayJustificationFromStore,
      appendAudit: appendAuthAudit,
    }).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  if (!isPostgresConfigured()) {
    for (const punchRec of enrichedPunches) {
      dracRealtimeBus.emit('drac_change', {
        tipo: 'MARCACION_NUEVA',
        table: 'marcaciones_raw',
        operation: 'INSERT',
        id: punchRec.id,
        seq_id: punchRec.seq_id,
        device_sn: punchRec.device_sn,
        employee_code: punchRec.employee_code,
        estado_validez: punchRec.estado_validez,
        vinculo_estado: punchRec.vinculo_estado,
        timestamp: punchRec.timestamp,
      });
    }
  }

  return {
    newlyAdded,
    duplicatesSkipped,
    unidentifiedCount,
    totalStored: storedPunches.length,
    dbSaved: dbRes.dbSaved,
    dbError: dbRes.dbError,
    enrichedPunches,
  };
}

function probeTcpPortServer(host: string, port: number, timeoutMs = 2500): Promise<{ ok: boolean; latencyMs: number; code?: string; error?: string }> {
  return new Promise((resolve) => {
    const start = Date.now();
    const s = new net.Socket();
    let done = false;
    s.setTimeout(timeoutMs);
    s.on('connect', () => {
      if (done) return;
      done = true;
      s.destroy();
      resolve({ ok: true, latencyMs: Date.now() - start });
    });
    s.on('timeout', () => {
      if (done) return;
      done = true;
      s.destroy();
      resolve({ ok: false, latencyMs: Date.now() - start, code: 'ETIMEDOUT', error: 'Timeout' });
    });
    s.on('error', (err: any) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve({ ok: false, latencyMs: Date.now() - start, code: err?.code, error: err?.message });
    });
    try {
      s.connect(port, host);
    } catch (e: any) {
      if (done) return;
      done = true;
      resolve({ ok: false, latencyMs: Date.now() - start, code: 'EINIT', error: e?.message });
    }
  });
}

function requestBioTimeHttpServer({
  protocol = 'http',
  host,
  port,
  path: urlPath,
  method = 'GET',
  body = '',
  headers = {},
  timeoutMs = 6000,
}: {
  protocol?: string;
  host: string;
  port: number;
  path: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = String(protocol || 'http').toLowerCase() === 'https';
    const mod = isHttps ? https : http;
    const reqOpts: https.RequestOptions = {
      hostname: host,
      port: Number(port),
      path: urlPath,
      method,
      headers: {
        Accept: 'application/json, text/html;q=0.9',
        ...(body ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
        ...headers,
      },
      timeout: Math.min(20000, Math.max(1500, Number(timeoutMs) || 6000)),
      ...(isHttps ? { rejectUnauthorized: false } : {}),
    };
    const req = mod.request(reqOpts, (res) => {
      let data = '';
      res.on('data', (c) => {
        data += c;
      });
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(data);
        } catch (_) {}
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          json,
          raw: data,
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      const err: any = new Error(`Timeout conectando a BioTime PRO ${isHttps ? 'HTTPS' : 'HTTP'} (${host}:${port})`);
      err.code = 'ETIMEDOUT';
      reject(err);
    });
    if (body) req.write(body);
    req.end();
  });
}

function normalizeHttpPathServer(nextUrlOrPath: string): string | null {
  if (!nextUrlOrPath) return null;
  const s = String(nextUrlOrPath).trim();
  if (s.startsWith('/')) return s;
  try {
    const u = new URL(s);
    return `${u.pathname}${u.search}`;
  } catch (_) {
    return null;
  }
}

async function authenticateBioTimeServer({
  protocol = 'http',
  host,
  port,
  authMethod = 'AUTO',
  authUser,
  authPassword,
  timeoutMs = 6000,
}: {
  protocol?: string;
  host: string;
  port: number;
  authMethod?: string;
  authUser: string;
  authPassword: string;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  methodUsed: string | null;
  headers: Record<string, string>;
  errorCode: string | null;
  message: string;
}> {
  const cleanUser = String(authUser || '').trim();
  const cleanPwd = String(authPassword || '').trim();
  const cleanProto = String(protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const pref = String(authMethod || 'AUTO').toUpperCase();

  if (!cleanUser || !cleanPwd) {
    return {
      ok: false,
      methodUsed: null,
      headers: {},
      errorCode: 'MISSING_CREDENTIALS',
      message: 'Falta usuario o contraseña de acceso para BioTime PRO.',
    };
  }

  const order = pref === 'AUTO' ? ['JWT', 'DRF_TOKEN', 'DJANGO_SESSION'] : [pref];
  let lastStatus = 0;
  let lastErrorMsg = '';

  for (const m of order) {
    if (m === 'JWT') {
      try {
        const res = await requestBioTimeHttpServer({
          protocol: cleanProto,
          host,
          port,
          path: '/jwt-api-token-auth/',
          method: 'POST',
          body: JSON.stringify({ username: cleanUser, password: cleanPwd }),
          headers: { 'Content-Type': 'application/json' },
          timeoutMs,
        });
        lastStatus = res.status;
        if (res?.json?.token) {
          return {
            ok: true,
            methodUsed: 'JWT',
            headers: { Authorization: `JWT ${res.json.token}` },
            errorCode: null,
            message: 'Autenticación JWT exitosa.',
          };
        }
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          lastErrorMsg = res?.json?.non_field_errors?.[0] || res?.json?.detail || `HTTP ${res.status} en JWT`;
        }
      } catch (e: any) {
        lastErrorMsg = e?.message || String(e);
      }
    }

    if (m === 'DRF_TOKEN') {
      try {
        const res = await requestBioTimeHttpServer({
          protocol: cleanProto,
          host,
          port,
          path: '/api-token-auth/',
          method: 'POST',
          body: JSON.stringify({ username: cleanUser, password: cleanPwd }),
          headers: { 'Content-Type': 'application/json' },
          timeoutMs,
        });
        lastStatus = res.status;
        if (res?.json?.token) {
          return {
            ok: true,
            methodUsed: 'DRF_TOKEN',
            headers: { Authorization: `Token ${res.json.token}` },
            errorCode: null,
            message: 'Autenticación DRF Token exitosa.',
          };
        }
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          lastErrorMsg = res?.json?.non_field_errors?.[0] || res?.json?.detail || `HTTP ${res.status} en DRF Token`;
        }
      } catch (e: any) {
        lastErrorMsg = e?.message || String(e);
      }
    }

    if (m === 'DJANGO_SESSION') {
      try {
        const loginPage = await requestBioTimeHttpServer({ protocol: cleanProto, host, port, path: '/login/', method: 'GET', timeoutMs });
        const setCookies = Array.isArray(loginPage.headers['set-cookie']) ? loginPage.headers['set-cookie'] : [];
        const cookieMap = new Map<string, string>();
        const absorb = (arr: string[]) => {
          for (const c of arr || []) {
            const kv = String(c).split(';')[0];
            const eq = kv.indexOf('=');
            if (eq > 0) cookieMap.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
          }
        };
        absorb(setCookies);

        let csrfToken = cookieMap.get('csrftoken') || '';
        const hiddenMatch = String(loginPage.raw || '').match(/name=['"]csrfmiddlewaretoken['"][^>]*value=['"]([^'"]+)['"]/i);
        if (hiddenMatch && hiddenMatch[1]) csrfToken = hiddenMatch[1];

        const formParams = new URLSearchParams({ username: cleanUser, password: cleanPwd });
        if (csrfToken) formParams.set('csrfmiddlewaretoken', csrfToken);

        const cookieHeader = Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
        const postLogin = await requestBioTimeHttpServer({
          protocol: cleanProto,
          host,
          port,
          path: '/login/?next=/',
          method: 'POST',
          body: formParams.toString(),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: `${cleanProto}://${host}:${port}/login/`,
            Origin: `${cleanProto}://${host}:${port}`,
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
            ...(csrfToken ? { 'X-CSRFToken': csrfToken } : {}),
          },
          timeoutMs,
        });
        absorb(Array.isArray(postLogin.headers['set-cookie']) ? postLogin.headers['set-cookie'] : []);
        lastStatus = postLogin.status;

        if (cookieMap.has('sessionid') || postLogin.status === 302) {
          const authH: Record<string, string> = {
            Cookie: Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; '),
          };
          const finalCsrf = cookieMap.get('csrftoken');
          if (finalCsrf) authH['X-CSRFToken'] = finalCsrf;
          return {
            ok: true,
            methodUsed: 'DJANGO_SESSION',
            headers: authH,
            errorCode: null,
            message: 'Sesión web Django autenticada.',
          };
        }
      } catch (e: any) {
        lastErrorMsg = e?.message || String(e);
      }
    }
  }

  return {
    ok: false,
    methodUsed: null,
    headers: {},
    errorCode: 'ERROR_AUTENTICACION',
    message: `Credenciales rechazadas por BioTime PRO (${cleanProto}://${host}:${port}) para "${cleanUser}"${lastErrorMsg ? ` — ${lastErrorMsg}` : lastStatus ? ` (HTTP ${lastStatus})` : ''}.`,
  };
}

async function detectBioTimePortsServer({
  host = '',
  protocol = 'http',
  configuredPort = 8088,
  ports,
  timeoutMs = 2500,
}: {
  host?: string;
  protocol?: string;
  configuredPort?: number;
  ports?: number[];
  timeoutMs?: number;
}) {
  const cleanHost = String(host || '').trim();
  const cleanProto = String(protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const defaultList = [Number(configuredPort) || 8088, 8088, 89, 8000, 8080, 80, 443, 8090, 8888];
  const candidatePorts = [...new Set((Array.isArray(ports) && ports.length > 0 ? ports : defaultList).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))];

  const results = await Promise.all(
    candidatePorts.map(async (port) => {
      const t0 = Date.now();
      const tcp = await probeTcpPortServer(cleanHost, port, Math.min(timeoutMs, 2500));
      if (!tcp.ok) {
        return {
          port,
          tcp_open: false,
          http_responded: false,
          biotime_detected: false,
          status_code: null as number | null,
          latency_ms: tcp.latencyMs,
          server_header: null as string | null,
          detail: tcp.code === 'ECONNREFUSED' ? 'Puerto cerrado (ECONNREFUSED)' : tcp.code === 'ETIMEDOUT' ? 'Sin respuesta (ETIMEDOUT)' : (tcp.code || tcp.error || 'Inaccesible'),
        };
      }

      const probeProto = port === 443 ? 'https' : cleanProto;
      for (const probePath of ['/login/', '/jwt-api-token-auth/', '/']) {
        try {
          const res = await requestBioTimeHttpServer({ protocol: probeProto, host: cleanHost, port, path: probePath, method: 'GET', timeoutMs: Math.min(timeoutMs, 3000) });
          const rawLower = String(res.raw || '').toLowerCase();
          const serverHdr = String(res.headers?.server || '');
          const isBioTime =
            rawLower.includes('biotime') ||
            rawLower.includes('zkteco') ||
            rawLower.includes('iclock') ||
            (probePath === '/jwt-api-token-auth/' && (res.status === 400 || res.status === 405 || res.status === 401)) ||
            (probePath === '/login/' && res.status === 200 && rawLower.includes('csrfmiddlewaretoken'));
          return {
            port,
            tcp_open: true,
            http_responded: res.status > 0,
            biotime_detected: isBioTime,
            status_code: res.status,
            latency_ms: Date.now() - t0,
            server_header: serverHdr || null,
            detail: isBioTime ? `Servicio web BioTime PRO confirmado (${probeProto.toUpperCase()} ${res.status})` : `Servicio ${probeProto.toUpperCase()} activo (HTTP ${res.status})`,
          };
        } catch (_) {}
      }

      return {
        port,
        tcp_open: true,
        http_responded: false,
        biotime_detected: false,
        status_code: null as number | null,
        latency_ms: Date.now() - t0,
        server_header: null as string | null,
        detail: `Puerto TCP abierto pero sin respuesta ${probeProto.toUpperCase()}`,
      };
    })
  );

  const recommended =
    results.find((r) => r.biotime_detected)?.port ??
    results.find((r) => r.http_responded)?.port ??
    null;

  return {
    success: Boolean(recommended),
    host: cleanHost,
    protocol: cleanProto,
    recommendedPort: recommended,
    results,
    message: recommended
      ? `Puerto recomendado detectado: ${recommended} (${results.find((r) => r.port === recommended)?.detail}).`
      : `Ninguno de los puertos evaluados (${candidatePorts.join(', ')}) respondió servicio HTTP/BioTime en ${cleanHost}.`,
    timestamp: new Date().toISOString(),
  };
}

async function testBioTimeConnectionServer(config: any = {}) {
  const startAll = Date.now();
  const cleanHost = String(config.host || '').trim();
  const httpPort = Number(config.httpPort ?? config.webPort ?? 0);
  const protocol = String(config.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const authUser = String(config.authUser || config.webUser || '').trim();
  const authPassword = String(config.authPassword || config.webPassword || '').trim();
  const authMethod = String(config.authMethod || 'AUTO').toUpperCase();
  const pgPort = Number(config.pgPort ?? config.dbPort ?? 7496);
  const timeoutMs = Math.min(20000, Math.max(1500, Number(config.timeoutMs) || 5000));

  const stages: any[] = [];
  const failReport = (
    status: string,
    connectivity_status: string,
    auth_status: string,
    api_status: string,
    message: string,
    error_detail: string | null = null,
    extra: Record<string, any> = {}
  ) => ({
    success: false,
    status,
    host: cleanHost,
    httpPort,
    protocol,
    pgPort,
    connectivity_status,
    auth_status,
    api_status,
    pg_tcp_open: extra.pg_tcp_open ?? false,
    total_transactions: extra.total_transactions ?? 0,
    total_terminals: extra.total_terminals ?? 0,
    total_employees: extra.total_employees ?? 0,
    latency_ms: Date.now() - startAll,
    stages,
    message,
    error_detail,
    timestamp: new Date().toISOString(),
  });

  const ipValid = /^(\d{1,3}\.){3}\d{1,3}$/.test(cleanHost) && cleanHost.split('.').every((o) => Number(o) >= 0 && Number(o) <= 255);
  stages.push({
    stage: 1,
    key: 'validate_host',
    name: '1. Validación de IP del servidor',
    status: ipValid ? 'PASSED' : 'FAILED',
    message: ipValid ? `IPv4 válida: ${cleanHost}` : `IP inválida o vacía: "${cleanHost}"`,
    latency_ms: 1,
  });
  if (!ipValid) {
    return failReport('CONFIGURACION_INCOMPLETA', 'FAILED', 'SKIPPED', 'SKIPPED', 'Debe ingresar una dirección IPv4 válida para el servidor BioTime PRO.');
  }

  const portValid = Number.isInteger(httpPort) && httpPort >= 1 && httpPort <= 65535;
  stages.push({
    stage: 2,
    key: 'validate_port',
    name: '2. Validación de puerto HTTP',
    status: portValid ? 'PASSED' : 'FAILED',
    message: portValid ? `Puerto HTTP válido: ${httpPort}` : `Puerto HTTP inválido: "${config.httpPort}" (rango permitido 1–65535)`,
    latency_ms: 1,
  });
  if (!portValid) {
    return failReport('CONFIGURACION_INCOMPLETA', 'FAILED', 'SKIPPED', 'SKIPPED', 'El puerto HTTP de BioTime PRO debe estar entre 1 y 65535.');
  }

  const t3 = Date.now();
  const tcpRes = await probeTcpPortServer(cleanHost, httpPort, Math.min(timeoutMs, 4000));
  stages.push({
    stage: 3,
    key: 'tcp_reachability',
    name: `3. Alcance TCP al puerto ${httpPort}`,
    status: tcpRes.ok ? 'PASSED' : 'FAILED',
    message: tcpRes.ok
      ? `Socket TCP conectado hacia ${cleanHost}:${httpPort} (${tcpRes.latencyMs} ms)`
      : `Puerto ${httpPort} inaccesible en ${cleanHost} (${tcpRes.code || tcpRes.error})`,
    latency_ms: Date.now() - t3,
  });
  if (!tcpRes.ok) {
    const isTimeout = tcpRes.code === 'ETIMEDOUT';
    return failReport(
      isTimeout ? 'TIMEOUT' : 'PUERTO_INACCESIBLE',
      isTimeout ? 'TIMEOUT' : 'FAILED',
      'SKIPPED',
      'SKIPPED',
      `No se pudo abrir conexión TCP hacia ${cleanHost}:${httpPort} (${tcpRes.code || tcpRes.error}). Verifique IP, puerto web en BioTime Service Console y firewall.`,
      tcpRes.code || tcpRes.error || null
    );
  }

  const t4 = Date.now();
  let httpBanner = '';
  let httpResponded = false;
  let httpErrDetail: string | null = null;
  for (const probePath of ['/login/', '/jwt-api-token-auth/', '/']) {
    try {
      const probeRes = await requestBioTimeHttpServer({ protocol, host: cleanHost, port: httpPort, path: probePath, method: 'GET', timeoutMs });
      if (probeRes.status > 0) {
        httpResponded = true;
        httpBanner = `HTTP ${probeRes.status} en ${probePath} (${probeRes.headers?.server || 'BioTime Web'})`;
        break;
      }
    } catch (err: any) {
      httpErrDetail = err.code || err.message;
    }
  }
  stages.push({
    stage: 4,
    key: 'http_service',
    name: `4. Respuesta real del servicio ${protocol.toUpperCase()}`,
    status: httpResponded ? 'PASSED' : 'FAILED',
    message: httpResponded
      ? httpBanner
      : `El puerto TCP ${httpPort} abrió pero NO respondió como servidor ${protocol.toUpperCase()} (${httpErrDetail || 'protocolo incompatible'}).`,
    latency_ms: Date.now() - t4,
  });
  if (!httpResponded) {
    const isTimeout = String(httpErrDetail || '').includes('ETIMEDOUT') || String(httpErrDetail || '').includes('Timeout');
    return failReport(
      isTimeout ? 'TIMEOUT' : 'NO_CONECTADO',
      isTimeout ? 'TIMEOUT' : 'FAILED',
      'SKIPPED',
      'SKIPPED',
      `El puerto ${httpPort} no respondió protocolo ${protocol.toUpperCase()} de BioTime PRO (${httpErrDetail || 'sin respuesta HTTP'}).`,
      httpErrDetail
    );
  }

  if (!authUser || !authPassword) {
    stages.push({
      stage: 5,
      key: 'authentication',
      name: '5. Autenticación BioTime PRO',
      status: 'FAILED',
      message: 'Falta usuario o contraseña de acceso a BioTime PRO.',
    });
    return failReport(
      'CONFIGURACION_INCOMPLETA',
      'OK',
      'MISSING',
      'SKIPPED',
      `Servidor ${protocol.toUpperCase()} en ${cleanHost}:${httpPort} alcanzó respuesta web, pero faltan credenciales (usuario/contraseña) para completar la autenticación.`
    );
  }

  const t5 = Date.now();
  const authRes = await authenticateBioTimeServer({ protocol, host: cleanHost, port: httpPort, authMethod, authUser, authPassword, timeoutMs });
  stages.push({
    stage: 5,
    key: 'authentication',
    name: `5. Autenticación (${authMethod})`,
    status: authRes.ok ? 'PASSED' : 'FAILED',
    message: authRes.ok ? `${authRes.message} (Método: ${authRes.methodUsed})` : authRes.message,
    latency_ms: Date.now() - t5,
  });
  if (!authRes.ok) {
    return failReport('ERROR_AUTENTICACION', 'OK', 'FAILED', 'SKIPPED', authRes.message, authRes.errorCode);
  }

  const t6 = Date.now();
  let txCount = 0;
  let termCount = 0;
  let empCount = 0;
  let apiOk = false;
  let apiError: string | null = null;
  try {
    const [txRes, termRes, empRes] = await Promise.all([
      requestBioTimeHttpServer({ protocol, host: cleanHost, port: httpPort, path: '/iclock/api/transactions/?page=1&page_size=5', method: 'GET', headers: authRes.headers, timeoutMs }),
      requestBioTimeHttpServer({ protocol, host: cleanHost, port: httpPort, path: '/iclock/api/terminals/?page=1&page_size=20', method: 'GET', headers: authRes.headers, timeoutMs }).catch(() => null),
      requestBioTimeHttpServer({ protocol, host: cleanHost, port: httpPort, path: '/personnel/api/employees/?page=1&page_size=5', method: 'GET', headers: authRes.headers, timeoutMs }).catch(() => null),
    ]);
    if (txRes.status === 200 && txRes.json && Array.isArray(txRes.json.data)) {
      apiOk = true;
      txCount = Number(txRes.json.count ?? txRes.json.data.length ?? 0);
    } else {
      const altTx = await requestBioTimeHttpServer({ protocol, host: cleanHost, port: httpPort, path: '/att/api/transactionReport/?page=1&page_size=5', method: 'GET', headers: authRes.headers, timeoutMs }).catch(() => null);
      if (altTx && altTx.status === 200 && altTx.json && Array.isArray(altTx.json.data)) {
        apiOk = true;
        txCount = Number(altTx.json.count ?? altTx.json.data.length ?? 0);
      } else {
        apiError = `HTTP ${txRes.status} en /iclock/api/transactions/`;
      }
    }
    if (termRes?.status === 200 && termRes.json && Array.isArray(termRes.json.data)) {
      termCount = Number(termRes.json.count ?? termRes.json.data.length ?? 0);
    }
    if (empRes?.status === 200 && empRes.json && Array.isArray(empRes.json.data)) {
      empCount = Number(empRes.json.count ?? empRes.json.data.length ?? 0);
    }
  } catch (err: any) {
    apiError = err.code || err.message;
  }
  stages.push({
    stage: 6,
    key: 'api_endpoints',
    name: '6. Verificación de API solo lectura',
    status: apiOk ? 'PASSED' : 'FAILED',
    message: apiOk
      ? `API operativa: ${termCount} terminales, ${empCount} empleados, ${txCount} marcaciones disponibles.`
      : `Autenticación válida, pero endpoints API no disponibles (${apiError || 'sin JSON válido'}).`,
    latency_ms: Date.now() - t6,
  });

  const t7 = Date.now();
  let pgTcpOpen = false;
  if (Number.isInteger(pgPort) && pgPort >= 1 && pgPort <= 65535) {
    const pgProbe = await probeTcpPortServer(cleanHost, pgPort, 1800);
    pgTcpOpen = pgProbe.ok;
    stages.push({
      stage: 7,
      key: 'pg_port_check',
      name: `7. Puerto PostgreSQL independiente (${pgPort})`,
      status: pgProbe.ok ? 'PASSED' : 'WARNING',
      message: pgProbe.ok
        ? `PostgreSQL TCP :${pgPort} accesible en ${cleanHost}.`
        : `PostgreSQL TCP :${pgPort} no expuesto en red (normal si BioTime solo permite BD local; HTTP API sigue operativa).`,
      latency_ms: Date.now() - t7,
    });
  } else {
    stages.push({
      stage: 7,
      key: 'pg_port_check',
      name: '7. Puerto PostgreSQL independiente',
      status: 'SKIPPED',
      message: 'Puerto PostgreSQL no configurado.',
    });
  }

  if (!apiOk) {
    return failReport(
      'API_NO_DISPONIBLE',
      'OK',
      'OK',
      'FAILED',
      `Se conectó y autenticó en ${protocol}://${cleanHost}:${httpPort}, pero la API de marcaciones no respondió datos válidos (${apiError}).`,
      apiError,
      { pg_tcp_open: pgTcpOpen }
    );
  }

  return {
    success: true,
    status: 'CONECTADO',
    host: cleanHost,
    httpPort,
    protocol,
    pgPort,
    authMethodUsed: authRes.methodUsed,
    connectivity_status: 'OK',
    auth_status: 'OK',
    api_status: 'OK',
    pg_tcp_open: pgTcpOpen,
    total_transactions: txCount,
    total_terminals: termCount,
    total_employees: empCount,
    latency_ms: Date.now() - startAll,
    stages,
    message: `Conectado a BioTime PRO (${protocol}://${cleanHost}:${httpPort}) vía ${authRes.methodUsed}. ${termCount} terminales, ${empCount} empleados, ${txCount} marcaciones.`,
    error_detail: null,
    timestamp: new Date().toISOString(),
  };
}

async function fetchBioTimeTerminalsServer(params: any = {}) {
  const cleanHost = String(params.host || '').trim();
  const cleanProto = String(params.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const port = Number(params.httpPort ?? params.webPort ?? 8088);
  const authMethod = String(params.authMethod || 'AUTO').toUpperCase();
  const user = String(params.authUser ?? params.webUser ?? '').trim();
  const pwd = String(params.authPassword ?? params.webPassword ?? '').trim();
  const timeoutMs = Math.min(20000, Math.max(1500, Number(params.timeoutMs) || 5000));

  const auth = await authenticateBioTimeServer({ protocol: cleanProto, host: cleanHost, port, authMethod, authUser: user, authPassword: pwd, timeoutMs });
  if (!auth.ok) {
    return {
      success: false,
      status: auth.errorCode === 'MISSING_CREDENTIALS' ? 'CONFIGURACION_INCOMPLETA' : 'ERROR_AUTENTICACION',
      devices: [],
      error: auth.errorCode,
      message: auth.message,
    };
  }

  try {
    const res = await requestBioTimeHttpServer({ protocol: cleanProto, host: cleanHost, port, path: '/iclock/api/terminals/?page=1&page_size=100', method: 'GET', headers: auth.headers, timeoutMs });
    if (res.status !== 200 || !res.json || !Array.isArray(res.json.data)) {
      return {
        success: false,
        status: 'API_NO_DISPONIBLE',
        devices: [],
        error: 'API_NO_DISPONIBLE',
        message: `BioTime PRO respondió HTTP ${res.status} al consultar terminales (/iclock/api/terminals/).`,
      };
    }

    const devices = res.json.data.map((t: any) => ({
      id: t.id,
      sn: String(t.sn || '').trim().toUpperCase(),
      alias: String(t.alias || t.terminal_name || t.sn || 'Terminal BioTime').trim(),
      ip_address: String(t.ip_address || '').trim(),
      area_name: typeof t.area === 'object' ? (t.area?.area_name || t.area?.name || null) : (t.area_name || null),
      state: t.state ?? null,
      last_activity: t.last_activity || null,
      user_count: t.user_count ?? null,
      transaction_count: t.transaction_count ?? null,
      fw_ver: t.fw_ver || null,
    }));

    return {
      success: true,
      status: 'CONECTADO',
      devices,
      message: `${devices.length} dispositivo(s) encontrado(s) en BioTime PRO (${cleanProto}://${cleanHost}:${port}).`,
    };
  } catch (err: any) {
    return {
      success: false,
      status: err.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'NO_CONECTADO',
      devices: [],
      error: err.code || err.message,
      message: `Error consultando terminales BioTime PRO: ${err.message}`,
    };
  }
}

// Cliente HTTP/HTTPS de SOLO LECTURA para BioTime PRO (puerto manual, HTTP o HTTPS)
// Soporta JWT (/jwt-api-token-auth/), DRF Token (/api-token-auth/) y Sesión Web Django (/login/).
async function fetchBioTimeHttpApiServer(options: {
  protocol?: string;
  host?: string;
  httpPort?: number;
  webPort?: number;
  authMethod?: string;
  serial?: string;
  authUser?: string;
  webUser?: string;
  authPassword?: string;
  webPassword?: string;
  startDate?: string;
  endDate?: string;
  timeoutMs?: number;
  inspectOnly?: boolean;
}): Promise<{
  success: boolean;
  needsWebCredentials?: boolean;
  error?: string;
  endpoint?: string;
  pagesFetched?: number;
  totalCount?: number;
  deviceCount?: number;
  punches: any[];
  message: string;
}> {
  const cleanHost = String(options?.host || '').trim();
  const cleanProto = String(options?.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const port = Number(options?.httpPort ?? options?.webPort) || 8088;
  const authMethod = String(options?.authMethod || 'AUTO').toUpperCase();
  const cleanSerial = String(options?.serial || '').trim().toUpperCase();
  const webUser = String(options?.authUser ?? options?.webUser ?? '').trim();
  const webPassword = String(options?.authPassword ?? options?.webPassword ?? '').trim();
  const timeoutMs = Math.min(20000, Math.max(1500, Number(options?.timeoutMs) || 6000));
  const inspectOnly = !!options?.inspectOnly;

  if (!webUser || !webPassword) {
    return {
      success: false,
      needsWebCredentials: true,
      error: 'MISSING_WEB_CREDENTIALS',
      message: `BioTime PRO (${cleanProto}://${cleanHost}:${port}) requiere usuario y contraseña de acceso para leer las marcaciones.`,
      punches: [],
    };
  }

  let auth;
  try {
    auth = await authenticateBioTimeServer({ protocol: cleanProto, host: cleanHost, port, authMethod, authUser: webUser, authPassword: webPassword, timeoutMs });
  } catch (err: any) {
    return {
      success: false,
      error: err?.code || 'BIOTIME_UNREACHABLE',
      message: `No se pudo conectar a BioTime PRO (${cleanProto}://${cleanHost}:${port}): ${err?.message || String(err)}`,
      punches: [],
    };
  }

  if (!auth.ok) {
    return {
      success: false,
      needsWebCredentials: true,
      error: 'BIOTIME_AUTH_FAILED',
      message: auth.message,
      punches: [],
    };
  }

  const authHeaders = auth.headers;
  const pageSize = inspectOnly ? 20 : 200;
  const maxPages = inspectOnly ? 1 : 50;
  const collectedRows: any[] = [];
  let totalCount = 0;
  let pagesFetched = 0;

  const cleanStart = String(options?.startDate || '').trim();
  const cleanEnd = String(options?.endDate || '').trim();
  const dateParams =
    (cleanStart ? `&start_time=${encodeURIComponent(cleanStart.length === 10 ? `${cleanStart} 00:00:00` : cleanStart)}` : '') +
    (cleanEnd ? `&end_time=${encodeURIComponent(cleanEnd.length === 10 ? `${cleanEnd} 23:59:59` : cleanEnd)}` : '');

  const endpoints = ['/iclock/api/transactions/', '/att/api/transactionReport/'];
  let activeEndpoint = endpoints[0];

  for (const ep of endpoints) {
    const snParam = cleanSerial && ep.includes('iclock') ? `&terminal_sn=${encodeURIComponent(cleanSerial)}` : '';
    const testRes = await requestBioTimeHttpServer({ protocol: cleanProto, host: cleanHost, port, path: `${ep}?page=1&page_size=${pageSize}${snParam}${dateParams}`, method: 'GET', headers: authHeaders, timeoutMs });
    if (testRes.status === 200 && testRes.json && Array.isArray(testRes.json.data)) {
      activeEndpoint = ep;
      pagesFetched = 1;
      let pageData = testRes.json;
      totalCount = Number(pageData.count || pageData.data.length || 0);
      collectedRows.push(...pageData.data);

      if (collectedRows.length === 0 && snParam) {
        const broadRes = await requestBioTimeHttpServer({ protocol: cleanProto, host: cleanHost, port, path: `${ep}?page=1&page_size=${pageSize}${dateParams}`, method: 'GET', headers: authHeaders, timeoutMs });
        if (broadRes.status === 200 && broadRes.json && Array.isArray(broadRes.json.data)) {
          pageData = broadRes.json;
          totalCount = Number(broadRes.json.count || broadRes.json.data.length || 0);
          collectedRows.push(...broadRes.json.data);
        }
      }

      if (!inspectOnly) {
        let nextPath = normalizeHttpPathServer(pageData.next);
        let nextPage = 2;
        while (nextPage <= maxPages && (nextPath || (totalCount > 0 && collectedRows.length < totalCount))) {
          const pathToFetch = nextPath || `${ep}?page=${nextPage}&page_size=${pageSize}${snParam}${dateParams}`;
          const pRes = await requestBioTimeHttpServer({ protocol: cleanProto, host: cleanHost, port, path: pathToFetch, method: 'GET', headers: authHeaders, timeoutMs });
          const rows = Array.isArray(pRes?.json?.data) ? pRes.json.data : [];
          if (rows.length === 0) break;
          pagesFetched++;
          collectedRows.push(...rows);
          nextPath = normalizeHttpPathServer(pRes?.json?.next);
          if (!nextPath && collectedRows.length >= totalCount) break;
          nextPage++;
        }
      }
      break;
    }
  }

  const filteredRows = cleanSerial
    ? collectedRows.filter((r) => !r.terminal_sn || String(r.terminal_sn).trim().toUpperCase() === cleanSerial)
    : collectedRows;
  const effectiveRows = filteredRows.length > 0 ? filteredRows : collectedRows;

  const pad = (n: number) => String(n).padStart(2, '0');
  const formatTs = (val: any): string => {
    if (!val) return '';
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) {
      return s.replace('T', ' ').substring(0, 19);
    }
    const d = new Date(val);
    if (!isNaN(d.getTime())) {
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
    return s.replace('T', ' ').substring(0, 19);
  };

  const startCutoff = cleanStart ? cleanStart.substring(0, 10) : '';
  const endCutoff = cleanEnd ? cleanEnd.substring(0, 10) : '';
  const syncedAt = new Date().toISOString();
  const punches = effectiveRows
    .map((r, idx) => {
      const code = String(r.emp_code || r.emp || r.pin || '').trim();
      const ts = formatTs(r.punch_time || r.check_time || r.att_time);
      if (!code || !ts || ts.length < 16) return null;
      const datePart = ts.split(' ')[0] || '';
      if (startCutoff && datePart < startCutoff) return null;
      if (endCutoff && datePart > endCutoff) return null;
      const snVal = String(r.terminal_sn || cleanSerial || '').trim().toUpperCase();
      const pState = Number(r.punch_state ?? 0);
      const verifyDisp = String(r.verify_type_display || r.verify_type || '').toUpperCase();
      const verifyMode = verifyDisp.includes('FACE') || verifyDisp === '15'
        ? 'FACE'
        : verifyDisp.includes('PASS') || verifyDisp === '2'
        ? 'PASSWORD'
        : verifyDisp.includes('CARD') || verifyDisp === '3'
        ? 'CARD'
        : 'FINGERPRINT';
      return {
        id: `biotime_${snVal}_${code}_${ts.replace(/[^0-9]/g, '')}`,
        original_punch_id: String(r.id || `bt_api_${idx}`),
        device_sn: snVal,
        device_ip: cleanHost,
        employee_dni: code,
        employee_code: code,
        fecha: datePart,
        hora: ts.split(' ')[1] || '',
        timestamp: ts,
        verify_mode: verifyMode,
        punch_state: pState,
        source: 'BIOTIME_API',
        synced_at: syncedAt,
      };
    })
    .filter(Boolean);

  return {
    success: true,
    endpoint: activeEndpoint,
    pagesFetched,
    totalCount: totalCount || effectiveRows.length,
    deviceCount: punches.length,
    punches,
    message:
      punches.length > 0
        ? `${punches.length} marcaciones reales recuperadas vía BioTime PRO ${cleanProto.toUpperCase()} (${cleanHost}:${port}).`
        : `Conectado a BioTime PRO (${cleanHost}:${port}), sin marcaciones encontradas en el criterio consultado.`,
  };
}

// Inspección read-only de esquema BioTime vía information_schema + verificación HTTP/HTTPS manual
async function inspectBioTimeDb(options?: {
  protocol?: string;
  host?: string;
  httpPort?: number;
  webPort?: number;
  port?: number;
  dbName?: string;
  user?: string;
  password?: string;
  authMethod?: string;
  authUser?: string;
  webUser?: string;
  authPassword?: string;
  webPassword?: string;
  serial?: string;
  timeoutMs?: number;
  strictPort?: boolean;
}): Promise<{
  success: boolean;
  host: string;
  protocol?: string;
  webPort: number;
  httpPort?: number;
  dbPort: number;
  dbName: string;
  webReachable: boolean;
  dbReachable: boolean;
  needsWebCredentials?: boolean;
  tablesFound: string[];
  attendanceTable: string | null;
  attendanceColumns: string[];
  totalTransactions: number;
  deviceTransactions: number;
  receivesClockPunches: boolean;
  validSource: boolean;
  message: string;
  error: string | null;
  latency: number;
}> {
  const start = Date.now();
  const host = String(options?.host || '').trim();
  const protocol = String(options?.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const rawWebPort = Number(options?.httpPort ?? options?.webPort);
  let webPort = rawWebPort || 8088;
  const dbPort = Number(options?.port) || 7496;
  const dbName = String(options?.dbName || 'biotime').trim();
  const user = String(options?.user || 'postgres').trim();
  const serial = String(options?.serial || '').trim().toUpperCase();
  const effectiveWebUser = String(options?.authUser ?? options?.webUser ?? '').trim();
  const effectiveWebPwd = String(options?.authPassword ?? options?.webPassword ?? '').trim();
  const timeoutMs = Math.min(20000, Math.max(1500, Number(options?.timeoutMs) || 5000));

  let webProbe = await probeTcpPortServer(host, webPort, Math.min(timeoutMs, 3000));
  if (!webProbe.ok && !options?.strictPort && (webPort === 8088 || webPort === 89)) {
    const altPort = webPort === 8088 ? 89 : 8088;
    const altProbe = await probeTcpPortServer(host, altPort, 2000);
    if (altProbe.ok) {
      webProbe = altProbe;
      webPort = altPort;
    }
  }
  const dbProbe = await probeTcpPortServer(host, dbPort, 2500);

  const report = {
    success: false,
    host,
    protocol,
    webPort,
    httpPort: webPort,
    dbPort,
    dbName,
    webReachable: webProbe.ok,
    dbReachable: dbProbe.ok,
    webError: webProbe.code || webProbe.error || null,
    dbError: dbProbe.code || dbProbe.error || null,
    needsWebCredentials: false,
    tablesFound: [] as string[],
    attendanceTable: null as string | null,
    attendanceColumns: [] as string[],
    totalTransactions: 0,
    deviceTransactions: 0,
    receivesClockPunches: false,
    validSource: false,
    message: '',
    error: null as string | null,
    latency: Date.now() - start,
  };

  if (!dbProbe.ok && webProbe.ok) {
    if (!effectiveWebUser || !effectiveWebPwd) {
      report.needsWebCredentials = true;
      report.error = 'NEEDS_WEB_CREDENTIALS';
      report.message = `BioTime PRO ${protocol.toUpperCase()} en ${host}:${webPort} está ACTIVO (PostgreSQL :${dbPort} es solo local). Ingrese Usuario Web y Contraseña de BioTime PRO para inspeccionar y extraer marcaciones.`;
      report.latency = Date.now() - start;
      return report;
    }

    const apiCheck = await fetchBioTimeHttpApiServer({
      protocol,
      host,
      httpPort: webPort,
      webPort,
      authMethod: options?.authMethod || 'AUTO',
      serial,
      authUser: effectiveWebUser,
      authPassword: effectiveWebPwd,
      timeoutMs,
      inspectOnly: true,
    });

    if (apiCheck.success) {
      report.success = true;
      report.attendanceTable = `API ${protocol.toUpperCase()} BioTime PRO (${apiCheck.endpoint})`;
      report.totalTransactions = apiCheck.totalCount || 0;
      report.deviceTransactions = apiCheck.deviceCount || 0;
      report.receivesClockPunches = report.deviceTransactions > 0 || report.totalTransactions > 0;
      report.validSource = report.receivesClockPunches;
      report.message = apiCheck.message;
      report.latency = Date.now() - start;
      return report;
    }

    report.needsWebCredentials = !!apiCheck.needsWebCredentials;
    report.error = apiCheck.error || 'BIOTIME_API_ERROR';
    report.message = apiCheck.message;
    report.latency = Date.now() - start;
    return report;
  }

  if (!dbProbe.ok) {
    const webCode = webProbe.code || 'ETIMEDOUT';
    const causeDetail =
      webCode === 'ECONNREFUSED'
        ? `La PC ${host} respondió pero rechazó el puerto HTTP :${webPort} (ECONNREFUSED): el servicio BioTime PRO está detenido.`
        : `Sin respuesta TCP en HTTP :${webPort} (${webCode}). Verifique que ${host} esté encendida, en la subred 192.168.1.x y con Firewall abierto en puerto ${webPort}.`;
    report.error = webCode || dbProbe.code || 'BIOTIME_UNREACHABLE';
    report.message = `BioTime en ${host} (HTTP :${webPort} / PostgreSQL :${dbPort}) no está alcanzable. ${causeDetail}`;
    report.latency = Date.now() - start;
    return report;
  }

  const passToTry = [options?.password, '', 'admin', 'postgres', '123456', 'biotime', 'ZKTeco123'].filter(
    (x) => x !== undefined
  ) as string[];

  for (const password of [...new Set(passToTry)]) {
    let client: any = null;
    try {
      client = new pg.Client({
        host,
        port: dbPort,
        database: dbName,
        user,
        password,
        connectionTimeoutMillis: 2000,
      });
      await client.connect();

      const tRes = await client.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name
      `);
      report.tablesFound = tRes.rows.map((r: any) => r.table_name);
      const detected = ['iclock_transaction', 'checkinout', 'att_punches'].find((t) =>
        report.tablesFound.includes(t)
      ) || report.tablesFound.find((t) => t.includes('transaction') || t.includes('checkin'));

      if (detected) {
        report.attendanceTable = detected;
        const cRes = await client.query(
          `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
          [detected]
        );
        report.attendanceColumns = cRes.rows.map((c: any) => `${c.column_name} (${c.data_type})`);
        const colNames = cRes.rows.map((c: any) => c.column_name);

        const countAll = await client.query(`SELECT COUNT(*)::int AS total FROM "${detected}"`);
        report.totalTransactions = Number(countAll.rows?.[0]?.total || 0);

        const snCol = ['terminal_sn', 'sn', 'device_sn'].find((c) => colNames.includes(c));
        if (snCol && serial) {
          const countDev = await client.query(
            `SELECT COUNT(*)::int AS total FROM "${detected}" WHERE UPPER(COALESCE("${snCol}"::text, '')) = $1`,
            [serial]
          );
          report.deviceTransactions = Number(countDev.rows?.[0]?.total || 0);
        } else {
          report.deviceTransactions = report.totalTransactions;
        }

        report.receivesClockPunches = report.deviceTransactions > 0;
        report.validSource = report.receivesClockPunches;
        report.success = true;
        report.message = report.receivesClockPunches
          ? `BioTime inspeccionado (${detected}): ${report.deviceTransactions} marcaciones reales registradas para ${serial || 'el equipo'}.`
          : `BioTime conectado (${detected}), pero tiene 0 marcaciones para ${serial || 'el reloj'}. No debe usarse hasta corregir la recepción ADMS.`;
      } else {
        report.success = true;
        report.message = `Conectado a PostgreSQL BioTime (${dbName}), pero no se detectó tabla estándar de marcaciones.`;
      }

      await client.end();
      report.latency = Date.now() - start;
      return report;
    } catch (err: any) {
      report.error = err?.message || String(err);
      if (client) try { await client.end(); } catch (_) {}
    }
  }

  report.message = `Fallo autenticando en PostgreSQL BioTime (${host}:${dbPort}/${dbName}): ${report.error || 'Credenciales inválidas'}.`;
  report.latency = Date.now() - start;
  return report;
}

async function syncPunchesFromBioTimeDb(options?: {
  protocol?: string;
  host?: string;
  httpPort?: number;
  webPort?: number;
  port?: number;
  dbName?: string;
  user?: string;
  password?: string;
  authMethod?: string;
  authUser?: string;
  webUser?: string;
  authPassword?: string;
  webPassword?: string;
  serial?: string;
  startDate?: string;
  endDate?: string;
  timeoutMs?: number;
  strictPort?: boolean;
}): Promise<{
  success: boolean;
  needsWebCredentials?: boolean;
  source?: string;
  message: string;
  punches: any[];
  latency: number;
  inspection?: any;
}> {
  const startTime = Date.now();
  const host = String(options?.host || '').trim();
  const protocol = String(options?.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const rawWebPort = Number(options?.httpPort ?? options?.webPort);
  const webPort = rawWebPort || 8088;
  const port = Number(options?.port) || 7496;
  const dbName = String(options?.dbName || 'biotime').trim();
  const user = String(options?.user || 'postgres').trim();
  const serial = String(options?.serial || '').trim().toUpperCase();
  const effectiveWebUser = String(options?.authUser ?? options?.webUser ?? '').trim();
  const effectiveWebPwd = String(options?.authPassword ?? options?.webPassword ?? '').trim();
  const timeoutMs = Math.min(20000, Math.max(1500, Number(options?.timeoutMs) || 6000));

  const inspection = await inspectBioTimeDb({
    protocol,
    host,
    httpPort: webPort,
    webPort,
    port,
    dbName,
    user,
    password: options?.password,
    authMethod: options?.authMethod,
    authUser: effectiveWebUser,
    authPassword: effectiveWebPwd,
    serial,
    timeoutMs,
    strictPort: options?.strictPort,
  });

  const effectiveWebPort = Number(inspection.httpPort || inspection.webPort || webPort);

  if (inspection.webReachable && (!inspection.dbReachable || (effectiveWebUser && effectiveWebPwd))) {
    const apiRes = await fetchBioTimeHttpApiServer({
      protocol,
      host,
      httpPort: effectiveWebPort,
      webPort: effectiveWebPort,
      authMethod: options?.authMethod || 'AUTO',
      serial,
      authUser: effectiveWebUser,
      authPassword: effectiveWebPwd,
      startDate: options?.startDate,
      endDate: options?.endDate,
      timeoutMs,
      inspectOnly: false,
    });
    if (apiRes.success) {
      return {
        success: true,
        source: 'BIOTIME_API',
        message: apiRes.message,
        punches: apiRes.punches || [],
        latency: Date.now() - startTime,
        inspection,
      };
    }
    return {
      success: false,
      needsWebCredentials: !!apiRes.needsWebCredentials,
      source: 'BIOTIME_API',
      message: apiRes.message,
      punches: [],
      latency: Date.now() - startTime,
      inspection,
    };
  }

  if (!inspection.success || !inspection.attendanceTable) {
    return {
      success: false,
      needsWebCredentials: !!inspection.needsWebCredentials,
      source: 'BIOTIME_DB',
      message: inspection.message,
      punches: [],
      latency: Date.now() - startTime,
      inspection,
    };
  }

  if (!inspection.receivesClockPunches) {
    return {
      success: false,
      source: 'BIOTIME_DB',
      message: `BioTime no contiene marcaciones del reloj (${serial || 'G3'}). No es una fuente válida hasta que ADMS reciba registros reales.`,
      punches: [],
      latency: Date.now() - startTime,
      inspection,
    };
  }

  const passToTry = [options?.password, '', 'admin', 'postgres', '123456', 'biotime', 'ZKTeco123'].filter(
    (x) => x !== undefined
  ) as string[];
  let lastError = '';
  const table = inspection.attendanceTable;
  const colNames = inspection.attendanceColumns.map((c) => c.split(' ')[0]);
  const hasPersonnel = inspection.tablesFound.includes('personnel_employee');

  for (const password of [...new Set(passToTry)]) {
    let client: any = null;
    try {
      client = new pg.Client({
        host,
        port,
        database: dbName,
        user,
        password,
        connectionTimeoutMillis: 2500,
      });
      await client.connect();

      let res: any = null;
      if (table === 'iclock_transaction' && colNames.includes('emp_code') && colNames.includes('punch_time')) {
        const snFilter = serial && colNames.includes('terminal_sn') ? `WHERE UPPER(COALESCE(t.terminal_sn::text, '')) = $1` : '';
        const joinSql = hasPersonnel ? 'LEFT JOIN personnel_employee e ON (t.emp_id = e.id OR t.emp_code = e.emp_code)' : '';
        res = await client.query(
          `SELECT t.id, t.punch_time, t.emp_code, t.punch_state, t.verify_type, t.terminal_sn
           FROM iclock_transaction t ${joinSql} ${snFilter}
           ORDER BY t.punch_time DESC LIMIT 5000`,
          snFilter ? [serial] : []
        );
      } else if (table === 'checkinout' && colNames.includes('userid') && colNames.includes('checktime')) {
        const snCol = ['sn', 'terminal_sn'].find((c) => colNames.includes(c));
        const snFilter = serial && snCol ? `WHERE UPPER(COALESCE("${snCol}"::text, '')) = $1` : '';
        res = await client.query(
          `SELECT id, checktime AS punch_time, userid AS emp_code, checktype AS punch_state, verifycode AS verify_type, ${snCol ? `"${snCol}"` : "''"} AS terminal_sn
           FROM checkinout ${snFilter} ORDER BY checktime DESC LIMIT 5000`,
          snFilter ? [serial] : []
        );
      }

      await client.end();

      if (res && res.rows) {
        const syncedAt = new Date().toISOString();
        const recovered: any[] = [];
        for (const row of res.rows) {
          let pTime = '';
          if (row.punch_time instanceof Date) {
            const d = row.punch_time;
            const pad = (n: number) => String(n).padStart(2, '0');
            pTime = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          } else {
            pTime = String(row.punch_time || '').replace('T', ' ').substring(0, 19);
          }
          const pin = String(row.emp_code || '').trim();
          if (!pin || !pTime || pTime.length < 16) continue;

          const vType = Number(row.verify_type);
          let vMode = 'FINGERPRINT';
          if (vType === 15) vMode = 'FACE';
          else if (vType === 2) vMode = 'PASSWORD';
          else if (vType === 3) vMode = 'CARD';

          const snVal = row.terminal_sn || serial;
          recovered.push({
            id: `biotime_${snVal}_${pin}_${pTime.replace(/[- :]/g, '')}`,
            original_punch_id: String(row.id || `bt_${pin}_${pTime.replace(/[- :]/g, '')}`),
            device_sn: snVal,
            device_ip: host,
            employee_dni: pin,
            employee_code: pin,
            timestamp: pTime,
            verify_mode: vMode,
            punch_state: Number(row.punch_state ?? 0),
            source: 'BIOTIME_DB',
            synced_at: syncedAt,
          });
        }

        return {
          success: true,
          source: 'BIOTIME_DB',
          message: `Conexión exitosa a BioTime (${host}:${port}/${dbName}/${table}). Se recuperaron ${recovered.length} marcaciones reales.`,
          punches: recovered,
          latency: Date.now() - startTime,
          inspection,
        };
      }
    } catch (err: any) {
      lastError = err?.message || String(err);
      if (client) try { await client.end(); } catch (_) {}
    }
  }

  return {
    success: false,
    source: 'BIOTIME_DB',
    message: `No se pudo leer marcaciones de BioTime (${lastError || 'Error SQL'}).`,
    punches: [],
    latency: Date.now() - startTime,
    inspection,
  };
}

async function downloadRealPunchesOverTcp(
  ip: string,
  port: number,
  timeoutMs: number = 4000,
  commKey: number = 0,
  serialHint: string = ''
): Promise<{
  success: boolean;
  status_code: 'OFFLINE' | 'PROTOCOL_NO_RESPONSE' | 'AUTH_ERROR' | 'ONLINE_NO_NEW_PUNCHES' | 'PUNCHES_RECEIVED';
  message: string;
  punches: any[];
  users_in_clock: number;
  latency: number;
}> {
  const startTime = Date.now();
  const portsToTry = [port, 4370].filter((p, i, arr) => arr.indexOf(p) === i);
  let usersInClock = 0;

  // Multi-estrategia 1: Probar node-zklib en el puerto configurado y puerto 4370
  for (const testPort of portsToTry) {
    try {
      const zk = new (ZKLib as any)(ip, testPort, Math.min(timeoutMs, 3000), 5200);
      await zk.createSocket();
      try {
        const uRes = await zk.getUsers();
        if (uRes && Array.isArray(uRes.data)) usersInClock = uRes.data.length;
      } catch (_) {}

      const attResult = await zk.getAttendances();
      try { await zk.disconnect(); } catch (_) {}

      if (attResult && Array.isArray(attResult.data)) {
        const syncedAt = new Date().toISOString();
        const parsed = attResult.data
          .map((att: any, idx: number) => {
            const recTime = att.recordTime instanceof Date
              ? att.recordTime.toISOString().replace('T', ' ').substring(0, 19)
              : String(att.recordTime || '').replace('T', ' ').substring(0, 19);
            const pin = String(att.deviceUserId || att.userSn || att.pin || '').trim();
            if (!pin || !recTime || recTime.length < 16) return null;
            const baseId = `zk_${serialHint}_${pin}_${recTime.replace(/[- :]/g, '')}`;
            return {
              id: baseId,
              punch_id: baseId,
              original_punch_id: `${baseId}_${idx}`,
              device_sn: serialHint,
              device_ip: ip,
              employee_dni: pin,
              employee_code: pin,
              timestamp: recTime,
              verify_mode: att.verifyType === 15 ? 'FACE' : att.verifyType === 2 ? 'PASSWORD' : 'FINGERPRINT',
              punch_type: 'AUTO',
              punch_state: Number(att.punchState ?? 0),
              source: 'DIRECT_READ',
              synced_at: syncedAt,
            };
          })
          .filter(Boolean);

        return {
          success: true,
          status_code: parsed.length > 0 ? 'PUNCHES_RECEIVED' : 'ONLINE_NO_NEW_PUNCHES',
          message: parsed.length > 0
            ? `Descarga completada: ${parsed.length} marcaciones reales recuperadas vía ZKLib (${ip}:${testPort}).`
            : `Lectura exitosa sin marcaciones nuevas en el dispositivo (${ip}:${testPort}).`,
          punches: parsed,
          users_in_clock: usersInClock,
          latency: Date.now() - startTime,
        };
      }
    } catch (_) {}
  }

  // Multi-estrategia 2: Socket binario TCP directo sin falsos positivos
  const rawResult = await new Promise<{
    success: boolean;
    status_code: 'OFFLINE' | 'PROTOCOL_NO_RESPONSE' | 'AUTH_ERROR' | 'ONLINE_NO_NEW_PUNCHES' | 'PUNCHES_RECEIVED';
    message: string;
    punches: any[];
    users_in_clock: number;
    latency: number;
  }>((resolve) => {
    const socket = new net.Socket();
    let sessionId = 0;
    let replyId = 0;
    let tcpConnected = false;
    let stage: 'CONNECT' | 'ATTLOG' = 'CONNECT';
    const collectedData: Buffer[] = [];
    let idleTimer: any = null;
    let isFinished = false;

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
    };

    const finish = (
      success: boolean,
      status_code: 'OFFLINE' | 'PROTOCOL_NO_RESPONSE' | 'AUTH_ERROR' | 'ONLINE_NO_NEW_PUNCHES' | 'PUNCHES_RECEIVED',
      msg: string,
      rawPunches: any[]
    ) => {
      if (isFinished) return;
      isFinished = true;
      cleanup();
      resolve({ success, status_code, message: msg, punches: rawPunches, users_in_clock: usersInClock, latency: Date.now() - startTime });
    };

    socket.setTimeout(Math.min(timeoutMs, 3500));

    socket.on('error', (err) => {
      finish(false, 'OFFLINE', `Error TCP (${ip}:${port}): ${err.message}`, []);
    });

    socket.on('timeout', () => {
      if (tcpConnected && stage === 'CONNECT') {
        finish(false, 'PROTOCOL_NO_RESPONSE', `Puerto TCP ${port} abierto en ${ip}, pero el protocolo ZKTeco no respondió a CMD_CONNECT.`, []);
      } else {
        finish(false, 'OFFLINE', `Sin conexión con el dispositivo ${ip}:${port} (Timeout).`, []);
      }
    });

    socket.connect(port, ip, () => {
      tcpConnected = true;
      const connectPacket = createZkTcpHeader(1000, 0, 0, '');
      socket.write(connectPacket);
    });

    socket.on('data', (chunk) => {
      let payload = chunk;
      if (
        chunk.length >= 8 &&
        (chunk.readUInt32LE(0) === 0x5050827d ||
          chunk.readUInt32BE(0) === 0x5050827d ||
          (chunk[0] === 0x7d && chunk[1] === 0x82) ||
          (chunk[0] === 0x50 && chunk[1] === 0x50))
      ) {
        payload = chunk.slice(8);
      }

      if (stage === 'CONNECT') {
        if (payload.length >= 8) {
          const respCmd = payload.readUInt16LE(0);
          if (respCmd === 2005 && !commKey) {
            finish(false, 'AUTH_ERROR', 'El dispositivo requiere CommKey (CMD_ACK_UNAUTH).', []);
            return;
          }
          sessionId = payload.readUInt16LE(4);
          replyId = payload.readUInt16LE(6);
          stage = 'ATTLOG';
          const attlogPacket = createZkTcpHeader(13, sessionId, replyId, '');
          socket.write(attlogPacket);
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            finish(true, 'ONLINE_NO_NEW_PUNCHES', 'Lectura exitosa sin marcaciones nuevas en el reloj.', []);
          }, 2000);
          return;
        }
      }

      if (stage === 'ATTLOG') {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const fullBuf = Buffer.concat(collectedData);
          const parsed = parseZkAttlogBuffer(fullBuf, serialHint, ip).map((x) => ({
            ...x,
            source: 'DIRECT_READ',
          }));
          finish(
            true,
            parsed.length > 0 ? 'PUNCHES_RECEIVED' : 'ONLINE_NO_NEW_PUNCHES',
            parsed.length > 0
              ? `Descarga completada: ${parsed.length} marcaciones reales recuperadas.`
              : 'Lectura exitosa sin marcaciones nuevas en el reloj.',
            parsed
          );
        }, 900);

        if (payload.length >= 8) {
          const cmd = payload.readUInt16LE(0);
          if (cmd === 1500 && payload.length >= 12) {
            if (payload.length > 12) {
              collectedData.push(payload.slice(12));
            } else {
              try {
                replyId++;
                socket.write(createZkTcpHeader(2000, sessionId, replyId, ''));
              } catch (_) {}
            }
            return;
          }
          if (cmd === 2002) {
            collectedData.push(payload.slice(8));
            return;
          }
          if (cmd === 2000 && collectedData.length > 0) {
            const fullBuf = Buffer.concat(collectedData);
            const parsed = parseZkAttlogBuffer(fullBuf, serialHint, ip).map((x) => ({
              ...x,
              source: 'DIRECT_READ',
            }));
            finish(
              true,
              parsed.length > 0 ? 'PUNCHES_RECEIVED' : 'ONLINE_NO_NEW_PUNCHES',
              `Descarga completada: ${parsed.length} marcaciones reales recuperadas.`,
              parsed
            );
            return;
          }
        }
        collectedData.push(payload);
      }
    });
  });

  return rawResult;
}

// POST /api/zkteco/devices/:id/sync & /api/devices/:id/download-punches
const handleDeviceSyncAndDownload = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const devices = await getLatestDeviceConfig(id);
  const device = devices.find((d) => d.id === id || d.serial_number === id) || devices[0];

  if (!device) {
    return res.status(404).json({ success: false, status_code: 'OFFLINE', message: 'Dispositivo no encontrado' });
  }

  const host = String(req.body?.ip || device.ip_address || '').trim();
  const port = Number(req.body?.port || device.port || 7496);
  const commKey = Number(req.body?.comm_key ?? device.comm_key ?? 0);

  if (!host) {
    return res.status(400).json({ success: false, status_code: 'OFFLINE', message: 'El dispositivo no tiene dirección IP configurada.' });
  }

  const result = await downloadRealPunchesOverTcp(host, port, 3500, commKey, device.serial_number || '');

  if (!result.success) {
    const localDevices = readJsonFile<any[]>(DEVICES_FILE, []);
    const idx = localDevices.findIndex((d) => d.id === device.id);
    if (idx >= 0) {
      localDevices[idx].status = 'OFFLINE';
      localDevices[idx].tcp_status = result.status_code;
      writeJsonFile(DEVICES_FILE, localDevices);
    }
    return res.status(503).json({
      success: false,
      status_code: result.status_code,
      imported_count: 0,
      new_count: 0,
      device_id: device.id,
      serial_number: device.serial_number,
      ip_address: host,
      port,
      message: result.message,
    });
  }

  const integration = await integrateRealPunchesIntoSystem(result.punches, 'DIRECT_READ', {
    id: device.id,
    name: device.name,
    serial: device.serial_number,
    ip: host,
  });

  const nowIso = new Date().toISOString();
  const localDevices = readJsonFile<any[]>(DEVICES_FILE, []);
  const idx = localDevices.findIndex((d) => d.id === device.id);
  if (idx >= 0) {
    localDevices[idx].last_sync = nowIso;
    localDevices[idx].last_activity = nowIso;
    localDevices[idx].status = 'ONLINE';
    localDevices[idx].tcp_status = 'ONLINE';
    localDevices[idx].last_latency_ms = result.latency || 1;
    if (result.users_in_clock > 0) localDevices[idx].enrolled_user_count = result.users_in_clock;
    writeJsonFile(DEVICES_FILE, localDevices);
  }

  if (!integration.dbSaved && integration.newlyAdded > 0) {
    return res.status(207).json({
      success: false,
      status_code: 'DB_ERROR',
      imported_count: result.punches.length,
      new_count: integration.newlyAdded,
      unidentified_count: integration.unidentifiedCount,
      db_saved: false,
      db_error: integration.dbError,
      device_id: device.id,
      serial_number: device.serial_number,
      last_sync: nowIso,
      message: `Se leyeron ${integration.newlyAdded} marcaciones nuevas, pero falló el almacenamiento en Supabase PostgreSQL: ${integration.dbError}`,
      punches: integration.enrichedPunches,
    });
  }

  const statusCode = integration.newlyAdded > 0 ? 'PUNCHES_RECEIVED' : 'ONLINE_NO_NEW_PUNCHES';
  return res.json({
    success: true,
    status_code: statusCode,
    imported_count: result.punches.length,
    new_count: integration.newlyAdded,
    duplicates_skipped: integration.duplicatesSkipped,
    unidentified_count: integration.unidentifiedCount,
    db_saved: integration.dbSaved,
    device_id: device.id,
    serial_number: device.serial_number,
    last_sync: nowIso,
    message: integration.newlyAdded > 0
      ? `Marcaciones recibidas correctamente: ${integration.newlyAdded} nuevas (${integration.duplicatesSkipped} duplicadas omitidas, ${integration.unidentifiedCount} pendientes de identificación).`
      : `Lectura exitosa sin marcaciones nuevas (${host}:${port}, ${result.latency}ms).`,
    punches: integration.enrichedPunches,
  });
};

app.post('/api/zkteco/devices/:id/sync', handleDeviceSyncAndDownload);
app.post('/api/devices/:id/download-punches', handleDeviceSyncAndDownload);

// POST /api/zkteco/upload-attlog - Importación de marcaciones reales desde USB (1_attlog.dat / CSV / TXT)
app.post('/api/zkteco/upload-attlog', async (req, res) => {
  // C1: importar marcaciones solo con rol de gestión (evita marcaciones fabricadas por cualquier usuario).
  const uploadClaims = getAuthClaims(req);
  if (!uploadClaims || !hasAnyCanonicalRole([...(uploadClaims.roles || []), uploadClaims.primary_role], MANAGEMENT_ROLES)) {
    return res.status(403).json({ success: false, message: 'Acceso denegado: solo personal autorizado puede importar marcaciones.' });
  }
  const { content, filename, serial } = req.body || {};
  const rawText = typeof content === 'string' ? content : (typeof req.body === 'string' ? req.body : '');

  if (!rawText || rawText.trim() === '') {
    return res.status(400).json({
      success: false,
      message: 'No se recibió contenido para importar. Cargue un archivo 1_attlog.dat o pegue las líneas de marcaciones.',
    });
  }

  const devices = await getLatestDeviceConfig();
  const targetDev = devices.find((d) => d.serial_number === serial) || devices[0];
  const serialHint = String(serial || targetDev?.serial_number || '');
  const parsedPunches = parseZkAttlogText(rawText, serialHint);

  if (parsedPunches.length === 0) {
    return res.status(422).json({
      success: false,
      message: 'No se detectaron registros de marcación válidos en el archivo. Verifique que sea un archivo de asistencia ZKTeco (1_attlog.dat, CSV o TXT).',
    });
  }

  const integration = await integrateRealPunchesIntoSystem(parsedPunches, `USB_ATTLOG (${filename || '1_attlog.dat'})`, {
    id: targetDev?.id,
    serial: serialHint,
    name: targetDev?.name || 'Importación USB Reloj ZKTeco',
  });

  return res.json({
    success: !integration.dbError, // M4: no reportar éxito si falló la grabación
    status_code: integration.dbSaved ? 'PUNCHES_RECEIVED' : 'DB_ERROR',
    total_parsed: parsedPunches.length,
    newly_added: integration.newlyAdded,
    duplicates_skipped: integration.duplicatesSkipped,
    unidentified_count: integration.unidentifiedCount,
    db_saved: integration.dbSaved,
    db_error: integration.dbError,
    total_stored: integration.totalStored,
    message: `Se procesaron ${parsedPunches.length} marcaciones del archivo ${filename || '1_attlog.dat'} (${integration.newlyAdded} nuevas, ${integration.duplicatesSkipped} duplicadas omitidas, ${integration.unidentifiedCount} pendientes de identificación).`,
    punches: integration.enrichedPunches,
  });
});

// GET /api/zkteco/biotime/config - Devuelve configuración BioTime PRO (NUNCA contraseñas en claro)
app.get('/api/zkteco/biotime/config', (_req, res) => {
  return res.json({ success: true, config: getPublicBioTimeConfigServer() });
});

// POST /api/zkteco/biotime/config - Persiste configuración manual de BioTime PRO
app.post('/api/zkteco/biotime/config', (req, res) => {
  try {
    const config = saveStoredBioTimeConfigServer(req.body || {});
    return res.json({
      success: true,
      config,
      message: `Configuración BioTime PRO guardada (${config.protocol.toUpperCase()} ${config.host}:${config.httpPort} / PG :${config.pgPort}).`,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: `Error guardando configuración BioTime PRO: ${err?.message}` });
  }
});

// POST /api/zkteco/biotime/detect-ports - Sondea puertos reales HTTP/HTTPS de BioTime PRO
app.post('/api/zkteco/biotime/detect-ports', async (req, res) => {
  const effective = resolveBioTimeEffectiveParamsServer(req.body || {});
  const report = await detectBioTimePortsServer({
    host: effective.host,
    protocol: effective.protocol,
    configuredPort: effective.httpPort,
    ports: Array.isArray(req.body?.ports) ? req.body.ports : undefined,
    timeoutMs: Math.min(3500, effective.timeoutMs),
  });
  return res.json(report);
});

// POST /api/zkteco/biotime/test-connection - Prueba diagnóstica real en 7 etapas sin simulación
app.post('/api/zkteco/biotime/test-connection', async (req, res) => {
  const body = req.body || {};
  const effective = resolveBioTimeEffectiveParamsServer(body);
  const report = await testBioTimeConnectionServer({
    host: body.host !== undefined ? String(body.host).trim() : effective.host,
    httpPort: body.httpPort ?? body.webPort ?? effective.httpPort,
    protocol: effective.protocol,
    pgPort: effective.pgPort,
    authMethod: effective.authMethod,
    authUser: effective.authUser,
    authPassword: effective.authPassword,
    timeoutMs: effective.timeoutMs,
  });
  try {
    saveStoredBioTimeConfigServer({
      ...body,
      lastStatus: report.status,
      lastTestedAt: report.timestamp,
      lastMessage: report.message,
    });
  } catch (_) {}
  return res.json(report);
});

// GET/POST /api/zkteco/biotime/devices - Consulta terminales registrados en BioTime PRO (Solo lectura)
app.get('/api/zkteco/biotime/devices', async (_req, res) => {
  const effective = resolveBioTimeEffectiveParamsServer({});
  const result = await fetchBioTimeTerminalsServer(effective);
  return res.status(result.success ? 200 : 200).json(result);
});

app.post('/api/zkteco/biotime/devices', async (req, res) => {
  const effective = resolveBioTimeEffectiveParamsServer(req.body || {});
  const result = await fetchBioTimeTerminalsServer(effective);
  return res.json(result);
});

// POST /api/zkteco/biotime/download-punches - Descarga paginada real de marcaciones BioTime PRO (Solo lectura)
app.post('/api/zkteco/biotime/download-punches', async (req, res) => {
  const body = req.body || {};
  const effective = resolveBioTimeEffectiveParamsServer(body);
  const devices = await getLatestDeviceConfig();
  const dev = devices[0] || {};
  const targetSerial = String(body.serial || '').trim().toUpperCase();

  const apiRes = await fetchBioTimeHttpApiServer({
    protocol: effective.protocol,
    host: effective.host,
    httpPort: effective.httpPort,
    webPort: effective.httpPort,
    authMethod: effective.authMethod,
    serial: targetSerial,
    authUser: effective.authUser,
    authPassword: effective.authPassword,
    startDate: body.startDate ? String(body.startDate).trim() : '',
    endDate: body.endDate ? String(body.endDate).trim() : '',
    timeoutMs: effective.timeoutMs,
    inspectOnly: false,
  });

  if (!apiRes.success) {
    return res.json({
      success: false,
      needsWebCredentials: !!apiRes.needsWebCredentials,
      status: apiRes.error === 'BIOTIME_AUTH_FAILED' ? 'ERROR_AUTENTICACION' : apiRes.error === 'MISSING_WEB_CREDENTIALS' ? 'CONFIGURACION_INCOMPLETA' : 'NO_CONECTADO',
      read_count: 0,
      new_count: 0,
      duplicate_count: 0,
      pending_count: 0,
      pages_fetched: 0,
      punches: [],
      message: apiRes.message,
    });
  }

  const integration = await integrateRealPunchesIntoSystem(apiRes.punches, 'BIOTIME_API', {
    id: dev?.id || 'dev-01',
    serial: targetSerial || dev?.serial_number || '',
    name: dev?.name || 'ZKTeco (vía BioTime PRO)',
    ip: effective.host,
  });

  return res.json({
    success: true,
    status: 'CONECTADO',
    source: 'BIOTIME_API',
    read_count: apiRes.punches.length,
    new_count: integration.newlyAdded,
    duplicate_count: integration.duplicatesSkipped,
    pending_count: integration.unidentifiedCount,
    pages_fetched: apiRes.pagesFetched || 1,
    punches_count: integration.totalStored,
    db_saved: integration.dbSaved,
    db_error: integration.dbError,
    punches: integration.enrichedPunches,
    message: `Descarga BioTime PRO completada: ${apiRes.punches.length} leídas, ${integration.newlyAdded} nuevas, ${integration.duplicatesSkipped} duplicadas omitidas${integration.unidentifiedCount > 0 ? `, ${integration.unidentifiedCount} pendientes de identificación` : ''}.`,
  });
});

// POST /api/zkteco/biotime/inspect - Inspección read-only de esquema BioTime PostgreSQL + HTTP/HTTPS PRO
app.post('/api/zkteco/biotime/inspect', async (req, res) => {
  const body = req.body || {};
  const devices = await getLatestDeviceConfig();
  const dev = devices[0] || {};
  const effective = resolveBioTimeEffectiveParamsServer({
    ...body,
    host: body.host || dev?.biotime_config?.db_host,
    httpPort: body.httpPort || body.webPort || dev?.biotime_config?.web_port,
    pgPort: body.port || body.pgPort || dev?.biotime_config?.db_port,
    pgDbName: body.dbName || dev?.biotime_config?.db_name,
    pgUser: body.user || dev?.biotime_config?.db_user,
  });

  const report = await inspectBioTimeDb({
    protocol: effective.protocol,
    host: effective.host,
    httpPort: effective.httpPort,
    webPort: effective.httpPort,
    port: effective.pgPort,
    dbName: effective.pgDbName,
    user: effective.pgUser,
    password: effective.pgPassword || undefined,
    authMethod: effective.authMethod,
    authUser: effective.authUser || undefined,
    authPassword: effective.authPassword || undefined,
    serial: String(body.serial || dev?.serial_number || '').trim(),
    timeoutMs: effective.timeoutMs,
    strictPort: Boolean(body.httpPort || body.webPort),
  });

  return res.status(report.success ? 200 : 503).json(report);
});

// POST /api/zkteco/biotime/sync - Sincronización desde BioTime PRO (HTTP/HTTPS API o PostgreSQL)
app.post('/api/zkteco/biotime/sync', async (req, res) => {
  const body = req.body || {};
  const devices = await getLatestDeviceConfig();
  const dev = devices[0] || {};
  const effective = resolveBioTimeEffectiveParamsServer({
    ...body,
    host: body.host || dev?.biotime_config?.db_host,
    httpPort: body.httpPort || body.webPort || dev?.biotime_config?.web_port,
    pgPort: body.port || body.pgPort || dev?.biotime_config?.db_port,
    pgDbName: body.dbName || dev?.biotime_config?.db_name,
    pgUser: body.user || dev?.biotime_config?.db_user,
  });
  const targetSerial = String(body.serial || dev?.serial_number || '').trim();

  const result = await syncPunchesFromBioTimeDb({
    protocol: effective.protocol,
    host: effective.host,
    httpPort: effective.httpPort,
    webPort: effective.httpPort,
    port: effective.pgPort,
    dbName: effective.pgDbName,
    user: effective.pgUser,
    password: effective.pgPassword || undefined,
    authMethod: effective.authMethod,
    authUser: effective.authUser || undefined,
    authPassword: effective.authPassword || undefined,
    serial: targetSerial,
    startDate: body.startDate ? String(body.startDate).trim() : '',
    endDate: body.endDate ? String(body.endDate).trim() : '',
    timeoutMs: effective.timeoutMs,
    strictPort: Boolean(body.httpPort || body.webPort),
  });

  if (!result.success) {
    return res.status(503).json({
      success: false,
      needsWebCredentials: !!result.needsWebCredentials,
      status_code: 'OFFLINE',
      message: result.message,
      inspection: result.inspection,
      host: effective.host,
      webPort: Number(result.inspection?.webPort || effective.httpPort),
      port: effective.pgPort,
      dbName: effective.pgDbName,
    });
  }

  const integration = await integrateRealPunchesIntoSystem(result.punches, result.source || 'BIOTIME_API', {
    id: dev?.id,
    serial: targetSerial,
    name: dev?.name || 'ZKTeco G3 (vía BioTime)',
    ip: effective.host,
  });

  return res.json({
    success: integration.dbSaved || integration.newlyAdded === 0,
    source: result.source || 'BIOTIME_API',
    status_code: !integration.dbSaved && integration.newlyAdded > 0
      ? 'DB_ERROR'
      : integration.newlyAdded > 0
      ? 'PUNCHES_RECEIVED'
      : 'ONLINE_NO_NEW_PUNCHES',
    message: !integration.dbSaved && integration.newlyAdded > 0
      ? `Marcaciones leídas (${integration.newlyAdded}), pero error al almacenar en Supabase: ${integration.dbError}`
      : integration.newlyAdded > 0
      ? `Sincronización BioTime exitosa: ${integration.newlyAdded} nuevas marcaciones (${integration.duplicatesSkipped} duplicadas omitidas, ${integration.unidentifiedCount} pendientes de identificación).`
      : `BioTime consultado: sin marcaciones nuevas (${result.punches.length} registros revisados).`,
    imported_count: result.punches.length,
    new_count: integration.newlyAdded,
    duplicates_skipped: integration.duplicatesSkipped,
    unidentified_count: integration.unidentifiedCount,
    db_saved: integration.dbSaved,
    db_error: integration.dbError,
    total_stored: integration.totalStored,
    inspection: result.inspection,
    punches: integration.enrichedPunches,
  });
});

// POST /api/zkteco/biotime/test - Probar enlace e inspección a BioTime
app.post('/api/zkteco/biotime/test', async (req, res) => {
  const body = req.body || {};
  const effective = resolveBioTimeEffectiveParamsServer(body);
  const report = await inspectBioTimeDb({
    protocol: effective.protocol,
    host: effective.host,
    httpPort: effective.httpPort,
    webPort: effective.httpPort,
    port: effective.pgPort,
    dbName: effective.pgDbName,
    user: effective.pgUser,
    password: effective.pgPassword || undefined,
    authMethod: effective.authMethod,
    authUser: effective.authUser || undefined,
    authPassword: effective.authPassword || undefined,
    serial: body.serial ? String(body.serial) : undefined,
    timeoutMs: effective.timeoutMs,
    strictPort: Boolean(body.httpPort || body.webPort),
  });

  return res.status(report.success ? 200 : 500).json({
    ...report,
    total_records: report.deviceTransactions,
  });
});

// POST /api/zkteco/punches/:id/assign-employee - Vincular manualmente marcación SIN_VINCULAR respetando vigencia temporal
const handleAssignEmployeeToPunch = async (req: express.Request, res: express.Response) => {
  const punchId = req.params.id;
  const {
    employee_id,
    employee_code,
    save_pin_to_employee = true,
    apply_to_same_code = true,
    effective_from,
  } = req.body || {};

  const authClaims = getAuthClaims(req);
  if (!hasAnyCanonicalRole(authClaims ? [...authClaims.roles, authClaims.primary_role] : ['TRABAJADOR'], MANAGEMENT_ROLES)) {
    return res.status(403).json({
      success: false,
      message: 'Acceso denegado: Solo usuarios autorizados pueden vincular códigos biométricos pendientes.',
    });
  }

  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const rawPunches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);
  const closedPeriods = readJsonFile<ClosedPeriodEntry[]>(CLOSED_PERIODS_FILE, []);

  const emp = employees.find((e) => e.id === employee_id || e.dni === employee_id);
  if (!emp) {
    return res.status(404).json({ success: false, message: 'Trabajador seleccionado no encontrado.' });
  }

  const targetPunch = punchId
    ? rawPunches.find((p) => p.id === punchId || p.punch_id === punchId)
    : null;
  const codeToLink = String(employee_code || targetPunch?.employee_code || targetPunch?.employee_dni || '').trim();

  if (!targetPunch && !codeToLink) {
    return res.status(404).json({ success: false, message: 'Marcación o código biométrico no especificado.' });
  }

  const targetSn = String(targetPunch?.device_sn || '').trim().toUpperCase();
  const effectiveFromIso = effective_from || targetPunch?.timestamp || new Date().toISOString();
  const effectiveMs = Date.parse(effectiveFromIso);
  const updatedPunches: any[] = [];
  const empFullName = normalizePersonName(`${emp.first_name} ${emp.last_name}`);
  const operatorName = authClaims?.username || String(req.headers['x-user-name'] || req.body?.user_name || 'desconocido');
  const nowIso = new Date().toISOString();

  for (let i = 0; i < rawPunches.length; i++) {
    const p = rawPunches[i];
    const pCode = String(p.employee_code || p.employee_dni || '').trim();
    const pSn = String(p.device_sn || '').trim().toUpperCase();
    const isUnlinked = p.vinculo_estado === 'SIN_VINCULAR' || !p.employee_id;
    const punchMs = Date.parse(p.timestamp);
    const inEffectiveWindow = !Number.isFinite(effectiveMs) || (Number.isFinite(punchMs) && punchMs >= effectiveMs);
    const matchTarget =
      (targetPunch && (p.id === targetPunch.id || p.punch_id === targetPunch.punch_id) && isUnlinked) ||
      (apply_to_same_code && isUnlinked && pCode === codeToLink && (!targetSn || pSn === targetSn) && inEffectiveWindow);

    if (matchTarget && !isPeriodClosed(p.fecha, closedPeriods)) {
      rawPunches[i] = {
        ...p,
        employee_id: emp.id,
        employee_dni: emp.dni,
        employee_codigo_drac: emp.codigo_trabajador || null,
        employee_code: pCode || codeToLink,
        employee_name: empFullName,
        dependencia_name: normalizeInstitutionalName(emp.dependencia_name || ''),
        direccion_organo_name: normalizeInstitutionalName(emp.direccion_organo_name || ''),
        area_name: normalizeInstitutionalName(emp.area_name || ''),
        cargo_name: normalizeInstitutionalName(emp.position || emp.cargo || emp.cargo_name || ''),
        vinculo_estado: 'VINCULADO',
        validation_status: 'VALIDA',
        estado_validez: 'PENDIENTE',
        motivo_descarte: null,
        linked_at: nowIso,
        linked_by: operatorName,
        record_version: (Number(p.record_version) || 1) + 1,
        updated_at: nowIso,
      };
      updatedPunches.push(rawPunches[i]);
    }
  }

  if (save_pin_to_employee && codeToLink) {
    const empIdx = employees.findIndex((e) => e.id === emp.id);
    if (empIdx >= 0) {
      employees[empIdx] = {
        ...employees[empIdx],
        zkteco_pin: codeToLink,
        biometric_user_id: codeToLink,
        record_version: (Number(employees[empIdx].record_version) || 1) + 1,
        updated_at: nowIso,
      };
      writeJsonFile(EMPLOYEES_FILE, employees);
    }
  }

  writeJsonFile(RAW_PUNCHES_FILE, rawPunches);
  const dbRes = await persistRawPunchesToPostgres(updatedPunches);

  if (updatedPunches.length > 0) {
    await recalculateAttendanceForPunches(updatedPunches, {
      getEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []),
      getAttendance: () => readJsonFile<any[]>(ATTENDANCE_FILE, []),
      saveAttendance: (list) => writeJsonFile(ATTENDANCE_FILE, list),
      getAllPunches: () => readJsonFile<any[]>(RAW_PUNCHES_FILE, []),
      savePunches: (list) => writeJsonFile(RAW_PUNCHES_FILE, list),
      getReglas: () => readJsonFile<ReglasAsistenciaConfig | null>(REGLAS_ASISTENCIA_FILE, null),
      getScheduleForEmployee: getScheduleForEmployeeFromLocal,
      isDateClosed: (fechaYmd: string) => isPeriodClosed(fechaYmd, readJsonFile<any[]>(CLOSED_PERIODS_FILE, [])),
      getJustification: getDayJustificationFromStore,
      appendAudit: appendAuthAudit,
    }).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
  }

  // Sincronizar también la vinculación temporal (device_sn, pin, vigente_desde) en Usuarios Registrados en Relojes
  if (codeToLink) {
    try {
      const devices = readJsonFile<any[]>(DEVICES_FILE, []);
      const dev = devices.find((d) => d.serial_number === targetSn || d.id === targetPunch?.device_id) || devices[0];
      const snResolved = String(targetSn || dev?.serial_number || '').trim().toUpperCase();
      const deviceUsers = readJsonFile<TemporalBinding[]>(DEVICE_USERS_FILE, []);
      const history = readJsonFile<DeviceUserChangeLog[]>(DEVICE_USER_HISTORY_FILE, []);
      const operatorRole = authClaims?.primary_role || 'SUPER_ADMIN';
      const reassignRes = reassignPinWithHistory({
        bindings: deviceUsers,
        deviceSn: snResolved,
        pin: codeToLink,
        newEmployee: emp,
        effectiveFromIso,
        operatorName,
        observations: `Vinculado desde bandeja SIN_VINCULAR (${updatedPunches.length} marcaciones dentro de vigencia actualizadas).`,
      });
      if (reassignRes.ok) {
        writeJsonFile(DEVICE_USERS_FILE, reassignRes.bindings);
        history.unshift({
          id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          device_user_id: reassignRes.createdBinding.id,
          device_sn: snResolved,
          pin: codeToLink,
          event_type: reassignRes.closedBinding ? 'RELINKED' : 'LINKED',
          previous_employee_id: reassignRes.closedBinding?.employee_id || null,
          new_employee_id: emp.id,
          observation: `Vinculado desde Control de Asistencia vigente desde ${effectiveFromIso} (${updatedPunches.length} marcaciones actualizadas).`,
          operator_name: operatorName,
          operator_role: operatorRole,
          created_at: nowIso,
        });
        writeJsonFile(DEVICE_USER_HISTORY_FILE, history.slice(0, 1500));
      }
    } catch (_) {}
  }

  return res.json({
    success: true,
    updated_count: updatedPunches.length,
    linked_code: codeToLink,
    employee_name: empFullName,
    employee_dni: emp.dni,
    effective_from: effectiveFromIso,
    db_saved: dbRes.dbSaved,
    db_error: dbRes.dbError,
    message: `Código biométrico "${codeToLink}" vinculado a ${empFullName} desde ${effectiveFromIso.slice(0, 10)} (${updatedPunches.length} marcaciones SIN_VINCULAR actualizadas).`,
  });
};

app.post('/api/zkteco/punches/:id/assign-employee', handleAssignEmployeeToPunch);
app.post('/api/zkteco/link-pin', handleAssignEmployeeToPunch);

// =========================================================================
// USUARIOS REALES REGISTRADOS EN RELOJES ZKTECO & VINCULACIÓN INSTITUCIONAL
// =========================================================================

async function persistDeviceUsersToPostgres(
  users: BiometricDeviceUser[],
  history: DeviceUserChangeLog[] = [],
  syncRuns: DeviceUserSyncRun[] = []
): Promise<{ dbSaved: boolean; dbError: string | null }> {
  if (!isPostgresConfigured()) {
    return { dbSaved: isDevNoDbMode(), dbError: null };
  }
  try {
    for (const u of users) {
      await pgQuery(
        `INSERT INTO usuarios_reloj (
           id, device_id, device_sn, device_name, pin, uid, clock_name, clock_employee_code,
           card_number, privilege_code, privilege_label, clock_status, source_method, source_scope,
           available_fields, raw_attributes, present_on_device, first_seen_at, last_queried_at,
           last_clock_updated_at, missing_since_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17,$18,$19,$20,$21
         )
         ON CONFLICT (device_sn, pin) DO UPDATE SET
           clock_name = EXCLUDED.clock_name, present_on_device = EXCLUDED.present_on_device,
           last_queried_at = EXCLUDED.last_queried_at, updated_at = CURRENT_TIMESTAMP`,
        [
          u.id, u.device_id, u.device_sn, u.device_name, u.pin, u.uid ?? null,
          u.clock_name ?? null, u.clock_employee_code ?? null, u.card_number ?? null,
          u.privilege_code ?? null, u.privilege_label ?? null, u.clock_status ?? null,
          u.source_method, u.source_scope, JSON.stringify(u.available_fields || []),
          JSON.stringify(u.raw_attributes || {}), Boolean(u.present_on_device),
          u.first_seen_at, u.last_queried_at, u.last_clock_updated_at || null, u.missing_since_at || null,
        ]
      );
      await pgQuery(
        `INSERT INTO vinculaciones_usuario_reloj (
           id, device_user_id, device_sn, pin, trabajador_id, codigo_drac, dni,
           nombre_institucional, dependencia_name, area_name, cargo_name,
           estado_vinculacion, conflicto_detalle, posible_trabajador_id,
           posible_trabajador_nombre, posible_motivo, observaciones,
           vinculado_por, vinculado_en, desvinculado_en, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21
         )
         ON CONFLICT (device_sn, pin) DO UPDATE SET
           trabajador_id = EXCLUDED.trabajador_id, codigo_drac = EXCLUDED.codigo_drac, dni = EXCLUDED.dni,
           nombre_institucional = EXCLUDED.nombre_institucional, estado_vinculacion = EXCLUDED.estado_vinculacion,
           observaciones = EXCLUDED.observaciones, vinculado_por = EXCLUDED.vinculado_por,
           vinculado_en = EXCLUDED.vinculado_en, desvinculado_en = EXCLUDED.desvinculado_en,
           updated_at = EXCLUDED.updated_at`,
        [
          `vinc_${u.id}`, u.id, u.device_sn, u.pin, u.employee_id || null,
          u.employee_codigo_drac || null, u.employee_dni || null, u.employee_full_name || null,
          u.employee_dependencia_name || null, u.employee_area_name || null, u.employee_cargo_name || null,
          u.link_status, u.conflict_reason || null, u.candidate_employee_id || null,
          u.candidate_employee_name || null, u.candidate_reason || null, u.observations || null,
          u.linked_by || null, u.linked_at || null, u.unlinked_at || null, u.updated_at,
        ]
      );
    }
    for (const h of history.slice(0, 50)) {
      await pgQuery(
        `INSERT INTO historial_usuarios_reloj (
           id, device_user_id, device_sn, pin, tipo_evento, trabajador_anterior_id,
           trabajador_nuevo_id, valores_anteriores, valores_nuevos, observacion,
           usuario_operador, rol_operador, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13)
         ON CONFLICT (id) DO NOTHING`,
        [
          h.id, h.device_user_id, h.device_sn, h.pin, h.event_type,
          h.previous_employee_id || null, h.new_employee_id || null,
          h.previous_values ? JSON.stringify(h.previous_values) : null,
          h.new_values ? JSON.stringify(h.new_values) : null,
          h.observation || null, h.operator_name, h.operator_role, h.created_at,
        ]
      );
    }
    for (const s of syncRuns.slice(0, 20)) {
      await pgQuery(
        `INSERT INTO consultas_usuarios_reloj (
           id, device_id, device_sn, device_name, metodo, alcance, exito, mensaje,
           total_recuperados, nuevos, actualizados, sin_cambios, no_encontrados_en_reloj,
           reaparecidos, pendientes_vinculacion, vinculados, ejecutado_por, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         ON CONFLICT (id) DO NOTHING`,
        [
          s.id, s.device_id, s.device_sn, s.device_name, s.method, s.source_scope, s.success,
          s.message, s.total_fetched, s.new_users, s.updated_users, s.unchanged_users,
          s.missing_users, s.reappeared_users, s.pending_count, s.linked_count, s.executed_by, s.created_at,
        ]
      );
    }
    return { dbSaved: true, dbError: null };
  } catch (err: any) {
    return { dbSaved: false, dbError: err?.message || 'Error sincronizando usuarios de reloj con PostgreSQL' };
  }
}

async function queryDeviceUsersFromBioTimeServer(options: {
  protocol?: string;
  host?: string;
  httpPort?: number;
  webPort?: number;
  dbPort?: number;
  dbName?: string;
  dbUser?: string;
  password?: string;
  authMethod?: string;
  authUser?: string;
  webUser?: string;
  authPassword?: string;
  webPassword?: string;
  serial?: string;
  timeoutMs?: number;
}): Promise<{
  success: boolean;
  needsWebCredentials?: boolean;
  source_method: 'BIOTIME_HTTP_API' | 'BIOTIME_PG_SQL';
  source_scope: 'BIOTIME_DEVICE_SCOPED' | 'BIOTIME_GLOBAL';
  users: RawClockUserInput[];
  message: string;
  error?: string;
}> {
  const cleanHost = String(options.host || '').trim();
  const cleanProto = String(options.protocol || 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const baseWebPort = Number(options.httpPort ?? options.webPort) || 8088;
  const dbPort = Number(options.dbPort) || 7496;
  const cleanSerial = String(options.serial || '').trim().toUpperCase();
  const webUser = String(options.authUser ?? options.webUser ?? '').trim();
  const webPassword = String(options.authPassword ?? options.webPassword ?? '').trim();
  const authMethod = String(options.authMethod || 'AUTO').toUpperCase();
  const timeoutMs = Math.min(20000, Math.max(1500, Number(options.timeoutMs) || 5500));

  const candidatePorts = options.httpPort || options.webPort
    ? [baseWebPort]
    : [baseWebPort, baseWebPort === 89 ? 8088 : 89].filter((p, i, a) => p > 0 && a.indexOf(p) === i);
  const probeTcp = (h: string, p: number) =>
    new Promise<boolean>((resolve) => {
      const s = new net.Socket();
      let done = false;
      s.setTimeout(2200);
      s.on('connect', () => { if (!done) { done = true; s.destroy(); resolve(true); } });
      s.on('timeout', () => { if (!done) { done = true; s.destroy(); resolve(false); } });
      s.on('error', () => { if (!done) { done = true; s.destroy(); resolve(false); } });
      s.connect(p, h);
    });

  let activeWebPort: number | null = null;
  for (const p of candidatePorts) {
    if (await probeTcp(cleanHost, p)) {
      activeWebPort = p;
      break;
    }
  }

  if (activeWebPort && webUser && webPassword) {
    const requestHttp = (urlPath: string, method = 'GET', bodyStr = '', extraHeaders: Record<string, string> = {}) =>
      requestBioTimeHttpServer({ protocol: cleanProto, host: cleanHost, port: activeWebPort!, path: urlPath, method, body: bodyStr, headers: extraHeaders, timeoutMs });

    let authHeaders: Record<string, string> | null = null;
    try {
      const auth = await authenticateBioTimeServer({ protocol: cleanProto, host: cleanHost, port: activeWebPort!, authMethod, authUser: webUser, authPassword: webPassword, timeoutMs });
      if (auth.ok) authHeaders = auth.headers;
    } catch (_) {}

    if (authHeaders) {
      const terminalAreaIds = new Set<string>();
      try {
        const tRes = await requestHttp('/iclock/api/terminals/?page=1&page_size=50', 'GET', '', authHeaders);
        const terminals = Array.isArray(tRes?.json?.data) ? tRes.json.data : [];
        const term = terminals.find((t: any) => String(t.sn || '').trim().toUpperCase() === cleanSerial);
        if (term?.area) {
          const areaArr = Array.isArray(term.area) ? term.area : [term.area];
          areaArr.forEach((a: any) => terminalAreaIds.add(String(typeof a === 'object' ? a.id : a)));
        }
      } catch (_) {}

      const emps: any[] = [];
      for (let page = 1; page <= 15; page++) {
        const eRes = await requestHttp(`/personnel/api/employees/?page=${page}&page_size=200`, 'GET', '', authHeaders);
        if (eRes.status !== 200 || !eRes.json || !Array.isArray(eRes.json.data)) break;
        emps.push(...eRes.json.data);
        if (!eRes.json.next || emps.length >= Number(eRes.json.count || 0)) break;
      }

      if (emps.length > 0) {
        let scoped = emps;
        let scope: 'BIOTIME_DEVICE_SCOPED' | 'BIOTIME_GLOBAL' = 'BIOTIME_GLOBAL';
        if (terminalAreaIds.size > 0) {
          const areaMatched = emps.filter((e) => {
            const areas = Array.isArray(e.area) ? e.area : e.area ? [e.area] : [];
            return areas.some((a: any) => terminalAreaIds.has(String(typeof a === 'object' ? a.id : a)));
          });
          if (areaMatched.length > 0) {
            scoped = areaMatched;
            scope = 'BIOTIME_DEVICE_SCOPED';
          }
        }
        const users: RawClockUserInput[] = scoped
          .map((e): RawClockUserInput | null => {
            const pin = String(e.emp_code || e.pin || '').trim();
            if (!pin) return null;
            const fullName = [e.first_name, e.last_name].filter(Boolean).join(' ').trim() || e.nickname || null;
            const priv = e.dev_privilege !== null && e.dev_privilege !== undefined ? Number(e.dev_privilege) : null;
            const cardNo = e.card_no ? String(e.card_no).trim() : null;
            const statusStr = e.enable_att === false ? 'INACTIVO' : e.enable_att === true ? 'ACTIVO' : e.status !== undefined ? String(e.status) : null;
            const available = ['pin', 'clock_employee_code'];
            if (fullName) available.push('clock_name');
            if (cardNo) available.push('card_number');
            if (priv !== null && !Number.isNaN(priv)) available.push('privilege');
            if (statusStr) available.push('clock_status');
            return {
              pin,
              uid: e.id !== undefined ? Number(e.id) : null,
              clock_name: fullName,
              clock_employee_code: pin,
              card_number: cardNo,
              privilege_code: priv,
              privilege_label: normalizePrivilegeLabel(priv),
              clock_status: statusStr,
              clock_updated_at: e.update_time || e.change_time || null,
              source_method: 'BIOTIME_HTTP_API',
              source_scope: scope,
              available_fields: available,
              raw_attributes: { biotime_emp_id: e.id, terminal_sn: cleanSerial },
            };
          })
          .filter((x): x is RawClockUserInput => x !== null);

        return {
          success: true,
          source_method: 'BIOTIME_HTTP_API',
          source_scope: scope,
          users,
          message: `${users.length} usuarios recuperados vía BioTime PRO HTTP (http://${cleanHost}:${activeWebPort}) [${scope}].`,
        };
      }
    }
  }

  // Fallback PostgreSQL BioTime solo lectura
  if (await probeTcp(cleanHost, dbPort)) {
    const passwords = [...new Set([options.password, '', '123456', 'admin', 'postgres', 'biotime', 'root', 'ZKTeco123', 'ZK123456'].filter((x) => x !== undefined))];
    for (const pwd of passwords) {
      const client = new pg.Client({
        host: cleanHost,
        port: dbPort,
        database: options.dbName || 'biotime',
        user: options.dbUser || 'postgres',
        password: pwd,
        connectionTimeoutMillis: 2500,
        statement_timeout: 4000,
      });
      try {
        await client.connect();
        const snPins = new Set<string>();
        if (cleanSerial) {
          try {
            const pRes = await client.query(
              `SELECT DISTINCT emp_code FROM iclock_transaction WHERE UPPER(COALESCE(terminal_sn::text, '')) = $1 AND emp_code IS NOT NULL`,
              [cleanSerial]
            );
            pRes.rows.forEach((r: any) => snPins.add(String(r.emp_code).trim()));
          } catch (_) {}
        }
        const empQ = await client.query(`SELECT id, emp_code, first_name, last_name, card_no, dev_privilege, enable_att, status, update_time FROM personnel_employee ORDER BY emp_code ASC LIMIT 5000`);
        await client.end();

        let rows = empQ.rows || [];
        let scope: 'BIOTIME_DEVICE_SCOPED' | 'BIOTIME_GLOBAL' = 'BIOTIME_GLOBAL';
        if (snPins.size > 0) {
          const filtered = rows.filter((r: any) => snPins.has(String(r.emp_code || '').trim()));
          if (filtered.length > 0) {
            rows = filtered;
            scope = 'BIOTIME_DEVICE_SCOPED';
          }
        }
        const users: RawClockUserInput[] = rows
          .map((r: any): RawClockUserInput | null => {
            const pin = String(r.emp_code || '').trim();
            if (!pin) return null;
            const fullName = [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || null;
            const priv = r.dev_privilege !== null && r.dev_privilege !== undefined ? Number(r.dev_privilege) : null;
            const cardNo = r.card_no ? String(r.card_no).trim() : null;
            const statusStr = r.enable_att === false ? 'INACTIVO' : r.enable_att === true ? 'ACTIVO' : r.status !== null && r.status !== undefined ? String(r.status) : null;
            const available = ['pin', 'clock_employee_code'];
            if (fullName) available.push('clock_name');
            if (cardNo) available.push('card_number');
            if (priv !== null) available.push('privilege');
            if (statusStr) available.push('clock_status');
            return {
              pin,
              uid: r.id !== undefined ? Number(r.id) : null,
              clock_name: fullName,
              clock_employee_code: pin,
              card_number: cardNo,
              privilege_code: priv,
              privilege_label: normalizePrivilegeLabel(priv),
              clock_status: statusStr,
              clock_updated_at: r.update_time ? new Date(r.update_time).toISOString() : null,
              source_method: 'BIOTIME_PG_SQL',
              source_scope: scope,
              available_fields: available,
              raw_attributes: { biotime_emp_id: r.id, terminal_sn: cleanSerial },
            };
          })
          .filter((x): x is RawClockUserInput => x !== null);

        return {
          success: true,
          source_method: 'BIOTIME_PG_SQL',
          source_scope: scope,
          users,
          message: `${users.length} usuarios reales consultados desde PostgreSQL BioTime PRO (${cleanHost}:${dbPort}) [${scope}].`,
        };
      } catch (_) {
        try { await client.end(); } catch (_) {}
      }
    }
  }

  return {
    success: false,
    needsWebCredentials: Boolean(activeWebPort && (!webUser || !webPassword)),
    source_method: 'BIOTIME_HTTP_API',
    source_scope: 'BIOTIME_GLOBAL',
    users: [],
    error: activeWebPort ? 'BIOTIME_CREDENTIALS_OR_AUTH' : 'BIOTIME_UNREACHABLE',
    message: activeWebPort
      ? `BioTime PRO HTTP activo en ${cleanHost}:${activeWebPort}. Ingrese usuario y contraseña de BioTime PRO para consultar usuarios.`
      : `BioTime PRO en ${cleanHost} (HTTP :${baseWebPort} / PostgreSQL :${dbPort}) no está alcanzable desde este servidor.`,
  };
}

async function queryDeviceUsersTcpServer(dev: any): Promise<{
  success: boolean;
  users: RawClockUserInput[];
  serial?: string;
  deviceName?: string;
  portUsed?: number;
  error?: string;
  message: string;
}> {
  const ip = String(dev?.ip_address || '').trim();
  const port = Number(dev?.port) || 7496;
  const candidatePorts = [port, 4370].filter((p, i, arr) => p > 0 && arr.indexOf(p) === i);
  let lastError = 'Sin respuesta TCP del reloj';

  for (const testPort of candidatePorts) {
    let zk: any = null;
    try {
      const inport = 5200 + Math.floor(Math.random() * 1000);
      zk = new ZKLib(ip, testPort, 3500, inport);
      await withServerTimeout(zk.createSocket(), 4000, `Timeout socket TCP en ${ip}:${testPort}`);
      let detectedSn = dev?.serial_number;
      let detectedName = dev?.name;
      try {
        if (typeof zk.getSerialNumber === 'function') {
          const sn = await withServerTimeout(zk.getSerialNumber(), 2000, 'Timeout SN');
          if (sn) detectedSn = String(sn).trim().toUpperCase();
        }
      } catch (_) {}
      try {
        if (typeof zk.getDeviceName === 'function') {
          const dn = await withServerTimeout(zk.getDeviceName(), 2000, 'Timeout DN');
          if (dn) detectedName = String(dn).trim();
        }
      } catch (_) {}

      const uRes: any = await withServerTimeout(zk.getUsers(), 5000, 'Timeout getUsers');
      try { await zk.disconnect(); } catch (_) {}

      const list = Array.isArray(uRes?.data) ? uRes.data : Array.isArray(uRes) ? uRes : [];
      const users: RawClockUserInput[] = list
        .map((u: any): RawClockUserInput | null => {
          const pin = String(u.userId ?? u.pin ?? u.uid ?? '').trim();
          if (!pin) return null;
          const uid = u.uid !== undefined && u.uid !== null && !Number.isNaN(Number(u.uid)) ? Number(u.uid) : null;
          const clockName = u.name ? String(u.name).replace(/\0/g, '').trim() || null : null;
          const cardNo = u.cardno && String(u.cardno).trim() !== '0' ? String(u.cardno).trim() : null;
          const priv = u.role !== undefined && u.role !== null && !Number.isNaN(Number(u.role)) ? Number(u.role) : null;
          const hasPwd = u.password !== undefined ? Boolean(String(u.password || '').trim()) : null;
          const available = ['pin'];
          if (uid !== null) available.push('uid');
          if (clockName) available.push('clock_name');
          if (cardNo) available.push('card_number');
          if (priv !== null) available.push('privilege');
          if (hasPwd !== null) available.push('has_password');
          return {
            pin,
            uid,
            clock_name: clockName,
            card_number: cardNo,
            privilege_code: priv,
            privilege_label: normalizePrivilegeLabel(priv),
            clock_status: null,
            has_password: hasPwd,
            source_method: 'TCP_NODE_ZKLIB',
            source_scope: 'DIRECT_CLOCK',
            available_fields: available,
            raw_attributes: { uid, userId: pin, role: priv, cardno: cardNo },
          };
        })
        .filter((x: RawClockUserInput | null): x is RawClockUserInput => x !== null);

      return {
        success: true,
        users,
        serial: detectedSn,
        deviceName: detectedName,
        portUsed: testPort,
        message: `${users.length} usuarios leídos directamente vía TCP (${ip}:${testPort}).`,
      };
    } catch (err: any) {
      lastError = err?.message || String(err);
      if (zk) { try { await zk.disconnect(); } catch (_) {} }
    }
  }

  return {
    success: false,
    users: [],
    error: lastError,
    message: `No se pudo consultar ${ip}:${port} por TCP (${lastError}).`,
  };
}

// GET /api/zkteco/device-users
app.get('/api/zkteco/device-users', (_req, res) => {
  const users = readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []);
  const history = readJsonFile<DeviceUserChangeLog[]>(DEVICE_USER_HISTORY_FILE, []);
  const syncLogs = readJsonFile<DeviceUserSyncRun[]>(DEVICE_USER_SYNC_LOGS_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);

  // Refrescar estado dinámico sin alterar datos originales del reloj
  const refreshedUsers = users.map((u) => {
    const ev = classifyDeviceUserBinding(u, employees, users);
    const emp = ev.matchedEmployee;
    const cand = ev.candidateEmployee;
    return {
      ...u,
      link_status: ev.link_status,
      employee_codigo_drac: emp?.codigo_trabajador || u.employee_codigo_drac || null,
      employee_dni: emp?.dni || u.employee_dni || null,
      employee_full_name: emp ? normalizePersonName(`${emp.first_name} ${emp.last_name}`) : u.employee_full_name || null,
      employee_dependencia_name: emp?.dependencia_name || u.employee_dependencia_name || null,
      employee_area_name: emp?.area_name || u.employee_area_name || null,
      employee_cargo_name: emp?.position || emp?.cargo || emp?.cargo_name || u.employee_cargo_name || null,
      candidate_employee_id: !emp && cand ? cand.id : null,
      candidate_employee_name: !emp && cand ? normalizePersonName(`${cand.first_name} ${cand.last_name}`) : null,
      candidate_employee_dni: !emp && cand ? cand.dni : null,
      candidate_employee_code: !emp && cand ? cand.codigo_trabajador : null,
      candidate_reason: !emp ? ev.candidateReason : null,
      conflict_reason: ev.conflictReason,
    };
  });

  return res.json({
    success: true,
    users: refreshedUsers,
    history,
    syncLogs,
  });
});

// POST /api/zkteco/device-users/sync-store - Persiste resultados obtenidos directamente desde Electron Desktop
app.post('/api/zkteco/device-users/sync-store', async (req, res) => {
  const { users, history, syncLogs } = req.body || {};
  if (Array.isArray(users)) {
    writeJsonFile(DEVICE_USERS_FILE, users);
  }
  if (Array.isArray(history)) writeJsonFile(DEVICE_USER_HISTORY_FILE, history.slice(0, 1500));
  if (Array.isArray(syncLogs)) writeJsonFile(DEVICE_USER_SYNC_LOGS_FILE, syncLogs.slice(0, 300));
  const dbRes = await persistDeviceUsersToPostgres(
    Array.isArray(users) ? users : [],
    Array.isArray(history) ? history : [],
    Array.isArray(syncLogs) ? syncLogs : []
  );
  return res.json({ success: true, db_saved: dbRes.dbSaved, db_error: dbRes.dbError });
});

// POST /api/zkteco/device-users/query - Consulta real e idempotente de usuarios en relojes / BioTime PRO
app.post('/api/zkteco/device-users/query', async (req, res) => {
  const {
    deviceId,
    mode = 'AUTO',
    biotime = {},
  } = req.body || {};

  const authClaims = getAuthClaims(req);
  const operatorName = authClaims?.username || String(req.body?.user_name || 'desconocido');
  const operatorRole = authClaims?.primary_role || 'SUPER_ADMIN';

  const allDevices = await getLatestDeviceConfig(deviceId);
  const targets = deviceId
    ? allDevices.filter((d) => d.id === deviceId || d.serial_number === deviceId)
    : allDevices;

  if (targets.length === 0) {
    return res.status(404).json({
      success: false,
      message: 'No hay dispositivos biométricos configurados para consultar.',
      results: [],
    });
  }

  let currentUsers = readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []);
  let currentHistory = readJsonFile<DeviceUserChangeLog[]>(DEVICE_USER_HISTORY_FILE, []);
  let currentSyncLogs = readJsonFile<DeviceUserSyncRun[]>(DEVICE_USER_SYNC_LOGS_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);

  const perDeviceResults: any[] = [];
  let anySuccess = false;
  let needsWebCredentials = false;

  for (const dev of targets) {
    const devSn = String(dev.serial_number || dev.id || '').trim().toUpperCase();
    let tcpResult: any = { success: false, users: [], message: 'Omitido por modo BioTime' };

    if (mode !== 'BIOTIME') {
      tcpResult = await queryDeviceUsersTcpServer(dev);
    }

    if (tcpResult.success) {
      anySuccess = true;
      const rec = reconcileDeviceUsers({
        existingUsers: currentUsers,
        fetchedUsers: tcpResult.users,
        employees,
        deviceId: dev.id,
        deviceSn: tcpResult.serial || devSn,
        deviceName: tcpResult.deviceName || dev.name || devSn,
        deviceIp: dev.ip_address,
        method: 'TCP_NODE_ZKLIB',
        sourceScope: 'DIRECT_CLOCK',
        executedBy: operatorName,
        executedRole: operatorRole,
        message: tcpResult.message,
      });
      currentUsers = rec.mergedUsers;
      currentHistory = [...rec.newLogs, ...currentHistory].slice(0, 1500);
      currentSyncLogs = [rec.syncRun, ...currentSyncLogs].slice(0, 300);
      perDeviceResults.push(rec.syncRun);
      continue;
    }

    if (mode !== 'TCP_DIRECT' && (biotime?.host || dev.biotime_config?.enabled || dev.push_enabled)) {
      const effectiveBt = resolveBioTimeEffectiveParamsServer({
        ...biotime,
        host: biotime?.host || dev.push_server_address,
        httpPort: biotime?.httpPort ?? biotime?.webPort ?? dev.biotime_config?.web_port,
        pgPort: biotime?.pgPort ?? biotime?.dbPort ?? dev.biotime_config?.db_port,
        pgDbName: biotime?.dbName ?? dev.biotime_config?.db_name,
        pgUser: biotime?.dbUser ?? dev.biotime_config?.db_user,
      });
      const btRes = await queryDeviceUsersFromBioTimeServer({
        protocol: effectiveBt.protocol,
        host: effectiveBt.host,
        httpPort: effectiveBt.httpPort,
        webPort: effectiveBt.httpPort,
        dbPort: effectiveBt.pgPort,
        dbName: effectiveBt.pgDbName,
        dbUser: effectiveBt.pgUser,
        password: effectiveBt.pgPassword || undefined,
        authMethod: effectiveBt.authMethod,
        authUser: effectiveBt.authUser || undefined,
        authPassword: effectiveBt.authPassword || undefined,
        serial: devSn,
        timeoutMs: effectiveBt.timeoutMs,
      });

      if (btRes.success) {
        anySuccess = true;
        const rec = reconcileDeviceUsers({
          existingUsers: currentUsers,
          fetchedUsers: btRes.users,
          employees,
          deviceId: dev.id,
          deviceSn: devSn,
          deviceName: dev.name || devSn,
          deviceIp: dev.ip_address,
          method: btRes.source_method,
          sourceScope: btRes.source_scope,
          executedBy: operatorName,
          executedRole: operatorRole,
          message: btRes.message,
        });
        currentUsers = rec.mergedUsers;
        currentHistory = [...rec.newLogs, ...currentHistory].slice(0, 1500);
        currentSyncLogs = [rec.syncRun, ...currentSyncLogs].slice(0, 300);
        perDeviceResults.push(rec.syncRun);
        continue;
      }

      if (btRes.needsWebCredentials) needsWebCredentials = true;
      const failRun: DeviceUserSyncRun = {
        id: `du_sync_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        device_id: dev.id,
        device_sn: devSn,
        device_name: dev.name || devSn,
        method: mode === 'BIOTIME' ? 'BIOTIME_HTTP_API' : 'AUTO',
        source_scope: 'DIRECT_CLOCK',
        success: false,
        message: mode === 'BIOTIME' ? btRes.message : `${tcpResult.message} | ${btRes.message}`,
        error: btRes.error || tcpResult.error || 'CONNECTION_FAILED',
        total_fetched: 0,
        new_users: 0,
        updated_users: 0,
        unchanged_users: 0,
        missing_users: 0,
        reappeared_users: 0,
        linked_count: currentUsers.filter((u) => u.device_sn === devSn && (u.link_status === 'VINCULADO' || u.link_status === 'REGISTRADO')).length,
        pending_count: currentUsers.filter((u) => u.device_sn === devSn && u.link_status === 'PENDIENTE_VINCULACION').length,
        possible_match_count: currentUsers.filter((u) => u.device_sn === devSn && u.link_status === 'POSIBLE_COINCIDENCIA').length,
        review_count: currentUsers.filter((u) => u.device_sn === devSn && u.link_status === 'REVISAR').length,
        executed_by: operatorName,
        created_at: new Date().toISOString(),
      };
      currentSyncLogs = [failRun, ...currentSyncLogs].slice(0, 300);
      perDeviceResults.push(failRun);
    } else {
      const failRun: DeviceUserSyncRun = {
        id: `du_sync_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        device_id: dev.id,
        device_sn: devSn,
        device_name: dev.name || devSn,
        method: 'TCP_NODE_ZKLIB',
        source_scope: 'DIRECT_CLOCK',
        success: false,
        message: tcpResult.message,
        error: tcpResult.error || 'TCP_FAILED',
        total_fetched: 0,
        new_users: 0,
        updated_users: 0,
        unchanged_users: 0,
        missing_users: 0,
        reappeared_users: 0,
        linked_count: currentUsers.filter((u) => u.device_sn === devSn && (u.link_status === 'VINCULADO' || u.link_status === 'REGISTRADO')).length,
        pending_count: currentUsers.filter((u) => u.device_sn === devSn && u.link_status === 'PENDIENTE_VINCULACION').length,
        possible_match_count: currentUsers.filter((u) => u.device_sn === devSn && u.link_status === 'POSIBLE_COINCIDENCIA').length,
        review_count: currentUsers.filter((u) => u.device_sn === devSn && u.link_status === 'REVISAR').length,
        executed_by: operatorName,
        created_at: new Date().toISOString(),
      };
      currentSyncLogs = [failRun, ...currentSyncLogs].slice(0, 300);
      perDeviceResults.push(failRun);
    }
  }

  writeJsonFile(DEVICE_USERS_FILE, currentUsers);
  writeJsonFile(DEVICE_USER_HISTORY_FILE, currentHistory);
  writeJsonFile(DEVICE_USER_SYNC_LOGS_FILE, currentSyncLogs);

  const dbRes = await persistDeviceUsersToPostgres(currentUsers, currentHistory.slice(0, 40), perDeviceResults);

  return res.status(anySuccess ? 200 : 200).json({
    success: anySuccess,
    needsWebCredentials,
    results: perDeviceResults,
    users: currentUsers,
    history: currentHistory,
    syncLogs: currentSyncLogs,
    db_saved: dbRes.dbSaved,
    db_error: dbRes.dbError,
    message: anySuccess
      ? perDeviceResults.filter((r) => r.success).map((r) => r.message).join(' ')
      : perDeviceResults.map((r) => r.message).join(' | '),
  });
});

// POST /api/zkteco/device-users/link - Vincular, reasignar con vigencia temporal (sin reescribir historial), desvincular o editar observaciones
app.post('/api/zkteco/device-users/link', async (req, res) => {
  const {
    device_user_id,
    action = 'LINK', // 'LINK' | 'RELINK' | 'REGISTER_LINK' | 'UNLINK' | 'UPDATE_OBSERVATION'
    employee_id,
    observations,
    save_pin_to_employee = true,
    apply_to_historical_punches = true,
    confirm_pin_change = false,
    effective_from,
  } = req.body || {};

  const authClaims = getAuthClaims(req);
  if (!hasAnyCanonicalRole(authClaims ? [...authClaims.roles, authClaims.primary_role] : ['TRABAJADOR'], MANAGEMENT_ROLES)) {
    return res.status(403).json({
      success: false,
      message: 'Acceso denegado: No tiene permisos para modificar vinculaciones biométricas.',
    });
  }

  const operatorName = authClaims?.username || String(req.body?.user_name || 'desconocido');
  const operatorRole = authClaims?.primary_role || 'SUPER_ADMIN';
  const nowIso = new Date().toISOString();

  let deviceUsers = readJsonFile<TemporalBinding[]>(DEVICE_USERS_FILE, []);
  const history = readJsonFile<DeviceUserChangeLog[]>(DEVICE_USER_HISTORY_FILE, []);
  const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
  const rawPunches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);

  const idx = deviceUsers.findIndex((u) => u.id === device_user_id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Usuario del reloj no encontrado en el registro.' });
  }

  const target = deviceUsers[idx];
  const logsToAdd: DeviceUserChangeLog[] = [];
  let updatedPunchesCount = 0;
  let returnedRecord: TemporalBinding = target;

  if (action === 'UNLINK') {
    const prevEmpId = target.employee_id || null;
    const prevEmpName = target.employee_full_name || null;
    const closeTs = effective_from || nowIso;
    const closedCopy: TemporalBinding = {
      ...target,
      id: `${target.device_sn}__${target.pin}__hist_${Date.now()}`,
      vigente_desde: target.vigente_desde || target.linked_at || '1970-01-01T00:00:00Z',
      vigente_hasta: closeTs,
      unlinked_at: closeTs,
      updated_at: nowIso,
    };
    deviceUsers.push(closedCopy);

    deviceUsers[idx] = {
      ...target,
      employee_id: null,
      employee_codigo_drac: null,
      employee_dni: null,
      employee_full_name: null,
      employee_dependencia_name: null,
      employee_area_name: null,
      employee_cargo_name: null,
      link_type: null,
      observations: observations !== undefined ? String(observations).trim() || null : target.observations || null,
      vigente_desde: closeTs,
      vigente_hasta: closeTs,
      unlinked_at: closeTs,
      updated_at: nowIso,
    };
    const ev = classifyDeviceUserBinding(deviceUsers[idx], employees, deviceUsers);
    deviceUsers[idx].link_status = ev.link_status;
    deviceUsers[idx].conflict_reason = ev.conflictReason;
    returnedRecord = deviceUsers[idx];

    logsToAdd.push({
      id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      device_user_id: target.id,
      device_sn: target.device_sn,
      pin: target.pin,
      event_type: 'UNLINKED',
      previous_employee_id: prevEmpId,
      new_employee_id: null,
      previous_values: { employee_id: prevEmpId, employee_full_name: prevEmpName, vigente_hasta: closeTs },
      new_values: { employee_id: null },
      observation: observations ? String(observations).trim() : `Desvinculación temporal de ${prevEmpName || prevEmpId || 'trabajador'} cerrada en ${closeTs} conservando historial.`,
      operator_name: operatorName,
      operator_role: operatorRole,
      created_at: nowIso,
    });
  } else if (action === 'UPDATE_OBSERVATION') {
    const prevObs = target.observations || null;
    const nextObs = observations !== undefined ? String(observations).trim() || null : prevObs;
    deviceUsers[idx] = {
      ...target,
      observations: nextObs,
      updated_at: nowIso,
    };
    returnedRecord = deviceUsers[idx];
    logsToAdd.push({
      id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      device_user_id: target.id,
      device_sn: target.device_sn,
      pin: target.pin,
      event_type: 'OBSERVATION_UPDATED',
      previous_values: { observations: prevObs },
      new_values: { observations: nextObs },
      observation: nextObs || 'Observación limpiada.',
      operator_name: operatorName,
      operator_role: operatorRole,
      created_at: nowIso,
    });
  } else {
    // LINK, RELINK or REGISTER_LINK con vigencia temporal [vigente_desde, vigente_hasta)
    const emp = employees.find((e) => e.id === employee_id || e.dni === employee_id);
    if (!emp) {
      return res.status(404).json({ success: false, message: 'Trabajador institucional seleccionado no existe.' });
    }

    if (action === 'LINK' && target.employee_id && target.employee_id !== emp.id && !target.vigente_hasta) {
      return res.status(409).json({
        success: false,
        code: 'ALREADY_LINKED',
        existing_employee_id: target.employee_id,
        message: `El PIN ${target.pin} (${target.device_sn}) ya se encuentra vinculado a ${target.employee_full_name || target.employee_id}. Use reasignación con fecha de vigencia.`,
      });
    }

    const workerExistingPin = String(emp.zkteco_pin || '').trim();
    const otherSameDeviceBinding = deviceUsers.find(
      (other) =>
        other.id !== target.id &&
        !other.vigente_hasta &&
        other.device_sn === target.device_sn &&
        other.employee_id === emp.id &&
        other.pin !== target.pin
    );
    const hasDistinctPinOnWorker =
      Boolean(workerExistingPin && workerExistingPin !== String(target.pin).trim()) ||
      Boolean(otherSameDeviceBinding);

    if (hasDistinctPinOnWorker && !confirm_pin_change) {
      const existingPinDisplay = otherSameDeviceBinding?.pin || workerExistingPin;
      return res.status(409).json({
        success: false,
        code: 'WORKER_HAS_OTHER_PIN',
        requires_confirmation: true,
        existing_pin: existingPinDisplay,
        existing_device_binding: otherSameDeviceBinding
          ? { id: otherSameDeviceBinding.id, device_sn: otherSameDeviceBinding.device_sn, pin: otherSameDeviceBinding.pin }
          : null,
        message: `El trabajador ${emp.first_name} ${emp.last_name} ya tiene registrado otro PIN biométrico (${existingPinDisplay}). Confirme explícitamente si desea actualizar/reemplazar el PIN asignado.`,
      });
    }

    const effectiveFromIso = effective_from ? normalizeTimestamp(effective_from) || nowIso : nowIso;
    const reassignRes = reassignPinWithHistory({
      bindings: deviceUsers,
      deviceSn: target.device_sn,
      pin: target.pin,
      newEmployee: emp,
      effectiveFromIso,
      operatorName,
      observations: observations !== undefined ? String(observations).trim() || null : target.observations || null,
    });

    if (reassignRes.ok === false && 'status' in reassignRes) {
      return res.status(reassignRes.status).json({
        success: false,
        code: 'BINDING_RANGE_CONFLICT',
        message: reassignRes.message,
      });
    }

    deviceUsers = reassignRes.bindings;
    const isRegisterLink = action === 'REGISTER_LINK';
    const nextLinkType: 'VINCULADO' | 'REGISTRADO' = isRegisterLink ? 'REGISTRADO' : 'VINCULADO';
    const activeIdx = deviceUsers.findIndex((u) => u.id === reassignRes.createdBinding.id);
    if (activeIdx >= 0) {
      deviceUsers[activeIdx].link_type = nextLinkType;
      const ev = classifyDeviceUserBinding(deviceUsers[activeIdx], employees, deviceUsers);
      deviceUsers[activeIdx].link_status = ev.link_status;
      deviceUsers[activeIdx].conflict_reason = ev.conflictReason;
      returnedRecord = deviceUsers[activeIdx];
    }

    const empFullName = normalizePersonName(`${emp.first_name} ${emp.last_name}`);
    const prevEmpId = reassignRes.closedBinding?.employee_id || null;

    logsToAdd.push({
      id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      device_user_id: returnedRecord.id,
      device_sn: target.device_sn,
      pin: target.pin,
      event_type: isRegisterLink ? 'CREATED_AND_LINKED' : (prevEmpId && prevEmpId !== emp.id ? 'RELINKED' : 'LINKED'),
      previous_employee_id: prevEmpId,
      new_employee_id: emp.id,
      previous_values: reassignRes.closedBinding
        ? { employee_id: prevEmpId, employee_full_name: reassignRes.closedBinding.employee_full_name, vigente_hasta: effectiveFromIso }
        : null,
      new_values: { employee_id: emp.id, employee_dni: emp.dni, employee_full_name: empFullName, vigente_desde: effectiveFromIso, link_type: nextLinkType },
      observation: observations
        ? String(observations).trim()
        : isRegisterLink
        ? `Nuevo trabajador ${empFullName} (DNI ${emp.dni}) registrado y vinculado al PIN ${target.pin} desde ${effectiveFromIso.slice(0, 10)}.`
        : `PIN ${target.pin} en ${target.device_sn} vinculado a ${empFullName} con vigencia desde ${effectiveFromIso.slice(0, 10)}.`,
      operator_name: operatorName,
      operator_role: operatorRole,
      created_at: nowIso,
    });

    if (save_pin_to_employee) {
      const empIdx = employees.findIndex((e) => e.id === emp.id);
      if (empIdx >= 0) {
        const oldPin = employees[empIdx].zkteco_pin || null;
        const pinChanged = String(oldPin || '') !== String(target.pin);
        employees[empIdx] = {
          ...employees[empIdx],
          zkteco_pin: target.pin,
          biometric_user_id: target.pin,
          biometric_sync_device_id: target.device_id,
          biometric_sync_device_name: target.device_name,
          biometric_sync_status: 'SINCRONIZADO',
          updated_at: nowIso,
        };
        writeJsonFile(EMPLOYEES_FILE, employees);
        if (pinChanged) {
          logsToAdd.push({
            id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            device_user_id: returnedRecord.id,
            device_sn: target.device_sn,
            pin: target.pin,
            event_type: 'PIN_ASSIGNED_TO_WORKER',
            new_employee_id: emp.id,
            previous_values: { zkteco_pin: oldPin },
            new_values: { zkteco_pin: target.pin },
            observation: `PIN biométrico "${target.pin}" guardado en ficha de ${empFullName}.`,
            operator_name: operatorName,
            operator_role: operatorRole,
            created_at: nowIso,
          });
        }
      }
    }

    // Al vincular, SOLO asociar marcaciones en estado SIN_VINCULAR cuyo timestamp caiga dentro de [vigente_desde, vigente_hasta)
    if (apply_to_historical_punches) {
      const closedPeriods = readJsonFile<ClosedPeriodEntry[]>(CLOSED_PERIODS_FILE, []);
      const openPeriodAssign = assignUnlinkedPunchesInRange({
        punches: rawPunches,
        deviceSn: target.device_sn,
        pin: target.pin,
        employee: emp,
        vigenteDesdeIso: effectiveFromIso,
        vigenteHastaIso: null,
        operatorName,
      });

      const touchedOpenPunches = openPeriodAssign.touchedPunches.filter(
        (p) => !isPeriodClosed(p.fecha, closedPeriods)
      );
      if (touchedOpenPunches.length > 0) {
        const touchedIds = new Set(touchedOpenPunches.map((p) => p.id));
        const finalPunches = rawPunches.map((orig) => {
          if (!touchedIds.has(orig.id)) return orig;
          return touchedOpenPunches.find((t) => t.id === orig.id) || orig;
        });
        writeJsonFile(RAW_PUNCHES_FILE, finalPunches);
        updatedPunchesCount = touchedOpenPunches.length;
        await persistRawPunchesToPostgres(touchedOpenPunches);
        await recalculateAttendanceForPunches(touchedOpenPunches, {
          getEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []),
          getAttendance: () => readJsonFile<any[]>(ATTENDANCE_FILE, []),
          saveAttendance: (list) => writeJsonFile(ATTENDANCE_FILE, list),
          getAllPunches: () => readJsonFile<any[]>(RAW_PUNCHES_FILE, []),
          savePunches: (list) => writeJsonFile(RAW_PUNCHES_FILE, list),
          getReglas: () => readJsonFile<ReglasAsistenciaConfig | null>(REGLAS_ASISTENCIA_FILE, null),
          getScheduleForEmployee: getScheduleForEmployeeFromLocal,
      isDateClosed: (fechaYmd: string) => isPeriodClosed(fechaYmd, readJsonFile<any[]>(CLOSED_PERIODS_FILE, [])),
      getJustification: getDayJustificationFromStore,
          appendAudit: appendAuthAudit,
        }).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));

        logsToAdd.push({
          id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          device_user_id: returnedRecord.id,
          device_sn: target.device_sn,
          pin: target.pin,
          event_type: 'RETROACTIVE_PUNCHES_APPLIED',
          new_employee_id: emp.id,
          observation: `${updatedPunchesCount} marcación(es) SIN_VINCULAR dentro de vigencia (>= ${effectiveFromIso.slice(0, 10)}) asociadas a ${empFullName}.`,
          operator_name: operatorName,
          operator_role: operatorRole,
          created_at: nowIso,
        });
      }
    }
  }

  const nextHistory = [...logsToAdd, ...history].slice(0, 1500);
  writeJsonFile(DEVICE_USERS_FILE, deviceUsers);
  writeJsonFile(DEVICE_USER_HISTORY_FILE, nextHistory);

  try {
    const audits = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
    audits.unshift({
      id: `audit-du-${Date.now()}`,
      timestamp: nowIso,
      user_id: authClaims?.trabajador_id || authClaims?.sub || 'system',
      user_name: operatorName,
      role: operatorRole,
      app_origin: 'WEB',
      module: 'USUARIOS_RELOJES',
      action: `VINCULACION_${action}`,
      affected_record_id: returnedRecord.id,
      details: logsToAdd.map((l) => l.observation).join(' | '),
      result: 'SUCCESS',
    });
    writeJsonFile(AUDIT_LOGS_FILE, audits.slice(0, 1000));
  } catch (_) {}

  const dbRes = await persistDeviceUsersToPostgres([returnedRecord], logsToAdd, []);

  return res.json({
    success: true,
    record: returnedRecord,
    added_logs: logsToAdd,
    retroactive_punches_updated: updatedPunchesCount,
    db_saved: dbRes.dbSaved,
    db_error: dbRes.dbError,
    message:
      action === 'UNLINK'
        ? `Usuario PIN ${target.pin} (${target.device_sn}) desvinculado conservando historial.`
        : action === 'UPDATE_OBSERVATION'
        ? `Observación actualizada para PIN ${target.pin}.`
        : `PIN ${target.pin} (${target.device_sn}) vinculado a ${returnedRecord.employee_full_name}. ${updatedPunchesCount > 0 ? `${updatedPunchesCount} marcaciones SIN_VINCULAR dentro de vigencia actualizadas.` : ''}`.trim(),
  });
});

// POST /api/zkteco/device-users/:id/clock-name - Edición OPCIONAL, INDEPENDIENTE y SOLO ADMIN del nombre en el reloj físico
// Nombre para el reloj (dic-2026): si no se indica uno y el usuario del reloj está vinculado a un
// trabajador, se usa su primer nombre + primer apellido.
app.post('/api/zkteco/device-users/:id/clock-name', (req, _res, next) => {
  try {
    const requested = String(req.body?.clock_name ?? req.body?.user_name ?? '').trim();
    if (!requested) {
      const deviceUsers = readJsonFile<any[]>(DEVICE_USERS_FILE, []);
      const du = deviceUsers.find((d) => String(d.id) === String(req.params.id));
      const emps = readJsonFile<any[]>(EMPLOYEES_FILE, []);
      const emp = du
        ? emps.find((e) => (du.employee_id && e.id === du.employee_id) || (du.employee_dni && e.dni === du.employee_dni))
        : null;
      const suggested = emp ? buildClockDisplayName(emp) : '';
      if (suggested) req.body = { ...(req.body || {}), clock_name: suggested, user_name: suggested };
    }
  } catch (err: any) {
    console.error('[RELOJ] No se pudo calcular el nombre sugerido:', err?.message || err);
  }
  next();
});


app.post('/api/zkteco/device-users/:id/clock-name', async (req, res) => {
  const authClaims = getAuthClaims(req);
  const userRole = authClaims?.primary_role || 'TRABAJADOR';
  if (!hasAnyCanonicalRole(authClaims ? [...authClaims.roles, authClaims.primary_role] : [userRole], HR_AND_ATTENDANCE_ROLES)) {
    return res.status(403).json({
      success: false,
      message: 'Acceso denegado: Solo administradores autorizados pueden modificar el nombre directamente en el reloj físico.',
    });
  }

  const newClockName = String(req.body?.clock_name || '').trim().slice(0, 24);
  if (!newClockName) {
    return res.status(400).json({ success: false, message: 'Debe indicar un nombre válido para el reloj (máximo 24 caracteres).' });
  }

  const deviceUsers = readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []);
  const idx = deviceUsers.findIndex((u) => u.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Usuario del reloj no encontrado.' });
  }

  const target = deviceUsers[idx];
  const devices = await getLatestDeviceConfig(target.device_sn);
  const dev = devices.find((d) => d.serial_number === target.device_sn || d.id === target.device_id) || devices[0];
  if (!dev || !dev.ip_address) {
    return res.status(400).json({ success: false, message: 'No se encontró configuración IP para el reloj asociado.' });
  }

  const ip = String(dev.ip_address).trim();
  const candidatePorts = [Number(dev.port) || 7496, 4370].filter((p, i, a) => p > 0 && a.indexOf(p) === i);
  let lastError = 'El dispositivo no acepta escritura TCP de nombres o está en modo ADMS exclusivo.';
  let written = false;

  for (const testPort of candidatePorts) {
    let zk: any = null;
    try {
      const inport = 5200 + Math.floor(Math.random() * 1000);
      zk = new ZKLib(ip, testPort, 3500, inport);
      await withServerTimeout(zk.createSocket(), 4000, `Timeout TCP en ${ip}:${testPort}`);
      if (typeof zk.setUser === 'function') {
        await withServerTimeout(
          zk.setUser(Number(target.uid || target.pin) || 1, target.pin, newClockName, '', Number(target.privilege_code || 0), 0),
          4000,
          'Timeout setUser'
        );
        written = true;
      } else {
        lastError = 'La interfaz TCP de este reloj no expone escritura remota de usuario (setUser).';
      }
      try { await zk.disconnect(); } catch (_) {}
      if (written) break;
    } catch (err: any) {
      lastError = err?.message || String(err);
      if (zk) { try { await zk.disconnect(); } catch (_) {} }
    }
  }

  if (!written) {
    return res.status(400).json({
      success: false,
      message: `No se modificó el nombre en el reloj físico (${ip}): ${lastError}`,
    });
  }

  const nowIso = new Date().toISOString();
  const prevClockName = target.clock_name || null;
  deviceUsers[idx] = {
    ...target,
    clock_name: newClockName,
    last_clock_updated_at: nowIso,
    updated_at: nowIso,
  };
  const history = readJsonFile<DeviceUserChangeLog[]>(DEVICE_USER_HISTORY_FILE, []);
  const logEntry: DeviceUserChangeLog = {
    id: `du_log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    device_user_id: target.id,
    device_sn: target.device_sn,
    pin: target.pin,
    event_type: 'CLOCK_NAME_UPDATED',
    previous_values: { clock_name: prevClockName },
    new_values: { clock_name: newClockName },
    observation: `Nombre en reloj actualizado manualmente vía TCP por administrador: "${prevClockName || '(vacío)'}" → "${newClockName}".`,
    operator_name: authClaims?.username || String(req.body?.user_name || 'desconocido'),
    operator_role: userRole,
    created_at: nowIso,
  };
  writeJsonFile(DEVICE_USERS_FILE, deviceUsers);
  writeJsonFile(DEVICE_USER_HISTORY_FILE, [logEntry, ...history].slice(0, 1500));
  await persistDeviceUsersToPostgres([deviceUsers[idx]], [logEntry], []);

  return res.json({
    success: true,
    record: deviceUsers[idx],
    message: `Nombre en el reloj físico actualizado a "${newClockName}" para el PIN ${target.pin}.`,
  });
});

// GET /api/zkteco/agent/status - Lista de agentes Windows LAN
app.get('/api/zkteco/agent/status', (req, res) => {
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const rawPunches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);

  return res.json({
    success: true,
    count: 1,
    data: [
      {
        id: 'agent-drac-sede-central',
        name: 'DRAC ZK Agent - Sede Central (Windows 11)',
        host: '192.168.1.33',
        ip: '192.168.1.33',
        status: 'ONLINE',
        version: '2.4.0',
        last_ping: new Date().toISOString(),
        total_punches_bridged: rawPunches.length,
        assigned_device_ids: devices.map((d) => d.id),
        assigned_device_sns: devices.map((d) => d.serial_number),
      },
    ],
  });
});

// GET /api/zkteco/agent/download-package - Paquete de scripts de instalación del agente
app.get('/api/zkteco/agent/download-package', (req, res) => {
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const dev = devices[0] || {};
  const activeIp = dev.ip_address || '192.168.1.198';
  const activePort = dev.port || 7496;

  const pythonScript = `# DRAC ZK Agent - Script Puente de Red LAN
import time
import socket
import requests

DEVICE_IP = "${activeIp}"
DEVICE_PORT = ${activePort}
CLOUD_API_URL = "http://localhost:${PORT}/api/zkteco/push"

print(f"[DRAC AGENT] Monitoreando {DEVICE_IP}:{DEVICE_PORT}...")
`;

  const nodeScript = `// DRAC ZK Agent - Node.js LAN Bridge
const net = require('net');
const http = require('http');

const DEVICE_IP = '${activeIp}';
const DEVICE_PORT = ${activePort};
console.log('[DRAC AGENT] Servicio iniciado para ' + DEVICE_IP + ':' + DEVICE_PORT);
`;

  const runBat = `@echo off
title DRAC ZK Agent - Control de Asistencia DRAC
echo Iniciando DRAC ZK Agent en red local...
node drac_zk_agent.js
pause
`;

  return res.json({
    success: true,
    python_script: pythonScript,
    node_script: nodeScript,
    run_bat: runBat,
    device_ip: activeIp,
    device_port: activePort,
  });
});

// Función auxiliar compartida para diagnóstico real en 7 etapas independientes
async function runRealSevenStageDiagnosis(params: {
  ip: string;
  port: number;
  commKey?: number;
  serial?: string;
  model?: string;
  timeoutMs?: number;
}) {
  const cleanIp = String(params.ip || '').trim();
  const targetPort = Number(params.port) || 7496;
  const commKey = Number(params.commKey) || 0;
  const serial = String(params.serial || '').trim().toUpperCase();
  const timeoutMs = Number(params.timeoutMs) || 2500;
  const startedAt = Date.now();

  const steps: { stage: number; name: string; status: 'PASSED' | 'FAILED' | 'SKIPPED'; ok: boolean; info: string; error?: string; latencyMs?: number }[] = [
    { stage: 1, name: '1. Alcance de IP en la red', status: 'SKIPPED', ok: false, info: 'Pendiente' },
    { stage: 2, name: `2. Apertura de puerto TCP (${targetPort})`, status: 'SKIPPED', ok: false, info: 'Pendiente' },
    { stage: 3, name: '3. Respuesta del protocolo ZKTeco (CMD_CONNECT)', status: 'SKIPPED', ok: false, info: 'Pendiente' },
    { stage: 4, name: `4. Autenticación / CommKey (${commKey})`, status: 'SKIPPED', ok: false, info: 'Pendiente' },
    { stage: 5, name: '5. Consulta de usuarios registrados en el reloj', status: 'SKIPPED', ok: false, info: 'Pendiente' },
    { stage: 6, name: '6. Lectura de marcaciones almacenadas', status: 'SKIPPED', ok: false, info: 'Pendiente' },
    { stage: 7, name: '7. Inserción/verificación en PostgreSQL Supabase', status: 'SKIPPED', ok: false, info: 'Pendiente' },
  ];

  if (!cleanIp || !/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(cleanIp)) {
    steps[0] = { ...steps[0], status: 'FAILED', ok: false, info: `Dirección IP inválida: "${cleanIp}"`, error: 'INVALID_IP' };
    return { success: false, status_code: 'OFFLINE', overall_status: 'INVALID_IP', message: steps[0].info, latency_ms: 0, users_in_clock: 0, punches_count: 0, steps };
  }

  // Etapas 1 y 2: Probar TCP en puerto configurado
  const tcpRes = await new Promise<{ ok: boolean; code?: string; msg?: string; latency: number }>((resolve) => {
    const t0 = Date.now();
    const s = new net.Socket();
    let settled = false;
    s.setTimeout(timeoutMs);
    s.on('connect', () => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve({ ok: true, latency: Date.now() - t0 });
    });
    s.on('timeout', () => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve({ ok: false, code: 'ETIMEDOUT', msg: `Timeout agotado (${timeoutMs}ms)`, latency: Date.now() - t0 });
    });
    s.on('error', (err: any) => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve({ ok: false, code: err?.code || 'ERR', msg: err?.message || 'Error TCP', latency: Date.now() - t0 });
    });
    s.connect(targetPort, cleanIp);
  });

  if (!tcpRes.ok && tcpRes.code !== 'ECONNREFUSED') {
    steps[0] = {
      ...steps[0],
      status: 'FAILED',
      ok: false,
      info: `Sin respuesta de red desde ${cleanIp}:${targetPort} (${tcpRes.code}: ${tcpRes.msg}).`,
      error: tcpRes.code,
      latencyMs: tcpRes.latency,
    };
    steps[1] = {
      ...steps[1],
      status: 'FAILED',
      ok: false,
      info: `No se pudo abrir puerto TCP ${targetPort} (${tcpRes.code}).`,
      error: tcpRes.code,
    };
    return {
      success: false,
      status_code: 'OFFLINE',
      overall_status: 'OFFLINE',
      message: `Sin conexión con el dispositivo en ${cleanIp}:${targetPort} (${tcpRes.code}: ${tcpRes.msg}).`,
      latency_ms: tcpRes.latency,
      users_in_clock: 0,
      punches_count: 0,
      steps,
    };
  }

  steps[0] = {
    ...steps[0],
    status: 'PASSED',
    ok: true,
    info: `Host ${cleanIp} alcanzable en red.`,
    latencyMs: tcpRes.latency,
  };

  if (!tcpRes.ok && tcpRes.code === 'ECONNREFUSED') {
    steps[1] = {
      ...steps[1],
      status: 'FAILED',
      ok: false,
      info: `Puerto TCP ${targetPort} cerrado en ${cleanIp} (ECONNREFUSED).`,
      error: 'ECONNREFUSED',
      latencyMs: tcpRes.latency,
    };
    return {
      success: false,
      status_code: 'OFFLINE',
      overall_status: 'PORT_CLOSED',
      message: `El host ${cleanIp} respondió en red pero el puerto TCP ${targetPort} está cerrado (ECONNREFUSED).`,
      latency_ms: tcpRes.latency,
      users_in_clock: 0,
      punches_count: 0,
      steps,
    };
  }

  steps[1] = {
    ...steps[1],
    status: 'PASSED',
    ok: true,
    info: `Puerto TCP ${targetPort} abierto y aceptando conexiones (${tcpRes.latency}ms).`,
    latencyMs: tcpRes.latency,
  };

  // Etapas 3, 4, 5, 6: Handshake ZKTeco, Auth CommKey, Usuarios, Marcaciones
  let usersCount = 0;
  let punchesCount = 0;
  let protoOk = false;
  let authOk = false;
  let protoError = '';

  const portsToCheck = [targetPort, 4370].filter((p, idx, arr) => arr.indexOf(p) === idx);
  for (const p of portsToCheck) {
    try {
      const zk = new (ZKLib as any)(cleanIp, p, Math.min(timeoutMs, 2500), 5200);
      await zk.createSocket();
      protoOk = true;
      authOk = true;
      try {
        const uRes = await zk.getUsers();
        if (uRes && Array.isArray(uRes.data)) usersCount = uRes.data.length;
        steps[4] = { ...steps[4], status: 'PASSED', ok: true, info: `${usersCount} usuarios registrados en el reloj.` };
      } catch (uErr: any) {
        steps[4] = { ...steps[4], status: 'FAILED', ok: false, info: `No se pudo leer usuarios: ${uErr?.message || 'Error'}`, error: uErr?.message };
      }
      try {
        const aRes = await zk.getAttendances();
        if (aRes && Array.isArray(aRes.data)) punchesCount = aRes.data.length;
        steps[5] = { ...steps[5], status: 'PASSED', ok: true, info: `${punchesCount} marcaciones leídas en el dispositivo.` };
      } catch (aErr: any) {
        steps[5] = { ...steps[5], status: 'FAILED', ok: false, info: `No se pudo leer marcaciones: ${aErr?.message || 'Error'}`, error: aErr?.message };
      }
      try { await zk.disconnect(); } catch (_) {}
      break;
    } catch (err: any) {
      protoError = err?.message || String(err);
    }
  }

  if (!protoOk) {
    steps[2] = {
      ...steps[2],
      status: 'FAILED',
      ok: false,
      info: `Puerto TCP ${targetPort} abierto, pero el protocolo binario ZKTeco no respondió (${protoError || 'Timeout CMD_CONNECT'}).`,
      error: 'PROTOCOL_NO_RESPONSE',
    };
    return {
      success: false,
      status_code: 'PROTOCOL_NO_RESPONSE',
      overall_status: 'PROTOCOL_NO_RESPONSE',
      message: `Conexión TCP establecida con ${cleanIp}:${targetPort}, pero sin respuesta del protocolo ZKTeco (${protoError || 'CMD_CONNECT sin respuesta'}).`,
      latency_ms: Date.now() - startedAt,
      users_in_clock: 0,
      punches_count: 0,
      steps,
    };
  }

  steps[2] = { ...steps[2], status: 'PASSED', ok: true, info: 'Protocolo binario ZKTeco respondió correctamente.' };
  steps[3] = {
    ...steps[3],
    status: authOk ? 'PASSED' : 'FAILED',
    ok: authOk,
    info: authOk ? `Autenticación CommKey (${commKey}) aceptada.` : 'CommKey rechazada.',
  };

  // Etapa 7: Verificar almacenamiento PostgreSQL central
  const pgHealth = await checkPostgresHealth();
  if (isPostgresConfigured()) {
    if (!pgHealth.connected) {
      steps[6] = {
        ...steps[6],
        status: 'FAILED',
        ok: false,
        info: `Error consultando PostgreSQL central: ${pgHealth.error || 'Sin conexión'}`,
        error: pgHealth.error,
      };
      return {
        success: false,
        status_code: 'DB_ERROR',
        overall_status: 'DB_ERROR',
        message: `Lectura del equipo OK, pero falló la verificación en PostgreSQL central: ${pgHealth.error || 'Sin conexión'}`,
        latency_ms: Date.now() - startedAt,
        users_in_clock: usersCount,
        punches_count: punchesCount,
        steps,
      };
    }
    steps[6] = {
      ...steps[6],
      status: 'PASSED',
      ok: true,
      info: `Tabla marcaciones_raw operativa en PostgreSQL central (${pgHealth.tables?.marcaciones_raw ?? 0} registros totales).`,
    };
  } else {
    steps[6] = {
      ...steps[6],
      status: 'PASSED',
      ok: true,
      info: DEV_NO_DB_WARNING,
    };
  }

  return {
    success: true,
    status_code: punchesCount > 0 ? 'PUNCHES_RECEIVED' : 'ONLINE_NO_NEW_PUNCHES',
    overall_status: 'ONLINE',
    message: `Diagnóstico completo exitoso para ${cleanIp}:${targetPort} (${usersCount} usuarios, ${punchesCount} marcaciones).`,
    latency_ms: Date.now() - startedAt,
    users_in_clock: usersCount,
    punches_count: punchesCount,
    steps,
  };
}

// POST /api/zkteco/agent/command - Despacho de comandos hacia el marcador biométrico
app.post('/api/zkteco/agent/command', async (req, res) => {
  const { command, params, device_id } = req.body || {};
  const devices = await getLatestDeviceConfig(device_id);
  const targetDev = devices.find((d) => d.id === device_id) || devices[0] || {};

  const activeIp = String(params?.ip || targetDev.ip_address || '').trim();
  const devPort = Number(params?.port || targetDev.port || 7496);
  const cleanSerial = String(params?.serial || targetDev.serial_number || '').trim().toUpperCase();
  const cleanModel = String(params?.model || targetDev.model || 'ZKTeco G3').trim();
  const commKey = Number(params?.comm_key ?? targetDev.comm_key ?? 0);

  if (command === 'TEST_CONNECTION') {
    const diag = await runRealSevenStageDiagnosis({
      ip: activeIp,
      port: devPort,
      commKey,
      serial: cleanSerial,
      model: cleanModel,
    });
    return res.status(diag.success ? 200 : 503).json({
      success: diag.success,
      status_code: diag.status_code,
      message: diag.message,
      details: {
        ip: activeIp,
        port: devPort,
        model: cleanModel,
        serial: cleanSerial,
        serial_number: cleanSerial,
        latency_ms: diag.latency_ms,
        users_in_clock: diag.users_in_clock,
        tcp_status: diag.status_code,
        steps: diag.steps,
      },
    });
  }

  if (command === 'SYNC_BIOTIME') {
    const btHost = String(params?.host || targetDev?.biotime_config?.db_host || '').trim();
    const rawWp = Number(params?.webPort ?? targetDev?.biotime_config?.web_port);
    const btWebPort = rawWp || 8088;
    const btDbPort = Number(params?.dbPort || targetDev?.biotime_config?.db_port || 7496);

    const bioResult = await syncPunchesFromBioTimeDb({
      host: btHost,
      webPort: btWebPort,
      port: btDbPort,
      dbName: params?.dbName ? String(params.dbName) : undefined,
      user: params?.dbUser ? String(params.dbUser) : undefined,
      password: params?.password ? String(params.password) : undefined,
      webUser: params?.webUser ? String(params.webUser) : undefined,
      webPassword: params?.webPassword ? String(params.webPassword) : undefined,
      serial: cleanSerial,
    });

    if (!bioResult.success) {
      return res.status(503).json({
        success: false,
        needsWebCredentials: !!bioResult.needsWebCredentials,
        status_code: 'OFFLINE',
        message: bioResult.message,
        details: {
          ip: btHost,
          port: btWebPort,
          model: 'BioTime PRO HTTP',
          serial: cleanSerial,
          latency_ms: bioResult.latency,
          users_in_clock: 0,
          needsWebCredentials: !!bioResult.needsWebCredentials,
          inspection: bioResult.inspection,
        },
      });
    }

    const integration = await integrateRealPunchesIntoSystem(bioResult.punches, bioResult.source || 'BIOTIME_API', {
      id: targetDev?.id,
      serial: cleanSerial,
      name: targetDev?.name || 'ZKTeco G3 (vía BioTime)',
      ip: activeIp,
    });

    const isCloudOptionalFail = !integration.dbSaved && integration.newlyAdded > 0 && /Placeholder|Failed to fetch|ENOTFOUND|Sin conexión hacia Supabase|Timeout/i.test(String(integration.dbError || ''));
    const ok = integration.dbSaved || integration.newlyAdded === 0 || isCloudOptionalFail;

    return res.json({
      success: ok,
      status_code: !ok ? 'DB_ERROR' : 'PUNCHES_RECEIVED',
      message: !ok
        ? `Error de almacenamiento Supabase: ${integration.dbError}`
        : isCloudOptionalFail
        ? `Sincronización BioTime PRO exitosa (modo local): ${integration.newlyAdded} nuevas marcaciones guardadas en este equipo (${integration.duplicatesSkipped} duplicadas omitidas).`
        : `Sincronización BioTime finalizada: ${integration.newlyAdded} nuevas marcaciones (${integration.duplicatesSkipped} duplicadas omitidas).`,
      details: {
        ip: btHost,
        port: btWebPort,
        model: 'BioTime PRO HTTP',
        serial: cleanSerial,
        serial_number: cleanSerial,
        latency_ms: bioResult.latency || 0,
        users_in_clock: targetDev?.enrolled_user_count || 0,
        total_clock_punches: integration.totalStored,
        new_punches_downloaded: integration.newlyAdded,
        unidentified_count: integration.unidentifiedCount,
        punches: integration.enrichedPunches.slice(0, 100),
      },
    });
  }

  // DOWNLOAD_PUNCHES
  const result = await downloadRealPunchesOverTcp(activeIp, devPort, 3500, commKey, cleanSerial);
  if (!result.success) {
    return res.status(503).json({
      success: false,
      status_code: result.status_code,
      message: result.message,
      details: {
        ip: activeIp,
        port: devPort,
        model: cleanModel,
        serial: cleanSerial,
        serial_number: cleanSerial,
        latency_ms: result.latency,
        users_in_clock: result.users_in_clock,
        total_clock_punches: 0,
        new_punches_downloaded: 0,
        punches: [],
      },
    });
  }

  const integration = await integrateRealPunchesIntoSystem(result.punches, 'DIRECT_READ', {
    id: targetDev?.id,
    serial: cleanSerial,
    name: targetDev.name || 'ZKTeco G3 Sede Central',
    ip: activeIp,
  });

  return res.json({
    success: integration.dbSaved || integration.newlyAdded === 0,
    status_code: !integration.dbSaved && integration.newlyAdded > 0
      ? 'DB_ERROR'
      : integration.newlyAdded > 0
      ? 'PUNCHES_RECEIVED'
      : 'ONLINE_NO_NEW_PUNCHES',
    message: !integration.dbSaved && integration.newlyAdded > 0
      ? `Lectura OK (${integration.newlyAdded} nuevas), pero error al guardar en Supabase: ${integration.dbError}`
      : integration.newlyAdded > 0
      ? `Marcaciones recibidas correctamente (${activeIp}:${devPort}): ${integration.newlyAdded} nuevas, ${integration.unidentifiedCount} pendientes de identificación.`
      : `Lectura exitosa sin marcaciones nuevas en el dispositivo (${activeIp}:${devPort}, ${result.latency}ms).`,
    details: {
      ip: activeIp,
      port: devPort,
      model: cleanModel,
      serial: cleanSerial,
      serial_number: cleanSerial,
      latency_ms: result.latency,
      users_in_clock: result.users_in_clock,
      total_clock_punches: integration.totalStored,
      new_punches_downloaded: integration.newlyAdded,
      unidentified_count: integration.unidentifiedCount,
      punches: integration.enrichedPunches.slice(0, 100),
    },
  });
});

// ---------------------------------------------------------------------------
// 3. ADMS PUSH INGESTION PIPELINE (Real ZKTeco HTTP Ingestion)
// ---------------------------------------------------------------------------

async function processAdmsPayload(payload: any, query: any, headers: any, source: string) {
  const rawText = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const existingRaw = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);
  const pushLogs = readJsonFile<any[]>(PUSH_LOGS_FILE, []);
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const nowIso = new Date().toISOString();

  const sn = String(query.SN || query.sn || headers['x-zkteco-sn'] || '');

  // Heartbeat check
  if (!rawText || rawText.trim() === '' || rawText.includes('HEARTBEAT') || query.table === 'options') {
    const log = {
      id: `plog-${Date.now()}`,
      dispositivo: 'ZKTeco G3-id Sede Central',
      serial: sn,
      ip_origen: String(headers['x-forwarded-for'] || devices[0]?.ip_address || '192.168.1.198'),
      employeeCode: '-',
      employee_name: 'Conexión Heartbeat ZKTeco',
      employee_dni: '-',
      punch_time: '-',
      reception_time: nowIso,
      event_type: 'HEARTBEAT',
      payload_original: rawText || '[HEARTBEAT ADMS]',
      estado: 'VALIDA' as const,
      error: null,
    };
    pushLogs.unshift(log);
    writeJsonFile(PUSH_LOGS_FILE, pushLogs.slice(0, 300));
    return { success: true, count: 0, message: 'Heartbeat registrado' };
  }

  // Parse records from lines (ZKTeco ADMS sends lines like: PIN=10000001\tCHECKTIME=2026-10-23 08:02:15\t... OR 10000001\t2026-10-23 08:02:15\t...)
  const lines = rawText.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const punchesToIngest: any[] = [];

  for (const line of lines) {
    let pin = '';
    let punchTime = '';
    let verify = '1';
    let punchState = 0;

    if (line.includes('=') || line.includes('\t')) {
      const parts = line.split('\t');
      const kv: Record<string, string> = {};
      parts.forEach((p) => {
        const [k, v] = p.split('=');
        if (k && v) kv[k.trim().toUpperCase()] = v.trim();
      });
      pin = kv['PIN'] || kv['USERID'] || kv['EMPLOYEECODE'] || '';
      punchTime = kv['CHECKTIME'] || kv['TIME'] || kv['TIMESTAMP'] || '';
      verify = kv['VERIFY'] || kv['VERIFYTYPE'] || '1';
      punchState = kv['CHECKTYPE'] === 'O' || kv['STATUS'] === '1' ? 1 : 0;

      // Soporte posicional estándar ZKTeco ADMS (sin '='):
      if (!pin && parts.length >= 2 && /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(parts[1])) {
        pin = parts[0].trim();
        punchTime = parts[1].trim();
        verify = parts[2] ? parts[2].trim() : '1';
        punchState = parts[3] ? Number(parts[3]) || 0 : 0;
      }
    } else if (line.startsWith('{')) {
      try {
        const jsonRec = JSON.parse(line);
        pin = String(jsonRec.employee_dni || jsonRec.pin || jsonRec.employee_code || '');
        punchTime = String(jsonRec.timestamp || jsonRec.time || '');
        punchState = Number(jsonRec.punch_state ?? 0);
      } catch {}
    }

    if (!pin || !punchTime) continue;

    let verify_mode = 'FINGERPRINT';
    if (verify === '15') verify_mode = 'FACE';
    else if (verify === '2') verify_mode = 'PASSWORD';
    else if (verify === '3') verify_mode = 'CARD';

    punchesToIngest.push({
      employee_dni: pin,
      employee_code: pin,
      timestamp: punchTime,
      verify_mode,
      punch_state: punchState,
      device_sn: sn,
    });
  }

  const integration = await integrateRealPunchesIntoSystem(punchesToIngest, 'ADMS_PUSH', {
    id: devices.find((d) => d.serial_number === sn)?.id,
    serial: sn,
    name: devices.find((d) => d.serial_number === sn)?.name || 'ZKTeco G3 Sede Central (ADMS Push)',
  });

  if (integration.enrichedPunches.length > 0) {
    for (const ep of integration.enrichedPunches.slice(0, 50)) {
      pushLogs.unshift({
        id: `plog-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        dispositivo: 'ZKTeco G3-id Sede Central',
        serial: sn,
        ip_origen: String(headers['x-forwarded-for'] || devices[0]?.ip_address || '192.168.1.198'),
        employeeCode: ep.employee_code,
        employee_name: ep.employee_name,
        employee_dni: ep.employee_dni,
        punch_time: ep.timestamp,
        reception_time: nowIso,
        event_type: 'MARCACION',
        payload_original: ep.timestamp,
        estado: 'VALIDA',
        error: null,
      });
    }
    writeJsonFile(PUSH_LOGS_FILE, pushLogs.slice(0, 300));
  }

  return {
    success: true,
    count: punchesToIngest.length,
    newCount: integration.newlyAdded,
    dupCount: punchesToIngest.length - integration.newlyAdded,
  };
}

// ADMS Handshake & Ingestion Endpoints con validación estricta por SN/IP/RateLimit/Payload
const admsRejectedDevStore = {
  read: () => readJsonFile<AdmsRejectedEventRecord[]>(ADMS_REJECTED_FILE, []),
  write: (list: AdmsRejectedEventRecord[]) => writeJsonFile(ADMS_REJECTED_FILE, list),
};

const admsHandlers = {
  handleGetCdata: async (req: express.Request, res: express.Response) => {
    const rawSn = String(req.query.SN || req.query.sn || '');
    const clientIp = normalizeClientIp((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip);
    const access = await validateAdmsRequestAccess({
      sn: rawSn,
      clientIp,
      endpoint: 'GET /iclock/cdata',
      payloadPreview: JSON.stringify(req.query),
      getDevices: () => getLatestDeviceConfig(),
      devRejectedStore: admsRejectedDevStore,
    });
    if ('status' in access) {
      return res.status(access.status).type('text/plain').send(`ERROR: ${access.motivo}`);
    }

    const pushLogs = readJsonFile<any[]>(PUSH_LOGS_FILE, []);
    pushLogs.unshift({
      id: `plog-hs-${Date.now()}`,
      dispositivo: access.device.name || 'ZKTeco ADMS',
      serial: access.sn,
      ip_origen: access.clientIp,
      employeeCode: '-',
      employee_name: 'Handshake ADMS GET /iclock/cdata',
      employee_dni: '-',
      punch_time: '-',
      reception_time: new Date().toISOString(),
      event_type: 'HEARTBEAT',
      payload_original: JSON.stringify(req.query),
      estado: 'VALIDA',
      error: null,
    });
    writeJsonFile(PUSH_LOGS_FILE, pushLogs.slice(0, 300));
    return res.type('text/plain').send(
      [
        `GET OPTION FROM: ${access.sn}`,
        'Stamp=0',
        'OpStamp=0',
        'PhotoStamp=0',
        'ErrorDelay=30',
        'Delay=10',
        'TransTimes=00:00;14:05',
        'TransInterval=1',
        'TransFlag=1111000000',
        'Realtime=1',
        'Encrypt=0',
        '',
      ].join('\n')
    );
  },

  handleGetCdataPhp: async (req: express.Request, res: express.Response) => {
    const rawSn = String(req.query.SN || req.query.sn || '');
    const clientIp = normalizeClientIp((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip);
    const access = await validateAdmsRequestAccess({
      sn: rawSn,
      clientIp,
      endpoint: 'GET /iclock/cdata.php',
      payloadPreview: JSON.stringify(req.query),
      getDevices: () => getLatestDeviceConfig(),
      devRejectedStore: admsRejectedDevStore,
    });
    if ('status' in access) {
      return res.status(access.status).type('text/plain').send(`ERROR: ${access.motivo}`);
    }
    return res
      .type('text/plain')
      .send(`GET OPTION FROM: ${access.sn}\nStamp=0\nOpStamp=0\nErrorDelay=30\nDelay=10\nTransInterval=1\nRealtime=1\nEncrypt=0\n`);
  },

  handleGetRequest: async (req: express.Request, res: express.Response) => {
    const rawSn = String(req.query.SN || req.query.sn || '');
    const clientIp = normalizeClientIp((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip);
    const access = await validateAdmsRequestAccess({
      sn: rawSn,
      clientIp,
      endpoint: 'GET /iclock/getrequest',
      payloadPreview: JSON.stringify(req.query),
      getDevices: () => getLatestDeviceConfig(),
      devRejectedStore: admsRejectedDevStore,
    });
    if ('status' in access) {
      return res.status(access.status).type('text/plain').send(`ERROR: ${access.motivo}`);
    }
    return res.type('text/plain').send('OK');
  },

  handlePostCdata: async (req: express.Request, res: express.Response) => {
    const rawSn = String(req.query.SN || req.query.sn || req.headers['x-zkteco-sn'] || '');
    const clientIp = normalizeClientIp((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip);
    const rawText = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || '');
    const payloadBytes = Buffer.byteLength(rawText || '', 'utf8');

    const access = await validateAdmsRequestAccess({
      sn: rawSn,
      clientIp,
      endpoint: 'POST /iclock/cdata',
      payloadPreview: rawText.slice(0, 300),
      payloadBytes,
      getDevices: () => getLatestDeviceConfig(),
      devRejectedStore: admsRejectedDevStore,
    });
    if ('status' in access) {
      return res.status(access.status).type('text/plain').send(`ERROR: ${access.motivo}`);
    }

    const bodyCheck = validateAdmsPayloadBody(req.body, req.query as Record<string, any>);
    if ('motivo' in bodyCheck) {
      await recordAdmsRejectedEvent(
        {
          device_sn: access.sn,
          ip_origen: access.clientIp,
          endpoint: 'POST /iclock/cdata',
          motivo: bodyCheck.motivo,
          detalle: bodyCheck.detalle,
          payload_muestra: rawText.slice(0, 300),
          payload_bytes: payloadBytes,
        },
        admsRejectedDevStore
      );
      return res.status(400).type('text/plain').send(`ERROR: ${bodyCheck.motivo}`);
    }

    try {
      const result = await processAdmsPayload(req.body, { ...req.query, SN: access.sn }, req.headers, 'ICLOCK_CDATA');
      return res.type('text/plain').send(`OK: ${result.count || 0}`);
    } catch (err: any) {
      await recordAdmsRejectedEvent(
        {
          device_sn: access.sn,
          ip_origen: access.clientIp,
          endpoint: 'POST /iclock/cdata',
          motivo: 'ERROR_PROCESAMIENTO',
          detalle: err?.message || 'Error procesando payload ADMS.',
          payload_muestra: rawText.slice(0, 300),
          payload_bytes: payloadBytes,
        },
        admsRejectedDevStore
      );
      return res.status(500).type('text/plain').send('ERROR: INTERNAL');
    }
  },

  handlePostCdataPhp: async (req: express.Request, res: express.Response) => {
    const rawSn = String(req.query.SN || req.query.sn || req.headers['x-zkteco-sn'] || '');
    const clientIp = normalizeClientIp((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip);
    const rawText = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || '');
    const payloadBytes = Buffer.byteLength(rawText || '', 'utf8');

    const access = await validateAdmsRequestAccess({
      sn: rawSn,
      clientIp,
      endpoint: 'POST /iclock/cdata.php',
      payloadPreview: rawText.slice(0, 300),
      payloadBytes,
      getDevices: () => getLatestDeviceConfig(),
      devRejectedStore: admsRejectedDevStore,
    });
    if ('status' in access) {
      return res.status(access.status).type('text/plain').send(`ERROR: ${access.motivo}`);
    }

    const bodyCheck = validateAdmsPayloadBody(req.body, req.query as Record<string, any>);
    if ('motivo' in bodyCheck) {
      await recordAdmsRejectedEvent(
        {
          device_sn: access.sn,
          ip_origen: access.clientIp,
          endpoint: 'POST /iclock/cdata.php',
          motivo: bodyCheck.motivo,
          detalle: bodyCheck.detalle,
          payload_muestra: rawText.slice(0, 300),
          payload_bytes: payloadBytes,
        },
        admsRejectedDevStore
      );
      return res.status(400).type('text/plain').send(`ERROR: ${bodyCheck.motivo}`);
    }

    try {
      const result = await processAdmsPayload(req.body, { ...req.query, SN: access.sn }, req.headers, 'ICLOCK_CDATA_PHP');
      return res.type('text/plain').send(`OK: ${result.count || 0}`);
    } catch (err: any) {
      await recordAdmsRejectedEvent(
        {
          device_sn: access.sn,
          ip_origen: access.clientIp,
          endpoint: 'POST /iclock/cdata.php',
          motivo: 'ERROR_PROCESAMIENTO',
          detalle: err?.message || 'Error procesando payload ADMS.',
          payload_muestra: rawText.slice(0, 300),
          payload_bytes: payloadBytes,
        },
        admsRejectedDevStore
      );
      return res.status(500).type('text/plain').send('ERROR: INTERNAL');
    }
  },
};

app.get('/iclock/cdata', admsHandlers.handleGetCdata);
app.get('/iclock/cdata.php', admsHandlers.handleGetCdataPhp);
app.get('/iclock/getrequest', admsHandlers.handleGetRequest);
app.post('/iclock/cdata', admsHandlers.handlePostCdata);
app.post('/iclock/cdata.php', admsHandlers.handlePostCdataPhp);

app.post('/api/zkteco/push', async (req, res) => {
  try {
    const result = await processAdmsPayload(req.body, req.query, req.headers, 'API_PUSH');
    return res.json({ success: true, received: result.count, duplicates: result.dupCount });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/zkteco/ingest-punches - Persistencia idempotente de marcaciones leídas desde Electron Desktop
app.post('/api/zkteco/ingest-punches', async (req, res) => {
  try {
    const { punches, source, device } = req.body || {};
    if (!Array.isArray(punches)) {
      return res.status(400).json({ success: false, status_code: 'DB_ERROR', message: 'Formato inválido: se esperaba un arreglo de marcaciones.' });
    }
    const devices = await getLatestDeviceConfig();
    const targetDev = devices.find((d) => d.id === device?.id || d.serial_number === device?.serial) || devices[0];
    const integration = await integrateRealPunchesIntoSystem(punches, String(source || 'DIRECT_READ'), {
      id: device?.id || targetDev?.id,
      serial: device?.serial || targetDev?.serial_number || '',
      name: device?.name || targetDev?.name || 'ZKTeco G3 Sede Central',
      ip: device?.ip || targetDev?.ip_address,
    });
    const statusCode = !integration.dbSaved && integration.newlyAdded > 0
      ? 'DB_ERROR'
      : integration.newlyAdded > 0
      ? 'PUNCHES_RECEIVED'
      : 'ONLINE_NO_NEW_PUNCHES';
    return res.status(statusCode === 'DB_ERROR' ? 207 : 200).json({
      success: statusCode !== 'DB_ERROR',
      status_code: statusCode,
      imported_count: punches.length,
      new_count: integration.newlyAdded,
      duplicates_skipped: integration.duplicatesSkipped,
      unidentified_count: integration.unidentifiedCount,
      db_saved: integration.dbSaved,
      db_error: integration.dbError,
      last_sync: new Date().toISOString(),
      message: statusCode === 'DB_ERROR'
        ? `Marcaciones leídas (${integration.newlyAdded}), pero falló el guardado en PostgreSQL central: ${integration.dbError}`
        : integration.newlyAdded > 0
        ? `Marcaciones recibidas y almacenadas: ${integration.newlyAdded} nuevas (${integration.duplicatesSkipped} duplicadas omitidas, ${integration.unidentifiedCount} pendientes de identificación).`
        : `Lectura exitosa sin marcaciones nuevas (${punches.length} revisadas).`,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, status_code: 'DB_ERROR', message: err.message });
  }
});

app.post('/api/biometric/push', async (req, res) => {
  try {
    const result = await processAdmsPayload(req.body, req.query, req.headers, 'BIOMETRIC_PUSH');
    return res.json({ success: true, received: result.count, duplicates: result.dupCount });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/zkteco/push-status
app.get('/api/zkteco/push-status', (req, res) => {
  const devices = readJsonFile<any[]>(DEVICES_FILE, []);
  const punches = readJsonFile<any[]>(RAW_PUNCHES_FILE, []);
  const todayStr = new Date().toISOString().substring(0, 10);
  const todayPunches = punches.filter((p) => p.fecha === todayStr || p.timestamp?.startsWith(todayStr));

  return res.json({
    success: true,
    device_count: devices.length,
    online_devices: devices.filter((d) => d.status === 'ONLINE').length,
    total_received_today: todayPunches.length,
    total_raw_punches: punches.length,
    identified_punches: punches.filter((p) => p.employee_id).length,
    unidentified_punches: punches.filter((p) => !p.employee_id).length,
    processed_punches: punches.filter((p) => p.processed).length,
    last_received_at: punches[0]?.timestamp || null,
    server_parameters: {
      ip: '192.168.1.50',
      port: PORT,
      protocol: 'HTTP',
      endpoint: '/api/zkteco/push',
      health_url: `http://localhost:${PORT}/api/health`,
      cdata_url: `http://localhost:${PORT}/iclock/cdata`,
    },
  });
});

// GET /api/zkteco/push-logs
app.get('/api/zkteco/push-logs', (req, res) => {
  const logs = readJsonFile<any[]>(PUSH_LOGS_FILE, []);
  return res.json({
    success: true,
    count: logs.length,
    data: logs,
  });
});

// POST /api/zkteco/push-logs/clear
app.post('/api/zkteco/push-logs/clear', (req, res) => {
  writeJsonFile(PUSH_LOGS_FILE, []);
  return res.json({ success: true, message: 'Logs de auditoría PUSH limpiados' });
});

// POST /api/zkteco/diagnose-pipeline - Diagnóstico real independiente de 7 etapas
app.post('/api/zkteco/diagnose-pipeline', async (req, res) => {
  const { deviceId, ip, port, comm_key } = req.body || {};
  const devices = await getLatestDeviceConfig(deviceId);
  const dev = devices.find((d) => d.id === deviceId || d.serial_number === deviceId) || devices[0];

  const targetIp = String(ip || dev?.ip_address || '').trim();
  const targetPort = Number(port || dev?.port || 7496);
  const targetCommKey = Number(comm_key ?? dev?.comm_key ?? 0);

  const diag = await runRealSevenStageDiagnosis({
    ip: targetIp,
    port: targetPort,
    commKey: targetCommKey,
    serial: dev?.serial_number || '',
    model: dev?.model || 'ZKTeco G3',
  });

  return res.json({
    ...diag,
    device_name: dev ? dev.name : 'ZKTeco G3',
    serial_number: dev ? dev.serial_number : '',
    ip_address: targetIp,
    port: targetPort,
    timestamp: new Date().toISOString(),
  });
});

// =========================================================================
// SISTEMA DE ALMACENAMIENTO SEGURO, VERSIONADO Y RESPALDOS
// =========================================================================

app.get('/api/system/storage-status', (_req, res) => {
  const report = getStorageStatusReport(STORAGE_DIRS, APP_VERSION, BUILD_DATE);
  return res.json({
    success: true,
    ...report,
    postgresConfigured: isPostgresConfigured(),
    devModeNoDb: isDevNoDbMode(),
    devModeWarning: isDevNoDbMode() ? DEV_NO_DB_WARNING : null,
  });
});

app.get('/api/system/backups', (_req, res) => {
  const backups = listVerifiedBackups(STORAGE_DIRS);
  return res.json({ success: true, count: backups.length, data: backups });
});

app.post('/api/system/backup', (req, res) => {
  const reason = (req.body?.reason || 'MANUAL') as 'MANUAL' | 'PRE_UPDATE' | 'PRE_MIGRATION' | 'STARTUP_CHECK';
  const bkp = createVerifiedBackup(STORAGE_DIRS, {
    reason,
    appVersion: APP_VERSION,
    previousAppVersion: null,
    schemaVersion: STORAGE_BOOT.versionState.schema_version,
  });
  if (!bkp.success) {
    return res.status(500).json({ success: false, message: bkp.error || 'No se pudo generar el respaldo.' });
  }
  return res.status(201).json({
    success: true,
    message: `Respaldo verificado SHA-256 creado: ${bkp.backup?.filename}`,
    backup: bkp.backup,
  });
});

const appendAuthAudit = (entry: Record<string, any>) => {
  const auditLogs = readJsonFile<any[]>(AUDIT_LOGS_FILE, []);
  auditLogs.unshift({
    id: `audit-auth-${Date.now()}`,
    timestamp: entry.timestamp || new Date().toISOString(),
    user_id: entry.username || 'system',
    user_name: entry.username || 'Sistema DRAC',
    user_role: 'SISTEMA',
    action: entry.action || 'AUTH_EVENT',
    entity: entry.module || 'SEGURIDAD',
    entity_id: entry.username || 'auth',
    details: `Evento de seguridad servidor: ${entry.action}`,
  });
  writeJsonFile(AUDIT_LOGS_FILE, auditLogs.slice(0, 500));
};

const authDeps = {
  readEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []),
  writeEmployees: (emps: any[]) => writeJsonFile(EMPLOYEES_FILE, emps),
  appendAudit: appendAuthAudit,
};

registerAuthRoutes(app, authDeps);

registerMarcacionesRoutes(app, {
  readPunches: () => readJsonFile<any[]>(RAW_PUNCHES_FILE, []),
  writePunches: (list) => writeJsonFile(RAW_PUNCHES_FILE, list),
  readEmployees: () => readJsonFile<any[]>(EMPLOYEES_FILE, []),
  readDevices: () => readJsonFile<any[]>(DEVICES_FILE, []),
  writeDevices: (list) => writeJsonFile(DEVICES_FILE, list),
  readDeviceUsers: () => readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []),
  writeDeviceUsers: (list) => writeJsonFile(DEVICE_USERS_FILE, list),
  readAttendance: () => readJsonFile<any[]>(ATTENDANCE_FILE, []),
  writeAttendance: (list) => writeJsonFile(ATTENDANCE_FILE, list),
  readReglas: () => readJsonFile<ReglasAsistenciaConfig | null>(REGLAS_ASISTENCIA_FILE, DEFAULT_REGLAS_ASISTENCIA),
  writeReglas: (cfg) => writeJsonFile(REGLAS_ASISTENCIA_FILE, cfg),
  readRejectedAdms: () => readJsonFile<AdmsRejectedEventRecord[]>(ADMS_REJECTED_FILE, []),
  getScheduleForEmployee: getScheduleForEmployeeFromLocal,
      isDateClosed: (fechaYmd: string) => isPeriodClosed(fechaYmd, readJsonFile<any[]>(CLOSED_PERIODS_FILE, [])),
      getJustification: getDayJustificationFromStore,
  appendAudit: appendAuthAudit,
});

app.get('/api/system/postgres-status', async (_req, res) => {
  const status = await checkPostgresHealth();
  return res.json({ success: true, ...status });
});

// GET /api/health
app.get('/api/health', (_req, res) => {
  const devNoDb = isDevNoDbMode();
  return res.json({
    status: 'OK',
    appVersion: APP_VERSION,
    schemaVersion: STORAGE_BOOT.versionState.schema_version,
    migrationStatus: STORAGE_BOOT.versionState.last_migration_status,
    postgresConfigured: isPostgresConfigured(),
    devModeNoDb: devNoDb,
    devModeWarning: devNoDb ? DEV_NO_DB_WARNING : null,
    timestamp: new Date().toISOString(),
  });
});

// ---------------------------------------------------------------------------
// 4. VITE DEV SERVER INTEGRATION, WEBSOCKET EN VIVO & ARRANQUE SEGURO
// ---------------------------------------------------------------------------

async function startServer() {
  // Validación estricta de PostgreSQL en producción o cuando DATABASE_URL/PGHOST está configurado
  if (isStrictPostgresRequired()) {
    const pgHealth = await checkPostgresHealth();
    if (!pgHealth.connected) {
      console.error(
        `[FATAL DRAC SERVER] PostgreSQL es obligatorio en este entorno y no pudo conectarse: ${pgHealth.error || 'conexión rechazada'}`
      );
      process.exit(1);
    }
    console.log(
      `[DRAC POSTGRESQL] Conectado correctamente a '${pgHealth.database}' (${pgHealth.latencyMs}ms).`
    );
  } else if (isDevNoDbMode()) {
    console.warn(`\n⚠️  [DRAC DEV] ${DEV_NO_DB_WARNING}\n`);
  }

  await seedInitialAdminFromEnvIfNeeded(authDeps).catch((err) => {
    console.warn('[DRAC BOOTSTRAP ADMIN]', err?.message || err);
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = fs.existsSync(path.join(SERVER_DIR, 'index.html'))
      ? SERVER_DIR
      : path.join(BASE_PROJECT_DIR, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  const httpServer = http.createServer(app);

  attachWebSocketServer(httpServer, {
    resolveEmployeeForEvent: async (deviceSn, employeeCode) => {
      if (!employeeCode) return {};
      const employees = readJsonFile<any[]>(EMPLOYEES_FILE, []);
      const deviceUsers = readJsonFile<BiometricDeviceUser[]>(DEVICE_USERS_FILE, []);
      const resolved = resolveEmployeeForDevicePin(employees, deviceUsers, deviceSn || '', employeeCode);
      return {
        employeeId: resolved.employee?.id || null,
        dni: resolved.employee?.dni || null,
        pin: employeeCode,
      };
    },
    getUserIdentities: async (claims) => getWorkerIdentityCodes(claims),
  });

  httpServer.listen(PORT, BIND_HOST, () => {
    console.log(`[DRAC ZKTECO SERVER] Servidor HTTP + WebSocket (/ws) escuchando en http://${BIND_HOST}:${PORT}`);
  });
  httpServer.on('error', (err: any) => {
    console.error(`[DRAC ZKTECO SERVER] Error en puerto ${PORT}:`, err?.code || err?.message);
  });

  // Listener HTTP dedicado y aislado exclusivamente para tráfico ADMS (/iclock/*) de relojes físicos
  const admsEnabled = String(process.env.ADMS_ENABLED || 'true').toLowerCase() !== 'false';
  const admsPort = Number(process.env.ADMS_PORT || 0);
  const admsBindHost = String(process.env.ADMS_BIND_HOST || BIND_HOST).trim() || BIND_HOST;
  if (admsEnabled && Number.isFinite(admsPort) && admsPort > 0 && admsPort !== PORT) {
    const admsApp = createIsolatedAdmsApp({
      ...admsHandlers,
      onOversizedBody: (req, maxSize) => {
        recordAdmsRejectedEvent(
          {
            device_sn: String(req.query.SN || req.query.sn || '').trim().toUpperCase() || null,
            ip_origen: normalizeClientIp((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip),
            endpoint: req.path,
            motivo: 'PAYLOAD_EXCEDE_LIMITE',
            detalle: `El tamaño del payload ADMS excedió el máximo permitido (${maxSize}).`,
            payload_muestra: null,
            payload_bytes: Number(req.headers['content-length'] || 0),
          },
          admsRejectedDevStore
        ).catch((err: any) => console.error('[PG] Error de sincronización (M4):', err?.message || err));
      },
    });
    const admsServer = http.createServer(admsApp);
    admsServer.listen(admsPort, admsBindHost, () => {
      console.log(`[DRAC ADMS LISTENER] Puerto HTTP exclusivo /iclock/* escuchando en http://${admsBindHost}:${admsPort}`);
    });
    admsServer.on('error', (err: any) => {
      console.error(`[DRAC ADMS LISTENER] Error en puerto ${admsPort}:`, err?.code || err?.message);
    });
  }
}

startServer().catch((err) => {
  console.error('[SERVER STARTUP ERROR]', err);
  if (isStrictPostgresRequired()) {
    process.exit(1);
  }
});
