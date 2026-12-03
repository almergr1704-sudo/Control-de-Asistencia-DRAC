import { RoleType } from '../types';

export const CANONICAL_ROLES: readonly RoleType[] = [
  'SUPER_ADMIN',
  'ADMINISTRADOR_SISTEMA',
  'JEFE_RRHH',
  'DIRECTOR_DEPENDENCIA',
  'JEFE_AREA',
  'CONTROL_ASISTENCIA',
  'VIGILANCIA',
  'TRABAJADOR',
];

const LEGACY_TO_CANONICAL_ROLE: Record<string, RoleType> = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN_GENERAL: 'SUPER_ADMIN',
  ADMINISTRADOR_SISTEMA: 'ADMINISTRADOR_SISTEMA',
  JEFE_RRHH: 'JEFE_RRHH',
  // Perfil RRHH eliminado (dic-2026): sus usuarios quedan como TRABAJADOR.
  RRHH: 'TRABAJADOR',
  HR_ADMIN: 'TRABAJADOR',
  DIRECTOR_DEPENDENCIA: 'DIRECTOR_DEPENDENCIA',
  DIRECTOR_GENERAL: 'DIRECTOR_DEPENDENCIA',
  JEFE_AREA: 'JEFE_AREA',
  JEFE: 'JEFE_AREA',
  JEFE_INMEDIATO: 'JEFE_AREA',
  SUPERVISOR: 'JEFE_AREA',
  CONTROL_ASISTENCIA: 'CONTROL_ASISTENCIA',
  VIGILANCIA: 'VIGILANCIA',
  SECURITY_GUARD: 'VIGILANCIA',
  SEGURIDAD_GARITA: 'VIGILANCIA',
  TRABAJADOR: 'TRABAJADOR',
  EMPLOYEE: 'TRABAJADOR',
};

export function normalizeRole(rawRole?: string | null): RoleType {
  const key = String(rawRole || '')
    .trim()
    .toUpperCase();
  return LEGACY_TO_CANONICAL_ROLE[key] || 'TRABAJADOR';
}

export function normalizeRoleList(roles?: unknown, fallbackRole?: string | null): RoleType[] {
  const arr = Array.isArray(roles) ? roles : [];
  const mapped = arr.map((r) => normalizeRole(String(r || ''))).filter(Boolean);
  if (mapped.length === 0 && fallbackRole) {
    mapped.push(normalizeRole(fallbackRole));
  }
  if (mapped.length === 0) {
    mapped.push('TRABAJADOR');
  }
  return Array.from(new Set(mapped));
}

export function isSuperOrSystemAdmin(role?: RoleType | string | null): boolean {
  const norm = normalizeRole(role);
  return norm === 'SUPER_ADMIN' || norm === 'ADMINISTRADOR_SISTEMA';
}

/** Administración institucional (estructura, usuarios, perfiles): solo administradores. */
export function isHrAdminRole(role?: RoleType | string | null): boolean {
  const norm = normalizeRole(role);
  return norm === 'SUPER_ADMIN' || norm === 'ADMINISTRADOR_SISTEMA';
}

/** Segundo visto bueno (RRHH) de papeletas y vacaciones de todo el personal. */
export function isHrApproverRole(role?: RoleType | string | null): boolean {
  const norm = normalizeRole(role);
  return norm === 'SUPER_ADMIN' || norm === 'ADMINISTRADOR_SISTEMA' || norm === 'JEFE_RRHH';
}

/** Ven la información de todo el personal (la Jefa de RRHH en solo lectura). */
export function canViewAllPersonnel(role?: RoleType | string | null): boolean {
  const norm = normalizeRole(role);
  return isHrApproverRole(norm) || norm === 'CONTROL_ASISTENCIA';
}

/** Gestión operativa (registrar/editar personal, horarios, memorándums, encargaturas, correcciones). La Jefa de RRHH es solo lectura. */
export function isHrOrAttendanceRole(role?: RoleType | string | null): boolean {
  const norm = normalizeRole(role);
  return isHrAdminRole(norm) || norm === 'CONTROL_ASISTENCIA';
}

