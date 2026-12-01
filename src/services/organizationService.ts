import { Dependencia, DireccionOrgano, Area, Cargo } from '../types';
import { normalizeInstitutionalName, normalizePersonName, normalizeText } from '../utils/nameUtils';
import { apiFetch, getAppOrigin } from '../lib/apiClient';

export async function fetchDependenciasFromApi(): Promise<Dependencia[]> {
  try {
    const res = await apiFetch('/api/dependencias');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((d: any) => ({
          ...d,
          name: normalizeInstitutionalName(d.name || d.nombre),
          address: normalizeText(d.address || d.direccion),
        }));
      }
    }
  } catch {
    // Sin fallback sintético
  }
  return [];
}

export const fetchDependenciasFromSupabase = fetchDependenciasFromApi;

export async function saveDependenciaToApi(
  dependencia: Dependencia
): Promise<{ success: boolean; data?: Dependencia; message?: string }> {
  const normalizedObj: Dependencia = {
    ...dependencia,
    name: normalizeInstitutionalName(dependencia.name),
    address: normalizeText(dependencia.address),
  };

  try {
    const res = await apiFetch('/api/dependencias', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedObj),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedObj };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (apiErr: any) {
    return { success: false, message: apiErr?.message || 'Error guardando dependencia.' };
  }
}

export const saveDependenciaToSupabase = saveDependenciaToApi;

export async function fetchDireccionesFromApi(): Promise<DireccionOrgano[]> {
  try {
    const res = await apiFetch('/api/direcciones');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((d: any) => ({
          ...d,
          name: normalizeInstitutionalName(d.name || d.nombre),
          dependencia_name: normalizeInstitutionalName(d.dependencia_name || d.dependencia_nombre),
          director_name: normalizePersonName(d.director_name || d.director_nombre),
        }));
      }
    }
  } catch {
    // Sin fallback sintético
  }
  return [];
}

export const fetchDireccionesFromSupabase = fetchDireccionesFromApi;

export async function saveDireccionToApi(
  direccion: DireccionOrgano
): Promise<{ success: boolean; data?: DireccionOrgano; message?: string }> {
  const normalizedObj: DireccionOrgano = {
    ...direccion,
    name: normalizeInstitutionalName(direccion.name),
    dependencia_name: normalizeInstitutionalName(direccion.dependencia_name),
    director_name: normalizePersonName(direccion.director_name),
  };

  try {
    const res = await apiFetch('/api/direcciones', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedObj),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedObj };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Error guardando dirección.' };
  }
}

export const saveDireccionToSupabase = saveDireccionToApi;

export async function fetchAreasFromApi(): Promise<Area[]> {
  try {
    const res = await apiFetch('/api/areas');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((a: any) => ({
          ...a,
          name: normalizeInstitutionalName(a.name || a.nombre),
          dependencia_name: normalizeInstitutionalName(a.dependencia_name || a.dependencia_nombre),
          direccion_organo_name: normalizeInstitutionalName(a.direccion_organo_name || a.direccion_nombre),
        }));
      }
    }
  } catch {
    // Sin fallback sintético
  }
  return [];
}

export const fetchAreasFromSupabase = fetchAreasFromApi;

export async function saveAreaToApi(
  area: Area
): Promise<{ success: boolean; data?: Area; message?: string }> {
  const normalizedObj: Area = {
    ...area,
    name: normalizeInstitutionalName(area.name),
    dependencia_name: normalizeInstitutionalName(area.dependencia_name),
    direccion_organo_name: normalizeInstitutionalName(area.direccion_organo_name),
  };

  try {
    const res = await apiFetch('/api/areas', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedObj),
    });
    const resJson = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, data: resJson?.data || normalizedObj };
    }
    return { success: false, message: resJson?.message || `Error HTTP ${res.status}` };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Error guardando área.' };
  }
}

export const saveAreaToSupabase = saveAreaToApi;

export async function fetchCargosFromApi(): Promise<Cargo[]> {
  try {
    const res = await apiFetch('/api/cargos');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((c: any) => ({
          ...c,
          name: normalizeInstitutionalName(c.name || c.nombre),
        }));
      }
    }
  } catch {
    // Sin fallback sintético
  }
  return [];
}

export const fetchCargosFromSupabase = fetchCargosFromApi;
