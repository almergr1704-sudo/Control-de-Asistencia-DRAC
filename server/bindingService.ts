import { BiometricDeviceUser } from '../src/types';
import { parseTimestampToUtcMs } from './attendanceCalculator';

export interface TemporalBinding extends BiometricDeviceUser {
  vigente_desde: string;
  vigente_hasta?: string | null;
  migrado_desde_sn?: string | null;
  migrado_en?: string | null;
}

export interface BindingResolutionResult {
  employee: any | null;
  binding: TemporalBinding | null;
  vinculo_estado: 'VINCULADO' | 'SIN_VINCULAR';
  ambiguous: boolean;
  reason?: string;
}

function normSn(sn?: string | null): string {
  return String(sn || '').trim().toUpperCase();
}

function normPin(pin?: string | null): string {
  return String(pin || '').trim();
}

export function isTimestampWithinBinding(
  punchTsMs: number,
  vigenteDesdeIso?: string | null,
  vigenteHastaIso?: string | null
): boolean {
  if (!Number.isFinite(punchTsMs)) return false;
  const fromMs = vigenteDesdeIso ? Date.parse(vigenteDesdeIso) : 0;
  const toMs = vigenteHastaIso ? Date.parse(vigenteHastaIso) : Infinity;
  if (Number.isFinite(fromMs) && punchTsMs < fromMs) return false;
  if (Number.isFinite(toMs) && punchTsMs >= toMs) return false;
  return true;
}

export function hasOverlappingBindingRange(
  bindings: TemporalBinding[],
  deviceSn: string,
  pin: string,
  vigenteDesdeIso: string,
  vigenteHastaIso: string | null | undefined,
  excludeBindingId?: string
): TemporalBinding | null {
  const cleanSn = normSn(deviceSn);
  const cleanPin = normPin(pin);
  const newStart = Date.parse(vigenteDesdeIso);
  const newEnd = vigenteHastaIso ? Date.parse(vigenteHastaIso) : Infinity;
  if (!Number.isFinite(newStart)) return null;

  for (const b of bindings) {
    if (!b.employee_id) continue;
    if (excludeBindingId && b.id === excludeBindingId) continue;
    if (normSn(b.device_sn) !== cleanSn || normPin(b.pin) !== cleanPin) continue;

    const bStart = Date.parse(b.vigente_desde || b.linked_at || '1970-01-01T00:00:00Z');
    const bEnd = b.vigente_hasta ? Date.parse(b.vigente_hasta) : Infinity;

    // Intervalos semiabiertos [start, end) se solapan si startA < endB && startB < endA
    if (newStart < bEnd && bStart < newEnd) {
      return b;
    }
  }
  return null;
}

/**
 * Resuelve la vinculación PIN -> trabajador vigente EN LA FECHA EXACTA de la marcación.
 * Nunca reescribe ni interpreta marcaciones históricas fuera del rango [vigente_desde, vigente_hasta).
 */
