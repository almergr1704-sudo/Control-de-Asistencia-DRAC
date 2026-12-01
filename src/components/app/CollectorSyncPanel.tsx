import React, { useState, useEffect, useCallback } from 'react';
import {
  Database,
  Server,
  KeyRound,
  Plus,
  Copy,
  Check,
  ShieldAlert,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Cpu,
  Clock,
  FileCode,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
  Ban,
  HardDrive,
  Send,
  Lock,
  Monitor,
} from 'lucide-react';
import { apiFetch } from '../../lib/apiClient';
import { CollectorInfo, CollectorStatusSnapshot, SyncStatusResponse } from '../../types';
import { POSTGRES_DDL_SQL } from '../../data/ddlSql';
import { formatLimaLocale } from '../../utils/limaTime';

export const CollectorSyncPanel: React.FC = () => {
  const isDesktop = typeof window !== 'undefined' && Boolean(window.electronAPI?.isDesktop);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [collectors, setCollectors] = useState<CollectorInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Desktop Electron collector state
  const [desktopStatus, setDesktopStatus] = useState<CollectorStatusSnapshot | null>(null);
  const [apiBaseUrlInput, setApiBaseUrlInput] = useState<string>('');
  const [collectorTokenInput, setCollectorTokenInput] = useState<string>('');
  const [pollIntervalSecInput, setPollIntervalSecInput] = useState<number>(30);
  const [overlapMinutesInput, setOverlapMinutesInput] = useState<number>(5);
  const [autoStartInput, setAutoStartInput] = useState<boolean>(false);
  const [desktopSaving, setDesktopSaving] = useState<boolean>(false);
  const [desktopFlushing, setDesktopFlushing] = useState<boolean>(false);
  const [desktopFeedback, setDesktopFeedback] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [syncingClockSn, setSyncingClockSn] = useState<string | null>(null);

  // Create collector modal / form state
  const [showCreateForm, setShowCreateForm] = useState<boolean>(false);
  const [newName, setNewName] = useState<string>('');
  const [newSedeId, setNewSedeId] = useState<string>('');
  const [creating, setCreating] = useState<boolean>(false);
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [createdCollectorName, setCreatedCollectorName] = useState<string>('');
  const [copiedToken, setCopiedToken] = useState<boolean>(false);

  // Revoke inline confirmation
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // DDL Viewer
  const [showDdl, setShowDdl] = useState<boolean>(false);
  const [copiedDdl, setCopiedDdl] = useState<boolean>(false);

  const loadDesktopCollectorState = useCallback(async () => {
    if (!isDesktop || !window.electronAPI?.getCollectorStatus) return;
    try {
      const res = await window.electronAPI.getCollectorStatus();
      if (res?.success && res.status) {
        setDesktopStatus(res.status);
        setApiBaseUrlInput(res.status.config.apiBaseUrl || '');
        setPollIntervalSecInput(res.status.config.pollIntervalSec || 30);
        setOverlapMinutesInput(res.status.config.overlapMinutes || 5);
        setAutoStartInput(Boolean(res.status.config.autoStartWindows));
      }
    } catch {
      // Ignore silently
    }
  }, [isDesktop]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [statusRes, colRes] = await Promise.all([
        apiFetch('/api/sync/status'),
        apiFetch('/api/collectors'),
      ]);

      const statusJson = await statusRes.json().catch(() => null);
      if (statusRes.ok && statusJson?.success) {
        setSyncStatus(statusJson as SyncStatusResponse);
      } else if (statusJson?.message) {
        setErrorMsg(statusJson.message);
      }

      const colJson = await colRes.json().catch(() => null);
      if (colRes.ok && colJson?.success && Array.isArray(colJson.data)) {
        setCollectors(colJson.data);
      } else if (colRes.status === 403) {
        setCollectors([]);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'No se pudo consultar el estado de sincronización.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    loadDesktopCollectorState();
    if (isDesktop && window.electronAPI?.onCollectorStatus) {
      return window.electronAPI.onCollectorStatus((snap) => {
        setDesktopStatus(snap);
      });
    }
  }, [loadData, loadDesktopCollectorState, isDesktop]);

  const handleSaveDesktopConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!window.electronAPI?.saveCollectorConfig) return;
    setDesktopSaving(true);
    setDesktopFeedback(null);
    try {
      const res = await window.electronAPI.saveCollectorConfig({
        apiBaseUrl: apiBaseUrlInput.trim(),
        pollIntervalSec: Number(pollIntervalSecInput) || 30,
        overlapMinutes: Number(overlapMinutesInput) || 5,
        autoStartWindows: autoStartInput,
        ...(collectorTokenInput.trim() ? { collectorToken: collectorTokenInput.trim() } : {}),
      });
      if (!res.success) {
        setDesktopFeedback({ type: 'err', text: res.message || 'No se pudo guardar la configuración.' });
        return;
      }
      setCollectorTokenInput('');
      setDesktopFeedback({
        type: res.warning ? 'warn' : 'ok',
        text: res.warning || res.message || 'Configuración del colector guardada de forma segura.',
      });
      await loadDesktopCollectorState();
    } catch (err: any) {
      setDesktopFeedback({ type: 'err', text: err?.message || 'Error guardando configuración.' });
    } finally {
      setDesktopSaving(false);
    }
  };

  const handleFlushOutbox = async () => {
    if (!window.electronAPI?.flushCollectorOutbox) return;
    setDesktopFlushing(true);
    setDesktopFeedback(null);
    try {
      const res = await window.electronAPI.flushCollectorOutbox();
      if (res.status) setDesktopStatus(res.status);
      setDesktopFeedback({
        type: res.success ? 'ok' : 'err',
        text: res.success
          ? `Sincronización ejecutada (${res.result?.sent || 0} enviadas, ${res.status?.outbox.pendingCount || 0} pendientes).`
          : res.result?.message || res.message || 'Error al sincronizar Outbox.',
      });
      await loadData();
    } catch (err: any) {
      setDesktopFeedback({ type: 'err', text: err?.message || 'Error en envío manual.' });
    } finally {
      setDesktopFlushing(false);
    }
  };

  const handleRetryQuarantine = async () => {
    if (!window.electronAPI?.retryCollectorQuarantine) return;
    const res = await window.electronAPI.retryCollectorQuarantine();
    if (res.status) setDesktopStatus(res.status);
    setDesktopFeedback({
      type: res.success ? 'ok' : 'err',
      text: res.success
        ? `${res.restored || 0} registros en cuarentena reencolados para reenvío.`
        : res.message || 'Error reencolando cuarentena.',
    });
  };

  const handleSyncClock = async (sn: string) => {
    if (!window.electronAPI?.syncDeviceClock) return;
    setSyncingClockSn(sn);
    try {
      const res = await window.electronAPI.syncDeviceClock(sn);
      setDesktopFeedback({
        type: res.success ? 'ok' : 'err',
        text: res.message || (res.success ? 'Hora sincronizada.' : 'No se pudo sincronizar la hora.'),
      });
      await loadDesktopCollectorState();
    } finally {
      setSyncingClockSn(null);
    }
  };

  const handleCreateCollector = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newName.trim();
    if (cleanName.length < 3) {
      setErrorMsg('El nombre del colector debe tener al menos 3 caracteres.');
      return;
    }

    setCreating(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/collectors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nombre: cleanName,
          sede_dependencia_id: newSedeId.trim() || null,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setErrorMsg(json?.message || 'No se pudo crear el colector.');
        return;
      }

      setCreatedToken(json.collectorToken || null);
      setCreatedCollectorName(json.collector?.nombre || cleanName);
      setCopiedToken(false);
      setNewName('');
      setNewSedeId('');
      setShowCreateForm(false);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error creando el token de colector.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (collectorId: string) => {
    setRevokingId(collectorId);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/collectors/${encodeURIComponent(collectorId)}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setErrorMsg(json?.message || 'No se pudo revocar el colector.');
        return;
      }
      setConfirmRevokeId(null);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error revocando el colector.');
    } finally {
      setRevokingId(null);
    }
  };

  const handleCopyToken = async () => {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2500);
    } catch {
      // Fallback silencioso
    }
  };

  const handleCopyDdl = async () => {
    try {
      await navigator.clipboard.writeText(POSTGRES_DDL_SQL);
      setCopiedDdl(true);
      setTimeout(() => setCopiedDdl(false), 2500);
    } catch {
      // Fallback silencioso
    }
  };

  const formatDateTime = (iso?: string | null) => {
    return formatLimaLocale(iso);
  };

  return (
    <div className="space-y-6">
      {/* Header & Global Sync Status */}
      <div className="bg-[#090A0D] border border-slate-800 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold border border-emerald-500/30 uppercase">
                PostgreSQL Central &amp; WebSocket
              </span>
              {syncStatus && (
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border uppercase ${
                    syncStatus.dev_mode_no_db
                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                      : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  }`}
                >
                  {syncStatus.dev_mode_no_db ? 'Modo Desarrollo Sin BD' : 'PostgreSQL OCI Conectado'}
                </span>
              )}
            </div>
            <h2 className="font-bold text-base text-white flex items-center gap-2 mt-1.5">
              <Database className="w-5 h-5 text-emerald-400" />
              <span>Base de Datos Central &amp; Colectores Biométricos Electron</span>
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Única fuente de verdad en PostgreSQL con difusión en tiempo real mediante LISTEN/NOTIFY hacia navegadores y clientes de escritorio (hora oficial America/Lima).
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              loadData();
              loadDesktopCollectorState();
            }}
            disabled={loading}
            className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold flex items-center gap-2 transition-colors self-start sm:self-auto"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Actualizar Estado</span>
          </button>
        </div>

        {syncStatus?.dev_mode_no_db && (
          <div className="p-3.5 bg-amber-950/40 border border-amber-500/40 rounded-xl text-xs text-amber-200 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-bold block">Modo desarrollo sin PostgreSQL:</span>
              {syncStatus.warning || 'Los datos y tokens de colector en memoria no persisten al reiniciar el servidor.'}
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="p-3.5 bg-rose-950/40 border border-rose-500/40 rounded-xl text-xs text-rose-200 flex items-start gap-2.5">
            <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-slate-900/50 border border-slate-800 rounded-xl p-4">
            <div className="text-[11px] font-semibold text-slate-400 uppercase flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-indigo-400" />
              <span>Última Marcación Recibida (Lima)</span>
            </div>
            <div className="text-sm font-bold text-white font-mono mt-1.5">
              {formatDateTime(syncStatus?.last_punch_at)}
            </div>
          </div>

          <div className="bg-slate-900/50 border border-slate-800 rounded-xl p-4">
            <div className="text-[11px] font-semibold text-slate-400 uppercase flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-emerald-400" />
              <span>Relojes Biométricos En Línea</span>
            </div>
            <div className="text-sm font-bold text-white font-mono mt-1.5">
              {syncStatus ? `${syncStatus.online_devices_count} / ${syncStatus.total_devices_count}` : '—'}
            </div>
          </div>

          <div className="bg-slate-900/50 border border-slate-800 rounded-xl p-4">
            <div className="text-[11px] font-semibold text-slate-400 uppercase flex items-center gap-1.5">
              <Server className="w-3.5 h-3.5 text-cyan-400" />
              <span>Colectores Activos</span>
            </div>
            <div className="text-sm font-bold text-white font-mono mt-1.5">
              {collectors.filter((c) => c.activo && !c.revoked_at).length} activos ({collectors.length} registrados)
            </div>
          </div>
        </div>
      </div>

      {/* Desktop Electron Collector Local Service Section */}
      {isDesktop && (
        <div className="bg-[#090A0D] border border-indigo-500/30 rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 text-[10px] font-bold border border-indigo-500/30 uppercase">
                  Colector Automático Electron
                </span>
                {desktopStatus?.running && (
                  <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold border border-emerald-500/30 uppercase">
                    Segundo Plano Activo
                  </span>
                )}
              </div>
              <h3 className="text-sm font-bold text-white flex items-center gap-2 mt-1.5">
                <Monitor className="w-4 h-4 text-indigo-400" />
                <span>Servicio Local de Captura ZKTeco y Cola Atómica Outbox</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Captura continua en el proceso principal (funciona incluso con la ventana cerrada en bandeja). Cifrado de token mediante Windows DPAPI / safeStorage.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleFlushOutbox}
                disabled={desktopFlushing}
                className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-xs font-bold flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{desktopFlushing ? 'Enviando...' : 'Sincronizar Outbox'}</span>
              </button>
            </div>
          </div>

          {desktopStatus?.tokenRevoked && (
            <div className="p-3.5 bg-rose-950/50 border border-rose-500/50 rounded-xl text-xs text-rose-200 flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-bold block">Token de Colector Revocado o Inválido (HTTP 401/403)</span>
                {desktopStatus.lastError || 'Los envíos se detuvieron para proteger la cola; las marcaciones pendientes permanecen guardadas de forma segura. Ingrese un nuevo token válido.'}
              </div>
            </div>
          )}

          {desktopStatus?.outbox.sizeWarning && (
            <div className="p-3.5 bg-amber-950/40 border border-amber-500/40 rounded-xl text-xs text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                La cola local Outbox superó el 80% de su límite ({Math.round(desktopStatus.outbox.sizeBytes / 1024)} KB). Verifique la conectividad con el servidor central.
              </span>
            </div>
          )}

          {desktopStatus?.recoveryMessage && (
            <div className="p-3 bg-indigo-950/40 border border-indigo-500/40 rounded-xl text-xs text-indigo-200">
              {desktopStatus.recoveryMessage}
            </div>
          )}

          {desktopFeedback && (
            <div
              className={`p-3 rounded-xl text-xs border ${
                desktopFeedback.type === 'ok'
                  ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                  : desktopFeedback.type === 'warn'
                  ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                  : 'bg-rose-950/40 border-rose-500/40 text-rose-200'
              }`}
            >
              {desktopFeedback.text}
            </div>
          )}

          {/* Outbox KPI Summary */}
          {desktopStatus && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-3">
                <div className="text-[10px] text-slate-400 uppercase font-semibold flex items-center gap-1">
                  <HardDrive className="w-3 h-3 text-amber-400" />
                  <span>Outbox Pendiente</span>
                </div>
                <div className="text-base font-bold text-white font-mono mt-1">
                  {desktopStatus.outbox.pendingCount}
                </div>
              </div>
              <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-3">
                <div className="text-[10px] text-slate-400 uppercase font-semibold">Enviadas (Ciclo)</div>
                <div className="text-base font-bold text-emerald-300 font-mono mt-1">
                  {desktopStatus.outbox.sentCount}
                </div>
              </div>
              <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-3">
                <div className="text-[10px] text-slate-400 uppercase font-semibold">En Cuarentena</div>
                <div className="flex items-center justify-between mt-1">
                  <span className={`text-base font-bold font-mono ${desktopStatus.outbox.quarantinedCount > 0 ? 'text-rose-300' : 'text-slate-300'}`}>
                    {desktopStatus.outbox.quarantinedCount}
                  </span>
                  {desktopStatus.outbox.quarantinedCount > 0 && (
                    <button
                      type="button"
                      onClick={handleRetryQuarantine}
                      className="px-2 py-0.5 bg-amber-600/30 hover:bg-amber-600/50 text-amber-200 rounded text-[10px] font-semibold"
                    >
                      Reintentar
                    </button>
                  )}
                </div>
              </div>
              <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-3">
                <div className="text-[10px] text-slate-400 uppercase font-semibold">Último Envío Exitoso</div>
                <div className="text-xs font-bold text-slate-200 font-mono mt-1.5">
                  {formatDateTime(desktopStatus.lastSuccessUploadAt)}
                </div>
              </div>
            </div>
          )}

          {/* Desktop Collector Config Form */}
          <form onSubmit={handleSaveDesktopConfig} className="bg-slate-900/40 border border-slate-800 rounded-xl p-4 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-300 mb-1">
                  URL de API Central (HTTPS obligatorio en producción)
                </label>
                <input
                  type="url"
                  value={apiBaseUrlInput}
                  onChange={(e) => setApiBaseUrlInput(e.target.value)}
                  placeholder="https://api-asistencia.drac.gob.pe"
                  className="w-full px-3 py-2 bg-[#060709] border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-semibold text-slate-300 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Token del Colector (X-Collector-Token)</span>
                  </label>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      desktopStatus?.config.hasCollectorToken
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {desktopStatus?.config.hasCollectorToken
                      ? desktopStatus.config.tokenPersisted
                        ? 'Configurado (Cifrado)'
                        : 'En memoria de sesión'
                      : 'No configurado'}
                  </span>
                </div>
                <input
                  type="password"
                  value={collectorTokenInput}
                  onChange={(e) => setCollectorTokenInput(e.target.value)}
                  placeholder={
                    desktopStatus?.config.hasCollectorToken
                      ? '•••••••••••• (ingrese nuevo token para reemplazar)'
                      : 'Pegue drac_col_... generado arriba'
                  }
                  className="w-full px-3 py-2 bg-[#060709] border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-indigo-500"
                />
                {desktopStatus && !desktopStatus.config.safeStorageAvailable && (
                  <p className="text-[11px] text-amber-300 mt-1">
                    safeStorage no disponible en este equipo: el token no se guarda en disco y deberá reingresarse al reiniciar.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Intervalo Lectura (seg)</label>
                  <input
                    type="number"
                    min={15}
                    max={300}
                    value={pollIntervalSecInput}
                    onChange={(e) => setPollIntervalSecInput(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#060709] border border-slate-700 rounded-lg text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Solape Cursor (min)</label>
                  <input
                    type="number"
                    min={2}
                    max={15}
                    value={overlapMinutesInput}
                    onChange={(e) => setOverlapMinutesInput(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#060709] border border-slate-700 rounded-lg text-white font-mono"
                  />
                </div>
              </div>

              <div className="flex items-end justify-between gap-3">
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer py-2">
                  <input
                    type="checkbox"
                    checked={autoStartInput}
                    onChange={(e) => setAutoStartInput(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-900 text-indigo-500"
                  />
                  <span>Iniciar automáticamente con Windows</span>
                </label>

                <button
                  type="submit"
                  disabled={desktopSaving}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg text-xs font-bold shrink-0"
                >
                  {desktopSaving ? 'Guardando...' : 'Guardar Configuración'}
                </button>
              </div>
            </div>
          </form>

          {/* Per-Device Live Collector Status Table */}
          {desktopStatus && desktopStatus.devices.length > 0 && (
            <div className="overflow-x-auto border border-slate-800 rounded-lg">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-950 text-slate-400 uppercase font-mono text-[10px] border-b border-slate-800">
                  <tr>
                    <th className="px-3 py-2.5">Reloj ZKTeco</th>
                    <th className="px-3 py-2.5">Estado Colector</th>
                    <th className="px-3 py-2.5">Última Lectura (Lima)</th>
                    <th className="px-3 py-2.5">Deriva Reloj</th>
                    <th className="px-3 py-2.5 text-right">Hora Reloj</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {desktopStatus.devices.map((dev) => (
                    <tr key={dev.serial_number} className="hover:bg-slate-900/40">
                      <td className="px-3 py-2.5">
                        <div className="font-semibold text-white">{dev.name}</div>
                        <div className="text-[10px] font-mono text-slate-500">
                          {dev.serial_number} · {dev.ip_address}:{dev.port}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold border ${
                            dev.status === 'ONLINE'
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : dev.status === 'OFFLINE'
                              ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                              : 'bg-slate-800 text-slate-300 border-slate-700'
                          }`}
                        >
                          {dev.status}
                        </span>
                        {dev.last_error && (
                          <div className="text-[10px] text-rose-300 mt-0.5 max-w-[220px] truncate" title={dev.last_error}>
                            {dev.last_error}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-400">
                        <div>{formatDateTime(dev.last_poll_at)}</div>
                        <div className="text-[10px] text-slate-500">Leídas: {dev.last_punches_read}</div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px]">
                        {dev.drift_seconds !== null && dev.drift_seconds !== undefined ? (
                          <span className={dev.drift_exceeded ? 'text-amber-300 font-bold' : 'text-emerald-300'}>
                            {dev.drift_seconds > 0 ? `+${dev.drift_seconds}s` : `${dev.drift_seconds}s`}
                            {dev.drift_exceeded ? ' (>2m)' : ''}
                          </span>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <button
                          type="button"
                          disabled={syncingClockSn === dev.serial_number}
                          onClick={() => handleSyncClock(dev.serial_number)}
                          className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded text-[11px] font-semibold"
                        >
                          {syncingClockSn === dev.serial_number ? 'Sincronizando...' : 'Sincronizar Hora'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* One-time Token Display Banner */}
      {createdToken && (
        <div className="bg-emerald-950/30 border-2 border-emerald-500/60 rounded-xl p-5 space-y-3 shadow-lg">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <KeyRound className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-bold text-emerald-300">
                  Token de Colector Generado: {createdCollectorName}
                </h3>
                <p className="text-xs text-emerald-200/90 mt-0.5">
                  Copie y configure este token en la app Electron de escritorio inmediatamente. <strong>Por seguridad, no volverá a mostrarse nunca más.</strong>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCreatedToken(null)}
              className="text-xs text-slate-400 hover:text-white px-2 py-1 rounded bg-slate-900/70"
            >
              Ocultar
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <code className="flex-1 bg-[#060709] border border-emerald-500/40 rounded-lg px-3.5 py-2.5 text-xs font-mono text-emerald-300 break-all select-all">
              {createdToken}
            </code>
            <button
              type="button"
              onClick={handleCopyToken}
              className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-lg flex items-center justify-center gap-1.5 transition-colors shrink-0"
            >
              {copiedToken ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              <span>{copiedToken ? 'Copiado' : 'Copiar Token'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Collectors Management Table */}
      <div className="bg-[#090A0D] border border-slate-800 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-indigo-400" />
              <span>Colectores Locales Autorizados (X-Collector-Token)</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Credenciales revocables por sede para el envío automático de marcaciones desde Electron hacia la API central.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setShowCreateForm((v) => !v)}
            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold rounded-lg flex items-center gap-1.5 transition-colors self-start sm:self-auto"
          >
            <Plus className="w-4 h-4" />
            <span>{showCreateForm ? 'Cancelar' : 'Nuevo Colector'}</span>
          </button>
        </div>

        {showCreateForm && (
          <form onSubmit={handleCreateCollector} className="p-5 bg-slate-900/50 border-b border-slate-800 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-300 mb-1">
                  Nombre del Colector / Sede <span className="text-rose-400">*</span>
                </label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ej: Colector Sede Central Cajamarca"
                  required
                  minLength={3}
                  className="w-full px-3 py-2 bg-[#060709] border border-slate-700 rounded-lg text-white focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-300 mb-1">
                  ID Dependencia (Opcional)
                </label>
                <input
                  type="text"
                  value={newSedeId}
                  onChange={(e) => setNewSedeId(e.target.value)}
                  placeholder="Ej: dep-01"
                  className="w-full px-3 py-2 bg-[#060709] border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCreateForm(false)}
                className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={creating}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold rounded-lg flex items-center gap-1.5"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{creating ? 'Generando...' : 'Generar Token Único'}</span>
              </button>
            </div>
          </form>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="bg-slate-950 text-slate-400 uppercase font-mono text-[10px] border-b border-slate-800">
              <tr>
                <th className="px-4 py-3">Colector</th>
                <th className="px-4 py-3">Prefijo Token</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">Último Latido</th>
                <th className="px-4 py-3">IP / Versión</th>
                <th className="px-4 py-3 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {collectors.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    {loading
                      ? 'Cargando colectores registrados...'
                      : 'No hay colectores biométricos registrados aún. Genere uno para vincular la app de escritorio.'}
                  </td>
                </tr>
              ) : (
                collectors.map((col) => {
                  const isActive = Boolean(col.activo && !col.revoked_at);
                  const isConfirming = confirmRevokeId === col.id;
                  return (
                    <tr key={col.id} className="hover:bg-slate-900/40">
                      <td className="px-4 py-3">
                        <div className="font-semibold text-white">{col.nombre}</div>
                        <div className="text-[10px] font-mono text-slate-500">
                          {col.id} {col.sede_dependencia_id ? `· Sede ${col.sede_dependencia_id}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-300">{col.token_prefix}</td>
                      <td className="px-4 py-3">
                        {isActive ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold">
                            <CheckCircle2 className="w-3 h-3" /> ACTIVO
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 text-[10px] font-bold">
                            <XCircle className="w-3 h-3" /> REVOCADO
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-400">
                        {formatDateTime(col.last_seen_at)}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-400">
                        {col.last_ip || '—'} {col.app_version ? `· v${col.app_version}` : ''}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {isActive ? (
                          isConfirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={revokingId === col.id}
                                onClick={() => handleRevoke(col.id)}
                                className="px-2.5 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded text-[11px] font-bold"
                              >
                                {revokingId === col.id ? 'Revocando...' : 'Confirmar'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRevokeId(null)}
                                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px]"
                              >
                                Cancelar
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmRevokeId(col.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-rose-950/40 hover:bg-rose-900/60 text-rose-300 border border-rose-800/40 rounded text-[11px] font-semibold"
                            >
                              <Ban className="w-3 h-3" />
                              <span>Revocar</span>
                            </button>
                          )
                        ) : (
                          <span className="text-[11px] text-slate-500 font-mono">
                            {col.revoked_at ? formatDateTime(col.revoked_at) : 'Inactivo'}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Collapsible DDL SQL for PostgreSQL OCI */}
      <div className="bg-[#090A0D] border border-slate-800 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowDdl((v) => !v)}
          className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-slate-900/40 transition-colors"
        >
          <div className="flex items-center gap-2.5">
            <FileCode className="w-4 h-4 text-indigo-400" />
            <div>
              <span className="text-xs font-bold text-white block">
                Esquema DDL PostgreSQL 16/17 (OCI Windows Server)
              </span>
              <span className="text-[11px] text-slate-400">
                Incluye 9 roles canónicos, colectores biométricos y función LISTEN/NOTIFY (drac_events)
              </span>
            </div>
          </div>
          {showDdl ? (
            <ChevronUp className="w-4 h-4 text-slate-400" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-400" />
          )}
        </button>

        {showDdl && (
          <div className="border-t border-slate-800 bg-[#050608]">
            <div className="px-5 py-2.5 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
              <span className="text-[11px] font-mono text-slate-400">drac_postgresql_oci_schema.sql</span>
              <button
                type="button"
                onClick={handleCopyDdl}
                className="px-3 py-1 bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold rounded flex items-center gap-1.5"
              >
                {copiedDdl ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedDdl ? 'Copiado' : 'Copiar DDL'}</span>
              </button>
            </div>
            <pre className="p-4 text-[11px] font-mono text-indigo-200/90 overflow-x-auto max-h-96 leading-relaxed">
              {POSTGRES_DDL_SQL}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
};
