import { isPostgresConfigured, pgQuery, dracRealtimeBus } from './pgAdapter';
import { normalizeInstitutionalName } from '../src/utils/nameUtils';

export type EstadoValidezMarcacion = 'VALIDA' | 'DESCARTADA' | 'PENDIENTE' | 'PENDIENTE_REVISION';
export type VentanaAsignada = 'ENTRADA_T1' | 'SALIDA_T1' | 'ENTRADA_T2' | 'SALIDA_T2';
export type SalidaCriterio = 'PRIMERA' | 'ULTIMA';
export type RedondeoModo = 'NINGUNO' | 'HACIA_ARRIBA' | 'HACIA_ABAJO' | 'MAS_CERCANO';

export interface ReglasAsistenciaConfig {
  id: string;
  nombre: string;
  rebote_minutos: number;
  salida_criterio: SalidaCriterio;
  tolerancia_entrada_min: number;
  tolerancia_salida_min: number;
  redondeo_minutos: number;
  redondeo_modo: RedondeoModo;
  ventanas_default_json?: {
    entry_before_min?: number;
    entry_after_min?: number;
    exit_before_min?: number;
    exit_after_min?: number;
  };
  activo?: boolean;
  updated_by?: string | null;
  updated_at?: string;
}

export const DEFAULT_REGLAS_ASISTENCIA: ReglasAsistenciaConfig = {
  id: 'default-drac',
  nombre: 'Regla Institucional DRAC Cajamarca',
  rebote_minutos: 2,
  salida_criterio: 'PRIMERA',
  tolerancia_entrada_min: 10,
  tolerancia_salida_min: 0,
  redondeo_minutos: 0,
  redondeo_modo: 'NINGUNO',
  ventanas_default_json: {
    entry_before_min: 90,
    entry_after_min: 120,
    exit_before_min: 60,
    exit_after_min: 240,
  },
  activo: true,
};

export interface ShiftTurnRule {
  start_time: string;
  end_time: string;
  window_entry_start?: string | null;
  window_exit_limit?: string | null;
  tolerance_minutes?: number;
  tolerance_exit_minutes?: number;
  is_overnight?: boolean;
}

export interface ShiftScheduleRule {
  horario_id?: string | null;
  horario_name?: string | null;
  no_shift?: boolean;
  turno1: ShiftTurnRule | null;
  turno2?: ShiftTurnRule | null;
  working_days?: string[] | null;
}

export interface PunchCandidateInput {
  id: string;
  employee_id: string | null;
  timestamp: string;
  punch_state?: number | null;
  punch_type?: string | null;
  estado_validez?: EstadoValidezMarcacion | string | null;
  motivo_descarte?: string | null;
  ventana_asignada?: VentanaAsignada | string | null;
  vinculo_estado?: string | null;
}

export interface EvaluatedPunchResult {
  id: string;
  timestamp: string;
  timestampMs: number;
  limaDate: string;
  limaTime: string;
  estado_validez: EstadoValidezMarcacion;
  motivo_descarte: string | null;
  ventana_asignada: VentanaAsignada | null;
  changed: boolean;
  previous_estado_validez: string | null;
}

export interface DayEvaluationResult {
  fecha: string;
  evaluatedPunches: EvaluatedPunchResult[];
  t1In: string | null;
  t1Out: string | null;
  t2In: string | null;
  t2Out: string | null;
  rawTardinessMinutes: number;
  netTardinessMinutes: number;
  earlyExitMinutes: number;
  effectiveHours: number;
  estadoAsistencia: 'PUNCTUAL' | 'LATE' | 'TOLERANCE' | 'PENDIENTE_REVISION';
  recalculationChanges: Array<{
    punchId: string;
    previousEstado: string | null;
    newEstado: EstadoValidezMarcacion;
    motivo: string | null;
    ventana: VentanaAsignada | null;
  }>;
}

export interface AttendancePunchInput {
  employee_id: string | null;
  employee_dni?: string | null;
  employee_codigo_drac?: string | null;
  timestamp: string;
  fecha?: string;
  hora?: string;
}

const LIMA_OFFSET_MS = 5 * 60 * 60 * 1000;

