import type http from 'http';
import { URL } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { verifyAuthJwt, type AuthTokenClaims } from './authRoutes';
import {
  dracRealtimeBus,
  isPostgresConfigured,
  pgQuery,
  startResilientPgListener,
  type DracChangeEvent,
} from './pgAdapter';
import { isWorkerOnlyRole } from './roles';

interface AuthenticatedWsClient {
  ws: WebSocket;
  claims: AuthTokenClaims | null;
  isAlive: boolean;
  userCodes: Set<string>;
}

export interface WsServerDeps {
  resolveEmployeeForEvent?: (deviceSn?: string, employeeCode?: string) => Promise<{
    employeeId?: string | null;
    dni?: string | null;
    pin?: string | null;
  }>;
  getUserIdentities?: (claims: AuthTokenClaims) => Promise<Set<string>>;
}

async function resolveScopeFromDbOrFallback(
  deviceSn?: string,
  employeeCode?: string,
  deps?: WsServerDeps
): Promise<{ employeeId?: string | null; dni?: string | null; pin?: string | null }> {
  const sn = String(deviceSn || '').trim().toUpperCase();
  const code = String(employeeCode || '').trim();
  if (!code) return {};

  if (isPostgresConfigured()) {
    try {
      const res = await pgQuery<{ trabajador_id: string | null; dni: string | null; pin: string | null }>(
        `SELECT COALESCE(v.trabajador_id, t.id) AS trabajador_id,
                COALESCE(v.dni, t.dni) AS dni,
                COALESCE(v.pin, t.zkteco_pin, $2) AS pin
         FROM (SELECT 1) AS seed
         LEFT JOIN vinculaciones_usuario_reloj v
           ON UPPER(v.device_sn) = $1 AND v.pin = $2
         LEFT JOIN trabajadores t
           ON t.id = v.trabajador_id OR t.zkteco_pin = $2 OR t.dni = $2
         LIMIT 1`,
        [sn, code]
      );
      if (res.rows[0]) {
        return {
          employeeId: res.rows[0].trabajador_id,
          dni: res.rows[0].dni,
          pin: res.rows[0].pin || code,
        };
      }
    } catch {}
  }

  if (deps?.resolveEmployeeForEvent) {
    return deps.resolveEmployeeForEvent(sn, code);
  }
  return { pin: code };
}

async function loadUserCodesForClaims(
  claims: AuthTokenClaims,
  deps?: WsServerDeps
): Promise<Set<string>> {
  const codes = new Set<string>();
  if (claims.trabajador_id) codes.add(String(claims.trabajador_id));
  if (claims.username) codes.add(String(claims.username));

  if (isPostgresConfigured() && claims.trabajador_id) {
    try {
      const r = await pgQuery<{ dni: string; zkteco_pin: string | null; biometric_user_id: string | null }>(
        `SELECT dni, zkteco_pin, biometric_user_id FROM trabajadores WHERE id = $1 LIMIT 1`,
        [claims.trabajador_id]
      );
      if (r.rows[0]) {
        if (r.rows[0].dni) codes.add(r.rows[0].dni.trim());
        if (r.rows[0].zkteco_pin) codes.add(r.rows[0].zkteco_pin.trim());
        if (r.rows[0].biometric_user_id) codes.add(r.rows[0].biometric_user_id.trim());
      }
      const vRes = await pgQuery<{ pin: string }>(
        `SELECT pin FROM vinculaciones_usuario_reloj WHERE trabajador_id = $1`,
        [claims.trabajador_id]
      );
      for (const row of vRes.rows) {
        if (row.pin) codes.add(row.pin.trim());
      }
    } catch {}
  } else if (deps?.getUserIdentities) {
    const extra = await deps.getUserIdentities(claims);
    for (const c of extra) codes.add(c);
  }

  return codes;
}

