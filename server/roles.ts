export const CANONICAL_ROLES = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
  'RRHH',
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
  HR_ADMIN: 'RRHH',
  RRHH: 'RRHH',
  JEFE_RRHH: 'JEFE_RRHH',
  DIRECTOR_GENERAL: 'DIRECTOR_DEPENDENCIA',
  DIRECTOR_DEPENDENCIA: 'DIRECTOR_DEPENDENCIA',
  JEFE: 'JEFE_AREA',
  SUPERVISOR: 'JEFE_AREA',
  JEFE_AREA: 'JEFE_AREA',
  CONTROL_ASISTENCIA: 'CONTROL_ASISTENCIA',
  VIGILANCIA: 'VIGILANCIA',
  SECURITY_GUARD: 'VIGILANCIA',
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

export const GLOBAL_ADMIN_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
];

export const HR_AND_ATTENDANCE_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
  'RRHH',
  'CONTROL_ASISTENCIA',
];

export const MANAGEMENT_ROLES: readonly CanonicalRole[] = [
  ...HR_AND_ATTENDANCE_ROLES,
  'DIRECTOR_DEPENDENCIA',
  'JEFE_AREA',
];

export const SECURITY_GATE_ROLES: readonly CanonicalRole[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
  'RRHH',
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