export function toMinutes(hhmm: string): number {
  const clean = String(hhmm || '').trim();
  const [h, m] = clean.split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

export function parseTimestampToUtcMs(rawTs: string): number {
  const s = String(rawTs || '').trim();
  if (!s) return NaN;
  const iso =
    /(Z|[+-]\d{2}:?\d{2})$/i.test(s) /* A2: solo se respeta la zona si viene explícita; sin zona = hora de Lima */
      ? s
      : `${s.replace(' ', 'T').slice(0, 19)}-05:00`;
  return Date.parse(iso);
}

export function utcMsToLimaParts(ms: number): { fecha: string; hora: string; minutesFromMidnight: number } {
  const limaDate = new Date(ms - LIMA_OFFSET_MS);
  const iso = limaDate.toISOString();
  const fecha = iso.slice(0, 10);
  const hora = iso.slice(11, 19);
  const hh = Number(hora.slice(0, 2));
  const mm = Number(hora.slice(3, 5));
  return { fecha, hora, minutesFromMidnight: hh * 60 + mm };
}

export function limaDateMidnightToUtcMs(fechaYmd: string): number {
  return Date.parse(`${fechaYmd}T00:00:00-05:00`);
}

export function roundMinutes(value: number, step: number, mode: RedondeoModo): number {
  if (value <= 0 || !step || step <= 1 || mode === 'NINGUNO') return Math.max(0, Math.round(value));
  if (mode === 'HACIA_ARRIBA') return Math.ceil(value / step) * step;
  if (mode === 'HACIA_ABAJO') return Math.floor(value / step) * step;
  if (mode === 'MAS_CERCANO') return Math.round(value / step) * step;
  return Math.max(0, Math.round(value));
}

interface ComputedWindowRange {
  ventana: VentanaAsignada;
  startMin: number;
  endMin: number;
}

function buildTurnWindows(
  schedule: ShiftScheduleRule,
  rules: ReglasAsistenciaConfig
): {
  windows: ComputedWindowRange[];
  t1StartAbs: number;
  t1EndAbs: number;
  t2StartAbs: number | null;
  t2EndAbs: number | null;
  t1TolIn: number;
  t1TolOut: number;
  t2TolIn: number;
} {
  const defaults = {
    entry_before_min: rules.ventanas_default_json?.entry_before_min ?? 90,
    entry_after_min: rules.ventanas_default_json?.entry_after_min ?? 120,
    exit_before_min: rules.ventanas_default_json?.exit_before_min ?? 60,
    exit_after_min: rules.ventanas_default_json?.exit_after_min ?? 240,
  };

  const t1 = schedule.turno1 || {
    start_time: '08:00',
    end_time: '13:00',
    window_entry_start: '07:00',
    window_exit_limit: '13:45',
    tolerance_minutes: rules.tolerancia_entrada_min,
    tolerance_exit_minutes: rules.tolerancia_salida_min,
    is_overnight: false,
  };

  const t1StartAbs = toMinutes(t1.start_time);
  const rawT1End = toMinutes(t1.end_time);
  const t1Overnight = Boolean(t1.is_overnight) || rawT1End <= t1StartAbs;
  const t1EndAbs = t1Overnight ? rawT1End + 1440 : rawT1End;

  let t1EntryStart = t1.window_entry_start
    ? toMinutes(t1.window_entry_start)
    : t1StartAbs - defaults.entry_before_min;
  if (t1EntryStart > t1StartAbs) t1EntryStart -= 1440;

  let t2EntryStartBound: number | null = null;
  let t2StartAbs: number | null = null;
  let t2EndAbs: number | null = null;
  let t2TolIn = rules.tolerancia_entrada_min;

  const t2 = schedule.turno2 || null;
  if (t2) {
    let rawT2Start = toMinutes(t2.start_time);
    if (rawT2Start < t1EndAbs) rawT2Start += 1440;
    let rawT2End = toMinutes(t2.end_time);
    if (rawT2End <= rawT2Start || t2.is_overnight) rawT2End += 1440;
    t2StartAbs = rawT2Start;
    t2EndAbs = rawT2End;
    t2TolIn = t2.tolerance_minutes ?? rules.tolerancia_entrada_min;

    let rawT2EntryStart = t2.window_entry_start
      ? toMinutes(t2.window_entry_start)
      : t2StartAbs - defaults.entry_before_min;
    if (rawT2EntryStart > t2StartAbs) rawT2EntryStart -= 1440;
    if (rawT2EntryStart < t1EndAbs) rawT2EntryStart = Math.max(t1EndAbs, rawT2EntryStart);
    t2EntryStartBound = rawT2EntryStart;
  }

  const t1ExitStart = Math.max(t1StartAbs + 1, t1EndAbs - defaults.exit_before_min);
  const t1EntryEnd = Math.min(t1ExitStart - 1, t1StartAbs + defaults.entry_after_min);

  let t1ExitEnd = t1.window_exit_limit
    ? toMinutes(t1.window_exit_limit)
    : t1EndAbs + defaults.exit_after_min;
  if (t1Overnight && t1ExitEnd < t1StartAbs) t1ExitEnd += 1440;
  if (t1ExitEnd < t1ExitStart) t1ExitEnd = t1EndAbs + defaults.exit_after_min;
  if (t2EntryStartBound !== null) {
    t1ExitEnd = Math.min(t1ExitEnd, t2EntryStartBound - 1);
  }

  const windows: ComputedWindowRange[] = [
    { ventana: 'ENTRADA_T1', startMin: t1EntryStart, endMin: Math.max(t1EntryStart, t1EntryEnd) },
    { ventana: 'SALIDA_T1', startMin: t1ExitStart, endMin: Math.max(t1ExitStart, t1ExitEnd) },
  ];

  if (t2 && t2StartAbs !== null && t2EndAbs !== null && t2EntryStartBound !== null) {
    const t2ExitStart = Math.max(t2StartAbs + 1, t2EndAbs - defaults.exit_before_min);
    const t2EntryEnd = Math.min(t2ExitStart - 1, t2StartAbs + defaults.entry_after_min);
    let t2ExitEnd = t2.window_exit_limit
      ? toMinutes(t2.window_exit_limit)
      : t2EndAbs + defaults.exit_after_min;
    if ((t2.is_overnight || t2EndAbs >= 1440) && t2ExitEnd < t2StartAbs) {
      t2ExitEnd += 1440;
    }
    if (t2ExitEnd < t2ExitStart) t2ExitEnd = t2EndAbs + defaults.exit_after_min;

    windows.push(
      { ventana: 'ENTRADA_T2', startMin: t2EntryStartBound, endMin: Math.max(t2EntryStartBound, t2EntryEnd) },
      { ventana: 'SALIDA_T2', startMin: t2ExitStart, endMin: Math.max(t2ExitStart, t2ExitEnd) }
    );
  }

  return {
    windows,
    t1StartAbs,
    t1EndAbs,
    t2StartAbs,
    t2EndAbs,
    t1TolIn: t1.tolerance_minutes ?? rules.tolerancia_entrada_min,
    t1TolOut: t1.tolerance_exit_minutes ?? rules.tolerancia_salida_min,
    t2TolIn,
  };
}

/**
 * Motor determinístico puro de evaluación de validez de marcaciones por ventana y jornada.
 * Nunca depende de `punch_state`/`punch_type` reportado por el reloj biométrico.
 */
export function evaluateDayPunchesValidity(
  fechaYmd: string,
  rawPunches: PunchCandidateInput[],
  schedule: ShiftScheduleRule,
  rules: ReglasAsistenciaConfig = DEFAULT_REGLAS_ASISTENCIA
): DayEvaluationResult {
  const dayMidnightMs = limaDateMidnightToUtcMs(fechaYmd);
  const reboteMs = Math.max(0, Number(rules.rebote_minutos ?? 2)) * 60 * 1000;

  const normalized = rawPunches
    .filter((p) => p && p.timestamp)
    .map((p) => {
      const tsMs = parseTimestampToUtcMs(p.timestamp);
      const parts = utcMsToLimaParts(tsMs);
      const relMinutes = Math.round((tsMs - dayMidnightMs) / 60000);
      return {
        raw: p,
        tsMs,
        relMinutes,
        limaDate: parts.fecha,
        limaTime: parts.hora,
      };
    })
    .filter((item) => Number.isFinite(item.tsMs))
    .sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : String(a.raw.id).localeCompare(String(b.raw.id))));

  // Trabajador sin turno/horario asignado -> PENDIENTE_REVISION
  if (schedule.no_shift || !schedule.turno1) {
    const evaluatedPunches: EvaluatedPunchResult[] = normalized.map((item) => {
      const prev = item.raw.estado_validez ? String(item.raw.estado_validez) : null;
      const next: EstadoValidezMarcacion = 'PENDIENTE_REVISION';
      return {
        id: item.raw.id,
        timestamp: item.raw.timestamp,
        timestampMs: item.tsMs,
        limaDate: item.limaDate,
        limaTime: item.limaTime,
        estado_validez: next,
        motivo_descarte: 'SIN_TURNO_ASIGNADO',
        ventana_asignada: null,
        changed: prev !== next || item.raw.motivo_descarte !== 'SIN_TURNO_ASIGNADO',
        previous_estado_validez: prev,
      };
    });

    const changes = evaluatedPunches
      .filter((e) => e.changed)
      .map((e) => ({
        punchId: e.id,
        previousEstado: e.previous_estado_validez,
        newEstado: e.estado_validez,
        motivo: e.motivo_descarte,
        ventana: e.ventana_asignada,
      }));

    return {
      fecha: fechaYmd,
      evaluatedPunches,
      t1In: null,
      t1Out: null,
      t2In: null,
      t2Out: null,
      rawTardinessMinutes: 0,
      netTardinessMinutes: 0,
      earlyExitMinutes: 0,
      effectiveHours: 0,
      estadoAsistencia: 'PENDIENTE_REVISION',
      recalculationChanges: changes,
    };
  }

  const built = buildTurnWindows(schedule, rules);
  const nonBounceByWindow = new Map<VentanaAsignada, number[]>();
  const interimResults: Array<{
    item: (typeof normalized)[number];
    ventana: VentanaAsignada | null;
    estado: EstadoValidezMarcacion;
    motivo: string | null;
  }> = [];

  let lastAcceptedNonBounceMs: number | null = null;

  for (const item of normalized) {
    // 1. Regla anti-rebote (< rebote_minutos respecto a la marcación anterior válida/aceptada)
    if (reboteMs > 0 && lastAcceptedNonBounceMs !== null && item.tsMs - lastAcceptedNonBounceMs < reboteMs) {
      interimResults.push({
        item,
        ventana: null,
        estado: 'DESCARTADA',
        motivo: 'REBOTE',
      });
      continue;
    }

    // 2. Determinar ventana únicamente por horario del turno (ignorando punch_state del reloj)
    const matchedWindow = built.windows.find(
      (w) => item.relMinutes >= w.startMin && item.relMinutes <= w.endMin
    );

    if (!matchedWindow) {
      lastAcceptedNonBounceMs = item.tsMs;
      interimResults.push({
        item,
        ventana: null,
        estado: 'DESCARTADA',
        motivo: 'FUERA_DE_VENTANA',
      });
      continue;
    }

    lastAcceptedNonBounceMs = item.tsMs;
    const idx = interimResults.length;
    const list = nonBounceByWindow.get(matchedWindow.ventana) || [];
    list.push(idx);
    nonBounceByWindow.set(matchedWindow.ventana, list);

    interimResults.push({
      item,
      ventana: matchedWindow.ventana,
      estado: 'DESCARTADA',
      motivo: null,
    });
  }

  // 3. Seleccionar marcación válida por ventana
  for (const [ventana, indices] of nonBounceByWindow.entries()) {
    const isEntry = ventana === 'ENTRADA_T1' || ventana === 'ENTRADA_T2';
    const pickLast = !isEntry && rules.salida_criterio === 'ULTIMA';
    const winnerPos = pickLast ? indices[indices.length - 1] : indices[0];

    for (let k = 0; k < indices.length; k++) {
      const targetIdx = indices[k];
      if (targetIdx === winnerPos) {
        interimResults[targetIdx].estado = 'VALIDA';
        interimResults[targetIdx].motivo = null;
      } else {
        interimResults[targetIdx].estado = 'DESCARTADA';
        interimResults[targetIdx].motivo = pickLast
          ? 'MARCACION_ANTERIOR_EN_VENTANA'
          : 'MARCACION_POSTERIOR_EN_VENTANA';
      }
    }
  }

  const evaluatedPunches: EvaluatedPunchResult[] = interimResults.map((entry) => {
    const prevEstado = entry.item.raw.estado_validez ? String(entry.item.raw.estado_validez) : null;
    const prevMotivo = entry.item.raw.motivo_descarte ? String(entry.item.raw.motivo_descarte) : null;
    const prevVentana = entry.item.raw.ventana_asignada ? String(entry.item.raw.ventana_asignada) : null;
    const changed =
      prevEstado !== entry.estado ||
      (prevEstado !== null && (prevMotivo !== entry.motivo || prevVentana !== entry.ventana));

    return {
      id: entry.item.raw.id,
      timestamp: entry.item.raw.timestamp,
      timestampMs: entry.item.tsMs,
      limaDate: entry.item.limaDate,
      limaTime: entry.item.limaTime,
      estado_validez: entry.estado,
      motivo_descarte: entry.motivo,
      ventana_asignada: entry.ventana,
      changed,
      previous_estado_validez: prevEstado,
    };
  });

  const validByWindow = new Map<VentanaAsignada, (typeof interimResults)[number]>();
  for (const entry of interimResults) {
    if (entry.estado === 'VALIDA' && entry.ventana) {
      validByWindow.set(entry.ventana, entry);
    }
  }

  const eT1 = validByWindow.get('ENTRADA_T1');
  const sT1 = validByWindow.get('SALIDA_T1');
  const eT2 = validByWindow.get('ENTRADA_T2');
  const sT2 = validByWindow.get('SALIDA_T2');

  let rawTardiness = 0;
  let netTardiness = 0;
  if (eT1) {
    const diffT1 = Math.max(0, eT1.item.relMinutes - built.t1StartAbs);
    const roundedT1 = roundMinutes(diffT1, rules.redondeo_minutos, rules.redondeo_modo);
    rawTardiness += roundedT1;
    netTardiness += roundedT1 > built.t1TolIn ? roundedT1 - built.t1TolIn : 0;
  }
  if (eT2 && built.t2StartAbs !== null) {
    const diffT2 = Math.max(0, eT2.item.relMinutes - built.t2StartAbs);
    const roundedT2 = roundMinutes(diffT2, rules.redondeo_minutos, rules.redondeo_modo);
    rawTardiness += roundedT2;
    netTardiness += roundedT2 > built.t2TolIn ? roundedT2 - built.t2TolIn : 0;
  }

  let earlyExitMinutes = 0;
  const lastExit = sT2 || (!built.t2EndAbs ? sT1 : null);
  const expectedFinalEnd = built.t2EndAbs ?? built.t1EndAbs;
  if (lastExit) {
    const early = Math.max(0, expectedFinalEnd - lastExit.item.relMinutes);
    const tolOut = rules.tolerancia_salida_min || built.t1TolOut || 0;
    earlyExitMinutes = early > tolOut ? early - tolOut : 0;
  }

  let effectiveHours = 0;
  if (eT1 && sT1) {
    effectiveHours += Math.max(0, (sT1.item.relMinutes - eT1.item.relMinutes) / 60);
  }
  if (eT2 && sT2) {
    effectiveHours += Math.max(0, (sT2.item.relMinutes - eT2.item.relMinutes) / 60);
  }

  const estadoAsistencia: DayEvaluationResult['estadoAsistencia'] =
    netTardiness > 0 ? 'LATE' : rawTardiness > 0 ? 'TOLERANCE' : 'PUNCTUAL';

  const recalculationChanges = evaluatedPunches
    .filter((e) => e.changed)
    .map((e) => ({
      punchId: e.id,
      previousEstado: e.previous_estado_validez,
      newEstado: e.estado_validez,
      motivo: e.motivo_descarte,
      ventana: e.ventana_asignada,
    }));

  return {
    fecha: fechaYmd,
    evaluatedPunches,
    t1In: eT1 ? eT1.item.limaTime : null,
    t1Out: sT1 ? sT1.item.limaTime : null,
    t2In: eT2 ? eT2.item.limaTime : null,
    t2Out: sT2 ? sT2.item.limaTime : null,
    rawTardinessMinutes: rawTardiness,
    netTardinessMinutes: netTardiness,
    earlyExitMinutes,
    effectiveHours: Number(effectiveHours.toFixed(2)),
    estadoAsistencia,
    recalculationChanges,
  };
}

