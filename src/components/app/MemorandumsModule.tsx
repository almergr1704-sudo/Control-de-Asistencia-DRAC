import React, { useEffect, useMemo, useState } from 'react';
import { FileSignature, Plus, Search, XCircle, MapPin, CalendarDays, Loader2, RefreshCw } from 'lucide-react';
import { apiJson } from '../../lib/apiClient';
import type { Employee } from '../../types';
import { isHrOrAttendanceRole, isSuperOrSystemAdmin } from '../../utils/roleUtils';

/**
 * Memorándum de comisión de servicios: autoriza a un trabajador a viajar fuera de la sede
 * (dentro de la provincia o a otras provincias de la región). Lo registra RRHH / Control de Asistencia
 * y justifica la asistencia de esos días (no se cuenta falta ni impuntualidad).
 */
export interface MemorandumComision {
  id: string;
  code?: string;
  numero_memorandum: string;
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  dependencia_name?: string;
  area_name?: string;
  cargo?: string;
  fecha_inicio: string;
  fecha_fin: string;
  destino: string;
  ambito: 'DENTRO_PROVINCIA' | 'OTRA_PROVINCIA';
  motivo?: string;
  status: 'VIGENTE' | 'ANULADO';
  motivo_anulacion?: string;
  registered_by?: string | null;
  anulado_por?: string | null;
  created_at?: string;
}

const AMBITO_LABEL: Record<string, string> = {
  DENTRO_PROVINCIA: 'Dentro de la provincia',
  OTRA_PROVINCIA: 'Otra provincia de la región',
};

const EMPTY_FORM = {
  employee_id: '',
  numero_memorandum: '',
  fecha_inicio: '',
  fecha_fin: '',
  destino: '',
  ambito: '' as '' | 'DENTRO_PROVINCIA' | 'OTRA_PROVINCIA',
  motivo: '',
};

function countDays(start: string, end: string): number {
  if (!start || !end || end < start) return 0;
  const a = Date.parse(`${start}T12:00:00Z`);
  const b = Date.parse(`${end}T12:00:00Z`);
  return Math.round((b - a) / 86400000) + 1;
}

const inputCls =
  'w-full px-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-lg text-xs text-slate-100 focus:outline-none focus:border-indigo-500';

