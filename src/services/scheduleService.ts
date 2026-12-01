import { Turno, Horario, AsignacionHorario } from '../types';
import { normalizeInstitutionalName, normalizeText } from '../utils/nameUtils';
import { apiFetch, getAppOrigin } from '../lib/apiClient';

/**
 * Servicio centralizado de horarios, turnos y asignaciones (API Express + PostgreSQL / IPC Desktop).
 */

export async function fetchTurnosFromApi(): Promise<Turno[]> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.getTurnos) {
    try {
      const ipcRes = await (window as any).electronAPI.getTurnos();
      if (ipcRes?.success && Array.isArray(ipcRes.data) && ipcRes.data.length > 0) {
        return ipcRes.data.map((t: Turno) => ({
          ...t,
          name: normalizeInstitutionalName(t.name),
          description: normalizeText(t.description),
        }));
      }
    } catch {
      // Continuar con API HTTP
    }
  }

  try {
    const res = await apiFetch('/api/turnos');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((t: Turno) => ({
          ...t,
          name: normalizeInstitutionalName(t.name),
          description: normalizeText(t.description),
        }));
      }
    }
  } catch {
    // Sin fallback sintético
  }

  return [];
}

export const fetchTurnosFromSupabase = fetchTurnosFromApi;

export async function saveTurnoToApi(
  turno: Turno
): Promise<{ success: boolean; data?: Turno; message?: string }> {
  const normalizedTurno: Turno = {
    ...turno,
    name: normalizeInstitutionalName(turno.name),
    description: normalizeText(turno.description),
  };

  let savedSuccessfully = false;
  let saveErrorMessage = '';

  if (typeof window !== 'undefined' && (window as any).electronAPI?.saveTurno) {
    try {
      const ipcRes = await (window as any).electronAPI.saveTurno(normalizedTurno);
      if (ipcRes?.success) savedSuccessfully = true;
    } catch {
      // Continuar con API central
    }
  }

  try {
    const res = await apiFetch('/api/turnos', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedTurno),
    });
    if (res.ok) {
      savedSuccessfully = true;
    } else {
      const errJson = await res.json().catch(() => null);
      if (errJson?.message) saveErrorMessage = errJson.message;
    }
  } catch (err: any) {
    saveErrorMessage = err?.message || 'Error conectando con /api/turnos';
  }

  if (savedSuccessfully) {
    return { success: true, data: normalizedTurno };
  }

  return {
    success: false,
    message: saveErrorMessage || 'Error al persistir el turno laboral en el servidor.',
  };
}

export const saveTurnoToSupabase = saveTurnoToApi;

export async function deleteTurnoFromApi(
  turnoId: string
): Promise<{ success: boolean; message?: string }> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.deleteTurno) {
    try {
      await (window as any).electronAPI.deleteTurno(turnoId);
    } catch {}
  }

  try {
    const res = await apiFetch(`/api/turnos/${encodeURIComponent(turnoId)}`, { method: 'DELETE' });
    return { success: res.ok };
  } catch (err: any) {
    return { success: false, message: err?.message };
  }
}

export const deleteTurnoFromSupabase = deleteTurnoFromApi;

export async function fetchHorariosFromApi(): Promise<Horario[]> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.getHorarios) {
    try {
      const ipcRes = await (window as any).electronAPI.getHorarios();
      if (ipcRes?.success && Array.isArray(ipcRes.data) && ipcRes.data.length > 0) {
        return ipcRes.data.map((h: Horario) => ({
          ...h,
          name: normalizeInstitutionalName(h.name),
          turno1_name: normalizeInstitutionalName(h.turno1_name),
          turno2_name: normalizeInstitutionalName(h.turno2_name),
        }));
      }
    } catch {}
  }

  try {
    const res = await apiFetch('/api/horarios');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((h: Horario) => ({
          ...h,
          name: normalizeInstitutionalName(h.name),
          turno1_name: normalizeInstitutionalName(h.turno1_name),
          turno2_name: normalizeInstitutionalName(h.turno2_name),
        }));
      }
    }
  } catch {}

  return [];
}

export const fetchHorariosFromSupabase = fetchHorariosFromApi;

export async function saveHorarioToApi(
  horario: Horario
): Promise<{ success: boolean; data?: Horario; message?: string }> {
  const normalizedHorario: Horario = {
    ...horario,
    name: normalizeInstitutionalName(horario.name),
    turno1_name: normalizeInstitutionalName(horario.turno1_name),
    turno2_name: normalizeInstitutionalName(horario.turno2_name),
  };

  let savedSuccessfully = false;
  let saveErrorMessage = '';

  if (typeof window !== 'undefined' && (window as any).electronAPI?.saveHorario) {
    try {
      const ipcRes = await (window as any).electronAPI.saveHorario(normalizedHorario);
      if (ipcRes?.success) savedSuccessfully = true;
    } catch {}
  }

  try {
    const res = await apiFetch('/api/horarios', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalizedHorario),
    });
    if (res.ok) {
      savedSuccessfully = true;
    } else {
      const errJson = await res.json().catch(() => null);
      if (errJson?.message) saveErrorMessage = errJson.message;
    }
  } catch (err: any) {
    saveErrorMessage = err?.message || 'Error conectando con /api/horarios';
  }

  if (savedSuccessfully) {
    return { success: true, data: normalizedHorario };
  }

  return {
    success: false,
    message: saveErrorMessage || 'Error al persistir el horario laboral en el servidor.',
  };
}