export async function getActiveReglasAsistencia(
  readDevReglas?: () => ReglasAsistenciaConfig | null
): Promise<ReglasAsistenciaConfig> {
  if (isPostgresConfigured()) {
    try {
      const r = await pgQuery<ReglasAsistenciaConfig>(
        `SELECT id, nombre, rebote_minutos, salida_criterio, tolerancia_entrada_min,
                tolerancia_salida_min, redondeo_minutos, redondeo_modo, ventanas_default_json,
                activo, updated_by, updated_at
         FROM reglas_asistencia
         WHERE activo = TRUE
         ORDER BY updated_at DESC
         LIMIT 1`
      );
      if (r.rows[0]) {
        return {
          ...DEFAULT_REGLAS_ASISTENCIA,
          ...r.rows[0],
        };
      }
    } catch {}
  }

  if (readDevReglas) {
    const devCfg = readDevReglas();
    if (devCfg) {
      return { ...DEFAULT_REGLAS_ASISTENCIA, ...devCfg };
    }
  }
  return { ...DEFAULT_REGLAS_ASISTENCIA };
}

// ===========================================================================
// REGLAS DE ESTADO DIARIO DRAC (faltas, impuntualidad y justificaciones)
// ===========================================================================
export type JustificationKind = 'VACATION' | 'LICENSE' | 'COMMISSION' | 'PAPELETA';

