import { Encargatura, Vacacion, PapeletaSalida } from '../types';
import { normalizePersonName, normalizeInstitutionalName, normalizeText } from '../utils/nameUtils';
import { apiFetch, getAppOrigin } from '../lib/apiClient';

export async function fetchEncargaturasFromApi(): Promise<Encargatura[]> {
  try {
    const res = await apiFetch('/api/encargaturas');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((e: Encargatura) => ({
          ...e,
          titular_name: normalizePersonName(e.titular_name),
          titular_cargo: normalizeInstitutionalName(e.titular_cargo),
          titular_area_name: normalizeInstitutionalName(e.titular_area_name),
          titular_direccion_organo_name: normalizeInstitutionalName(e.titular_direccion_organo_name),
          encargado_name: normalizePersonName(e.encargado_name),
          encargado_cargo: normalizeInstitutionalName(e.encargado_cargo),
          encargado_area_procedencia_name: normalizeInstitutionalName(e.encargado_area_procedencia_name),
          encargado_dependencia_procedencia_name: normalizeInstitutionalName(e.encargado_dependencia_procedencia_name),
          dependencia_name: normalizeInstitutionalName(e.dependencia_name),
          direccion_organo_name: normalizeInstitutionalName(e.direccion_organo_name),
          area_name: normalizeInstitutionalName(e.area_name),
          cargo_encargado: normalizeInstitutionalName(e.cargo_encargado),
        }));
      }
    }
  } catch {
    // Retornar vacío si no hay registros
  }
  return [];
}

export const fetchEncargaturasFromSupabase = fetchEncargaturasFromApi;

export async function saveEncargaturaToApi(
  enc: Encargatura
): Promise<{ success: boolean; data?: Encargatura; message?: string }> {
  const normalizedEnc: Encargatura = {
    ...enc,
    titular_name: normalizePersonName(enc.titular_name),
    titular_cargo: normalizeInstitutionalName(enc.titular_cargo),
    titular_area_name: normalizeInstitutionalName(enc.titular_area_name),
    titular_direccion_organo_name: normalizeInstitutionalName(enc.titular_direccion_organo_name),
    encargado_name: normalizePersonName(enc.encargado_name),
    encargado_cargo: normalizeInstitutionalName(enc.encargado_cargo),
    encargado_area_procedencia_name: normalizeInstitutionalName(enc.encargado_area_procedencia_name),
    encargado_dependencia_procedencia_name: normalizeInstitutionalName(enc.encargado_dependencia_procedencia_name),
    dependencia_name: normalizeInstitutionalName(enc.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(enc.direccion_organo_name),
    area_name: normalizeInstitutionalName(enc.area_name),
    cargo_encargado: normalizeInstitutionalName(enc.cargo_encargado),
    motivo_detalle: normalizeText(enc.motivo_detalle),
  };

  try {
    const res = await apiFetch('/api/encargaturas', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedEnc),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedEnc };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Error guardando encargatura.' };
  }
}

export const saveEncargaturaToSupabase = saveEncargaturaToApi;

export async function deleteEncargaturaInApi(id: string): Promise<{ success: boolean }> {
  try {
    const res = await apiFetch(`/api/encargaturas/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return { success: res.ok };
  } catch {
    return { success: false };
  }
}

export const deleteEncargaturaInSupabase = deleteEncargaturaInApi;

export async function fetchVacacionesFromApi(): Promise<Vacacion[]> {
  try {
    const res = await apiFetch('/api/vacaciones');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((v: Vacacion) => ({
          ...v,
          employee_name: normalizePersonName(v.employee_name),
          dependencia_name: normalizeInstitutionalName(v.dependencia_name),
          direccion_organo_name: normalizeInstitutionalName(v.direccion_organo_name),
          area_name: normalizeInstitutionalName(v.area_name),
          position: normalizeInstitutionalName(v.position),
          supervisor_name: normalizePersonName(v.supervisor_name),
          boss_approver_name: normalizePersonName(v.boss_approver_name),
          hr_approver_name: normalizePersonName(v.hr_approver_name),
        }));
      }
    }
  } catch {
    // Retornar vacío si no hay registros
  }
  return [];
}

export const fetchVacacionesFromSupabase = fetchVacacionesFromApi;

export async function saveVacacionToApi(
  vac: Vacacion
): Promise<{ success: boolean; data?: Vacacion; message?: string }> {
  const normalizedVac: Vacacion = {
    ...vac,
    employee_name: normalizePersonName(vac.employee_name),
    dependencia_name: normalizeInstitutionalName(vac.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(vac.direccion_organo_name),
    area_name: normalizeInstitutionalName(vac.area_name),
    position: normalizeInstitutionalName(vac.position),
    supervisor_name: normalizePersonName(vac.supervisor_name),
    boss_approver_name: normalizePersonName(vac.boss_approver_name),
    hr_approver_name: normalizePersonName(vac.hr_approver_name),
    comments: normalizeText(vac.comments),
  };

  try {
    const res = await apiFetch('/api/vacaciones', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedVac),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedVac };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Error guardando vacación.' };
  }
}

export const saveVacacionToSupabase = saveVacacionToApi;

export async function deleteVacacionInApi(id: string): Promise<{ success: boolean }> {
  try {
    const res = await apiFetch(`/api/vacaciones/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return { success: res.ok };
  } catch {
    return { success: false };
  }
}

export const deleteVacacionInSupabase = deleteVacacionInApi;

export async function fetchPapeletasFromApi(): Promise<PapeletaSalida[]> {
  try {
    const res = await apiFetch('/api/papeletas');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((p: PapeletaSalida) => ({
          ...p,
          employee_name: normalizePersonName(p.employee_name),
          dependencia_name: normalizeInstitutionalName(p.dependencia_name),
          direccion_organo_name: normalizeInstitutionalName(p.direccion_organo_name),
          area_name: normalizeInstitutionalName(p.area_name),
          supervisor_name: normalizePersonName(p.supervisor_name),
          boss_approver_name: normalizePersonName(p.boss_approver_name),
          hr_approver_name: normalizePersonName(p.hr_approver_name),
          security_guard_name: normalizePersonName(p.security_guard_name),
        }));
      }
    }
  } catch {
    // Retornar vacío si no hay registros
  }
  return [];
}

export const fetchPapeletasFromSupabase = fetchPapeletasFromApi;

export async function savePapeletaToApi(
  papeleta: PapeletaSalida
): Promise<{ success: boolean; data?: PapeletaSalida; message?: string }> {
  const normalizedPapeleta: PapeletaSalida = {
    ...papeleta,
    employee_name: normalizePersonName(papeleta.employee_name),
    dependencia_name: normalizeInstitutionalName(papeleta.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(papeleta.direccion_organo_name),
    area_name: normalizeInstitutionalName(papeleta.area_name),
    supervisor_name: normalizePersonName(papeleta.supervisor_name),
    boss_approver_name: normalizePersonName(papeleta.boss_approver_name),
    hr_approver_name: normalizePersonName(papeleta.hr_approver_name),
    security_guard_name: normalizePersonName(papeleta.security_guard_name),
    descripcion: normalizeText(papeleta.descripcion),
    destino: normalizeText(papeleta.destino),
  };

  try {
    const res = await apiFetch('/api/papeletas', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedPapeleta),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedPapeleta };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Error guardando papeleta.' };
  }
}

export const savePapeletaToSupabase = savePapeletaToApi;