export function resolveBindingAtTimestamp(
  bindings: TemporalBinding[],
  employees: any[],
  deviceSn: string,
  pin: string,
  punchTimestampIso: string
): BindingResolutionResult {
  const cleanSn = normSn(deviceSn);
  const cleanPin = normPin(pin);
  if (!cleanPin) {
    return { employee: null, binding: null, vinculo_estado: 'SIN_VINCULAR', ambiguous: false };
  }

  const tsMs = parseTimestampToUtcMs(punchTimestampIso);

  // 1. Buscar vinculación explícita por (device_sn, pin) cuya vigencia cubra el instante de la marcación
  const temporalMatches = bindings
    .filter((b) => {
      if (normSn(b.device_sn) !== cleanSn || normPin(b.pin) !== cleanPin) return false;
      if (!b.employee_id) return false;
      return isTimestampWithinBinding(tsMs, b.vigente_desde || b.linked_at || '1970-01-01T00:00:00Z', b.vigente_hasta);
    })
    .sort((a, b) => Date.parse(b.vigente_desde || '') - Date.parse(a.vigente_desde || ''));

  if (temporalMatches.length > 0) {
    const activeBinding = temporalMatches[0];
    const emp = employees.find((e) => e.id === activeBinding.employee_id) || null;
    if (emp) {
      return {
        employee: emp,
        binding: activeBinding,
        vinculo_estado: 'VINCULADO',
        ambiguous: false,
      };
    }
  }

  // Si existen vinculaciones históricas cerradas o futuras para (device_sn, pin) pero NINGUNA cubre el instante:
  // No usar heurística sobre employees; queda SIN_VINCULAR en bandeja RRHH.
  const anyBindingRecordForPin = bindings.some(
    (b) => normSn(b.device_sn) === cleanSn && normPin(b.pin) === cleanPin
  );
  if (anyBindingRecordForPin) {
    return {
      employee: null,
      binding: null,
      vinculo_estado: 'SIN_VINCULAR',
      ambiguous: false,
      reason: 'Sin vinculación vigente en la fecha de esta marcación.',
    };
  }

  // 2. Solo si nunca existió vinculación para (device_sn, pin), fallback estricto cuando hay coincidencia inequívoca
  const empMatches = employees.filter(
    (e) =>
      String(e.zkteco_pin || '').trim() === cleanPin ||
      String(e.biometric_user_id || '').trim() === cleanPin ||
      String(e.dni || '').trim() === cleanPin ||
      String(e.codigo_trabajador || '').trim() === cleanPin
  );

  if (empMatches.length === 1) {
    return {
      employee: empMatches[0],
      binding: null,
      vinculo_estado: 'VINCULADO',
      ambiguous: false,
    };
  }

  if (empMatches.length > 1) {
    return {
      employee: null,
      binding: null,
      vinculo_estado: 'SIN_VINCULAR',
      ambiguous: true,
      reason: `Múltiples trabajadores (${empMatches.length}) comparten el PIN/código ${cleanPin}.`,
    };
  }

  return {
    employee: null,
    binding: null,
    vinculo_estado: 'SIN_VINCULAR',
    ambiguous: false,
    reason: 'PIN no vinculado a ningún trabajador institucional.',
  };
}

/**
 * Reasigna un PIN creando una nueva fila vigente desde `effectiveFromIso`
 * y cerrando la vinculación activa anterior (`vigente_hasta = effectiveFromIso`),
 * conservando intactos el historial y las marcaciones anteriores.
 */