export interface DayJustification {
  kind: JustificationKind;
  code: string;
  label: string;
}

export type DailyEstado =
  | 'PUNCTUAL'
  | 'TOLERANCE'
  | 'LATE'
  | 'ABSENT'
  | 'INCOMPLETE'
  | 'VACATION'
  | 'LICENSE'
  | 'COMMISSION'
  | 'OUTING_PERMISSION'
  | 'WORK_ON_REST_DAY';

export interface DailyStatusResult {
  estado: DailyEstado;
  rawTardinessMinutes: number;
  netTardinessMinutes: number;
  tienePapeleta: boolean;
  papeletaCode: string | null;
  esVacaciones: boolean;
  observaciones: string | null;
}

/** Papeletas que justifican: aprobadas o ya ejecutadas (no pendientes, rechazadas ni anuladas). */
export const PAPELETA_JUSTIFY_STATUSES = [
  'APPROVED', 'IN_OUTING', 'COMPLETED', 'AUTORIZADA_JEFE', 'VALIDADA_RRHH',
  'SALIDA_EFECTUADA', 'RETORNO_REGISTRADO', 'APROBADA', 'EMITIDA',
];
/** Vacaciones que justifican: aprobadas por RRHH o en adelante. */
export const VACATION_JUSTIFY_STATUSES = ['APROBADA_RRHH', 'APROBADA', 'PROGRAMADA', 'EN_CURSO', 'FINALIZADA'];
/** Encargaturas / memorandos vigentes o cumplidos (no pendientes ni anulados). */
export const ENCARGATURA_JUSTIFY_STATUSES = ['VIGENTE', 'FINALIZADA'];

const sameWorker = (recId: unknown, recDni: unknown, emp: { id: string; dni: string }) =>
  (recId && String(recId) === String(emp.id)) || (recDni && emp.dni && String(recDni) === String(emp.dni));

const inRange = (fecha: string, start?: string | null, end?: string | null) =>
  Boolean(start) && String(start).slice(0, 10) <= fecha && (!end || fecha <= String(end).slice(0, 10));

/**
 * Busca el documento que justifica la asistencia del trabajador en la fecha.
 * Prioridad: vacaciones > licencia > comisión de servicios (memorándum) > papeleta.
 */
export function findDayJustification(
  emp: { id: string; dni: string },
  fecha: string,
  data: { papeletas?: any[]; vacaciones?: any[]; encargaturas?: any[]; memorandums?: any[] }
): DayJustification | null {
  const vac = (data.vacaciones || []).find(
    (v) => sameWorker(v.employee_id, v.employee_dni, emp) &&
      VACATION_JUSTIFY_STATUSES.includes(String(v.status || '').toUpperCase()) &&
      inRange(fecha, v.start_date, v.end_date)
  );
  if (vac) return { kind: 'VACATION', code: String(vac.code || vac.id), label: `Vacaciones ${vac.code || ''}`.trim() };

  const encs = (data.encargaturas || []).filter(
    (e) => sameWorker(e.titular_employee_id, e.titular_dni, emp) &&
      ENCARGATURA_JUSTIFY_STATUSES.includes(String(e.status || '').toUpperCase()) &&
      inRange(fecha, e.start_date, e.end_date)
  );
  const docLabel = (e: any) => `${e.document_type || 'Documento'} ${e.document_number || ''}`.trim();
  const encVac = encs.find((e) => String(e.motivo).toUpperCase() === 'VACACIONES');
  if (encVac) return { kind: 'VACATION', code: String(encVac.document_number || encVac.id), label: `Vacaciones (${docLabel(encVac)})` };
  const encLic = encs.find((e) => ['LICENCIA', 'PERMISO', 'OTRO'].includes(String(e.motivo).toUpperCase()));
  if (encLic) return { kind: 'LICENSE', code: String(encLic.document_number || encLic.id), label: `Licencia (${docLabel(encLic)})` };
  // Memorándum de comisión de servicios (viaje fuera de la sede, en la provincia u otras provincias), registrado por RRHH.
  const mem = (data.memorandums || []).find(
    (mm) => sameWorker(mm.employee_id, mm.employee_dni, emp) &&
      String(mm.status || '').toUpperCase() === 'VIGENTE' &&
      inRange(fecha, mm.fecha_inicio, mm.fecha_fin)
  );
  if (mem) {
    const ambito = String(mem.ambito || '') === 'OTRA_PROVINCIA' ? 'otra provincia' : 'dentro de la provincia';
    return {
      kind: 'COMMISSION',
      code: String(mem.numero_memorandum || mem.code || mem.id),
      label: `Comisión de servicios: ${mem.numero_memorandum || mem.code} – ${mem.destino || ''} (${ambito})`.trim(),
    };
  }
  const encCom = encs.find((e) => ['COMISION_SERVICIOS', 'TRABAJO_FUERA_SEDE'].includes(String(e.motivo).toUpperCase()));
  if (encCom) return { kind: 'COMMISSION', code: String(encCom.document_number || encCom.id), label: `Comisión de servicios (${docLabel(encCom)})` };

  const pap = (data.papeletas || []).find(
    (pp) => sameWorker(pp.employee_id, pp.employee_dni, emp) &&
      String(pp.fecha || '').slice(0, 10) === fecha &&
      PAPELETA_JUSTIFY_STATUSES.includes(String(pp.status || '').toUpperCase())
  );
  if (pap) return { kind: 'PAPELETA', code: String(pap.code || pap.id), label: `Papeleta ${pap.code || ''}`.trim() };
  return null;
}

