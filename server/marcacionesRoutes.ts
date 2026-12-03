import crypto from 'crypto';
import type express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import {
  authenticateBearerMiddleware,
  extractBearerToken,
  requireRolesMiddleware,
  sha256Hex,
  verifyAuthJwt,
  type AuthTokenClaims,
} from './authRoutes';
import {
  DEFAULT_REGLAS_ASISTENCIA,
  getActiveReglasAsistencia,
  recalculateAttendanceForPunches,
  type ReglasAsistenciaConfig,
  type ShiftScheduleRule,
} from './attendanceCalculator';
import {
  migrateDeviceBindings,
  resolveBindingAtTimestamp,
  type TemporalBinding,
} from './bindingService';
import type { AdmsRejectedEventRecord } from './admsSecurity';
import {
  DEV_NO_DB_WARNING,
  dracRealtimeBus,
  isDevNoDbMode,
  isPostgresConfigured,
  pgQuery,
  pgWithTransaction,
} from './pgAdapter';
import {
  GLOBAL_ADMIN_ROLES,
  HR_AND_ATTENDANCE_ROLES,
  hasAnyCanonicalRole,
  isWorkerOnlyRole,
} from './roles';
import { normalizeInstitutionalName, normalizePersonName } from '../src/utils/nameUtils';
import type { BiometricDeviceUser } from '../src/types';

export interface MarcacionesRoutesDeps {
  readPunches: () => any[];
  writePunches: (list: any[]) => void;
  readEmployees: () => any[];
  readDevices: () => any[];
  writeDevices: (list: any[]) => void;
  readDeviceUsers: () => BiometricDeviceUser[];
  writeDeviceUsers?: (list: BiometricDeviceUser[]) => void;
  readAttendance: () => any[];
  writeAttendance: (list: any[]) => void;
  readReglas?: () => ReglasAsistenciaConfig | null;
  writeReglas?: (cfg: ReglasAsistenciaConfig) => void;
  readRejectedAdms?: () => AdmsRejectedEventRecord[];
  getScheduleForEmployee?: (employeeId: string, fechaYmd: string) => ShiftScheduleRule | null;
  isDateClosed?: (fechaYmd: string) => boolean;
  getJustification?: (emp: { id: string; dni: string }, fechaYmd: string) => any;
  appendAudit?: (entry: Record<string, any>) => void;
}

interface CollectorRecordDev {
  id: string;
  nombre: string;
  sede_dependencia_id: string | null;
  token_hash: string;
  token_prefix: string;
  activo: boolean;
  revoked_at: string | null;
  last_seen_at: string | null;
  last_ip: string | null;
  app_version: string | null;
  created_by: string | null;
  created_at: string;
}

const devCollectorsStore: CollectorRecordDev[] = [];

const BatchPunchSchema = z.object({
  id: z.string().max(140).optional(),
  device_id: z.string().max(80).optional(),
  device_sn: z.string().trim().min(1).max(80),
  device_name: z.string().max(150).optional(),
  employee_code: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
  timestamp: z.string().trim().min(10).max(60),
  verify_type: z.string().max(40).optional(),
  verify_mode: z.string().max(40).optional(),
  punch_state: z.number().int().optional(),
  punch_type: z.string().max(30).optional(),
  source: z.enum(['TCP', 'ADMS', 'BIOTIME']).default('TCP'),
  raw_payload: z.record(z.string(), z.any()).optional(),
});

const BatchRequestSchema = z.object({
  collector_id: z.string().max(80).optional(),
  app_version: z.string().max(40).optional(),
  marcaciones: z.array(BatchPunchSchema).min(1).max(1000),
});

const CreateCollectorSchema = z.object({
  nombre: z.string().trim().min(3).max(150),
  sede_dependencia_id: z.string().max(80).optional().nullable(),
});

const UpdateReglasSchema = z.object({
  nombre: z.string().trim().min(3).max(150).optional(),
  rebote_minutos: z.number().int().min(0).max(60),
  salida_criterio: z.enum(['PRIMERA', 'ULTIMA']),
  tolerancia_entrada_min: z.number().int().min(0).max(120),
  tolerancia_salida_min: z.number().int().min(0).max(120),
  redondeo_minutos: z.number().int().min(0).max(60),
  redondeo_modo: z.enum(['NINGUNO', 'HACIA_ARRIBA', 'HACIA_ABAJO', 'MAS_CERCANO']),
  ventanas_default_json: z
    .object({
      entry_before_min: z.number().int().min(5).max(360).optional(),
      entry_after_min: z.number().int().min(5).max(360).optional(),
      exit_before_min: z.number().int().min(5).max(360).optional(),
      exit_after_min: z.number().int().min(5).max(600).optional(),
    })
    .optional(),
});

export function normalizeTimestamp(raw: string): string | null {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('0000') || s.startsWith('1970')) return null;
  const parsed = new Date(
    /(Z|[+-]\d{2}:?\d{2})$/i.test(s) /* A2: solo se respeta la zona si viene explícita; sin zona = hora de Lima */
      ? s
      : s.replace(' ', 'T') + '-05:00'
  );
  if (Number.isNaN(parsed.getTime())) {
    const direct = new Date(s);
    if (Number.isNaN(direct.getTime())) return null;
    return direct.toISOString();
  }
  return parsed.toISOString();
}

export function ensureMonotonicSeqIds(punches: any[]): number {
  let maxSeq = 0;
  for (const p of punches) {
    const n = Number(p.seq_id);
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
  }
  const chronological = [...punches]
    .filter((p) => !Number.isFinite(Number(p.seq_id)) || Number(p.seq_id) <= 0)
    .sort((a, b) =>
      String(a.received_at || a.created_at || a.timestamp || '').localeCompare(
        String(b.received_at || b.created_at || b.timestamp || '')
      )
    );
  for (const p of chronological) {
    maxSeq += 1;
    p.seq_id = maxSeq;
  }
  return maxSeq;
}

export async function authenticateCollectorOrJwt(
  req: express.Request
): Promise<
  | { authorized: true; collectorId: string; mode: 'COLLECTOR_TOKEN' | 'JWT' }
  | { authorized: false; status: number; message: string }