export function reassignPinWithHistory(params: {
  bindings: TemporalBinding[];
  deviceSn: string;
  pin: string;
  newEmployee: any;
  effectiveFromIso: string;
  operatorName: string;
  observations?: string | null;
}): {
  ok: true;
  bindings: TemporalBinding[];
  closedBinding: TemporalBinding | null;
  createdBinding: TemporalBinding;
} | {
  ok: false;
  status: number;
  message: string;
  conflict?: TemporalBinding;
} {
  const cleanSn = normSn(params.deviceSn);
  const cleanPin = normPin(params.pin);
  const effectiveMs = Date.parse(params.effectiveFromIso);
  if (!Number.isFinite(effectiveMs)) {
    return { ok: false, status: 400, message: 'Fecha de vigencia inválida.' };
  }

  const nextBindings = params.bindings.map((b) => ({ ...b }));
  let closedBinding: TemporalBinding | null = null;

  // Buscar vinculación activa actual (vigente_hasta == null) para (device_sn, pin)
  const activeIdx = nextBindings.findIndex(
    (b) =>
      normSn(b.device_sn) === cleanSn &&
      normPin(b.pin) === cleanPin &&
      Boolean(b.employee_id) &&
      !b.vigente_hasta
  );

  let sourceTemplate: Partial<TemporalBinding> = {};
  if (activeIdx >= 0) {
    const active = nextBindings[activeIdx];
    sourceTemplate = active;
    const activeFromMs = Date.parse(active.vigente_desde || active.linked_at || '1970-01-01T00:00:00Z');
    if (effectiveMs <= activeFromMs) {
      return {
        ok: false,
        status: 409,
        message: `La fecha de vigencia (${params.effectiveFromIso}) debe ser posterior al inicio del vínculo actual (${active.vigente_desde}).`,
        conflict: active,
      };
    }
    closedBinding = {
      ...active,
      vigente_hasta: params.effectiveFromIso,
      unlinked_at: params.effectiveFromIso,
      updated_at: new Date().toISOString(),
    };
    // Guardar copia histórica cerrada con ID único para que no sea sobrescrita
    if (!active.id.includes('__hist_')) {
      closedBinding.id = `${cleanSn}__${cleanPin}__hist_${activeFromMs}`;
    }
    nextBindings[activeIdx] = closedBinding;
  } else {
    const baseUser = nextBindings.find((b) => normSn(b.device_sn) === cleanSn && normPin(b.pin) === cleanPin);
    if (baseUser) sourceTemplate = baseUser;
  }

  // Verificar que no exista otro rango histórico solapado con [effectiveFromIso, infinity)
  const overlap = hasOverlappingBindingRange(
    nextBindings,
    cleanSn,
    cleanPin,
    params.effectiveFromIso,
    null
  );
  if (overlap) {
    return {
      ok: false,
      status: 409,
      message: `El rango de vigencia se solapa con la vinculación existente de ${overlap.employee_full_name || overlap.employee_id} (${overlap.vigente_desde} - ${overlap.vigente_hasta || 'vigente'}).`,
      conflict: overlap,
    };
  }

  const nowIso = new Date().toISOString();
  const fullName = `${params.newEmployee.first_name || ''} ${params.newEmployee.last_name || ''}`.trim();

  // Remover fila placeholder sin trabajador para dejar la activa limpia con el id canónico
  const placeholderIdx = nextBindings.findIndex(
    (b) => b.id === `${cleanSn}__${cleanPin}` && !b.employee_id
  );
  if (placeholderIdx >= 0) {
    nextBindings.splice(placeholderIdx, 1);
  }

  const createdBinding: TemporalBinding = {
    ...(sourceTemplate as TemporalBinding),
    id: `${cleanSn}__${cleanPin}`,
    device_id: sourceTemplate.device_id || 'dev-01',
    device_sn: cleanSn,
    device_name: sourceTemplate.device_name || cleanSn,
    pin: cleanPin,
    source_method: sourceTemplate.source_method || 'MANUAL',
    source_scope: sourceTemplate.source_scope || 'DIRECT_CLOCK',
    available_fields: sourceTemplate.available_fields || ['pin'],
    present_on_device: sourceTemplate.present_on_device ?? true,
    first_seen_at: sourceTemplate.first_seen_at || nowIso,
    last_queried_at: sourceTemplate.last_queried_at || nowIso,
    link_status: 'VINCULADO',
    link_type: 'VINCULADO',
    employee_id: params.newEmployee.id,
    employee_codigo_drac: params.newEmployee.codigo_trabajador || null,
    employee_dni: params.newEmployee.dni || null,
    employee_full_name: fullName,
    employee_dependencia_name: params.newEmployee.dependencia_name || null,
    employee_area_name: params.newEmployee.area_name || null,
    employee_cargo_name: params.newEmployee.position || params.newEmployee.cargo || null,
    observations: params.observations ?? sourceTemplate.observations ?? null,
    linked_by: params.operatorName,
    linked_at: nowIso,
    unlinked_at: null,
    vigente_desde: params.effectiveFromIso,
    vigente_hasta: null,
    updated_at: nowIso,
  };

  nextBindings.unshift(createdBinding);

  return {
    ok: true,
    bindings: nextBindings,
    closedBinding,
    createdBinding,
  };
}

/**
 * Al vincular un PIN, asigna ÚNICAMENTE marcaciones en estado `SIN_VINCULAR` (o sin trabajador)
 * cuyo timestamp esté dentro del rango `[vigenteDesdeIso, vigenteHastaIso)`.
 */