const DAY_CODES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** Día laborable según el horario (working_days). Sin días definidos se usa lunes a viernes (valor por defecto del esquema). */
export function isScheduledWorkingDay(schedule: ShiftScheduleRule, fechaYmd: string): boolean {
  const configured = Array.isArray(schedule.working_days) && schedule.working_days.length > 0
    ? schedule.working_days.map((d) => String(d).toUpperCase().slice(0, 3))
    : ['MON', 'TUE', 'WED', 'THU', 'FRI'];
  const dow = new Date(`${fechaYmd}T12:00:00-05:00`).getUTCDay();
  return configured.includes(DAY_CODES[dow]);
}

/**
 * Resuelve el estado final del día:
 *  - Sin marcaciones (jornada concluida): FALTA, salvo documento que lo justifique.
 *  - Solo entrada o solo salida (jornada concluida): IMPUNTUAL (INCOMPLETE), salvo papeleta.
 *  - Vacaciones, licencias y comisiones justifican el día completo.
 *  - La tolerancia se descuenta de la tardanza (cálculo del motor).
 * Devuelve null cuando todavía no corresponde registrar nada (día en curso sin marcas o día no laborable sin marcas).
 */
export function resolveDailyStatus(params: {
  fecha: string;
  schedule: ShiftScheduleRule;
  rules: ReglasAsistenciaConfig;
  evaluation: DayEvaluationResult;
  justification: DayJustification | null;
  nowMs?: number;
}): DailyStatusResult | null {
  const { fecha, schedule, rules, evaluation: ev, justification: j } = params;
  const base = {
    rawTardinessMinutes: ev.rawTardinessMinutes,
    netTardinessMinutes: ev.netTardinessMinutes,
    tienePapeleta: j?.kind === 'PAPELETA',
    papeletaCode: j?.kind === 'PAPELETA' ? j.code : null,
    esVacaciones: j?.kind === 'VACATION',
  };
  const zero = { rawTardinessMinutes: 0, netTardinessMinutes: 0 };
  const hasAnyValid = Boolean(ev.t1In || ev.t1Out || ev.t2In || ev.t2Out);
  const timeState = (): DailyEstado =>
    ev.estadoAsistencia === 'LATE' ? 'LATE' : ev.estadoAsistencia === 'TOLERANCE' ? 'TOLERANCE' : 'PUNCTUAL';

  if (!isScheduledWorkingDay(schedule, fecha)) {
    if (!hasAnyValid) return null;
    return { ...base, ...zero, estado: 'WORK_ON_REST_DAY', observaciones: 'Marcación en día no laborable según su horario' };
  }

  if (j && j.kind !== 'PAPELETA') {
    return { ...base, ...zero, estado: j.kind, observaciones: j.label };
  }

  // ¿Terminó la jornada? (fin del último turno + margen de salida configurado)
  const t1 = schedule.turno1;
  const t2 = schedule.turno2;
  const startMin = toMinutes(t1?.start_time || '00:00');
  let endMin = toMinutes((t2 || t1)?.end_time || '23:59');
  if (t1?.is_overnight || t2?.is_overnight || endMin <= startMin) endMin += 1440;
  const exitAfter = Number(rules.ventanas_default_json?.exit_after_min ?? 240);
  const closeMs = limaDateMidnightToUtcMs(fecha) + (endMin + exitAfter) * 60000;
  const dayClosed = (params.nowMs ?? Date.now()) >= closeMs;

  if (!hasAnyValid) {
    if (!dayClosed) return null;
    if (j) return { ...base, ...zero, estado: 'OUTING_PERMISSION', observaciones: `Ausencia justificada con ${j.label}` };
    return { ...base, ...zero, estado: 'ABSENT', observaciones: 'Falta: no registró marcaciones válidas' };
  }

  const missing: string[] = [];
  if (!ev.t1In) missing.push('entrada T1');
  if (!ev.t1Out) missing.push('salida T1');
  if (t2 && !ev.t2In) missing.push('entrada T2');
  if (t2 && !ev.t2Out) missing.push('salida T2');

  if (missing.length > 0) {
    if (!dayClosed) return { ...base, estado: timeState(), observaciones: 'Jornada en curso' };
    if (j) return { ...base, estado: 'OUTING_PERMISSION', observaciones: `Falta ${missing.join(', ')}; justificado con ${j.label}` };
    return { ...base, estado: 'INCOMPLETE', observaciones: `Impuntual: falta ${missing.join(', ')}` };
  }

  return { ...base, estado: timeState(), observaciones: j ? `Con ${j.label}` : null };
}

export interface LocalCalculatorDeps {
  getEmployees: () => any[];
  getAttendance: () => any[];
  saveAttendance: (list: any[]) => void;
  getAllPunches: () => any[];
  savePunches?: (list: any[]) => void;
  getReglas?: () => ReglasAsistenciaConfig | null;
  getScheduleForEmployee?: (employeeId: string, fechaYmd: string) => ShiftScheduleRule | null;
  appendAudit?: (entry: Record<string, any>) => void;
  /** A5: devuelve true si la fecha pertenece a un periodo cerrado (no se recalcula). */
  isDateClosed?: (fechaYmd: string) => boolean;
  /** Documento que justifica el día (papeleta, vacaciones, licencia, comisión). */
  getJustification?: (emp: { id: string; dni: string }, fechaYmd: string) => DayJustification | null;
}

/**
 * Los trabajadores se registran desde la pantalla en el almacenamiento JSON; en modo PostgreSQL
 * se copian a la tabla trabajadores la primera vez que se calcula su asistencia (sin inventar datos).
 */
