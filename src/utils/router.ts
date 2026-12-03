import { RoleType } from '../types';
import { normalizeRole } from './roleUtils';

export const VIEW_TO_HASH: Record<string, string> = {
  dash_overview: '#/dashboard',
  org_deps: '#/organizacion/dependencias',
  org_dirs: '#/organizacion/direcciones',
  org_areas: '#/organizacion/areas',
  org_cargos: '#/organizacion/cargos',
  org_resps: '#/organizacion/responsables',
  org_bulk: '#/organizacion/carga-masiva',
  personnel_list: '#/directorio-personal/directorio',
  personnel_new: '#/directorio-personal/registrar',
  personnel_assign: '#/directorio-personal/asignaciones',
  personnel_history: '#/directorio-personal/historial',
  personnel_encargaturas: '#/directorio-personal/encargaturas',
  personnel_bulk: '#/directorio-personal/carga-masiva',
  shifts_turnos: '#/turnos',
  shifts_horarios: '#/horarios',
  shifts_assign: '#/asignacion-horarios',
  attendance_list: '#/asistencia',
  attendance_punches: '#/marcaciones',
  attendance_incidents: '#/incidencias',
  attendance_corrections: '#/asistencia/correcciones',
  attendance_memorandums: '#/asistencia/memorandums',
  devices_list: '#/biometricos/dispositivos',
  devices_biotime: '#/biometricos/biotime-pro',
  devices_users: '#/biometricos/usuarios-relojes',
  devices_sync: '#/biometricos/sincronizacion',
  devices_agent: '#/biometricos/agente-lan',
  devices_diag: '#/biometricos/pruebas-diagnostico',
  devices_spec: '#/biometricos/especificacion',
  devices_staging: '#/biometricos/staging',
  vacations_new: '#/vacaciones/solicitar',
  vacations_requests: '#/vacaciones/solicitudes',
  vacations_my: '#/vacaciones/mis-vacaciones',
  vacations_approvals: '#/vacaciones/aprobaciones',
  vacations_history: '#/vacaciones/historial',
  papeletas_new: '#/papeletas/nueva',
  papeletas_my: '#/papeletas/mis-papeletas',
  papeletas_pending: '#/papeletas/pendientes',
  papeletas_approved: '#/papeletas/aprobadas',
  papeletas_history: '#/papeletas/historial',
  security_papeletas: '#/vigilancia',
  security_exit: '#/vigilancia/salidas',
  security_return: '#/vigilancia/retornos',
  security_outside: '#/vigilancia/personal-fuera',
  reports_attendance: '#/reportes/asistencia',
  reports_tardiness: '#/reportes/tardanzas',
  reports_absences: '#/reportes/faltas',
  reports_overtime: '#/reportes/horas-extras',
  reports_vacations: '#/reportes/vacaciones',
  reports_papeletas: '#/reportes/papeletas',
  reports_exits: '#/reportes/salidas',
  admin_users: '#/administracion/usuarios',
  admin_roles: '#/administracion/roles',
  admin_audit: '#/administracion/auditoria',
  config_system: '#/configuracion',
};

export const HASH_TO_VIEW: Record<string, string> = Object.entries(VIEW_TO_HASH).reduce(
  (acc, [view, hash]) => {
    acc[hash] = view;
    return acc;
  },
  {} as Record<string, string>
);

export const VIEW_TO_GROUP: Record<string, string> = {
  dash_overview: 'inicio',
  org_deps: 'org',
  org_dirs: 'org',
  org_areas: 'org',
  org_cargos: 'org',
  org_resps: 'org',
  org_bulk: 'org',
  personnel_list: 'personnel',
  personnel_new: 'personnel',
  personnel_assign: 'personnel',
  personnel_history: 'personnel',
  personnel_encargaturas: 'personnel',
  personnel_bulk: 'personnel',
  shifts_turnos: 'shifts',
  shifts_horarios: 'shifts',
  shifts_assign: 'shifts',
  attendance_list: 'attendance',
  attendance_punches: 'attendance',
  attendance_incidents: 'attendance',
  attendance_corrections: 'attendance',
  attendance_memorandums: 'attendance',
  devices_list: 'devices',
  devices_biotime: 'devices',
  devices_users: 'devices',
  devices_sync: 'devices',
  devices_agent: 'devices',
  devices_diag: 'devices',
  devices_spec: 'devices',
  devices_staging: 'devices',
  vacations_new: 'vacations',
  vacations_requests: 'vacations',
  vacations_my: 'vacations',
  vacations_approvals: 'vacations',
  vacations_history: 'vacations',
  papeletas_new: 'papeletas',
  papeletas_my: 'papeletas',
  papeletas_pending: 'papeletas',
  papeletas_approved: 'papeletas',
  papeletas_history: 'papeletas',
  security_papeletas: 'security',
  security_exit: 'security',
  security_return: 'security',
  security_outside: 'security',
  reports_attendance: 'reports',
  reports_tardiness: 'reports',
  reports_absences: 'reports',
  reports_overtime: 'reports',
  reports_vacations: 'reports',
  reports_papeletas: 'reports',
  reports_exits: 'reports',
  admin_users: 'admin',
  admin_roles: 'admin',
  admin_audit: 'admin',
  config_system: 'config',
};