> {
  const collectorToken = String(req.headers['x-collector-token'] || '').trim();

  if (collectorToken) {
    const tokenHash = sha256Hex(collectorToken);
    if (isPostgresConfigured()) {
      const colRes = await pgQuery<{ id: string; activo: boolean; revoked_at: string | null }>(
        `SELECT id, activo, revoked_at FROM colectores_biometricos WHERE token_hash = $1 LIMIT 1`,
        [tokenHash]
      );
      if (colRes.rows.length === 0) {
        return { authorized: false, status: 401, message: 'Token de colector inválido.' };
      }
      const c = colRes.rows[0];
      if (!c.activo || c.revoked_at) {
        return { authorized: false, status: 403, message: 'Token de colector revocado o inactivo.' };
      }
      return { authorized: true, collectorId: c.id, mode: 'COLLECTOR_TOKEN' };
    }

    const devCol = devCollectorsStore.find((c) => c.token_hash === tokenHash);
    if (!devCol) {
      return { authorized: false, status: 401, message: 'Token de colector inválido (modo desarrollo).' };
    }
    if (!devCol.activo || devCol.revoked_at) {
      return { authorized: false, status: 403, message: 'Token de colector revocado.' };
    }
    return { authorized: true, collectorId: devCol.id, mode: 'COLLECTOR_TOKEN' };
  }

  const jwt = extractBearerToken(req);
  if (jwt) {
    const claims = verifyAuthJwt(jwt);
    if (!claims) {
      return { authorized: false, status: 401, message: 'JWT inválido o expirado.' };
    }
    if (!hasAnyCanonicalRole([...claims.roles, claims.primary_role], HR_AND_ATTENDANCE_ROLES)) {
      return { authorized: false, status: 403, message: 'Rol sin autorización para ingesta biométrica.' };
    }
    return { authorized: true, collectorId: `user:${claims.username}`, mode: 'JWT' };
  }

  return {
    authorized: false,
    status: 401,
    message: 'Autenticación requerida: envíe X-Collector-Token o Authorization Bearer.',
  };
}

