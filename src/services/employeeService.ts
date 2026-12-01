import { Employee } from '../types';
import { normalizePersonName, normalizeInstitutionalName, buildNormalizedFullName, normalizeText } from '../utils/nameUtils';
import { apiFetch, getAppOrigin } from '../lib/apiClient';
import { normalizeRole, normalizeRoleList } from '../utils/roleUtils';

function normalizeEmployeeRecord(t: any): Employee {
  const role = normalizeRole(t.role || (Array.isArray(t.assigned_roles) ? t.assigned_roles[0] : undefined));
  const assigned_roles = normalizeRoleList(t.assigned_roles, role);
  const normFirstName = normalizePersonName(t.first_name || t.nombres);
  const normPat = normalizePersonName(t.apellido_paterno);
  const normMat = normalizePersonName(t.apellido_materno);
  const normLastName = buildNormalizedFullName('', t.last_name, normPat, normMat) || `${normPat} ${normMat}`.trim();

  return {
    ...t,
    first_name: normFirstName,
    last_name: normLastName,
    apellido_paterno: normPat,
    apellido_materno: normMat,
    position: normalizeInstitutionalName(t.position || t.cargo_nombre || 'Servidor Público'),
    dependencia_name: normalizeInstitutionalName(t.dependencia_name || t.dependencia_nombre),
    direccion_organo_name: normalizeInstitutionalName(t.direccion_organo_name || t.direccion_nombre),
    area_name: normalizeInstitutionalName(t.area_name || t.area_nombre),
    address: normalizeText(t.address || t.direccion || ''),
    role,
    assigned_roles,
  };
}

export async function fetchEmployeesFromApi(): Promise<Employee[]> {
  try {
    const res = await apiFetch('/api/trabajadores');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map(normalizeEmployeeRecord);
      }
    }
  } catch {
    // Retornar lista vacía cuando no hay registros o servidor no disponible
  }
  return [];
}

export const fetchEmployeesFromSupabase = fetchEmployeesFromApi;

/**
 * Calcula el siguiente Código DRAC mediante los trabajadores existentes en el servidor PostgreSQL
 * aplicando algoritmo de relleno de huecos numéricos (gap-filling).
 */
export async function getNextDracCodeFromPostgres(): Promise<string> {
  try {
    const currentEmployees = await fetchEmployeesFromApi();
    const usedNums = new Set<number>();
    currentEmployees.forEach((e) => {
      const match = e.codigo_trabajador?.match(/DRAC-(\d+)/i);
      if (match) {
        usedNums.add(parseInt(match[1], 10));
      }
    });

    let cand = 1;
    while (usedNums.has(cand)) {
      cand++;
    }
    return `DRAC-${String(cand).padStart(4, '0')}`;
  } catch {
    return 'DRAC-0001';
  }
}

export async function saveEmployeeToApi(
  employee: Employee
): Promise<{ success: boolean; data?: Employee; message?: string }> {
  const normFirstName = normalizePersonName(employee.first_name);
  const normPat = normalizePersonName(employee.apellido_paterno || employee.last_name.split(' ')[0] || '');
  const normMat = normalizePersonName(employee.apellido_materno || employee.last_name.split(' ')[1] || '');
  const normLastName = buildNormalizedFullName('', employee.last_name, normPat, normMat) || `${normPat} ${normMat}`.trim();
  const normRole = normalizeRole(employee.role);
  const normAssignedRoles = normalizeRoleList(employee.assigned_roles, normRole);

  const normalizedEmployee: Employee = {
    ...employee,
    first_name: normFirstName,
    last_name: normLastName,
    apellido_paterno: normPat,
    apellido_materno: normMat,
    position: normalizeInstitutionalName(employee.position),
    dependencia_name: normalizeInstitutionalName(employee.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(employee.direccion_organo_name),
    area_name: normalizeInstitutionalName(employee.area_name),
    address: normalizeText(employee.address),
    role: normRole,
    assigned_roles: normAssignedRoles,
  };

  try {
    const res = await apiFetch('/api/trabajadores', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
        'X-User-Role': normRole,
      },
      body: JSON.stringify(normalizedEmployee),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedEmployee };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (apiErr: any) {
    return { success: false, message: apiErr?.message || 'Error guardando trabajador.' };
  }
}

export const saveEmployeeToSupabase = saveEmployeeToApi;