// ---------------------------------------------------------------------------
// TABLA CENTRAL DE PERMISOS POR PERFIL (dic-2026)
// Se aplica al menú y a la navegación por enlace (#/...). El servidor aplica la misma
// política en la API (server/roles.ts + middleware /api), filtrando los datos por perfil activo.
// ---------------------------------------------------------------------------
const ALL_VIEWS = Object.keys(VIEW_TO_HASH);
const byPrefix = (...prefixes: string[]) => ALL_VIEWS.filter((v) => prefixes.some((p) => v.startsWith(p)));

/** Información personal: su asistencia, marcaciones, papeletas, vacaciones y reportes propios. */
const PERSONAL_VIEWS = [
  'dash_overview',
  'attendance_list',
  'attendance_punches',
  'papeletas_new',
  'papeletas_my',
  'vacations_new',
  'vacations_requests',
  'vacations_my',
  'vacations_history',
  ...byPrefix('reports_'),
];

/** Visto bueno (paso de jefatura). */
const BOSS_APPROVAL_VIEWS = [
  'papeletas_pending',
  'papeletas_approved',
  'papeletas_history',
  'vacations_requests',
  'vacations_approvals',
  'vacations_history',
];

export const PROFILE_VIEW_PERMISSIONS: Record<string, readonly string[]> = {
  // Acceso a todo el sistema.
  SUPER_ADMIN: [...ALL_VIEWS, 'architecture', 'rbac', 'state_machine', 'zkteco_spec', 'api_docs'],
  ADMINISTRADOR_SISTEMA: [...ALL_VIEWS, 'architecture', 'rbac', 'state_machine', 'zkteco_spec', 'api_docs'],
  // Solo lectura de todo el personal + visto bueno de papeletas/vacaciones de todo el personal.
  JEFE_RRHH: [
    ...PERSONAL_VIEWS,
    ...BOSS_APPROVAL_VIEWS,
    'personnel_list',
    'personnel_history',
    'personnel_encargaturas',
    'shifts_turnos',
    'shifts_horarios',
    'shifts_assign',
    'attendance_incidents',
    'attendance_memorandums',
  ],
  // Gestión operativa: personal, horarios, memorándums, encargaturas, correcciones, cierres,
  // biométricos y reportes. Ve la asistencia de todo el personal. No aprueba. No toca Organización.
  CONTROL_ASISTENCIA: [
    ...PERSONAL_VIEWS,
    ...byPrefix('personnel_', 'shifts_', 'attendance_', 'devices_', 'reports_'),
    'papeletas_history',
  ],
  // Jefes: solo el personal de su oficina (el servidor filtra los datos).
  DIRECTOR_DEPENDENCIA: [...PERSONAL_VIEWS, ...BOSS_APPROVAL_VIEWS, 'personnel_list'],
  JEFE_AREA: [...PERSONAL_VIEWS, ...BOSS_APPROVAL_VIEWS, 'personnel_list'],
  // Vigilancia: su perfil personal, salidas/retornos en garita e historial de papeletas aprobadas.
  VIGILANCIA: [...PERSONAL_VIEWS, ...byPrefix('security_'), 'papeletas_history'],
  // Trabajador: solo su información.
  TRABAJADOR: PERSONAL_VIEWS,
};

/** Un trabajador con encargatura vigente de jefatura ve y aprueba a ese equipo solo durante la vigencia. */
let temporaryBossContext = false;
export function setTemporaryBossContext(isEncargadoVigente: boolean): void {
  temporaryBossContext = Boolean(isEncargadoVigente);
}

export function isViewAllowedForRole(viewId: string, rawRole: RoleType): boolean {
  const role = normalizeRole(rawRole);
  const allowed = PROFILE_VIEW_PERMISSIONS[role] || PROFILE_VIEW_PERMISSIONS.TRABAJADOR;
  if (allowed.includes(viewId)) return true;
  if (temporaryBossContext && role === 'TRABAJADOR' && (BOSS_APPROVAL_VIEWS.includes(viewId) || viewId === 'personnel_list')) {
    return true;
  }
  return false;
}

export function getViewFromHash(hash: string, role: RoleType): string {
  const cleanHash = hash ? (hash.startsWith('#') ? hash : `#${hash}`) : '#/dashboard';
  const matchedView = HASH_TO_VIEW[cleanHash] || HASH_TO_VIEW['#/'] || 'dash_overview';

  if (isViewAllowedForRole(matchedView, role)) {
    return matchedView;
  }

  return 'dash_overview';
}
