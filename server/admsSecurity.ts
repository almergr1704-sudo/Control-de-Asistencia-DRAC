import express from 'express';
import { isPostgresConfigured, pgQuery } from './pgAdapter';

export interface AdmsRejectedEventRecord {
  id: string;
  device_sn: string | null;
  ip_origen: string | null;
  endpoint: string;
  motivo: string;
  detalle: string | null;
  payload_muestra: string | null;
  payload_bytes: number;
  created_at: string;
}

export interface AdmsDeviceDescriptor {
  id: string;
  serial_number?: string;
  name?: string;
  ip_address?: string;
  status?: string;
  habilitado?: boolean;
  adms_habilitado?: boolean;
  ips_permitidas?: string[];
  modo_captura?: 'TCP_POLLING' | 'ADMS_PUSH' | 'HIBRIDO' | 'BIOTIME';
  colector_asignado_id?: string | null;
  colector_lease_expira_en?: string | null;
  colector_lease_renovado_en?: string | null;
}

export function normalizeClientIp(rawIp?: string | string[] | null): string {
  const first = Array.isArray(rawIp) ? rawIp[0] : rawIp;
  const s = String(first || '').split(',')[0].trim();
  if (s.startsWith('::ffff:')) return s.slice(7);
  return s || 'unknown';
}

export function isIpAllowed(clientIp: string, allowedList?: string[] | null): boolean {
  if (!Array.isArray(allowedList) || allowedList.length === 0) {
    return true;
  }
  const cleanClient = normalizeClientIp(clientIp);
  return allowedList.some((entry) => {
    const cleanEntry = normalizeClientIp(entry);
    if (!cleanEntry) return false;
    if (cleanEntry.endsWith('*')) {
      return cleanClient.startsWith(cleanEntry.slice(0, -1));
    }
    return cleanClient === cleanEntry;
  });
}

// Rate limiter en memoria por SN + IP (sliding window de 60s)
const rateBuckets = new Map<string, number[]>();

export function checkAdmsRateLimit(
  key: string,
  maxRequests = Number(process.env.ADMS_RATE_LIMIT_MAX || 120),
  windowMs = 60_000
): { allowed: boolean; current: number; limit: number } {
  const now = Date.now();
  const prev = rateBuckets.get(key) || [];
  const active = prev.filter((t) => now - t < windowMs);
  if (active.length >= maxRequests) {
    rateBuckets.set(key, active);
    return { allowed: false, current: active.length, limit: maxRequests };
  }
  active.push(now);
  rateBuckets.set(key, active);
  return { allowed: true, current: active.length, limit: maxRequests };
}

export function resetAdmsRateLimiterForTests(): void {
  rateBuckets.clear();
}

export async function recordAdmsRejectedEvent(
  event: Omit<AdmsRejectedEventRecord, 'id' | 'created_at'>,
  devStore?: { read: () => AdmsRejectedEventRecord[]; write: (list: AdmsRejectedEventRecord[]) => void }
): Promise<AdmsRejectedEventRecord> {
  const rec: AdmsRejectedEventRecord = {
    id: `adms-rej-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ...event,
    payload_muestra: event.payload_muestra ? String(event.payload_muestra).slice(0, 500) : null,
    created_at: new Date().toISOString(),
  };

  if (isPostgresConfigured()) {
    try {
      await pgQuery(
        `INSERT INTO adms_eventos_rechazados (
           id, device_sn, ip_origen, endpoint, motivo, detalle, payload_muestra, payload_bytes, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          rec.id,
          rec.device_sn,
          rec.ip_origen,
          rec.endpoint,
          rec.motivo,
          rec.detalle,
          rec.payload_muestra,
          rec.payload_bytes,
          rec.created_at,
        ]
      );
    } catch {}
  }

  if (devStore) {
    const current = devStore.read();
    devStore.write([rec, ...current].slice(0, 500));
  }

  return rec;
}

export async function validateAdmsRequestAccess(params: {
  sn: string | null | undefined;
  clientIp: string;
  endpoint: string;
  payloadPreview?: string;
  payloadBytes?: number;
  getDevices: () => Promise<AdmsDeviceDescriptor[]> | AdmsDeviceDescriptor[];
  devRejectedStore?: { read: () => AdmsRejectedEventRecord[]; write: (list: AdmsRejectedEventRecord[]) => void };
}): Promise<
  | { allowed: true; device: AdmsDeviceDescriptor; sn: string; clientIp: string }
  | { allowed: false; status: number; motivo: string; message: string }