export function registerMarcacionesRoutes(app: express.Express, deps: MarcacionesRoutesDeps): void {
  const batchRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Límite de envío por lote excedido. Reintente en unos segundos.' },
  });

  // =========================================================================
  // 1. POST /api/marcaciones/batch — Ingesta idempotente desde Colector Electron
  // =========================================================================
  app.post('/api/marcaciones/batch', batchRateLimiter, async (req, res) => {
    try {
      const auth = await authenticateCollectorOrJwt(req);
      if ('status' in auth) {
        return res.status(auth.status).json({ success: false, message: auth.message });
      }

      const parsed = BatchRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: 'Payload de marcaciones inválido.',
          issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        });
      }

      const { marcaciones, app_version } = parsed.data;
      const collectorId = auth.collectorId;
      const receivedAtIso = new Date().toISOString();

      let nuevas = 0;
      let duplicadas = 0;
      const idsAceptados: string[] = [];
      const newlyInsertedForAtt: Array<{ employee_id: string | null; timestamp: string }> = [];

      if (isPostgresConfigured()) {
        await pgWithTransaction(async (client) => {
          if (auth.mode === 'COLLECTOR_TOKEN') {
            await client.query(
              `UPDATE colectores_biometricos
               SET last_seen_at = CURRENT_TIMESTAMP,
                   last_ip = $1,
                   app_version = COALESCE($2, app_version),
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $3`,
              [String(req.ip || '').slice(0, 64), app_version || null, collectorId]
            );
          }

          const seenDevices = new Set<string>();

          for (const item of marcaciones) {
            const cleanSn = item.device_sn.trim().toUpperCase();
            const cleanCode = item.employee_code.trim();
            const normTs = normalizeTimestamp(item.timestamp);
            if (!cleanCode || !normTs) continue;

            seenDevices.add(cleanSn);

            // Resolver trabajador vigente EN LA FECHA EXACTA DE LA MARCACIÓN (vigente_desde <= ts < vigente_hasta)
            const vincRes = await client.query<{
              trabajador_id: string | null;
              codigo_drac: string | null;
              dni: string | null;
              nombre_completo: string | null;
              vinculo_estado: 'VINCULADO' | 'SIN_VINCULAR';
            }>(
              `SELECT COALESCE(v.trabajador_id, t.id) AS trabajador_id,
                      COALESCE(v.codigo_drac, t.codigo_drac) AS codigo_drac,
                      COALESCE(v.dni, t.dni) AS dni,
                      TRIM(COALESCE(t.nombres, '') || ' ' || COALESCE(t.apellido_paterno, '') || ' ' || COALESCE(t.apellido_materno, '')) AS nombre_completo,
                      CASE WHEN v.trabajador_id IS NOT NULL OR t.id IS NOT NULL THEN 'VINCULADO' ELSE 'SIN_VINCULAR' END AS vinculo_estado
               FROM (SELECT 1) s
               LEFT JOIN vinculaciones_usuario_reloj v
                 ON UPPER(v.device_sn) = $1
                AND v.pin = $2
                AND v.trabajador_id IS NOT NULL
                AND v.vigente_desde <= $3::timestamptz
                AND (v.vigente_hasta IS NULL OR $3::timestamptz < v.vigente_hasta)
               LEFT JOIN trabajadores t
                 ON t.id = v.trabajador_id
                 OR (
                   NOT EXISTS (
                     SELECT 1 FROM vinculaciones_usuario_reloj v2
                     WHERE UPPER(v2.device_sn) = $1 AND v2.pin = $2
                   )
                   AND (t.zkteco_pin = $2 OR t.dni = $2)
                 )
               LIMIT 1`,
              [cleanSn, cleanCode, normTs]
            );
            const empMatch = vincRes.rows[0];
            const employeeId = empMatch?.trabajador_id || null;
            const isIdentified = Boolean(employeeId);
            const vinculoEstado = isIdentified ? 'VINCULADO' : 'SIN_VINCULAR';
            const employeeName = isIdentified && empMatch?.nombre_completo
              ? normalizePersonName(empMatch.nombre_completo)
              : 'Pendiente de Identificación';

            const punchId =
              item.id ||
              `zk_${cleanSn}_${cleanCode}_${normTs.replace(/[^0-9]/g, '').slice(0, 14)}`;
            const verifyType = (item.verify_type || item.verify_mode || 'FINGERPRINT').slice(0, 40);
            const punchType =
              item.punch_type ||
              (item.punch_state === 1 ? 'CHECK_OUT' : item.punch_state === 0 ? 'CHECK_IN' : 'AUTO');

            const insertRes = await client.query<{ id: string; seq_id: number }>(
              `INSERT INTO marcaciones_raw (
                 id, device_id, device_sn, device_name, employee_id, employee_codigo_drac,
                 employee_dni, employee_code, employee_name, timestamp, punch_type,
                 punch_state, verify_mode, verify_type, processed, validation_status,
                 estado_validez, motivo_descarte, vinculo_estado,
                 source, received_at, collector_id, raw_payload
               )
               VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10::timestamptz, $11,
                 $12, $13, $14, $15, $16,
                 $17, $18, $19,
                 $20, CURRENT_TIMESTAMP, $21, $22::jsonb
               )
               ON CONFLICT (device_sn, employee_code, timestamp) DO NOTHING
               RETURNING id, seq_id`,
              [
                punchId,
                item.device_id || null,
                cleanSn,
                item.device_name || 'ZKTeco',
                employeeId,
                empMatch?.codigo_drac || null,
                empMatch?.dni || cleanCode,
                cleanCode,
                employeeName,
                normTs,
                punchType,
                item.punch_state ?? 0,
                verifyType,
                verifyType,
                isIdentified,
                isIdentified ? 'VALIDA' : 'PENDIENTE_IDENTIFICACION',
                'PENDIENTE',
                isIdentified ? null : 'SIN_VINCULAR',
                vinculoEstado,
                item.source,
                collectorId,
                item.raw_payload ? JSON.stringify(item.raw_payload) : null,
              ]
            );

            if (insertRes.rows.length > 0) {
              nuevas += 1;
              idsAceptados.push(insertRes.rows[0].id);
              if (employeeId) {
                newlyInsertedForAtt.push({ employee_id: employeeId, timestamp: normTs });
              }
            } else {
              duplicadas += 1;
              idsAceptados.push(punchId);
            }
          }

          for (const sn of seenDevices) {
            await client.query(
              `UPDATE dispositivos_zkteco
               SET status = 'ONLINE',
                   last_modified_at = CURRENT_TIMESTAMP,
                   updated_at = CURRENT_TIMESTAMP
               WHERE UPPER(serial_number) = $1`,
              [sn]
            );
          }
        });

        if (newlyInsertedForAtt.length > 0) {
          await recalculateAttendanceForPunches(newlyInsertedForAtt, {
            getEmployees: deps.readEmployees,
            getAttendance: deps.readAttendance,
            saveAttendance: deps.writeAttendance,
            getAllPunches: deps.readPunches,
            getReglas: deps.readReglas,
            appendAudit: deps.appendAudit,
        isDateClosed: deps.isDateClosed,
        getJustification: deps.getJustification,
          });
        }

        return res.json({
          success: true,
          recibidas: marcaciones.length,
          nuevas,
          duplicadas,
          ids_aceptados: idsAceptados,
        });
      }

      // Modo desarrollo sin PostgreSQL
      if (!isDevNoDbMode()) {
        return res.status(503).json({ success: false, message: 'PostgreSQL requerido.' });
      }

      const storedPunches = deps.readPunches();
      let nextSeqId = ensureMonotonicSeqIds(storedPunches);
      const employees = deps.readEmployees();
      const deviceUsers = deps.readDeviceUsers() as TemporalBinding[];
      const devices = deps.readDevices();

      const existingKeys = new Set(
        storedPunches.map(
          (p) =>
            `${String(p.device_sn || '').toUpperCase()}_${p.employee_code || p.employee_dni}_${normalizeTimestamp(p.timestamp) || p.timestamp}`
        )
      );

      for (const item of marcaciones) {
        const cleanSn = item.device_sn.trim().toUpperCase();
        const cleanCode = item.employee_code.trim();
        const normTs = normalizeTimestamp(item.timestamp);
        if (!cleanCode || !normTs) continue;

        const key = `${cleanSn}_${cleanCode}_${normTs}`;
        const punchId =
          item.id ||
          `zk_${cleanSn}_${cleanCode}_${normTs.replace(/[^0-9]/g, '').slice(0, 14)}`;

        if (existingKeys.has(key)) {
          duplicadas += 1;
          idsAceptados.push(punchId);
          continue;
        }
        existingKeys.add(key);

        const resolved = resolveBindingAtTimestamp(deviceUsers, employees, cleanSn, cleanCode, normTs);
        const emp = resolved.employee;
        const isIdentified = Boolean(emp);
        const verifyType = item.verify_type || item.verify_mode || 'FINGERPRINT';
        const limaStr = new Date(normTs).toLocaleString('sv-SE', { timeZone: 'America/Lima' }).replace(',', '');
        const [fechaPart, horaPart] = limaStr.split(' ');
        nextSeqId += 1;

        const newRec = {
          id: punchId,
          seq_id: nextSeqId,
          device_id: item.device_id || 'dev-01',
          device_sn: cleanSn,
          device_name: item.device_name || 'ZKTeco G3',
          employee_id: emp ? emp.id : null,
          employee_codigo_drac: emp ? emp.codigo_trabajador || null : null,
          employee_dni: emp ? emp.dni : cleanCode,
          employee_code: cleanCode,
          employee_name: emp ? normalizePersonName(`${emp.first_name} ${emp.last_name}`) : 'Pendiente de Identificación',
          dependencia_name: emp ? normalizeInstitutionalName(emp.dependencia_name || '') : null,
          area_name: emp ? normalizeInstitutionalName(emp.area_name || '') : null,
          timestamp: normTs,
          fecha: fechaPart,
          hora: horaPart,
          verify_mode: verifyType,
          verify_type: verifyType,
          punch_type: item.punch_type || (item.punch_state === 1 ? 'CHECK_OUT' : item.punch_state === 0 ? 'CHECK_IN' : 'AUTO'),
          punch_state: item.punch_state ?? 0,
          source: item.source,
          received_at: receivedAtIso,
          collector_id: collectorId,
          processed: isIdentified,
          validation_status: isIdentified ? 'VALIDA' : 'PENDIENTE_IDENTIFICACION',
          estado_validez: 'PENDIENTE',
          motivo_descarte: isIdentified ? null : 'SIN_VINCULAR',
          ventana_asignada: null,
          recalculada_en: null,
          vinculo_estado: isIdentified ? 'VINCULADO' : 'SIN_VINCULAR',
          raw_payload: item.raw_payload,
        };

        storedPunches.unshift(newRec);
        nuevas += 1;
        idsAceptados.push(punchId);
        if (emp) {
          newlyInsertedForAtt.push({ employee_id: emp.id, timestamp: normTs });
        }

        dracRealtimeBus.emit('drac_change', {
          tipo: 'MARCACION_NUEVA',
          table: 'marcaciones_raw',
          operation: 'INSERT',
          id: punchId,
          seq_id: nextSeqId,
          device_sn: cleanSn,
          employee_code: cleanCode,
          estado_validez: newRec.estado_validez,
          vinculo_estado: newRec.vinculo_estado,
          timestamp: normTs,
        });
      }

      if (nuevas > 0) {
        deps.writePunches(storedPunches);
        if (newlyInsertedForAtt.length > 0) {
          await recalculateAttendanceForPunches(newlyInsertedForAtt, {
            getEmployees: deps.readEmployees,
            getAttendance: deps.readAttendance,
            saveAttendance: deps.writeAttendance,
            getAllPunches: deps.readPunches,
            savePunches: deps.writePunches,
            getReglas: deps.readReglas,
            getScheduleForEmployee: deps.getScheduleForEmployee,
            appendAudit: deps.appendAudit,
        isDateClosed: deps.isDateClosed,
        getJustification: deps.getJustification,
          });
        }
      }

      if (auth.mode === 'COLLECTOR_TOKEN') {
        const col = devCollectorsStore.find((c) => c.id === collectorId);
        if (col) {
          col.last_seen_at = receivedAtIso;
          col.last_ip = String(req.ip || '');
          if (app_version) col.app_version = app_version;
        }
      }

      const devChanged = devices.some((d) =>
        marcaciones.some((m) => String(d.serial_number || '').toUpperCase() === m.device_sn.toUpperCase())
      );
      if (devChanged) {
        const updatedDevs = devices.map((d) =>
          marcaciones.some((m) => String(d.serial_number || '').toUpperCase() === m.device_sn.toUpperCase())
            ? { ...d, status: 'ONLINE', last_sync: receivedAtIso }
            : d
        );
        deps.writeDevices(updatedDevs);
      }

      return res.json({
        success: true,
        recibidas: marcaciones.length,
        nuevas,
        duplicadas,
        ids_aceptados: idsAceptados,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error procesando lote biométrico.' });
    }
  });

  // =========================================================================
  // 1b. POST /api/collectors/heartbeat — Telemetría periódica de colector Electron
  // =========================================================================
  const HeartbeatSchema = z.object({
    collector_id: z.string().max(80).optional(),
    app_version: z.string().max(40).optional(),
    outbox_pending: z.number().int().min(0).optional(),
    outbox_quarantined: z.number().int().min(0).optional(),
    devices_status: z
      .array(
        z.object({
          serial_number: z.string().min(1).max(80),
          status: z.enum(['ONLINE', 'OFFLINE']),
          drift_seconds: z.number().nullable().optional(),
        })
      )
      .max(100)
      .optional(),
  });

  app.post('/api/collectors/heartbeat', batchRateLimiter, async (req, res) => {
    try {
      const auth = await authenticateCollectorOrJwt(req);
      if ('status' in auth) {
        return res.status(auth.status).json({ success: false, message: auth.message });
      }

      const parsed = HeartbeatSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ success: false, message: 'Payload de heartbeat inválido.' });
      }

      const { app_version, devices_status } = parsed.data;
      const nowIso = new Date().toISOString();

      if (isPostgresConfigured()) {
        if (auth.mode === 'COLLECTOR_TOKEN') {
          await pgQuery(
            `UPDATE colectores_biometricos
             SET last_seen_at = CURRENT_TIMESTAMP,
                 last_ip = $1,
                 app_version = COALESCE($2, app_version),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [String(req.ip || '').slice(0, 64), app_version || null, auth.collectorId]
          );
        }
        if (Array.isArray(devices_status)) {
          for (const ds of devices_status) {
            await pgQuery(
              `UPDATE dispositivos_zkteco
               SET status = $1,
                   last_modified_at = CURRENT_TIMESTAMP,
                   updated_at = CURRENT_TIMESTAMP
               WHERE UPPER(serial_number) = $2`,
              [ds.status, ds.serial_number.trim().toUpperCase()]
            );
          }
        }
        return res.json({
          success: true,
          collector_id: auth.collectorId,
          server_time_utc: nowIso,
        });
      }

      if (!isDevNoDbMode()) {
        return res.status(503).json({ success: false, message: 'PostgreSQL requerido.' });
      }

      if (auth.mode === 'COLLECTOR_TOKEN') {
        const col = devCollectorsStore.find((c) => c.id === auth.collectorId);
        if (col) {
          col.last_seen_at = nowIso;
          col.last_ip = String(req.ip || '');
          if (app_version) col.app_version = app_version;
        }
      }

      if (Array.isArray(devices_status) && devices_status.length > 0) {
        const devices = deps.readDevices();
        const statusMap = new Map(
          devices_status.map((ds) => [ds.serial_number.trim().toUpperCase(), ds.status])
        );
        const updatedDevs = devices.map((d) => {
          const sn = String(d.serial_number || '').trim().toUpperCase();
          return statusMap.has(sn) ? { ...d, status: statusMap.get(sn), last_modified_at: nowIso } : d;
        });
        deps.writeDevices(updatedDevs);
      }

      return res.json({
        success: true,
        collector_id: auth.collectorId,
        server_time_utc: nowIso,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error procesando heartbeat.' });
    }
  });

  // =========================================================================
  // 2. GET /api/marcaciones y /api/marcaciones/raw (Cursor incremental seq_id + overlap)
  // =========================================================================
  const handleGetMarcaciones: express.RequestHandler = async (req, res) => {
    try {
      const claims = (req as any).authUser as AuthTokenClaims;
      const desde = req.query.desde ? String(req.query.desde).trim() : '';
      const hasta = req.query.hasta ? String(req.query.hasta).trim() : '';
      const rawCursor = req.query.cursor !== undefined ? String(req.query.cursor).trim() : '';
      const overlap = Math.min(200, Math.max(0, Number(req.query.overlap ?? 25)));
      const deviceSn = req.query.device_sn ? String(req.query.device_sn).trim().toUpperCase() : '';
      const estadoValidez = req.query.estado_validez ? String(req.query.estado_validez).trim().toUpperCase() : '';
      const vinculoEstado = req.query.vinculo_estado ? String(req.query.vinculo_estado).trim().toUpperCase() : '';
      const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
      const workerOnly = isWorkerOnlyRole(claims.roles, claims.primary_role);

      const isNumericCursor = rawCursor !== '' && /^\d+$/.test(rawCursor);
      const numericCursor = isNumericCursor ? Number(rawCursor) : null;

      if (isPostgresConfigured()) {
        const conditions: string[] = [];
        const params: unknown[] = [];

        if (workerOnly) {
          params.push(claims.trabajador_id || '');
          conditions.push(
            `(m.employee_id = $${params.length} OR m.employee_code IN (SELECT pin FROM vinculaciones_usuario_reloj WHERE trabajador_id = $${params.length}))`
          );
        }
        if (desde) {
          params.push(desde);
          conditions.push(`m.timestamp >= $${params.length}::timestamptz`);
        }
        if (hasta) {
          params.push(hasta);
          conditions.push(`m.timestamp <= $${params.length}::timestamptz`);
        }
        if (numericCursor !== null) {
          const threshold = Math.max(0, numericCursor - overlap);
          params.push(threshold);
          conditions.push(`m.seq_id > $${params.length}`);
        } else if (rawCursor) {
          params.push(rawCursor);
          conditions.push(`m.received_at > $${params.length}::timestamptz`);
        }
        if (deviceSn) {
          params.push(deviceSn);
          conditions.push(`UPPER(m.device_sn) = $${params.length}`);
        }
        if (estadoValidez) {
          params.push(estadoValidez);
          conditions.push(`m.estado_validez = $${params.length}`);
        }
        if (vinculoEstado) {
          params.push(vinculoEstado);
          conditions.push(`m.vinculo_estado = $${params.length}`);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        params.push(limit);

        const qRes = await pgQuery(
          `SELECT m.*,
                  d.nombre AS dependencia_name,
                  a.nombre AS area_name
           FROM marcaciones_raw m
           LEFT JOIN trabajadores t ON t.id = m.employee_id
           LEFT JOIN dependencias d ON d.id = t.dependencia_id
           LEFT JOIN areas_oficinas a ON a.id = t.area_id
           ${whereClause}
           ORDER BY m.timestamp DESC, m.seq_id DESC
           LIMIT $${params.length}`,
          params
        );

        let maxSeq = numericCursor ?? 0;
        for (const r of qRes.rows) {
          const s = Number(r.seq_id);
          if (Number.isFinite(s) && s > maxSeq) maxSeq = s;
        }

        return res.json({
          success: true,
          count: qRes.rows.length,
          cursor: maxSeq > 0 ? maxSeq : numericCursor ?? null,
          cursor_type: 'seq_id',
          overlap_applied: numericCursor !== null ? overlap : 0,
          data: qRes.rows,
        });
      }

      // Modo desarrollo sin BD
      const allPunches = deps.readPunches();
      ensureMonotonicSeqIds(allPunches);
      let rows = [...allPunches];

      if (workerOnly) {
        const emp = deps.readEmployees().find((e) => e.id === claims.trabajador_id);
        const ownCodes = new Set(
          [claims.trabajador_id, emp?.dni, emp?.zkteco_pin, emp?.biometric_user_id].filter(Boolean).map(String)
        );
        rows = rows.filter(
          (r) =>
            ownCodes.has(String(r.employee_id || '')) ||
            ownCodes.has(String(r.employee_code || '')) ||
            ownCodes.has(String(r.employee_dni || ''))
        );
      }
      if (desde) rows = rows.filter((r) => String(r.timestamp || '') >= desde);
      if (hasta) rows = rows.filter((r) => String(r.timestamp || '') <= hasta);
      if (numericCursor !== null) {
        const threshold = Math.max(0, numericCursor - overlap);
        rows = rows.filter((r) => Number(r.seq_id || 0) > threshold);
      } else if (rawCursor) {
        rows = rows.filter((r) => String(r.received_at || r.created_at || '') > rawCursor);
      }
      if (deviceSn) rows = rows.filter((r) => String(r.device_sn || '').toUpperCase() === deviceSn);
      if (estadoValidez) rows = rows.filter((r) => String(r.estado_validez || '').toUpperCase() === estadoValidez);
      if (vinculoEstado) rows = rows.filter((r) => String(r.vinculo_estado || '').toUpperCase() === vinculoEstado);

      // Si hay cursor incremental, asegurar que los registros más recientes en seq_id se entreguen completos
      if (numericCursor !== null) {
        rows.sort((a, b) => Number(b.seq_id || 0) - Number(a.seq_id || 0));
      } else {
        rows.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
      }

      const sliced = rows.slice(0, limit);
      let maxSeq = numericCursor ?? 0;
      for (const r of sliced) {
        const s = Number(r.seq_id);
        if (Number.isFinite(s) && s > maxSeq) maxSeq = s;
      }

      // Orden de visualización cronológico descendente
      sliced.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

      return res.json({
        success: true,
        count: sliced.length,
        cursor: maxSeq > 0 ? maxSeq : numericCursor ?? null,
        cursor_type: 'seq_id',
        overlap_applied: numericCursor !== null ? overlap : 0,
        data: sliced,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error consultando marcaciones.' });
    }
  };

  app.get('/api/marcaciones', authenticateBearerMiddleware, handleGetMarcaciones);
  app.get('/api/marcaciones/raw', authenticateBearerMiddleware, handleGetMarcaciones);

  app.get(
    '/api/marcaciones/sin-vincular',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (_req, res) => {
      try {
        if (isPostgresConfigured()) {
          const r = await pgQuery(
            `SELECT * FROM marcaciones_raw
             WHERE vinculo_estado = 'SIN_VINCULAR' OR employee_id IS NULL
             ORDER BY timestamp DESC LIMIT 500`
          );
          return res.json({ success: true, count: r.rows.length, data: r.rows });
        }
        const rows = deps
          .readPunches()
          .filter((p) => p.vinculo_estado === 'SIN_VINCULAR' || !p.employee_id)
          .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
        return res.json({ success: true, count: rows.length, data: rows.slice(0, 500) });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error listando marcaciones sin vincular.' });
      }
    }
  );

  app.get(
    '/api/marcaciones/descartadas',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (_req, res) => {
      try {
        if (isPostgresConfigured()) {
          const r = await pgQuery(
            `SELECT * FROM marcaciones_raw
             WHERE estado_validez = 'DESCARTADA'
             ORDER BY timestamp DESC LIMIT 500`
          );
          return res.json({ success: true, count: r.rows.length, data: r.rows });
        }
        const rows = deps
          .readPunches()
          .filter((p) => p.estado_validez === 'DESCARTADA')
          .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
        return res.json({ success: true, count: rows.length, data: rows.slice(0, 500) });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error listando marcaciones descartadas.' });
      }
    }
  );

  // =========================================================================
  // 2b. GET / PUT /api/reglas-asistencia — Catálogo configurable de reglas
  // =========================================================================
  app.get('/api/reglas-asistencia', authenticateBearerMiddleware, async (_req, res) => {
    try {
      const cfg = await getActiveReglasAsistencia(deps.readReglas);
      return res.json({ success: true, data: cfg });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error cargando reglas de asistencia.' });
    }
  });

  app.put(
    '/api/reglas-asistencia',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (req, res) => {
      try {
        const claims = (req as any).authUser as AuthTokenClaims;
        const parsed = UpdateReglasSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            success: false,
            message: 'Parámetros de regla inválidos.',
            issues: parsed.error.issues,
          });
        }

        const nowIso = new Date().toISOString();
        const current = await getActiveReglasAsistencia(deps.readReglas);
        const updated: ReglasAsistenciaConfig = {
          ...current,
          ...parsed.data,
          id: current.id || 'default-drac',
          nombre: parsed.data.nombre || current.nombre || DEFAULT_REGLAS_ASISTENCIA.nombre,
          ventanas_default_json: {
            ...(current.ventanas_default_json || DEFAULT_REGLAS_ASISTENCIA.ventanas_default_json),
            ...(parsed.data.ventanas_default_json || {}),
          },
          activo: true,
          updated_by: claims.username,
          updated_at: nowIso,
        };

        if (isPostgresConfigured()) {
          await pgQuery(
            `INSERT INTO reglas_asistencia (
               id, nombre, rebote_minutos, salida_criterio, tolerancia_entrada_min,
               tolerancia_salida_min, redondeo_minutos, redondeo_modo, ventanas_default_json,
               activo, updated_by, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, TRUE, $10, CURRENT_TIMESTAMP)
             ON CONFLICT (id) DO UPDATE SET
               nombre = EXCLUDED.nombre,
               rebote_minutos = EXCLUDED.rebote_minutos,
               salida_criterio = EXCLUDED.salida_criterio,
               tolerancia_entrada_min = EXCLUDED.tolerancia_entrada_min,
               tolerancia_salida_min = EXCLUDED.tolerancia_salida_min,
               redondeo_minutos = EXCLUDED.redondeo_minutos,
               redondeo_modo = EXCLUDED.redondeo_modo,
               ventanas_default_json = EXCLUDED.ventanas_default_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = CURRENT_TIMESTAMP`,
            [
              updated.id,
              updated.nombre,
              updated.rebote_minutos,
              updated.salida_criterio,
              updated.tolerancia_entrada_min,
              updated.tolerancia_salida_min,
              updated.redondeo_minutos,
              updated.redondeo_modo,
              JSON.stringify(updated.ventanas_default_json || {}),
              claims.username,
            ]
          );
        }

        deps.writeReglas?.(updated);
        deps.appendAudit?.({
          action: 'REGLAS_ASISTENCIA_ACTUALIZADAS',
          module: 'HORARIOS',
          username: claims.username,
          details: `Rebote ${updated.rebote_minutos}m, Salida ${updated.salida_criterio}, Tol.Entrada ${updated.tolerancia_entrada_min}m, Redondeo ${updated.redondeo_minutos}m (${updated.redondeo_modo})`,
          timestamp: nowIso,
        });

        return res.json({ success: true, data: updated, message: 'Reglas de asistencia actualizadas.' });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error guardando reglas.' });
      }
    }
  );

  // =========================================================================
  // 2c. Collector Lease por Dispositivo & Migración por reemplazo de reloj
  // =========================================================================
  const ClaimLeaseSchema = z.object({
    collector_id: z.string().trim().min(1).max(80).optional(),
    ttl_seconds: z.number().int().min(30).max(600).default(120),
  });

  app.post('/api/devices/:id/claim-lease', async (req, res) => {
    try {
      const auth = await authenticateCollectorOrJwt(req);
      if ('status' in auth) {
        return res.status(auth.status).json({ success: false, message: auth.message });
      }
      const parsed = ClaimLeaseSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ success: false, message: 'Parámetros de lease inválidos.' });
      }

      const collectorId = parsed.data.collector_id || auth.collectorId;
      const ttlSeconds = parsed.data.ttl_seconds;
      const targetId = String(req.params.id || '').trim();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + ttlSeconds * 1000).toISOString();

      if (isPostgresConfigured()) {
        const upd = await pgQuery(
          `UPDATE dispositivos_zkteco
           SET colector_asignado_id = $1,
               colector_lease_expira_en = $2::timestamptz,
               colector_lease_renovado_en = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE (id = $3 OR UPPER(serial_number) = UPPER($3))
             AND (
               colector_asignado_id IS NULL
               OR colector_asignado_id = $1
               OR colector_lease_expira_en IS NULL
               OR colector_lease_expira_en < CURRENT_TIMESTAMP
             )
           RETURNING id, serial_number, colector_asignado_id, colector_lease_expira_en`,
          [collectorId, expiresIso, targetId]
        );
        if (upd.rows.length === 0) {
          const cur = await pgQuery(
            `SELECT id, serial_number, colector_asignado_id, colector_lease_expira_en
             FROM dispositivos_zkteco
             WHERE id = $1 OR UPPER(serial_number) = UPPER($1)
             LIMIT 1`,
            [targetId]
          );
          if (cur.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
          }
          return res.status(409).json({
            success: false,
            code: 'LEASE_HELD_BY_OTHER',
            device: cur.rows[0],
            message: `El reloj ya tiene un lease activo asignado al colector "${cur.rows[0].colector_asignado_id}".`,
          });
        }
        return res.json({ success: true, lease: upd.rows[0] });
      }

      const devices = deps.readDevices();
      const idx = devices.findIndex(
        (d) => d.id === targetId || String(d.serial_number || '').toUpperCase() === targetId.toUpperCase()
      );
      if (idx === -1) {
        return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
      }
      const dev = devices[idx];
      const holder = dev.colector_asignado_id;
      const expMs = dev.colector_lease_expira_en ? Date.parse(dev.colector_lease_expira_en) : 0;

      if (holder && holder !== collectorId && expMs > nowMs) {
        return res.status(409).json({
          success: false,
          code: 'LEASE_HELD_BY_OTHER',
          device: {
            id: dev.id,
            serial_number: dev.serial_number,
            colector_asignado_id: holder,
            colector_lease_expira_en: dev.colector_lease_expira_en,
          },
          message: `El reloj ya tiene un lease activo asignado al colector "${holder}".`,
        });
      }

      devices[idx] = {
        ...dev,
        colector_asignado_id: collectorId,
        colector_lease_expira_en: expiresIso,
        colector_lease_renovado_en: nowIso,
        updated_at: nowIso,
      };
      deps.writeDevices(devices);

      return res.json({
        success: true,
        lease: {
          id: devices[idx].id,
          serial_number: devices[idx].serial_number,
          colector_asignado_id: collectorId,
          colector_lease_expira_en: expiresIso,
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error reclamando lease del reloj.' });
    }
  });

  app.post(
    '/api/devices/:id/reassign-collector',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (req, res) => {
      try {
        const claims = (req as any).authUser as AuthTokenClaims;
        const targetId = String(req.params.id || '').trim();
        const newCollectorId = req.body?.collector_id ? String(req.body.collector_id).trim() : null;
        const ttlSeconds = Math.min(600, Math.max(30, Number(req.body?.ttl_seconds || 120)));
        const nowIso = new Date().toISOString();
        const expIso = newCollectorId ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null;

        if (isPostgresConfigured()) {
          const upd = await pgQuery(
            `UPDATE dispositivos_zkteco
             SET colector_asignado_id = $1,
                 colector_lease_expira_en = $2::timestamptz,
                 colector_lease_renovado_en = CASE WHEN $1 IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3 OR UPPER(serial_number) = UPPER($3)
             RETURNING id, serial_number, colector_asignado_id, colector_lease_expira_en`,
            [newCollectorId, expIso, targetId]
          );
          if (upd.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
          }
          deps.appendAudit?.({
            action: 'DEVICE_COLLECTOR_REASSIGNED',
            module: 'DISPOSITIVOS',
            username: claims.username,
            details: `Dispositivo ${upd.rows[0].serial_number} ${newCollectorId ? `reasignado a ${newCollectorId}` : 'liberado de lease'}`,
            timestamp: nowIso,
          });
          return res.json({ success: true, device: upd.rows[0] });
        }

        const devices = deps.readDevices();
        const idx = devices.findIndex(
          (d) => d.id === targetId || String(d.serial_number || '').toUpperCase() === targetId.toUpperCase()
        );
        if (idx === -1) {
          return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
        }
        devices[idx] = {
          ...devices[idx],
          colector_asignado_id: newCollectorId,
          colector_lease_expira_en: expIso,
          colector_lease_renovado_en: newCollectorId ? nowIso : null,
          updated_at: nowIso,
        };
        deps.writeDevices(devices);
        deps.appendAudit?.({
          action: 'DEVICE_COLLECTOR_REASSIGNED',
          module: 'DISPOSITIVOS',
          username: claims.username,
          details: `Dispositivo ${devices[idx].serial_number} ${newCollectorId ? `reasignado a ${newCollectorId}` : 'liberado de lease'}`,
          timestamp: nowIso,
        });
        return res.json({ success: true, device: devices[idx] });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error reasignando colector.' });
      }
    }
  );

  app.get(
    '/api/adms/rejected-events',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (_req, res) => {
      try {
        if (isPostgresConfigured()) {
          const r = await pgQuery(
            `SELECT * FROM adms_eventos_rechazados ORDER BY created_at DESC LIMIT 200`
          );
          return res.json({ success: true, count: r.rows.length, data: r.rows });
        }
        const list = deps.readRejectedAdms ? deps.readRejectedAdms() : [];
        return res.json({ success: true, count: list.length, data: list.slice(0, 200) });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error consultando eventos ADMS rechazados.' });
      }
    }
  );

  app.post(
    '/api/zkteco/devices/migrate-bindings',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (req, res) => {
      try {
        const claims = (req as any).authUser as AuthTokenClaims;
        const sourceSn = String(req.body?.source_sn || '').trim().toUpperCase();
        const targetSn = String(req.body?.target_sn || '').trim().toUpperCase();
        const effectiveFrom = String(req.body?.effective_from || new Date().toISOString()).trim();
        const closeSource = Boolean(req.body?.close_source_bindings);

        if (!sourceSn || !targetSn || sourceSn === targetSn) {
          return res.status(400).json({
            success: false,
            message: 'Debe especificar SN de reloj origen y SN de reloj destino distintos.',
          });
        }
        if (Number.isNaN(Date.parse(effectiveFrom))) {
          return res.status(400).json({ success: false, message: 'Fecha effective_from inválida.' });
        }

        const devices = deps.readDevices();
        const targetDev = devices.find((d) => String(d.serial_number || '').toUpperCase() === targetSn);
        const targetId = targetDev?.id || `dev-${targetSn.toLowerCase()}`;
        const targetName = targetDev?.name || targetSn;

        const currentUsers = deps.readDeviceUsers() as TemporalBinding[];
        const result = migrateDeviceBindings({
          bindings: currentUsers,
          sourceSn,
          targetSn,
          targetDeviceId: targetId,
          targetDeviceName: targetName,
          effectiveFromIso: effectiveFrom,
          operatorName: claims.username,
          closeSourceBindings: closeSource,
        });

        deps.writeDeviceUsers?.(result.bindings);

        if (isPostgresConfigured()) {
          for (const b of result.createdBindings) {
            await pgQuery(
              `INSERT INTO usuarios_reloj (id, device_id, device_sn, device_name, pin, clock_name, source_method, source_scope, present_on_device)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
               ON CONFLICT (device_sn, pin) DO NOTHING`,
              [b.id, b.device_id, b.device_sn, b.device_name, b.pin, b.clock_name || null, b.source_method, b.source_scope]
            );
            await pgQuery(
              `INSERT INTO vinculaciones_usuario_reloj (
                 id, device_user_id, device_sn, pin, trabajador_id, codigo_drac, dni,
                 nombre_institucional, estado_vinculacion, link_type, vinculado_por,
                 vinculado_en, vigente_desde, vigente_hasta, migrado_desde_sn, migrado_en
               )
               VALUES ($1, $1, $2, $3, $4, $5, $6, $7, 'VINCULADO', 'VINCULADO', $8, CURRENT_TIMESTAMP, $9::timestamptz, NULL, $10, CURRENT_TIMESTAMP)
               ON CONFLICT DO NOTHING`,
              [
                b.id,
                b.device_sn,
                b.pin,
                b.employee_id,
                b.employee_codigo_drac || null,
                b.employee_dni || null,
                b.employee_full_name || null,
                claims.username,
                effectiveFrom,
                sourceSn,
              ]
            );
          }
        }

        deps.appendAudit?.({
          action: 'DEVICE_BINDINGS_MIGRATED',
          module: 'USUARIOS_RELOJES',
          username: claims.username,
          details: `Migrados ${result.migratedCount} vínculos activos desde ${sourceSn} hacia ${targetSn} (vigencia ${effectiveFrom}).`,
          timestamp: new Date().toISOString(),
        });

        return res.json({
          success: true,
          migrated_count: result.migratedCount,
          skipped_overlap_count: result.skippedOverlapCount,
          message: `Se migraron ${result.migratedCount} vínculo(s) activos de ${sourceSn} a ${targetSn} conservando el historial del reloj anterior.`,
        });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error migrando vínculos.' });
      }
    }
  );

  // =========================================================================
  // 3. GET /api/sync/status — Estado global de colectores y marcaciones
  // =========================================================================
  app.get('/api/sync/status', authenticateBearerMiddleware, async (_req, res) => {
    try {
      if (isPostgresConfigured()) {
        const [lastPunch, devsRes, colsRes] = await Promise.all([
          pgQuery<{ ts: string; received_at: string; seq_id: number }>(
            `SELECT timestamp AS ts, received_at, seq_id FROM marcaciones_raw ORDER BY seq_id DESC LIMIT 1`
          ),
          pgQuery(
            `SELECT id, serial_number, name, ip_address, status, habilitado, adms_habilitado,
                    ips_permitidas, modo_captura, colector_asignado_id, colector_lease_expira_en,
                    last_modified_at
             FROM dispositivos_zkteco ORDER BY name`
          ),
          pgQuery(
            `SELECT id, nombre, token_prefix, activo, last_seen_at, app_version
             FROM colectores_biometricos WHERE activo = TRUE ORDER BY last_seen_at DESC NULLS LAST`
          ),
        ]);
        const devices = devsRes.rows;
        const onlineCount = devices.filter((d) => String(d.status || '').toUpperCase() === 'ONLINE').length;

        return res.json({
          success: true,
          dev_mode_no_db: false,
          last_punch_at: lastPunch.rows[0]?.received_at || lastPunch.rows[0]?.ts || null,
          last_seq_id: lastPunch.rows[0]?.seq_id || 0,
          online_devices_count: onlineCount,
          total_devices_count: devices.length,
          devices,
          collectors_active: colsRes.rows,
        });
      }

      const punches = deps.readPunches();
      const maxSeq = ensureMonotonicSeqIds(punches);
      const devices = deps.readDevices();
      const onlineCount = devices.filter((d) => String(d.status || '').toUpperCase() === 'ONLINE').length;
      return res.json({
        success: true,
        dev_mode_no_db: isDevNoDbMode(),
        warning: isDevNoDbMode() ? DEV_NO_DB_WARNING : undefined,
        last_punch_at: punches[0]?.received_at || punches[0]?.timestamp || null,
        last_seq_id: maxSeq,
        online_devices_count: onlineCount,
        total_devices_count: devices.length,
        devices,
        collectors_active: devCollectorsStore
          .filter((c) => c.activo && !c.revoked_at)
          .map(({ token_hash: _omit, ...rest }) => rest),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error consultando estado de sincronización.' });
    }
  });

  // =========================================================================
  // 4. Gestión segura de Tokens de Colector (solo SUPER_ADMIN / RRHH)
  // =========================================================================
  app.get(
    '/api/collectors',
    authenticateBearerMiddleware,
    requireRolesMiddleware([...GLOBAL_ADMIN_ROLES, ...HR_AND_ATTENDANCE_ROLES]),
    async (_req, res) => {
      try {
        if (isPostgresConfigured()) {
          const r = await pgQuery(
            `SELECT id, nombre, sede_dependencia_id, token_prefix, activo, revoked_at, last_seen_at, last_ip, app_version, created_by, created_at
             FROM colectores_biometricos
             ORDER BY created_at DESC`
          );
          return res.json({ success: true, data: r.rows });
        }
        return res.json({
          success: true,
          data: devCollectorsStore.map(({ token_hash: _omit, ...rest }) => rest),
        });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error listando colectores.' });
      }
    }
  );

  app.post(
    '/api/collectors',
    authenticateBearerMiddleware,
    requireRolesMiddleware(GLOBAL_ADMIN_ROLES),
    async (req, res) => {
      try {
        const claims = (req as any).authUser as AuthTokenClaims;
        const parsed = CreateCollectorSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ success: false, message: 'Nombre de colector obligatorio.' });
        }

        const collectorId = `col-${crypto.randomBytes(6).toString('hex')}`;
        const plainToken = `drac_col_${crypto.randomBytes(24).toString('hex')}`;
        const tokenHash = sha256Hex(plainToken);
        const tokenPrefix = `${plainToken.slice(0, 14)}...`;

        if (isPostgresConfigured()) {
          const ins = await pgQuery(
            `INSERT INTO colectores_biometricos (id, nombre, sede_dependencia_id, token_hash, token_prefix, created_by)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, nombre, sede_dependencia_id, token_prefix, activo, created_at`,
            [collectorId, parsed.data.nombre, parsed.data.sede_dependencia_id || null, tokenHash, tokenPrefix, claims.username]
          );

          deps.appendAudit?.({
            action: 'COLLECTOR_TOKEN_CREATED',
            module: 'SEGURIDAD',
            username: claims.username,
            timestamp: new Date().toISOString(),
          });

          return res.status(201).json({
            success: true,
            collector: ins.rows[0],
            collectorToken: plainToken,
            message: 'Guarde este token ahora: por seguridad no volverá a mostrarse.',
          });
        }

        const rec: CollectorRecordDev = {
          id: collectorId,
          nombre: parsed.data.nombre,
          sede_dependencia_id: parsed.data.sede_dependencia_id || null,
          token_hash: tokenHash,
          token_prefix: tokenPrefix,
          activo: true,
          revoked_at: null,
          last_seen_at: null,
          last_ip: null,
          app_version: null,
          created_by: claims.username,
          created_at: new Date().toISOString(),
        };
        devCollectorsStore.unshift(rec);
        const { token_hash: _omit, ...safeCollector } = rec;
        return res.status(201).json({
          success: true,
          collector: safeCollector,
          collectorToken: plainToken,
          message: 'Token generado en modo desarrollo (no volverá a mostrarse).',
        });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error creando colector.' });
      }
    }
  );

  app.post(
    '/api/collectors/:id/revoke',
    authenticateBearerMiddleware,
    requireRolesMiddleware(GLOBAL_ADMIN_ROLES),
    async (req, res) => {
      try {
        const claims = (req as any).authUser as AuthTokenClaims;
        const { id } = req.params;

        if (isPostgresConfigured()) {
          const upd = await pgQuery(
            `UPDATE colectores_biometricos
             SET activo = FALSE, revoked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id, nombre, activo, revoked_at`,
            [id]
          );
          if (upd.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Colector no encontrado.' });
          }
          deps.appendAudit?.({
            action: 'COLLECTOR_TOKEN_REVOKED',
            module: 'SEGURIDAD',
            username: claims.username,
            timestamp: new Date().toISOString(),
          });
          return res.json({ success: true, collector: upd.rows[0], message: 'Token de colector revocado.' });
        }

        const idx = devCollectorsStore.findIndex((c) => c.id === id);
        if (idx === -1) {
          return res.status(404).json({ success: false, message: 'Colector no encontrado.' });
        }
        devCollectorsStore[idx].activo = false;
        devCollectorsStore[idx].revoked_at = new Date().toISOString();
        const { token_hash: _omit, ...safeCollector } = devCollectorsStore[idx];
        return res.json({ success: true, collector: safeCollector, message: 'Token revocado.' });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: err?.message || 'Error revocando colector.' });
      }
    }
  );
}