export function attachWebSocketServer(
  httpServer: http.Server,
  deps?: WsServerDeps
): { close: () => Promise<void>; broadcast: (ev: DracChangeEvent) => Promise<void> } {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<AuthenticatedWsClient>();

  httpServer.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, request) => {
    const entry: AuthenticatedWsClient = {
      ws,
      claims: null,
      isAlive: true,
      userCodes: new Set<string>(),
    };

    const rejectUnauth = (reason = 'Token JWT inválido o ausente', code = 4001) => {
      try {
        ws.send(JSON.stringify({ type: 'AUTH_ERROR', message: reason }));
      } catch {}
      ws.close(code, reason);
    };

    const tryAuthenticateToken = async (token: string | null) => {
      if (!token) return false;
      const claims = verifyAuthJwt(token);
      if (!claims) return false;
      entry.claims = claims;
      entry.userCodes = await loadUserCodesForClaims(claims, deps);
      clients.add(entry);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'AUTH_OK',
            exp: claims.exp,
            user: {
              sub: claims.sub,
              username: claims.username,
              primary_role: claims.primary_role,
              roles: claims.roles,
            },
            timestamp: new Date().toISOString(),
          })
        );
      }
      return true;
    };

    // Seguridad estricta: prohibido enviar JWT en la URL (query string)
    try {
      const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
      if (reqUrl.searchParams.has('token') || reqUrl.searchParams.has('jwt')) {
        rejectUnauth('Prohibido enviar credenciales en la URL. Autentique mediante el primer mensaje.', 4002);
        return;
      }
    } catch {}

    // Esperar primer mensaje { type: 'AUTH', token } por máximo 5 segundos
    let authTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!entry.claims) {
        rejectUnauth('Tiempo agotado esperando autenticación JWT.');
      }
    }, 5000);

    ws.on('pong', () => {
      entry.isAlive = true;
    });

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg?.type === 'PING') {
          if (entry.claims && entry.claims.exp <= Math.floor(Date.now() / 1000)) {
            try {
              ws.send(JSON.stringify({ type: 'AUTH_EXPIRED', message: 'JWT expirado. Renueve sesión y reconecte.' }));
            } catch {}
            ws.close(4003, 'JWT expirado');
            return;
          }
          ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
          return;
        }
        if (msg?.type === 'AUTH') {
          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = null;
          }
          const ok = await tryAuthenticateToken(String(msg.token || ''));
          if (!ok) {
            rejectUnauth('JWT inválido o expirado en mensaje de autenticación.');
          }
        }
      } catch {}
    });

    ws.on('close', () => {
      if (authTimer) clearTimeout(authTimer);
      clients.delete(entry);
    });

    ws.on('error', () => {
      if (authTimer) clearTimeout(authTimer);
      clients.delete(entry);
    });
  });

  // Heartbeat ping/pong cada 20 segundos, validación de expiración JWT y cierre de conexiones muertas
  const heartbeatInterval = setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const client of clients) {
      if (client.claims && client.claims.exp <= nowSec) {
        clients.delete(client);
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify({ type: 'AUTH_EXPIRED', message: 'Token JWT expirado.' }));
          }
          client.ws.close(4003, 'JWT expirado');
        } catch {
          client.ws.terminate();
        }
        continue;
      }
      if (!client.isAlive) {
        clients.delete(client);
        client.ws.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ws.ping();
      } catch {
        clients.delete(client);
        client.ws.terminate();
      }
    }
  }, 20000);
  if (typeof heartbeatInterval.unref === 'function') heartbeatInterval.unref();

  const broadcast = async (ev: DracChangeEvent) => {
    if (clients.size === 0) return;

    let resolvedScope: { employeeId?: string | null; dni?: string | null; pin?: string | null } | null = null;
    const isPunchOrAttendanceEvent =
      ev.table === 'marcaciones_raw' ||
      ev.tipo === 'MARCACION_NUEVA' ||
      ev.tipo === 'MARCACION_RECALCULADA' ||
      ev.table === 'asistencias';

    if (isPunchOrAttendanceEvent) {
      resolvedScope = await resolveScopeFromDbOrFallback(ev.device_sn, ev.employee_code, deps);
    }

    const messagePayload = JSON.stringify({
      type: ev.tipo || 'DB_CHANGE',
      table: ev.table,
      operation: ev.operation,
      id: ev.id,
      seq_id: ev.seq_id,
      device_sn: ev.device_sn,
      employee_code: ev.employee_code,
      employee_id: resolvedScope?.employeeId || undefined,
      estado_validez: ev.estado_validez,
      motivo_descarte: ev.motivo_descarte,
      ventana_asignada: ev.ventana_asignada,
      vinculo_estado: ev.vinculo_estado,
      timestamp: ev.timestamp || new Date().toISOString(),
    });

    const nowSec = Math.floor(Date.now() / 1000);
    for (const client of clients) {
      if (!client.claims || client.ws.readyState !== WebSocket.OPEN) continue;

      if (client.claims.exp <= nowSec) {
        clients.delete(client);
        try {
          client.ws.send(JSON.stringify({ type: 'AUTH_EXPIRED', message: 'Token JWT expirado.' }));
          client.ws.close(4003, 'JWT expirado');
        } catch {
          client.ws.terminate();
        }
        continue;
      }

      // Filtrado estricto por rol/ámbito:
      // Un trabajador estándar SOLO recibe sus propias marcaciones y asistencias.
      if (isWorkerOnlyRole(client.claims.roles, client.claims.primary_role)) {
        if (isPunchOrAttendanceEvent) {
          const matchesWorker =
            (resolvedScope?.employeeId && client.userCodes.has(String(resolvedScope.employeeId))) ||
            (resolvedScope?.dni && client.userCodes.has(String(resolvedScope.dni))) ||
            (ev.employee_code && client.userCodes.has(String(ev.employee_code)));
          if (!matchesWorker) continue;
        } else if (ev.table === 'dispositivos_zkteco' || ev.table === 'colectores_biometricos') {
          continue;
        }
      }

      try {
        client.ws.send(messagePayload);
      } catch {}
    }
  };

  // Suscripción a PostgreSQL LISTEN/NOTIFY (producción/PG) y al bus en memoria (modo dev sin BD)
  const stopPgListener = startResilientPgListener((ev) => {
    broadcast(ev).catch(() => {});
  });

  const busHandler = (ev: DracChangeEvent) => {
    if (!isPostgresConfigured()) {
      broadcast(ev).catch(() => {});
    }
  };
  dracRealtimeBus.on('drac_change', busHandler);

  return {
    broadcast,
    close: async () => {
      clearInterval(heartbeatInterval);
      dracRealtimeBus.off('drac_change', busHandler);
      await stopPgListener();
      for (const c of clients) {
        try {
          c.ws.close(1001, 'Servidor cerrándose');
        } catch {}
      }
      clients.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