> {
  const cleanSn = String(params.sn || '').trim().toUpperCase();
  const cleanIp = normalizeClientIp(params.clientIp);
  const payloadBytes = params.payloadBytes ?? 0;

  if (!cleanSn || cleanSn.length < 4 || !/^[A-Z0-9_-]{4,64}$/.test(cleanSn)) {
    await recordAdmsRejectedEvent(
      {
        device_sn: cleanSn || null,
        ip_origen: cleanIp,
        endpoint: params.endpoint,
        motivo: 'SN_AUSENTE_O_INVALIDO',
        detalle: 'Solicitud ADMS sin parámetro SN válido.',
        payload_muestra: params.payloadPreview || null,
        payload_bytes: payloadBytes,
      },
      params.devRejectedStore
    );
    return { allowed: false, status: 400, motivo: 'SN_AUSENTE_O_INVALIDO', message: 'Número de serie (SN) requerido o inválido.' };
  }

  // Rate limit por SN + IP
  const rl = checkAdmsRateLimit(`${cleanSn}::${cleanIp}`);
  if (!rl.allowed) {
    await recordAdmsRejectedEvent(
      {
        device_sn: cleanSn,
        ip_origen: cleanIp,
        endpoint: params.endpoint,
        motivo: 'RATE_LIMIT_EXCEDIDO',
        detalle: `Excedido límite de ${rl.limit} solicitudes/minuto para SN ${cleanSn} desde IP ${cleanIp}.`,
        payload_muestra: params.payloadPreview || null,
        payload_bytes: payloadBytes,
      },
      params.devRejectedStore
    );
    return { allowed: false, status: 429, motivo: 'RATE_LIMIT_EXCEDIDO', message: 'Demasiadas solicitudes ADMS para este reloj/IP.' };
  }

  let device: AdmsDeviceDescriptor | undefined;
  if (isPostgresConfigured()) {
    const dbDev = await pgQuery<AdmsDeviceDescriptor>(
      `SELECT id, serial_number, name, ip_address, status, habilitado, adms_habilitado, ips_permitidas, modo_captura
       FROM dispositivos_zkteco
       WHERE UPPER(serial_number) = $1
       LIMIT 1`,
      [cleanSn]
    );
    device = dbDev.rows[0];
  } else {
    const allDevices = await params.getDevices();
    device = allDevices.find((d) => String(d.serial_number || '').trim().toUpperCase() === cleanSn);
  }

  if (!device) {
    await recordAdmsRejectedEvent(
      {
        device_sn: cleanSn,
        ip_origen: cleanIp,
        endpoint: params.endpoint,
        motivo: 'SN_NO_REGISTRADO',
        detalle: `El reloj con SN "${cleanSn}" no está registrado en dispositivos_zkteco.`,
        payload_muestra: params.payloadPreview || null,
        payload_bytes: payloadBytes,
      },
      params.devRejectedStore
    );
    return { allowed: false, status: 403, motivo: 'SN_NO_REGISTRADO', message: `SN "${cleanSn}" no autorizado.` };
  }

  if (device.habilitado === false || String(device.status || '').toUpperCase() === 'INACTIVE') {
    await recordAdmsRejectedEvent(
      {
        device_sn: cleanSn,
        ip_origen: cleanIp,
        endpoint: params.endpoint,
        motivo: 'DISPOSITIVO_DESHABILITADO',
        detalle: `El dispositivo "${device.name || cleanSn}" está deshabilitado administrativamente.`,
        payload_muestra: params.payloadPreview || null,
        payload_bytes: payloadBytes,
      },
      params.devRejectedStore
    );
    return { allowed: false, status: 403, motivo: 'DISPOSITIVO_DESHABILITADO', message: 'Dispositivo deshabilitado.' };
  }

  if (device.adms_habilitado === false) {
    await recordAdmsRejectedEvent(
      {
        device_sn: cleanSn,
        ip_origen: cleanIp,
        endpoint: params.endpoint,
        motivo: 'ADMS_DESHABILITADO',
        detalle: `El canal ADMS Push está deshabilitado para "${device.name || cleanSn}".`,
        payload_muestra: params.payloadPreview || null,
        payload_bytes: payloadBytes,
      },
      params.devRejectedStore
    );
    return { allowed: false, status: 403, motivo: 'ADMS_DESHABILITADO', message: 'Canal ADMS no habilitado para este dispositivo.' };
  }

  if (!isIpAllowed(cleanIp, device.ips_permitidas)) {
    await recordAdmsRejectedEvent(
      {
        device_sn: cleanSn,
        ip_origen: cleanIp,
        endpoint: params.endpoint,
        motivo: 'IP_NO_AUTORIZADA',
        detalle: `La IP origen ${cleanIp} no coincide con ips_permitidas (${(device.ips_permitidas || []).join(', ')}).`,
        payload_muestra: params.payloadPreview || null,
        payload_bytes: payloadBytes,
      },
      params.devRejectedStore
    );
    return { allowed: false, status: 403, motivo: 'IP_NO_AUTORIZADA', message: `IP ${cleanIp} no autorizada para ${cleanSn}.` };
  }

  return { allowed: true, device, sn: cleanSn, clientIp: cleanIp };
}