export const saveHorarioToSupabase = saveHorarioToApi;

export async function deleteHorarioFromApi(
  horarioId: string
): Promise<{ success: boolean; message?: string }> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.deleteHorario) {
    try {
      await (window as any).electronAPI.deleteHorario(horarioId);
    } catch {}
  }

  try {
    const res = await apiFetch(`/api/horarios/${encodeURIComponent(horarioId)}`, { method: 'DELETE' });
    return { success: res.ok };
  } catch (err: any) {
    return { success: false, message: err?.message };
  }
}

export const deleteHorarioFromSupabase = deleteHorarioFromApi;

export async function fetchAsignacionesFromApi(): Promise<AsignacionHorario[]> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.getAsignaciones) {
    try {
      const ipcRes = await (window as any).electronAPI.getAsignaciones();
      if (ipcRes?.success && Array.isArray(ipcRes.data) && ipcRes.data.length > 0) {
        return ipcRes.data.map((a: AsignacionHorario) => ({
          ...a,
          employee_name: normalizeInstitutionalName(a.employee_name),
          horario_name: normalizeInstitutionalName(a.horario_name),
        }));
      }
    } catch {}
  }

  try {
    const res = await apiFetch('/api/asignacion-horarios');
    if (res.ok) {
      const apiData = await res.json();
      const rows = Array.isArray(apiData) ? apiData : apiData?.data || [];
      if (Array.isArray(rows)) {
        return rows.map((a: AsignacionHorario) => ({
          ...a,
          employee_name: normalizeInstitutionalName(a.employee_name),
          horario_name: normalizeInstitutionalName(a.horario_name),
        }));
      }
    }
  } catch {}

  return [];
}

export const fetchAsignacionesFromSupabase = fetchAsignacionesFromApi;

export async function saveAsignacionToApi(
  asignacion: AsignacionHorario
): Promise<{ success: boolean; data?: AsignacionHorario; message?: string }> {
  const normalized: AsignacionHorario = {
    ...asignacion,
    id: asignacion.id || `asig-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    employee_name: normalizeInstitutionalName(asignacion.employee_name),
    horario_name: normalizeInstitutionalName(asignacion.horario_name),
    created_at: asignacion.created_at || new Date().toISOString(),
  };

  let savedSuccessfully = false;
  let saveErrorMessage = '';

  if (typeof window !== 'undefined' && (window as any).electronAPI?.saveAsignacion) {
    try {
      const ipcRes = await (window as any).electronAPI.saveAsignacion(normalized);
      if (ipcRes?.success) savedSuccessfully = true;
    } catch {}
  }

  try {
    const res = await apiFetch('/api/asignacion-horarios', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Origin': getAppOrigin(),
      },
      body: JSON.stringify(normalized),
    });
    if (res.ok) {
      savedSuccessfully = true;
    } else {
      const errJson = await res.json().catch(() => null);
      if (errJson?.message) saveErrorMessage = errJson.message;
    }
  } catch (err: any) {
    saveErrorMessage = err?.message || 'Error conectando con /api/asignacion-horarios';
  }

  if (savedSuccessfully) {
    return { success: true, data: normalized };
  }

  return {
    success: false,
    message: saveErrorMessage || 'Error al persistir la asignación de horario en el sistema.',
  };
}

export const saveAsignacionToSupabase = saveAsignacionToApi;

export async function deleteAsignacionFromApi(
  asignacionId: string
): Promise<{ success: boolean; message?: string }> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.deleteAsignacion) {
    try {
      await (window as any).electronAPI.deleteAsignacion(asignacionId);
    } catch {}
  }

  try {
    const res = await apiFetch(`/api/asignacion-horarios/${encodeURIComponent(asignacionId)}`, {
      method: 'DELETE',
    });
    return { success: res.ok };
  } catch (err: any) {
    return { success: false, message: err?.message };
  }
}

export const deleteAsignacionFromSupabase = deleteAsignacionFromApi;

export async function bulkAssignHorarioToEmployees(
  dnis: string[],
  horarioId: string,
  tipoAsignacion: 'PERMANENTE' | 'TEMPORAL',
  fechaInicio: string,
  fechaFin: string | null,
  motivo: string,
  documentoSustento: string
): Promise<{ success: boolean; message?: string; count?: number }> {
  try {
    const res = await apiFetch('/api/asignacion-horarios/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_dnis: dnis,
        horario_id: horarioId,
        tipo_asignacion: tipoAsignacion,
        fecha_inicio: fechaInicio,
        fecha_fin: fechaFin,
        motivo,
        documento_sustento: documentoSustento,
      }),
    });
    const json = await res.json().catch(() => null);
    if (res.ok) {
      return { success: true, message: json?.message, count: json?.count ?? dnis.length };
    }
    return { success: false, message: json?.message || `Error HTTP ${res.status}` };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Error en asignación masiva.' };
  }
}
