import { useEffect, useRef, useState, useCallback } from 'react';
import { MarcacionRaw } from '../types';
import { getWsUrl } from '../utils/apiConfig';
import { apiFetch, getAccessToken, refreshSession } from '../lib/apiClient';

export type RealtimeConnectionStatus = 'ONLINE' | 'RECONNECTING' | 'OFFLINE';

export interface RealtimeWsEvent {
  type: string;
  table?: string;
  operation?: string;
  id?: string;
  seq_id?: number;
  device_sn?: string;
  employee_code?: string;
  employee_id?: string;
  timestamp?: string;
  estado_validez?: string;
  motivo_descarte?: string | null;
  ventana_asignada?: string | null;
  vinculo_estado?: string;
  recalculated_count?: number;
}

export interface UseRealtimeOptions {
  enabled: boolean;
  onEvent?: (event: RealtimeWsEvent) => void;
  onResyncPunches?: (punches: MarcacionRaw[]) => void;
  onSessionExpired?: () => void;
  pollIntervalMs?: number;
}

function normalizeTsForKey(rawTs?: string | null): { keyTs: string; epochMs: number } {
  const s = String(rawTs || '').trim();
  if (!s) return { keyTs: '', epochMs: 0 };
  const normalizedInput =
    s.includes('T') || s.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(s)
      ? s
      : `${s.replace(' ', 'T').slice(0, 19)}-05:00`;
  const ms = Date.parse(normalizedInput);
  if (!Number.isNaN(ms)) {
    const iso = new Date(ms).toISOString().slice(0, 19);
    return { keyTs: iso, epochMs: ms };
  }
  return { keyTs: s.replace('T', ' ').slice(0, 19), epochMs: 0 };
}

/**
 * Deduplica marcaciones estrictamente por `id` o por clave compuesta (`device_sn + employee_code + timestamp`).
 * Preserva el mayor `seq_id` y ordena cronológicamente descendente para visualización consistente
 * incluso cuando un colector offline sube marcaciones antiguas después de marcaciones nuevas.
 */
export function deduplicatePunches(
  incoming: MarcacionRaw[],
  existing: MarcacionRaw[] = []
): MarcacionRaw[] {
  const byId = new Map<string, MarcacionRaw>();
  const keyToId = new Map<string, string>();

  const buildCompositeKey = (p: Partial<MarcacionRaw>): string => {
    const sn = String(p.device_sn || p.device_id || '').trim().toUpperCase();
    const code = String(p.employee_code || p.employee_dni || '').trim();
    const { keyTs } = normalizeTsForKey(p.timestamp);
    return `${sn}__${code}__${keyTs}`;
  };

  const mergeItems = (prev: MarcacionRaw | undefined, item: MarcacionRaw, resolvedId: string): MarcacionRaw => {
    const prevSeq = Number(prev?.seq_id) || 0;
    const nextSeq = Number(item?.seq_id) || 0;
    return {
      ...(prev || {}),
      ...item,
      id: resolvedId,
      ...(Math.max(prevSeq, nextSeq) > 0 ? { seq_id: Math.max(prevSeq, nextSeq) } : {}),
    };
  };

  const upsert = (item: MarcacionRaw) => {
    if (!item || !item.timestamp) return;
    const compKey = buildCompositeKey(item);
    const id = item.id || `zk_${compKey.replace(/[^A-Za-z0-9_-]/g, '')}`;
    const existingIdForComp = keyToId.get(compKey);

    if (existingIdForComp && existingIdForComp !== id) {
      const prev = byId.get(existingIdForComp);
      byId.set(existingIdForComp, mergeItems(prev, item, existingIdForComp));
      return;
    }

    const prev = byId.get(id);
    byId.set(id, mergeItems(prev, item, id));
    keyToId.set(compKey, id);
  };

  for (const item of existing) upsert(item);
  for (const item of incoming) upsert(item);

  return Array.from(byId.values()).sort((a, b) => {
    const ea = normalizeTsForKey(a.timestamp).epochMs;
    const eb = normalizeTsForKey(b.timestamp).epochMs;
    if (ea !== eb) return eb - ea;
    const sa = Number(a.seq_id) || 0;
    const sb = Number(b.seq_id) || 0;
    if (sa !== sb) return sb - sa;
    return String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
  });
}