export const MemorandumsModule: React.FC<{ employees: Employee[]; activeRole: string }> = ({ employees, activeRole }) => {
  const canManage = isSuperOrSystemAdmin(activeRole as any) || isHrOrAttendanceRole(activeRole as any);
  const [items, setItems] = useState<MemorandumComision[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [workerSearch, setWorkerSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'VIGENTE' | 'ANULADO'>('VIGENTE');
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiJson<{ success: boolean; data: MemorandumComision[] }>('/api/memorandums');
      setItems(Array.isArray(res?.data) ? res.data : []);
    } catch (e: any) {
      setError(e?.message || 'No se pudo cargar los memorándums.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const activeEmployees = useMemo(
    () => (employees || []).filter((e: any) => e && e.id && e.active !== false),
    [employees]
  );

  const workerOptions = useMemo(() => {
    const q = workerSearch.trim().toLowerCase();
    const list = activeEmployees.filter((e: any) => {
      if (!q) return true;
      const name = `${e.first_name || ''} ${e.last_name || ''}`.toLowerCase();
      return name.includes(q) || String(e.dni || '').includes(q);
    });
    return list.slice(0, 50);
  }, [activeEmployees, workerSearch]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return items.filter((m) => {
      if (statusFilter !== 'ALL' && m.status !== statusFilter) return false;
      if (!q) return true;
      return (
        String(m.employee_name || '').toLowerCase().includes(q) ||
        String(m.employee_dni || '').includes(q) ||
        String(m.numero_memorandum || '').toLowerCase().includes(q) ||
        String(m.destino || '').toLowerCase().includes(q)
      );
    });
  }, [items, filter, statusFilter]);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const res = await apiJson<{ success: boolean; message: string }>('/api/memorandums', {
        method: 'POST',
        body: JSON.stringify(form),
      });
      setNotice(res?.message || 'Memorándum registrado.');
      setForm({ ...EMPTY_FORM });
      setWorkerSearch('');
      setShowForm(false);
      await load();
    } catch (e: any) {
      setError(e?.message || 'No se pudo registrar el memorándum.');
    } finally {
      setSaving(false);
    }
  };

  const confirmCancel = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiJson<{ success: boolean; message: string }>(`/api/memorandums/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'ANULADO', motivo_anulacion: cancelReason }),
      });
      setNotice(res?.message || 'Memorándum anulado.');
      setCancelId(null);
      setCancelReason('');
      await load();
    } catch (e: any) {
      setError(e?.message || 'No se pudo anular el memorándum.');
    }
  };

  const days = countDays(form.fecha_inicio, form.fecha_fin);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-indigo-500/10 border border-indigo-500/30 rounded-lg">
            <FileSignature className="w-5 h-5 text-indigo-300" />
          </div>
          <div>
            <h2 className="text-base font-bold text-white">Memorándums de Comisión de Servicios</h2>
            <p className="text-[11px] text-slate-400">
              Viajes fuera de la sede autorizados por memorándum. Justifican la asistencia de esos días.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={load}
            className="px-3 py-2 rounded-lg text-xs bg-slate-800 text-slate-200 border border-slate-700 hover:bg-slate-700 flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Actualizar
          </button>
          {canManage && (
            <button
              onClick={() => setShowForm((v) => !v)}
              className="px-3 py-2 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-500 flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> Registrar memorándum
            </button>
          )}
        </div>
      </div>

      {error && <div className="px-3 py-2 rounded-lg text-xs bg-rose-950/60 border border-rose-800 text-rose-300">{error}</div>}
      {notice && <div className="px-3 py-2 rounded-lg text-xs bg-emerald-950/60 border border-emerald-800 text-emerald-300">{notice}</div>}

      {canManage && showForm && (
        <form onSubmit={submit} className="p-4 bg-slate-900/70 border border-slate-800 rounded-xl grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="md:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Trabajador *</label>
            <input
              className={inputCls + ' mb-2'}
              placeholder="Buscar por nombre o DNI"
              value={workerSearch}
              onChange={(e) => setWorkerSearch(e.target.value)}
            />
            <select
              className={inputCls}
              required
              value={form.employee_id}
              onChange={(e) => setForm({ ...form, employee_id: e.target.value })}
            >
              <option value="">Seleccione un trabajador</option>
              {workerOptions.map((e: any) => (
                <option key={e.id} value={e.id}>
                  {`${e.first_name || ''} ${e.last_name || ''}`.trim()} — DNI {e.dni}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">N.º de memorándum *</label>
            <input
              className={inputCls}
              required
              placeholder="Número del memorándum, tal como figura en el documento"
              value={form.numero_memorandum}
              onChange={(e) => setForm({ ...form, numero_memorandum: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Ámbito *</label>
            <select
              className={inputCls}
              required
              value={form.ambito}
              onChange={(e) => setForm({ ...form, ambito: e.target.value as any })}
            >
              <option value="">Seleccione</option>
              <option value="DENTRO_PROVINCIA">Dentro de la provincia</option>
              <option value="OTRA_PROVINCIA">Otra provincia de la región</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Fecha de inicio *</label>
            <input
              type="date"
              className={inputCls}
              required
              value={form.fecha_inicio}
              onChange={(e) => setForm({ ...form, fecha_inicio: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Fecha de fin *</label>
            <input
              type="date"
              className={inputCls}
              required
              min={form.fecha_inicio || undefined}
              value={form.fecha_fin}
              onChange={(e) => setForm({ ...form, fecha_fin: e.target.value })}
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Destino *</label>
            <input
              className={inputCls}
              required
              placeholder="Lugar al que viaja el trabajador"
              value={form.destino}
              onChange={(e) => setForm({ ...form, destino: e.target.value })}
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Motivo / actividad</label>
            <textarea
              className={inputCls}
              rows={2}
              value={form.motivo}
              onChange={(e) => setForm({ ...form, motivo: e.target.value })}
            />
          </div>
          <div className="md:col-span-2 flex items-center justify-between">
            <span className="text-[11px] text-slate-400">
              {days > 0 ? `Días de comisión: ${days}` : 'Indique las fechas de la comisión'}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowForm(false);
                  setForm({ ...EMPTY_FORM });
                }}
                className="px-3 py-2 rounded-lg text-xs bg-slate-800 text-slate-200 border border-slate-700"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-3 py-2 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-60 flex items-center gap-1.5"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Guardar memorándum
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-2.5" />
          <input
            className={inputCls + ' pl-8'}
            placeholder="Buscar por trabajador, DNI, N.º de memorándum o destino"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        <select className={inputCls + ' w-auto'} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as any)}>
          <option value="VIGENTE">Vigentes</option>
          <option value="ANULADO">Anulados</option>
          <option value="ALL">Todos</option>
        </select>
      </div>

      <div className="overflow-x-auto border border-slate-800 rounded-xl">
        <table className="w-full text-xs">
          <thead className="bg-slate-900/80 text-slate-400">
            <tr>
              <th className="py-2.5 px-3 text-left">N.º memorándum</th>
              <th className="py-2.5 px-3 text-left">Trabajador</th>
              <th className="py-2.5 px-3 text-left">Fechas</th>
              <th className="py-2.5 px-3 text-left">Destino</th>
              <th className="py-2.5 px-3 text-left">Ámbito</th>
              <th className="py-2.5 px-3 text-center">Estado</th>
              {canManage && <th className="py-2.5 px-3 text-right">Acciones</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60">
            {loading && (
              <tr>
                <td colSpan={7} className="py-6 text-center text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" /> Cargando…
                </td>
              </tr>
            )}
            {!loading && visible.length === 0 && (
              <tr>
                <td colSpan={7} className="py-6 text-center text-slate-500">
                  No hay memorándums registrados con este filtro.
                </td>
              </tr>
            )}
            {!loading &&
              visible.map((m) => (
                <tr key={m.id} className="hover:bg-slate-900/50">
                  <td className="py-2.5 px-3">
                    <div className="font-semibold text-slate-100">{m.numero_memorandum}</div>
                    <div className="text-[10px] text-slate-500">{m.code}</div>
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="text-slate-100">{m.employee_name}</div>
                    <div className="text-[10px] text-slate-500">DNI {m.employee_dni}{m.area_name ? ` · ${m.area_name}` : ''}</div>
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap text-slate-300">
                    <CalendarDays className="w-3.5 h-3.5 inline mr-1 text-slate-500" />
                    {m.fecha_inicio} al {m.fecha_fin}
                    <div className="text-[10px] text-slate-500">{countDays(m.fecha_inicio, m.fecha_fin)} día(s)</div>
                  </td>
                  <td className="py-2.5 px-3 text-slate-300">
                    <MapPin className="w-3.5 h-3.5 inline mr-1 text-slate-500" />
                    {m.destino}
                    {m.motivo && <div className="text-[10px] text-slate-500">{m.motivo}</div>}
                  </td>
                  <td className="py-2.5 px-3 text-slate-300">{AMBITO_LABEL[m.ambito] || m.ambito}</td>
                  <td className="py-2.5 px-3 text-center">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                        m.status === 'VIGENTE'
                          ? 'bg-sky-950 text-sky-300 border-sky-800'
                          : 'bg-slate-800 text-slate-400 border-slate-700'
                      }`}
                      title={m.motivo_anulacion || ''}
                    >
                      {m.status === 'VIGENTE' ? 'Vigente' : 'Anulado'}
                    </span>
                  </td>
                  {canManage && (
                    <td className="py-2.5 px-3 text-right">
                      {m.status === 'VIGENTE' && cancelId !== m.id && (
                        <button
                          onClick={() => {
                            setCancelId(m.id);
                            setCancelReason('');
                          }}
                          className="px-2 py-1 rounded text-[11px] bg-rose-950/60 text-rose-300 border border-rose-800 hover:bg-rose-900/60 inline-flex items-center gap-1"
                        >
                          <XCircle className="w-3.5 h-3.5" /> Anular
                        </button>
                      )}
                      {cancelId === m.id && (
                        <div className="flex items-center gap-1 justify-end">
                          <input
                            className={inputCls + ' w-48'}
                            placeholder="Motivo de anulación"
                            value={cancelReason}
                            onChange={(e) => setCancelReason(e.target.value)}
                          />
                          <button
                            disabled={!cancelReason.trim()}
                            onClick={() => confirmCancel(m.id)}
                            className="px-2 py-1 rounded text-[11px] bg-rose-700 text-white disabled:opacity-50"
                          >
                            Confirmar
                          </button>
                          <button
                            onClick={() => setCancelId(null)}
                            className="px-2 py-1 rounded text-[11px] bg-slate-800 text-slate-300"
                          >
                            Volver
                          </button>
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default MemorandumsModule;