export async function ensureTrabajadorInPostgres(employeeId: string, deps?: LocalCalculatorDeps): Promise<void> {
  const exists = await pgQuery<{ id: string }>('SELECT id FROM trabajadores WHERE id = $1 LIMIT 1', [employeeId]);
  if (exists.rows.length > 0 || !deps) return;
  const emp: any = deps.getEmployees().find((e: any) => String(e.id) === String(employeeId));
  if (!emp || !emp.dni) return;
  const nombres = String(emp.first_name || '').trim() || String(emp.dni);
  const paterno = String(emp.apellido_paterno || emp.last_name || '').trim();
  await pgQuery(
    `INSERT INTO trabajadores (id, codigo_drac, dni, nombres, apellido_paterno, apellido_materno, email, cargo_nombre, regimen_laboral, condicion_laboral)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (id) DO NOTHING`,
    [
      String(emp.id),
      String(emp.codigo_trabajador || emp.dni),
      String(emp.dni),
      nombres,
      paterno,
      String(emp.apellido_materno || ''),
      emp.email || null,
      emp.position || emp.cargo || null,
      emp.regimen_laboral || null,
      emp.condicion_laboral || null,
    ]
  );
}

/**
 * Consolida días completos (con o sin marcaciones) para generar faltas,
 * impuntualidades y justificaciones. Respeta periodos cerrados.
 */
export async function consolidateAttendanceDays(
  pairs: Array<{ employeeId: string; fecha: string }>,
  localFallback?: LocalCalculatorDeps
): Promise<number> {
  return recalculateAttendanceForPunches([], localFallback, pairs);
}

/**
 * Recalcula validez de marcaciones por ventana y consolida la fila de asistencia del día
 * en PostgreSQL o en el almacenamiento local de desarrollo.
 */
