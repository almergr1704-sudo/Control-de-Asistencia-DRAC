/**
 * Perfiles canónicos DRAC y grupos de permisos del servidor.
 * La tabla central de vistas/funciones por perfil está en src/utils/permissions.ts
 * y se aplica tanto en la pantalla (router/menú) como en el servidor (API).
 *
 * El perfil RRHH fue eliminado: los usuarios que lo tenían pasan a TRABAJADOR.
 */
export const CANONICAL_ROLES = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
  'DIRECTOR_DEPENDENCIA',
  'JEFE_AREA',
  'CONTROL_ASISTENCIA',
  'VIGILANCIA',
  'TRABAJADOR',
] as const;

export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

const LEGACY_ROLE_MAP: Record<string, CanonicalRole> = {
  ADMIN_GENERAL: 'SUPER_ADMIN',
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMINISTRADOR_SISTEMA: 'ADMINISTRADOR_SISTEMA',
  // Perfil RRHH eliminado (dic-2026): sus usuarios quedan como TRABAJADOR.
  HR_ADMIN: 'TRABAJADOR',
  RRHH: 'TRABAJADOR',
  JEFE_RRHH: 'JEFE_RRHH',
  DIRECTOR_GENERAL: 'DIRECTOR_DEPENDENCIA',
  DIRECTOR_DEPENDENCIA: 'DIRECTOR_DEPENDENCIA',
  JEFE: 'JEFE_AREA',
  JEFE_INMEDIATO: 'JEFE_AREA',
  SUPERVISOR: 'JEFE_AREA',
  JEFE_AREA: 'JEFE_AREA',
  CONTROL_ASISTENCIA: 'CONTROL_ASISTENCIA',
  VIGILANCIA: 'VIGILANCIA',
  SECURITY_GUARD: 'VIGILANCIA',
  SEGURIDAD_GARITA: 'VIGILANCIA',
  EMPLOYEE: 'TRABAJADOR',
  TRABAJADOR: 'TRABAJADOR',
};

export function normalizeRole(rawRole?: string | null): CanonicalRole {
  const key = String(rawRole || '')
    .trim()
    .toUpperCase();
  return LEGACY_ROLE_MAP[key] || 'TRABAJADOR';
}

export function normalizeRoleList(roles?: unknown, fallbackRole?: string | null): CanonicalRole[] {
  const list = Array.isArray(roles) ? roles : [];
  const mapped = list
    .map((r) => normalizeRole(String(r || '')))
    .filter(Boolean);
  if (mapped.length === 0 && fallbackRole) {
    mapped.push(normalizeRole(fallbackRole));
  }
  if (mapped.length === 0) {
    mapped.push('TRABAJADOR');
  }
  return Array.from(new Set(mapped));
}

/** Administración total del sistema. */
export const GLOBAL_ADMIN_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
];

/**
 * Gestión operativa de personal y asistencia (registrar personal, horarios,
 * memorándums, encargaturas, correcciones, cierres). La Jefa de RRHH es solo lectura.
 */
export const HR_AND_ATTENDANCE_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'CONTROL_ASISTENCIA',
];

/** Biométricos, dispositivos y carga de marcaciones. */
export const MANAGEMENT_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'CONTROL_ASISTENCIA',
];

/** Ven la información de todo el personal (Jefa de RRHH en solo lectura). */
export const READ_ALL_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
  'CONTROL_ASISTENCIA',
];

/** Segundo paso (visto bueno de RRHH) de papeletas y vacaciones de todo el personal. */
export const HR_APPROVER_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
];

/** Jefaturas: ven y dan visto bueno solo al personal de su dependencia. */
export const BOSS_ROLES: readonly CanonicalRole[] = [
  'DIRECTOR_DEPENDENCIA',
  'JEFE_AREA',
];

/** Únicos que registran hora de salida/retorno. Los administradores solo corrigen con motivo (auditado). */
export const SECURITY_GATE_ROLES: readonly CanonicalRole[] = [
  'VIGILANCIA',
];

export function hasAnyCanonicalRole(
  userRoles: string[],
  allowed: readonly string[]
): boolean {
  const normalizedUser = normalizeRoleList(userRoles);
  const normalizedAllowed = new Set(allowed.map((r) => normalizeRole(r)));
  return normalizedUser.some((r) => normalizedAllowed.has(r));
}

export function isWorkerOnlyRole(userRoles: string[], primaryRole?: string): boolean {
  const normalized = normalizeRoleList(userRoles, primaryRole);
  return normalized.length === 1 && normalized[0] === 'TRABAJADOR';
}

/**
 * Aplica solo el perfil activo elegido al ingresar (cabecera X-Active-Role).
 * Si la cabecera no corresponde a un perfil asignado al usuario, se usa su perfil principal.
 */
export function restrictClaimsToActiveRole<T extends { roles?: any; primary_role?: any }>(
  claims: T,
  requestedRole?: string | null
): T {
  const assigned = normalizeRoleList(claims.roles, claims.primary_role);
  const wanted = requestedRole ? normalizeRole(requestedRole) : null;
  // Todo usuario es también trabajador: siempre puede operar con el perfil TRABAJADOR.
  const active: CanonicalRole =
    wanted && (assigned.includes(wanted) || wanted === 'TRABAJADOR')
      ? wanted
      : assigned.includes(normalizeRole(claims.primary_role))
        ? normalizeRole(claims.primary_role)
        : assigned[0];
  return { ...claims, roles: [active], primary_role: active, assigned_roles: assigned } as T;
}