export function validateAdmsPayloadBody(
  rawBody: unknown,
  query: Record<string, any>
): { ok: true; isHeartbeatOrOptions: boolean; rawText: string } | { ok: false; motivo: string; detalle: string } {
  const rawText = typeof rawBody === 'string' ? rawBody : rawBody ? JSON.stringify(rawBody) : '';
  const trimmed = rawText.trim();
  const table = String(query?.table || '').toUpperCase();

  if (!trimmed || trimmed.includes('HEARTBEAT') || table === 'OPTIONS') {
    return { ok: true, isHeartbeatOrOptions: true, rawText: trimmed };
  }

  const maxLines = Number(process.env.ADMS_MAX_LINES || 2000);
  const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > maxLines) {
    return {
      ok: false,
      motivo: 'EXCESO_DE_LINEAS',
      detalle: `El payload ADMS contiene ${lines.length} líneas (límite ${maxLines}).`,
    };
  }

  // Verificar que para tabla ATTLOG (o envío de marcaciones) al menos una línea tenga estructura válida
  const isAttlog = !table || table === 'ATTLOG';
  if (isAttlog) {
    const hasAtLeastOneValidLine = lines.some((line) => {
      if (line.startsWith('{')) {
        try {
          const obj = JSON.parse(line);
          return Boolean((obj.pin || obj.employee_code || obj.employee_dni) && (obj.timestamp || obj.time));
        } catch {
          return false;
        }
      }
      if (line.includes('\t')) {
        const parts = line.split('\t');
        if (parts.some((p) => /^(PIN|USERID|EMPLOYEECODE)=/i.test(p.trim())) &&
            parts.some((p) => /^(CHECKTIME|TIME|TIMESTAMP)=/i.test(p.trim()))) {
          return true;
        }
        return Boolean(parts[0]?.trim() && /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(parts[1] || ''));
      }
      return false;
    });

    if (!hasAtLeastOneValidLine) {
      return {
        ok: false,
        motivo: 'CUERPO_MALFORMADO',
        detalle: 'Ninguna línea del payload ATTLOG cumple formato estándar ZKTeco ADMS.',
      };
    }
  }

  return { ok: true, isHeartbeatOrOptions: false, rawText: trimmed };
}

/**
 * Crea la sub-aplicación Express aislada exclusivamente para rutas /iclock/*
 * pensada para escuchar en un puerto HTTP dedicado (ej. ADMS_PORT=8081) separado de la API principal.
 */
export function createIsolatedAdmsApp(handlers: {
  handleGetCdata: express.RequestHandler;
  handleGetCdataPhp: express.RequestHandler;
  handleGetRequest: express.RequestHandler;
  handlePostCdata: express.RequestHandler;
  handlePostCdataPhp: express.RequestHandler;
  onOversizedBody?: (req: express.Request, maxSize: string) => void;
}): express.Express {
  const admsApp = express();
  admsApp.disable('x-powered-by');
  const limit = process.env.ADMS_MAX_BODY_SIZE || '512kb';

  admsApp.use(express.text({ type: '*/*', limit }));

  admsApp.get('/iclock/cdata', handlers.handleGetCdata);
  admsApp.get('/iclock/cdata.php', handlers.handleGetCdataPhp);
  admsApp.get('/iclock/getrequest', handlers.handleGetRequest);
  admsApp.post('/iclock/cdata', handlers.handlePostCdata);
  admsApp.post('/iclock/cdata.php', handlers.handlePostCdataPhp);

  // Cualquier otra ruta fuera de /iclock/* se rechaza explícitamente
  admsApp.use((_req, res) => {
    res.status(404).type('text/plain').send('NOT_FOUND');
  });

  // Error handler para PayloadTooLargeError (413)
  admsApp.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      handlers.onOversizedBody?.(req, limit);
      return res.status(413).type('text/plain').send('ERROR: PAYLOAD_TOO_LARGE');
    }
    return res.status(400).type('text/plain').send('ERROR: BAD_REQUEST');
  });

  return admsApp;
}