export function useRealtime({
  enabled,
  onEvent,
  onResyncPunches,
  onSessionExpired,
  pollIntervalMs = 20000,
}: UseRealtimeOptions) {
  const [status, setStatus] = useState<RealtimeConnectionStatus>(
    enabled ? 'RECONNECTING' : 'OFFLINE'
  );
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const backoffAttemptRef = useRef<number>(0);
  // Cursor incremental monotónico (seq_id): NUNCA la hora de marcación, para tolerar cargas offline fuera de orden
  const lastSeqCursorRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  const onEventRef = useRef(onEvent);
  const onResyncPunchesRef = useRef(onResyncPunches);
  const onSessionExpiredRef = useRef(onSessionExpired);

  useEffect(() => {
    onEventRef.current = onEvent;
    onResyncPunchesRef.current = onResyncPunches;
    onSessionExpiredRef.current = onSessionExpired;
  }, [onEvent, onResyncPunches, onSessionExpired]);

  const resyncFromCursor = useCallback(async () => {
    if (!getAccessToken()) return;
    try {
      const cursorParam =
        lastSeqCursorRef.current > 0
          ? `?cursor=${encodeURIComponent(String(lastSeqCursorRef.current))}&overlap=25&limit=200`
          : '?limit=200';
      const res = await apiFetch(`/api/marcaciones${cursorParam}`);
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      const numericCursor = Number(json?.cursor);
      if (Number.isFinite(numericCursor) && numericCursor > lastSeqCursorRef.current) {
        lastSeqCursorRef.current = numericCursor;
      }
      if (json?.success && Array.isArray(json.data) && json.data.length > 0) {
        for (const row of json.data) {
          const rowSeq = Number(row?.seq_id);
          if (Number.isFinite(rowSeq) && rowSeq > lastSeqCursorRef.current) {
            lastSeqCursorRef.current = rowSeq;
          }
        }
        onResyncPunchesRef.current?.(json.data);
      }
    } catch {
      // Fallo silencioso: reintentará en el siguiente ciclo/reconexión
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;

    if (!enabled) {
      setStatus('OFFLINE');
      return () => {
        mountedRef.current = false;
      };
    }

    const cleanupSocketTimers = () => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (pingTimerRef.current) {
        clearInterval(pingTimerRef.current);
        pingTimerRef.current = null;
      }
    };

    const scheduleReconnect = (immediate = false) => {
      if (!mountedRef.current || !enabled) return;
      cleanupSocketTimers();
      setStatus('RECONNECTING');
      const delayMs = immediate
        ? 300
        : Math.min(30000, 1000 * Math.pow(2, backoffAttemptRef.current)) +
          Math.floor(Math.random() * 400);
      backoffAttemptRef.current = Math.min(backoffAttemptRef.current + 1, 5);
      reconnectTimerRef.current = setTimeout(() => {
        connect();
      }, delayMs);
    };

    const connect = async () => {
      if (!mountedRef.current || !enabled) return;

      let token = getAccessToken();
      if (!token) {
        const refreshed = await refreshSession();
        token = refreshed.jwtToken || null;
      }
      if (!token) {
        setStatus('OFFLINE');
        return;
      }

      try {
        if (wsRef.current) {
          try {
            wsRef.current.close();
          } catch {}
          wsRef.current = null;
        }

        // Nunca enviar JWT en la URL (query string). Se envía en el primer mensaje AUTH.
        const ws = new WebSocket(getWsUrl());
        wsRef.current = ws;
        setStatus('RECONNECTING');

        ws.onopen = () => {
          const latestToken = getAccessToken();
          if (!latestToken) {
            ws.close(4001, 'Sin JWT en memoria');
            return;
          }
          ws.send(JSON.stringify({ type: 'AUTH', token: latestToken }));
        };

        ws.onmessage = async (msgEvent) => {
          if (!mountedRef.current) return;
          try {
            const payload = JSON.parse(String(msgEvent.data || '{}')) as RealtimeWsEvent;

            if (payload.type === 'AUTH_OK') {
              backoffAttemptRef.current = 0;
              setStatus('ONLINE');
              setLastEventAt(new Date().toISOString());

              if (pingTimerRef.current) clearInterval(pingTimerRef.current);
              pingTimerRef.current = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'PING' }));
                }
              }, 25000);

              // Resincronizar eventos perdidos desde último cursor numérico seq_id al reconectar
              await resyncFromCursor();
              return;
            }

            if (payload.type === 'AUTH_EXPIRED' || payload.type === 'AUTH_ERROR') {
              const refreshed = await refreshSession();
              if (refreshed.success && refreshed.jwtToken) {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'AUTH', token: refreshed.jwtToken }));
                } else {
                  scheduleReconnect(true);
                }
              } else {
                setStatus('OFFLINE');
                onSessionExpiredRef.current?.();
              }
              return;
            }

            if (payload.type === 'PONG') {
              return;
            }

            setLastEventAt(payload.timestamp || new Date().toISOString());
            const eventSeq = Number(payload.seq_id);
            if (Number.isFinite(eventSeq) && eventSeq > lastSeqCursorRef.current) {
              lastSeqCursorRef.current = eventSeq;
            }
            onEventRef.current?.(payload);
            if (payload.type === 'MARCACION_RECALCULADA' || payload.type === 'MARCACION_NUEVA') {
              resyncFromCursor().catch(() => {});
            }
          } catch {
            // Ignorar frames malformados
          }
        };

        ws.onclose = async (closeEvent) => {
          if (!mountedRef.current) return;
          if (pingTimerRef.current) {
            clearInterval(pingTimerRef.current);
            pingTimerRef.current = null;
          }

          if (closeEvent.code === 4001 || closeEvent.code === 4003) {
            const refreshed = await refreshSession();
            if (!refreshed.success) {
              setStatus('OFFLINE');
              onSessionExpiredRef.current?.();
              return;
            }
            scheduleReconnect(true);
            return;
          }

          if (closeEvent.code === 1000) {
            setStatus('OFFLINE');
            return;
          }

          scheduleReconnect(false);
        };

        ws.onerror = () => {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            setStatus('RECONNECTING');
          }
        };
      } catch {
        scheduleReconnect(false);
      }
    };

    connect();

    // Fallback polling cada 20 segundos para resiliencia ante proxies/cortes silenciosos
    pollTimerRef.current = setInterval(() => {
      if (getAccessToken()) {
        resyncFromCursor();
      }
    }, Math.max(15000, Math.min(30000, pollIntervalMs)));

    return () => {
      mountedRef.current = false;
      cleanupSocketTimers();
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      if (wsRef.current) {
        try {
          wsRef.current.close(1000, 'Desmontado');
        } catch {}
        wsRef.current = null;
      }
    };
  }, [enabled, pollIntervalMs, resyncFromCursor]);

  return {
    status,
    lastEventAt,
    resyncNow: resyncFromCursor,
  };
}