export async function recalculateAttendanceForPunches(
  punches: AttendancePunchInput[],
  localFallback?: LocalCalculatorDeps,
  extraPairs: Array<{ employeeId: string; fecha: string }> = []
): Promise<number> {
  const affectedPairs = new Map<string, { employeeId: string; fecha: string }>();

  for (const p of punches) {
    if (!p.employee_id) continue;
    const ms = parseTimestampToUtcMs(p.timestamp);
    if (!Number.isFinite(ms)) continue;
    const parts = utcMsToLimaParts(ms);
    affectedPairs.set(`${p.employee_id}::${parts.fecha}`, { employeeId: p.employee_id, fecha: parts.fecha });
    // Si marca de madrugada (00:00-09:00 Lima), también revisar la jornada previa por turnos nocturnos
    if (parts.minutesFromMidnight < 540) {
      const prevFecha = utcMsToLimaParts(ms - 24 * 60 * 60 * 1000).fecha;
      affectedPairs.set(`${p.employee_id}::${prevFecha}`, { employeeId: p.employee_id, fecha: prevFecha });
    }
  }

  // Días a consolidar aunque no tengan marcaciones (faltas / justificaciones).
  for (const pair of extraPairs) {
    if (pair.employeeId && pair.fecha) affectedPairs.set(`${pair.employeeId}::${pair.fecha}`, pair);
  }

  // A5: nunca recalcular días de periodos cerrados (planilla ya emitida).
  if (localFallback?.isDateClosed) {
    for (const [key, pair] of [...affectedPairs.entries()]) {
      if (localFallback.isDateClosed(pair.fecha)) affectedPairs.delete(key);
    }
  }

  if (affectedPairs.size === 0) return 0;

  const reglas = await getActiveReglasAsistencia(localFallback?.getReglas);
  let recalculated = 0;

  if (isPostgresConfigured()) {
    for (const { employeeId, fecha } of affectedPairs.values()) {
      try {
        await ensureTrabajadorInPostgres(employeeId, localFallback);
        const empRes = await pgQuery(
          `SELECT t.id, t.dni, t.codigo_drac,
                  d.nombre AS dependencia_nombre,
                  dir.nombre AS direccion_nombre,
                  a.nombre AS area_nombre,
                  COALESCE(c.nombre, t.cargo_nombre) AS cargo_nombre
           FROM trabajadores t
           LEFT JOIN dependencias d ON d.id = t.dependencia_id
           LEFT JOIN direcciones dir ON dir.id = t.direccion_organo_id
           LEFT JOIN areas_oficinas a ON a.id = t.area_id
           LEFT JOIN cargos c ON c.id = t.cargo_id
           WHERE t.id = $1
           LIMIT 1`,
          [employeeId]
        );
        if (empRes.rows.length === 0) continue;
        const emp = empRes.rows[0];

        const schRes = await pgQuery(
          `SELECT h.id AS horario_id, h.nombre AS horario_name,
                  t1.hora_inicio AS t1_in, t1.hora_fin AS t1_out,
                  t1.window_entry_start AS t1_win_in, t1.window_exit_limit AS t1_win_out,
                  COALESCE(t1.tolerancia_minutos, $3) AS t1_tol,
                  COALESCE(t1.tolerancia_salida_minutos, $4) AS t1_tol_out,
                  COALESCE(t1.is_overnight, FALSE) AS t1_overnight,
                  t2.hora_inicio AS t2_in, t2.hora_fin AS t2_out,
                  t2.window_entry_start AS t2_win_in, t2.window_exit_limit AS t2_win_out,
                  COALESCE(t2.tolerancia_minutos, $3) AS t2_tol,
                  COALESCE(t2.tolerancia_salida_minutos, $4) AS t2_tol_out,
                  COALESCE(t2.is_overnight, FALSE) AS t2_overnight,
                h.working_days
           FROM asignacion_horarios ah
           JOIN horarios h ON h.id = ah.horario_id
           LEFT JOIN turnos t1 ON t1.id = h.turno1_id
           LEFT JOIN turnos t2 ON t2.id = h.turno2_id
           WHERE ah.trabajador_id = $1
             AND ah.fecha_inicio <= $2::date
             AND (ah.fecha_fin IS NULL OR ah.fecha_fin >= $2::date)
             AND COALESCE(ah.activo, TRUE) = TRUE
        ORDER BY ah.fecha_inicio DESC
           LIMIT 1`,
          [employeeId, fecha, reglas.tolerancia_entrada_min, reglas.tolerancia_salida_min]
        );

        const rowSch = schRes.rows[0];
        const schedule: ShiftScheduleRule = rowSch
          ? {
              horario_id: rowSch.horario_id,
              horario_name: rowSch.horario_name,
            working_days: Array.isArray(rowSch.working_days) ? rowSch.working_days : null,
              turno1: rowSch.t1_in
                ? {
                    start_time: String(rowSch.t1_in).slice(0, 8),
                    end_time: String(rowSch.t1_out).slice(0, 8),
                    window_entry_start: rowSch.t1_win_in ? String(rowSch.t1_win_in).slice(0, 8) : null,
                    window_exit_limit: rowSch.t1_win_out ? String(rowSch.t1_win_out).slice(0, 8) : null,
                    tolerance_minutes: Number(rowSch.t1_tol),
                    tolerance_exit_minutes: Number(rowSch.t1_tol_out),
                    is_overnight: Boolean(rowSch.t1_overnight),
                  }
                : null,
              turno2: rowSch.t2_in
                ? {
                    start_time: String(rowSch.t2_in).slice(0, 8),
                    end_time: String(rowSch.t2_out).slice(0, 8),
                    window_entry_start: rowSch.t2_win_in ? String(rowSch.t2_win_in).slice(0, 8) : null,
                    window_exit_limit: rowSch.t2_win_out ? String(rowSch.t2_win_out).slice(0, 8) : null,
                    tolerance_minutes: Number(rowSch.t2_tol),
                    tolerance_exit_minutes: Number(rowSch.t2_tol_out),
                    is_overnight: Boolean(rowSch.t2_overnight),
                  }
                : null,
            }
          : {
          // Sin horario asignado: no se inventa una jornada (regla: no generar datos ficticios).
          // El motor deja las marcaciones en PENDIENTE_REVISION con motivo SIN_TURNO_ASIGNADO.
          horario_id: null,
          horario_name: null,
          no_shift: true,
          turno1: null,
          turno2: null,
        };

        const isOvernight = Boolean(schedule.turno1?.is_overnight || schedule.turno2?.is_overnight);
        const dayStartIso = new Date(limaDateMidnightToUtcMs(fecha)).toISOString();
        const dayEndIso = new Date(
          limaDateMidnightToUtcMs(fecha) + (isOvernight ? 36 : 24) * 60 * 60 * 1000
        ).toISOString();

        const dayPunchesRes = await pgQuery<{
          id: string;
          employee_id: string | null;
          timestamp: string;
          estado_validez: string | null;
          motivo_descarte: string | null;
          ventana_asignada: string | null;
        }>(
          `SELECT id, employee_id, timestamp, estado_validez, motivo_descarte, ventana_asignada
           FROM marcaciones_raw
           WHERE employee_id = $1
             AND timestamp >= $2::timestamptz
             AND timestamp < $3::timestamptz
           ORDER BY timestamp ASC, id ASC`,
          [employeeId, dayStartIso, dayEndIso]
        );

        if (dayPunchesRes.rows.length === 0 && schedule.no_shift) continue;

        const evaluation = evaluateDayPunchesValidity(fecha, dayPunchesRes.rows, schedule, reglas);

        for (const ev of evaluation.evaluatedPunches) {
          if (!ev.changed && !ev.previous_estado_validez) {
            // primera evaluación
          }
          if (ev.changed || ev.previous_estado_validez === 'PENDIENTE' || !ev.previous_estado_validez) {
            await pgQuery(
              `UPDATE marcaciones_raw
               SET estado_validez = $1,
                   motivo_descarte = $2,
                   ventana_asignada = $3,
                   recalculada_en = CURRENT_TIMESTAMP,
                   validation_status = CASE WHEN $1 = 'VALIDA' THEN 'VALIDA' ELSE validation_status END,
                   processed = ($1 = 'VALIDA'),
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $4`,
              [ev.estado_validez, ev.motivo_descarte, ev.ventana_asignada, ev.id]
            );
          }
        }

        if (evaluation.recalculationChanges.some((c) => c.previousEstado && c.previousEstado !== 'PENDIENTE')) {
          localFallback?.appendAudit?.({
            action: 'RECALCULO_MARCACION_VENTANA',
            module: 'ASISTENCIA',
            username: 'MOTOR_REGLAS_DRAC',
            details: `Recálculo automático en ${fecha} para trabajador ${emp.dni}: ${evaluation.recalculationChanges
              .map((c) => `${c.punchId}:${c.previousEstado}->${c.newEstado}(${c.motivo || 'OK'})`)
              .join(', ')}`,
            timestamp: new Date().toISOString(),
          });
        }

        if (schedule.no_shift) continue;

        const justification =
          localFallback?.getJustification?.({ id: employeeId, dni: String(emp.dni || '') }, fecha) || null;
        const daily = resolveDailyStatus({ fecha, schedule, rules: reglas, evaluation, justification });
        if (!daily) continue;

        const attId = `att-${employeeId}-${fecha}`;
        await pgQuery(
          `INSERT INTO asistencias (
             id, trabajador_id, dni, codigo_drac, dependencia_nombre, direccion_nombre,
             area_nombre, cargo_nombre, fecha, horario_id, t1_ingreso, t1_salida,
             t2_ingreso, t2_salida, minutos_tardanza, minutos_tardanza_neto,
             horas_efectivas, estado, tiene_papeleta, es_dia_vacaciones, observaciones,
             updated_by_origin, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9::date, $10, $11::time, $12::time,
             $13::time, $14::time, $15, $16,
             $17, $18, $19, $20, $21,
             'SERVER', CURRENT_TIMESTAMP
           )
           ON CONFLICT (trabajador_id, fecha) DO UPDATE SET
             t1_ingreso = EXCLUDED.t1_ingreso,
             t1_salida = EXCLUDED.t1_salida,
             t2_ingreso = EXCLUDED.t2_ingreso,
             t2_salida = EXCLUDED.t2_salida,
             minutos_tardanza = EXCLUDED.minutos_tardanza,
             minutos_tardanza_neto = EXCLUDED.minutos_tardanza_neto,
             horas_efectivas = EXCLUDED.horas_efectivas,
             estado = EXCLUDED.estado,
             tiene_papeleta = EXCLUDED.tiene_papeleta,
             es_dia_vacaciones = EXCLUDED.es_dia_vacaciones,
             observaciones = EXCLUDED.observaciones,
             record_version = asistencias.record_version + 1,
             updated_at = CURRENT_TIMESTAMP`,
          [
            attId,
            employeeId,
            emp.dni || '',
            emp.codigo_drac || null,
            emp.dependencia_nombre || null,
            emp.direccion_nombre || null,
            emp.area_nombre || null,
            emp.cargo_nombre || null,
            fecha,
            schedule.horario_id || null,
            evaluation.t1In,
            evaluation.t1Out,
            evaluation.t2In,
            evaluation.t2Out,
            daily.rawTardinessMinutes,
            daily.netTardinessMinutes,
            evaluation.effectiveHours,
            daily.estado,
            daily.tienePapeleta,
            daily.esVacaciones,
            daily.observaciones,
          ]
        );
        recalculated += 1;
      } catch (err: any) {
        console.warn('[ATTENDANCE CALC PG]', err?.message);
      }
    }
    return recalculated;
  }

  // Modo desarrollo sin PostgreSQL
  if (localFallback) {
    const employees = localFallback.getEmployees();
    const attendance = localFallback.getAttendance();
    const allPunches = localFallback.getAllPunches();
    let punchesMutated = false;

    for (const { employeeId, fecha } of affectedPairs.values()) {
      const emp = employees.find((e) => e.id === employeeId);
      if (!emp) continue;

      const schedule: ShiftScheduleRule = localFallback.getScheduleForEmployee?.(employeeId, fecha) || {
          // Sin horario asignado: no se inventa una jornada (regla: no generar datos ficticios).
          // El motor deja las marcaciones en PENDIENTE_REVISION con motivo SIN_TURNO_ASIGNADO.
          horario_id: null,
          horario_name: null,
          no_shift: true,
          turno1: null,
          turno2: null,
        };

      const isOvernight = Boolean(schedule.turno1?.is_overnight || schedule.turno2?.is_overnight);
      const dayStartMs = limaDateMidnightToUtcMs(fecha);
      const dayEndMs = dayStartMs + (isOvernight ? 36 : 24) * 60 * 60 * 1000;

      const dayPunches = allPunches.filter((p) => {
        if (p.employee_id !== employeeId) return false;
        const ms = parseTimestampToUtcMs(p.timestamp);
        if (Number.isFinite(ms)) {
          return ms >= dayStartMs && ms < dayEndMs;
        }
        return p.fecha === fecha || String(p.timestamp || '').startsWith(fecha);
      });

      if (dayPunches.length === 0 && schedule.no_shift) continue;

      const evaluation = evaluateDayPunchesValidity(fecha, dayPunches, schedule, reglas);
      const evalById = new Map(evaluation.evaluatedPunches.map((ev) => [ev.id, ev]));
      const nowIso = new Date().toISOString();

      for (let i = 0; i < allPunches.length; i++) {
        const ev = evalById.get(allPunches[i].id);
        if (!ev) continue;
        const hadPrevRealEstado =
          allPunches[i].estado_validez &&
          allPunches[i].estado_validez !== 'PENDIENTE';
        if (ev.changed || allPunches[i].estado_validez !== ev.estado_validez || !allPunches[i].recalculada_en) {
          allPunches[i] = {
            ...allPunches[i],
            estado_validez: ev.estado_validez,
            motivo_descarte: ev.motivo_descarte,
            ventana_asignada: ev.ventana_asignada,
            recalculada_en: nowIso,
            processed: ev.estado_validez === 'VALIDA',
            validation_status:
              ev.estado_validez === 'VALIDA'
                ? 'VALIDA'
                : allPunches[i].validation_status || 'VALIDA',
          };
          punchesMutated = true;

          if (hadPrevRealEstado && ev.changed) {
            dracRealtimeBus.emit('drac_change', {
              tipo: 'MARCACION_RECALCULADA',
              table: 'marcaciones_raw',
              operation: 'UPDATE',
              id: allPunches[i].id,
              seq_id: allPunches[i].seq_id,
              device_sn: allPunches[i].device_sn,
              employee_code: allPunches[i].employee_code,
              estado_validez: ev.estado_validez,
              motivo_descarte: ev.motivo_descarte,
              ventana_asignada: ev.ventana_asignada,
              vinculo_estado: allPunches[i].vinculo_estado || 'VINCULADO',
              timestamp: allPunches[i].timestamp,
            });
          }
        }
      }

      if (evaluation.recalculationChanges.some((c) => c.previousEstado && c.previousEstado !== 'PENDIENTE')) {
        localFallback.appendAudit?.({
          action: 'RECALCULO_MARCACION_VENTANA',
          module: 'ASISTENCIA',
          username: 'MOTOR_REGLAS_DRAC',
          details: `Recálculo automático en ${fecha} para ${emp.dni}: ${evaluation.recalculationChanges
            .map((c) => `${c.punchId}:${c.previousEstado}->${c.newEstado}(${c.motivo || 'OK'})`)
            .join(', ')}`,
          timestamp: nowIso,
        });
      }

      if (schedule.no_shift) continue;

    const justification =
      localFallback.getJustification?.({ id: String(emp.id), dni: String(emp.dni || '') }, fecha) || null;
    const daily = resolveDailyStatus({ fecha, schedule, rules: reglas, evaluation, justification });
    if (!daily) continue;

      const attId = `att-${employeeId}-${fecha}`;
      const idx = attendance.findIndex((a) => a.employee_id === employeeId && a.fecha === fecha);
      const record = {
        ...(idx >= 0 ? attendance[idx] : {}),
        id: idx >= 0 ? attendance[idx].id : attId,
        employee_id: emp.id,
        employee_dni: emp.dni,
        employee_codigo_drac: emp.codigo_trabajador || null,
        employee_name: `${emp.first_name || ''} ${emp.last_name || ''}`.trim(),
        dependencia_name: normalizeInstitutionalName(emp.dependencia_name || ''),
        direccion_organo_name: normalizeInstitutionalName(emp.direccion_organo_name || ''),
        area_name: normalizeInstitutionalName(emp.area_name || ''),
        cargo_name: normalizeInstitutionalName(emp.position || emp.cargo || ''),
        fecha,
        horario_name: schedule.horario_name || null,
        t1_scheduled_in: schedule.turno1?.start_time.slice(0, 5) || null,
        t1_scheduled_out: schedule.turno1?.end_time.slice(0, 5) || null,
        t1_real_in: evaluation.t1In || undefined,
        t1_real_out: evaluation.t1Out || undefined,
        t1_tardiness_minutes: evaluation.rawTardinessMinutes,
        t2_scheduled_in: schedule.turno2?.start_time.slice(0, 5),
        t2_scheduled_out: schedule.turno2?.end_time.slice(0, 5),
        t2_real_in: evaluation.t2In || undefined,
        t2_real_out: evaluation.t2Out || undefined,
        total_tardiness_minutes: daily.rawTardinessMinutes,
        tolerance_applied_minutes: reglas.tolerancia_entrada_min,
        net_tardiness_minutes: daily.netTardinessMinutes,
        total_effective_hours: evaluation.effectiveHours,
        status: daily.estado,
      has_papeleta: daily.tienePapeleta,
      papeleta_code: daily.papeletaCode,
      is_vacation_day: daily.esVacaciones,
      observations: daily.observaciones,
        updated_at: nowIso,
      };

      if (idx >= 0) attendance[idx] = record;
      else attendance.unshift(record);
      recalculated += 1;

      dracRealtimeBus.emit('drac_change', {
        tipo: 'ASISTENCIA_ACTUALIZADA',
        table: 'asistencias',
        operation: idx >= 0 ? 'UPDATE' : 'INSERT',
        id: record.id,
        employee_code: emp.zkteco_pin || emp.dni,
        timestamp: record.updated_at,
      });
    }

    if (punchesMutated && localFallback.savePunches) {
      localFallback.savePunches(allPunches);
    }
    if (recalculated > 0) {
      localFallback.saveAttendance(attendance);
    }
  }

  return recalculated;
}