export function assignUnlinkedPunchesInRange(params: {
  punches: any[];
  deviceSn: string;
  pin: string;
  employee: any;
  vigenteDesdeIso: string;
  vigenteHastaIso?: string | null;
  operatorName: string;
}): {
  updatedPunches: any[];
  touchedPunches: any[];
} {
  const cleanSn = normSn(params.deviceSn);
  const cleanPin = normPin(params.pin);
  const fullName = `${params.employee.first_name || ''} ${params.employee.last_name || ''}`.trim();
  const nowIso = new Date().toISOString();
  const touchedPunches: any[] = [];

  const updatedPunches = params.punches.map((p) => {
    const pSn = normSn(p.device_sn);
    const pPin = normPin(p.employee_code || p.employee_dni || p.pin);
    const isUnlinked = p.vinculo_estado === 'SIN_VINCULAR' || !p.employee_id;
    if (pSn !== cleanSn || pPin !== cleanPin || !isUnlinked) {
      return p;
    }

    const tsMs = parseTimestampToUtcMs(p.timestamp);
    if (!isTimestampWithinBinding(tsMs, params.vigenteDesdeIso, params.vigenteHastaIso)) {
      return p;
    }

    const updated = {
      ...p,
      employee_id: params.employee.id,
      employee_dni: params.employee.dni,
      employee_codigo_drac: params.employee.codigo_trabajador || null,
      employee_name: fullName,
      dependencia_name: params.employee.dependencia_name || null,
      area_name: params.employee.area_name || null,
      vinculo_estado: 'VINCULADO',
      linked_at: nowIso,
      linked_by: params.operatorName,
      updated_at: nowIso,
    };
    touchedPunches.push(updated);
    return updated;
  });

  return { updatedPunches, touchedPunches };
}

/**
 * Migra los vínculos activos de un reloj reemplazado (`source_sn`) a un reloj nuevo (`target_sn`)
 * a partir de `effectiveFromIso`, conservando intacto todo el historial del reloj anterior.
 */
export function migrateDeviceBindings(params: {
  bindings: TemporalBinding[];
  sourceSn: string;
  targetSn: string;
  targetDeviceId: string;
  targetDeviceName: string;
  effectiveFromIso: string;
  operatorName: string;
  closeSourceBindings?: boolean;
}): {
  bindings: TemporalBinding[];
  migratedCount: number;
  skippedOverlapCount: number;
  createdBindings: TemporalBinding[];
} {
  const srcSn = normSn(params.sourceSn);
  const dstSn = normSn(params.targetSn);
  const nowIso = new Date().toISOString();
  const nextBindings = params.bindings.map((b) => ({ ...b }));
  const createdBindings: TemporalBinding[] = [];
  let migratedCount = 0;
  let skippedOverlapCount = 0;

  const activeSourceBindings = nextBindings.filter(
    (b) => normSn(b.device_sn) === srcSn && Boolean(b.employee_id) && !b.vigente_hasta
  );

  for (const src of activeSourceBindings) {
    const overlap = hasOverlappingBindingRange(
      nextBindings,
      dstSn,
      src.pin,
      params.effectiveFromIso,
      null
    );
    if (overlap) {
      skippedOverlapCount += 1;
      continue;
    }

    const newBinding: TemporalBinding = {
      ...src,
      id: `${dstSn}__${src.pin}`,
      device_id: params.targetDeviceId,
      device_sn: dstSn,
      device_name: params.targetDeviceName || dstSn,
      vigente_desde: params.effectiveFromIso,
      vigente_hasta: null,
      migrado_desde_sn: srcSn,
      migrado_en: nowIso,
      linked_by: params.operatorName,
      linked_at: nowIso,
      unlinked_at: null,
      updated_at: nowIso,
    };

    if (params.closeSourceBindings) {
      const idx = nextBindings.findIndex((b) => b.id === src.id);
      if (idx >= 0) {
        nextBindings[idx] = {
          ...nextBindings[idx],
          vigente_hasta: params.effectiveFromIso,
          updated_at: nowIso,
        };
      }
    }

    nextBindings.push(newBinding);
    createdBindings.push(newBinding);
    migratedCount += 1;
  }

  return {
    bindings: nextBindings,
    migratedCount,
    skippedOverlapCount,
    createdBindings,
  };
}
