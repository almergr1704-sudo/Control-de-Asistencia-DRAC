import { MarcacionRaw, AttendanceRecord } from '../types';
import { apiFetch } from '../lib/apiClient';

export const attendanceService = {
  /**
   * Obtiene las marcaciones crudas reales desde la API Express / PostgreSQL o IPC local Electron.
   * Si la base de datos está vacía, retorna un array vacío. Nunca retorna datos ficticios.
   */
  async getRawPunches(): Promise<MarcacionRaw[]> {
    const mergedMap = new Map<string, MarcacionRaw>();

    const normalizeKey = (p: any) => {
      const code = String(p.employee_code || p.employee_dni || p.pin || '').trim();
      const ts = String(p.timestamp || '').trim().substring(0, 19);
      const sn = String(p.device_sn || '').trim().toUpperCase();
      return `${sn}_${code}_${ts}`;
    };

    const addRecords = (list: any[]) => {
      for (const r of list) {
        if (!r || !r.timestamp) continue;
        const ts = String(r.timestamp).replace('T', ' ').substring(0, 19);
        const code = String(r.employee_code || r.employee_dni || r.dni_trabajador || r.pin || '').trim();
        if (!code || !ts) continue;
        const normalized: MarcacionRaw = {
          id: r.id || `zk_${r.device_sn || 'ZK'}_${code}_${ts.replace(/[^0-9]/g, '')}`,
          original_punch_id: r.original_punch_id,
          device_id: r.device_id || 'dev-01',
          device_sn: r.device_sn || '',
          device_name: r.device_name || 'Reloj Biométrico ZKTeco',
          employee_id: r.employee_id,
          employee_dni: r.employee_dni || r.dni_trabajador || code,
          employee_name: r.employee_name || 'Pendiente de Identificación',
          employee_code: code,
          timestamp: ts,
          punch_type: (r.punch_type || 'AUTO') as any,
          punch_state: r.punch_state ?? 0,
          verify_mode: (
            r.verify_mode === 'FACE'
              ? 'FACE'
              : r.verify_mode === 'PASSWORD'
              ? 'PASSWORD'
              : r.verify_mode === 'CARD'
              ? 'CARD'
              : 'FINGERPRINT'
          ) as any,
          processed: r.processed !== undefined ? Boolean(r.processed) : false,
          fecha: r.fecha || ts.split(' ')[0] || '',
          hora: r.hora || ts.split(' ')[1] || '',
          source: r.source || 'DIRECT_READ',
          synced_at: r.synced_at || r.created_at,
          validation_status: r.validation_status,
          raw_payload: r.raw_payload || undefined,
        };
        const key = normalizeKey(normalized);
        const existing = mergedMap.get(key);
        if (!existing || (!existing.employee_id && normalized.employee_id)) {
          mergedMap.set(key, normalized);
        }
      }
    };

    try {
      if (typeof window !== 'undefined' && (window as any).electronAPI?.getRawPunches) {
        const desktopPunches = await (window as any).electronAPI.getRawPunches();
        if (Array.isArray(desktopPunches) && desktopPunches.length > 0) {
          addRecords(desktopPunches);
        }
      }
    } catch {
      // Ignorar si IPC local no está disponible
    }

    try {
      const res = await apiFetch('/api/attendance/punches');
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data) ? data : data?.data || [];
        if (Array.isArray(list) && list.length > 0) {
          addRecords(list);
        }
      }
    } catch {
      // Si el backend no responde, retornar lo obtenido sin inventar datos
    }

    return Array.from(mergedMap.values()).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  },

  /**
   * Obtiene los registros consolidados de asistencia desde la API central PostgreSQL.
   */
  async getAttendanceRecords(): Promise<AttendanceRecord[]> {
    try {
      const res = await apiFetch('/api/attendance');
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data) ? data : data?.data || [];
        if (Array.isArray(list)) return list;
      }
    } catch {
      // Sin fallback ficticio
    }
    return [];
  },

  /**
   * Sincronización bajo demanda con el reloj ZKTeco vía API del colector/servidor.
   */
  async syncDevice(deviceId: string): Promise<{ success: boolean; newPunches: number; message: string }> {
    try {
      const res = await apiFetch(`/api/zkteco/devices/${encodeURIComponent(deviceId)}/sync`, {
        method: 'POST',
      });
      const data = await res.json();
      return {
        success: data.success ?? false,
        newPunches: data.imported_count || data.new_count || 0,
        message: data.message || 'Sincronización procesada',
      };
    } catch (err: any) {
      return {
        success: false,
        newPunches: 0,
        message: 'Fallo al contactar el servicio de sincronización biométrica: ' + (err?.message || 'Error de red'),
      };
    }
  },
};