export function isBossOrDirectorRole(role?: RoleType | string | null): boolean {
  const norm = normalizeRole(role);
  return norm === 'JEFE_AREA' || norm === 'DIRECTOR_DEPENDENCIA';
}

export function isSecurityGateRole(role?: RoleType | string | null): boolean {
  return normalizeRole(role) === 'VIGILANCIA';
}

export function isWorkerRole(role?: RoleType | string | null): boolean {
  return normalizeRole(role) === 'TRABAJADOR';
}

export interface RoleMeta {
  code: RoleType;
  label: string;
  shortLabel: string;
  description: string;
  badgeClass: string;
  bgClass: string;
}

export const CANONICAL_ROLE_META: Record<RoleType, RoleMeta> = {
  SUPER_ADMIN: {
    code: 'SUPER_ADMIN',
    label: 'Super Administrador',
    shortLabel: 'Super Admin',
    description: 'Control integral institucional, gestión de colectores biométricos, seguridad y auditoría.',
    badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30',
    bgClass: 'bg-indigo-600',
  },
  ADMINISTRADOR_SISTEMA: {
    code: 'ADMINISTRADOR_SISTEMA',
    label: 'Administrador del Sistema',
    shortLabel: 'Admin Sistema',
    description: 'Administración técnica, dispositivos ZKTeco, usuarios, roles y parámetros institucionales.',
    badgeClass: 'bg-violet-500/20 text-violet-300 border-violet-500/30',
    bgClass: 'bg-violet-600',
  },
  JEFE_RRHH: {
    code: 'JEFE_RRHH',
    label: 'Jefe de Recursos Humanos',
    shortLabel: 'Jefe RRHH',
    description: 'Aprobación final de papeletas, vacaciones, encargaturas y reportes institucionales.',
    badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
    bgClass: 'bg-blue-600',
  },
  RRHH: {
    code: 'RRHH',
    label: 'Especialista RRHH',
    shortLabel: 'RRHH',
    description: 'Gestión de personal, organización, horarios, papeletas, vacaciones y reportes.',
    badgeClass: 'bg-sky-500/20 text-sky-300 border-sky-500/30',
    bgClass: 'bg-sky-600',
  },
  DIRECTOR_DEPENDENCIA: {
    code: 'DIRECTOR_DEPENDENCIA',
    label: 'Director de Dependencia',
    shortLabel: 'Director Dep.',
    description: 'Supervisión, aprobaciones y reportes ejecutivos de su dependencia o agencia agraria.',
    badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
    bgClass: 'bg-purple-600',
  },
  JEFE_AREA: {
    code: 'JEFE_AREA',
    label: 'Jefe de Área / Unidad',
    shortLabel: 'Jefe de Área',
    description: 'Visto bueno de papeletas y vacaciones de su equipo directo y consulta de asistencia.',
    badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
    bgClass: 'bg-amber-600',
  },
  CONTROL_ASISTENCIA: {
    code: 'CONTROL_ASISTENCIA',
    label: 'Control de Asistencia',
    shortLabel: 'Control Asist.',
    description: 'Monitoreo biométrico, marcaciones, incidencias, correcciones y horarios laborales.',
    badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30',
    bgClass: 'bg-cyan-600',
  },
  VIGILANCIA: {
    code: 'VIGILANCIA',
    label: 'Vigilancia / Garita',
    shortLabel: 'Vigilancia',
    description: 'Control físico de salidas y retornos autorizados en garita de seguridad.',
    badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
    bgClass: 'bg-emerald-600',
  },
  TRABAJADOR: {
    code: 'TRABAJADOR',
    label: 'Trabajador',
    shortLabel: 'Trabajador',
    description: 'Consulta personal de asistencia, marcaciones, solicitud de papeletas y vacaciones.',
    badgeClass: 'bg-slate-800 text-slate-300 border-slate-700',
    bgClass: 'bg-slate-700',
  },
};

export function getRoleMeta(role?: RoleType | string | null): RoleMeta {
  const norm = normalizeRole(role);
  return CANONICAL_ROLE_META[norm] || CANONICAL_ROLE_META.TRABAJADOR;
}

export function getRoleLabel(role?: RoleType | string | null): string {
  return getRoleMeta(role).label;
}
