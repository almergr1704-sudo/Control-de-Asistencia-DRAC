import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REGLAS_ASISTENCIA,
  evaluateDayPunchesValidity,
  roundMinutes,
  type PunchCandidateInput,
  type ReglasAsistenciaConfig,
  type ShiftScheduleRule,
} from '../server/attendanceCalculator';

const SPLIT_SCHEDULE: ShiftScheduleRule = {
  horario_id: 'hor-admin',
  horario_name: 'Administrativo Partido DRAC',
  turno1: {
    start_time: '08:00:00',
    end_time: '13:00:00',
    window_entry_start: '07:00:00',
    window_exit_limit: '13:45:00',
    tolerance_minutes: 10,
    tolerance_exit_minutes: 0,
    is_overnight: false,
  },
  turno2: {
    start_time: '14:30:00',
    end_time: '17:30:00',
    window_entry_start: '13:45:00',
    window_exit_limit: '21:00:00',
    tolerance_minutes: 10,
    tolerance_exit_minutes: 0,
    is_overnight: false,
  },
};

function punch(
  id: string,
  ts: string,
  extra: Partial<PunchCandidateInput> = {}
): PunchCandidateInput {
  return {
    id,
    employee_id: 'emp-01',
    timestamp: ts,
    punch_state: 0,
    punch_type: 'CHECK_IN',
    ...extra,
  };
}

describe('A2 Motor determinístico de validez y reglas de asistencia', () => {
  it('1. Regla anti-rebote: descarta marcaciones con menos de N minutos respecto a la previa aceptada', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('p1', '2026-08-12T07:55:00-05:00'),
        punch('p2', '2026-08-12T07:55:45-05:00'),
        punch('p3', '2026-08-12T07:56:50-05:00'),
      ],
      SPLIT_SCHEDULE,
      { ...DEFAULT_REGLAS_ASISTENCIA, rebote_minutos: 2 }
    );

    const p1 = res.evaluatedPunches.find((p) => p.id === 'p1')!;
    const p2 = res.evaluatedPunches.find((p) => p.id === 'p2')!;
    const p3 = res.evaluatedPunches.find((p) => p.id === 'p3')!;

    expect(p1.estado_validez).toBe('VALIDA');
    expect(p1.ventana_asignada).toBe('ENTRADA_T1');
    expect(p2.estado_validez).toBe('DESCARTADA');
    expect(p2.motivo_descarte).toBe('REBOTE');
    expect(p3.estado_validez).toBe('DESCARTADA');
    expect(p3.motivo_descarte).toBe('REBOTE');
  });

  it('2. Dos marcaciones dentro del mismo minuto: conserva la primera y descarta la segunda como REBOTE', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('p2', '2026-08-12T08:02:40-05:00'),
        punch('p1', '2026-08-12T08:02:05-05:00'),
      ],
      SPLIT_SCHEDULE
    );

    expect(res.evaluatedPunches[0].id).toBe('p1');
    expect(res.evaluatedPunches[0].estado_validez).toBe('VALIDA');
    expect(res.evaluatedPunches[1].id).toBe('p2');
    expect(res.evaluatedPunches[1].estado_validez).toBe('DESCARTADA');
    expect(res.evaluatedPunches[1].motivo_descarte).toBe('REBOTE');
  });

  it('3. Ventana de entrada: primera marcación es VALIDA y posteriores en ventana son DESCARTADA (MARCACION_POSTERIOR_EN_VENTANA)', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('p1', '2026-08-12T07:58:00-05:00'),
        punch('p2', '2026-08-12T08:15:00-05:00'),
        punch('p3', '2026-08-12T08:40:00-05:00'),
      ],
      SPLIT_SCHEDULE
    );

    expect(res.t1In).toBe('07:58:00');
    expect(res.evaluatedPunches[0].estado_validez).toBe('VALIDA');
    expect(res.evaluatedPunches[1]).toMatchObject({
      estado_validez: 'DESCARTADA',
      motivo_descarte: 'MARCACION_POSTERIOR_EN_VENTANA',
      ventana_asignada: 'ENTRADA_T1',
    });
    expect(res.evaluatedPunches[2]).toMatchObject({
      estado_validez: 'DESCARTADA',
      motivo_descarte: 'MARCACION_POSTERIOR_EN_VENTANA',
      ventana_asignada: 'ENTRADA_T1',
    });
  });

  it('4. Ventana de salida con salida_criterio=PRIMERA conserva la primera salida válida', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('in1', '2026-08-12T08:00:00-05:00'),
        punch('out1', '2026-08-12T13:02:00-05:00'),
        punch('out2', '2026-08-12T13:18:00-05:00'),
      ],
      SPLIT_SCHEDULE,
      { ...DEFAULT_REGLAS_ASISTENCIA, salida_criterio: 'PRIMERA' }
    );

    expect(res.t1Out).toBe('13:02:00');
    expect(res.evaluatedPunches.find((p) => p.id === 'out1')?.estado_validez).toBe('VALIDA');
    expect(res.evaluatedPunches.find((p) => p.id === 'out2')?.motivo_descarte).toBe(
      'MARCACION_POSTERIOR_EN_VENTANA'
    );
  });

  it('5. Ventana de salida con salida_criterio=ULTIMA elige la última salida y descarta la anterior', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('in1', '2026-08-12T08:00:00-05:00'),
        punch('out1', '2026-08-12T13:02:00-05:00'),
        punch('out2', '2026-08-12T13:20:00-05:00'),
      ],
      SPLIT_SCHEDULE,
      { ...DEFAULT_REGLAS_ASISTENCIA, salida_criterio: 'ULTIMA' }
    );

    expect(res.t1Out).toBe('13:20:00');
    expect(res.evaluatedPunches.find((p) => p.id === 'out1')).toMatchObject({
      estado_validez: 'DESCARTADA',
      motivo_descarte: 'MARCACION_ANTERIOR_EN_VENTANA',
      ventana_asignada: 'SALIDA_T1',
    });
    expect(res.evaluatedPunches.find((p) => p.id === 'out2')).toMatchObject({
      estado_validez: 'VALIDA',
      motivo_descarte: null,
      ventana_asignada: 'SALIDA_T1',
    });
  });

  it('6. Marcaciones fuera de todas las ventanas se conservan con estado DESCARTADA y motivo FUERA_DE_VENTANA', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('early', '2026-08-12T05:30:00-05:00'),
        punch('mid', '2026-08-12T11:10:00-05:00'),
        punch('late', '2026-08-12T22:45:00-05:00'),
      ],
      SPLIT_SCHEDULE
    );

    expect(res.evaluatedPunches).toHaveLength(3);
    for (const ev of res.evaluatedPunches) {
      expect(ev.estado_validez).toBe('DESCARTADA');
      expect(ev.motivo_descarte).toBe('FUERA_DE_VENTANA');
      expect(ev.ventana_asignada).toBeNull();
    }
  });

  it('7. Ignora punch_state/punch_type erróneos del reloj biométrico (resuelve solo por ventana del turno)', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('p1', '2026-08-12T07:55:00-05:00', { punch_state: 1, punch_type: 'CHECK_OUT' }),
        punch('p2', '2026-08-12T13:05:00-05:00', { punch_state: 0, punch_type: 'CHECK_IN' }),
      ],
      SPLIT_SCHEDULE
    );

    expect(res.evaluatedPunches[0]).toMatchObject({
      id: 'p1',
      estado_validez: 'VALIDA',
      ventana_asignada: 'ENTRADA_T1',
    });
    expect(res.evaluatedPunches[1]).toMatchObject({
      id: 'p2',
      estado_validez: 'VALIDA',
      ventana_asignada: 'SALIDA_T1',
    });
    expect(res.t1In).toBe('07:55:00');
    expect(res.t1Out).toBe('13:05:00');
  });

  it('8. Horario partido completo (T1 y T2): asigna las 4 ventanas y calcula horas efectivas exactas', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('p1', '2026-08-12T08:00:00-05:00'),
        punch('p2', '2026-08-12T13:00:00-05:00'),
        punch('p3', '2026-08-12T14:30:00-05:00'),
        punch('p4', '2026-08-12T17:30:00-05:00'),
      ],
      SPLIT_SCHEDULE
    );

    expect(res.t1In).toBe('08:00:00');
    expect(res.t1Out).toBe('13:00:00');
    expect(res.t2In).toBe('14:30:00');
    expect(res.t2Out).toBe('17:30:00');
    expect(res.effectiveHours).toBe(8);
    expect(res.estadoAsistencia).toBe('PUNCTUAL');
  });

  it('9. Turno nocturno que cruza medianoche (22:00 a 06:00): empareja salida del día siguiente en la misma jornada', () => {
    const nightSchedule: ShiftScheduleRule = {
      horario_id: 'hor-noche',
      horario_name: 'Guardia Nocturna DRAC',
      turno1: {
        start_time: '22:00:00',
        end_time: '06:00:00',
        window_entry_start: '21:00:00',
        window_exit_limit: '08:30:00',
        tolerance_minutes: 10,
        tolerance_exit_minutes: 0,
        is_overnight: true,
      },
      turno2: null,
    };

    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('night-in', '2026-08-12T21:55:00-05:00'),
        punch('night-out', '2026-08-13T06:05:00-05:00'),
      ],
      nightSchedule
    );

    expect(res.t1In).toBe('21:55:00');
    expect(res.t1Out).toBe('06:05:00');
    expect(res.evaluatedPunches[0].ventana_asignada).toBe('ENTRADA_T1');
    expect(res.evaluatedPunches[1].ventana_asignada).toBe('SALIDA_T1');
    expect(res.effectiveHours).toBeCloseTo(8.17, 2);
  });

  it('10. Trabajador sin turno asignado marca todas sus marcaciones como PENDIENTE_REVISION (SIN_TURNO_ASIGNADO)', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [punch('p1', '2026-08-12T08:05:00-05:00')],
      { no_shift: true, turno1: null, turno2: null }
    );

    expect(res.estadoAsistencia).toBe('PENDIENTE_REVISION');
    expect(res.evaluatedPunches[0]).toMatchObject({
      estado_validez: 'PENDIENTE_REVISION',
      motivo_descarte: 'SIN_TURNO_ASIGNADO',
      ventana_asignada: null,
    });
  });

  it('11. Tolerancia de entrada: dentro de tolerancia resulta TOLERANCE con 0 tardanza neta; excedida resulta LATE', () => {
    const withinTol = evaluateDayPunchesValidity(
      '2026-08-12',
      [punch('p1', '2026-08-12T08:08:00-05:00')],
      SPLIT_SCHEDULE
    );
    expect(withinTol.rawTardinessMinutes).toBe(8);
    expect(withinTol.netTardinessMinutes).toBe(0);
    expect(withinTol.estadoAsistencia).toBe('TOLERANCE');

    const overTol = evaluateDayPunchesValidity(
      '2026-08-12',
      [punch('p2', '2026-08-12T08:17:00-05:00')],
      SPLIT_SCHEDULE
    );
    expect(overTol.rawTardinessMinutes).toBe(17);
    expect(overTol.netTardinessMinutes).toBe(7);
    expect(overTol.estadoAsistencia).toBe('LATE');
  });

  it('12. Modos de redondeo de tardanza (NINGUNO, HACIA_ARRIBA, HACIA_ABAJO, MAS_CERCANO)', () => {
    expect(roundMinutes(12, 5, 'NINGUNO')).toBe(12);
    expect(roundMinutes(11, 5, 'HACIA_ARRIBA')).toBe(15);
    expect(roundMinutes(14, 5, 'HACIA_ABAJO')).toBe(10);
    expect(roundMinutes(13, 5, 'MAS_CERCANO')).toBe(15);
    expect(roundMinutes(12, 5, 'MAS_CERCANO')).toBe(10);

    const rules: ReglasAsistenciaConfig = {
      ...DEFAULT_REGLAS_ASISTENCIA,
      redondeo_minutos: 5,
      redondeo_modo: 'HACIA_ARRIBA',
      tolerancia_entrada_min: 10,
    };
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [punch('p1', '2026-08-12T08:11:00-05:00')],
      SPLIT_SCHEDULE,
      rules
    );
    expect(res.rawTardinessMinutes).toBe(15);
    expect(res.netTardinessMinutes).toBe(5);
  });

  it('13. Conversión explícita desde timestamp UTC a America/Lima (UTC-05:00 sin DST)', () => {
    // 13:05:00Z = 08:05:00 hora de Lima
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [punch('utc-in', '2026-08-12T13:05:00.000Z')],
      SPLIT_SCHEDULE
    );
    expect(res.t1In).toBe('08:05:00');
    expect(res.rawTardinessMinutes).toBe(5);
    expect(res.evaluatedPunches[0].limaDate).toBe('2026-08-12');
    expect(res.evaluatedPunches[0].limaTime).toBe('08:05:00');
  });

  it('14. Recálculo de día completo cuando colector offline sube más tarde una marcación más temprana', () => {
    // Primero solo llegó 08:20 y quedó marcada como VALIDA
    const initial = evaluateDayPunchesValidity(
      '2026-08-12',
      [punch('late-online', '2026-08-12T08:20:00-05:00')],
      SPLIT_SCHEDULE
    );
    expect(initial.t1In).toBe('08:20:00');
    expect(initial.evaluatedPunches[0].estado_validez).toBe('VALIDA');

    // Luego un colector offline sube 07:55 (anterior) y se reevalúa todo el día
    const recalc = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('late-online', '2026-08-12T08:20:00-05:00', {
          estado_validez: 'VALIDA',
          motivo_descarte: null,
          ventana_asignada: 'ENTRADA_T1',
        }),
        punch('earlier-offline', '2026-08-12T07:55:00-05:00', {
          estado_validez: 'PENDIENTE',
        }),
      ],
      SPLIT_SCHEDULE
    );

    expect(recalc.t1In).toBe('07:55:00');
    expect(recalc.estadoAsistencia).toBe('PUNCTUAL');
    expect(recalc.evaluatedPunches.find((p) => p.id === 'earlier-offline')?.estado_validez).toBe('VALIDA');
    const downgraded = recalc.evaluatedPunches.find((p) => p.id === 'late-online')!;
    expect(downgraded.estado_validez).toBe('DESCARTADA');
    expect(downgraded.motivo_descarte).toBe('MARCACION_POSTERIOR_EN_VENTANA');
    expect(downgraded.changed).toBe(true);
    expect(recalc.recalculationChanges.some((c) => c.punchId === 'late-online' && c.previousEstado === 'VALIDA' && c.newEstado === 'DESCARTADA')).toBe(true);
  });

  it('15. Salida anticipada antes del fin de jornada respeta tolerancia de salida', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('in1', '2026-08-12T08:00:00-05:00'),
        punch('out1', '2026-08-12T13:00:00-05:00'),
        punch('in2', '2026-08-12T14:30:00-05:00'),
        punch('out2', '2026-08-12T17:15:00-05:00'),
      ],
      SPLIT_SCHEDULE,
      { ...DEFAULT_REGLAS_ASISTENCIA, tolerancia_salida_min: 5 }
    );

    expect(res.earlyExitMinutes).toBe(10);
  });

  it('16. Modo salida_criterio=ULTIMA recalcula y promueve salida posterior cuando llega tardíamente', () => {
    const res = evaluateDayPunchesValidity(
      '2026-08-12',
      [
        punch('out-early', '2026-08-12T17:05:00-05:00', {
          estado_validez: 'VALIDA',
          ventana_asignada: 'SALIDA_T2',
          motivo_descarte: null,
        }),
        punch('out-later', '2026-08-12T17:42:00-05:00', {
          estado_validez: 'PENDIENTE',
        }),
      ],
      SPLIT_SCHEDULE,
      { ...DEFAULT_REGLAS_ASISTENCIA, salida_criterio: 'ULTIMA' }
    );

    expect(res.t2Out).toBe('17:42:00');
    expect(res.evaluatedPunches.find((p) => p.id === 'out-early')).toMatchObject({
      estado_validez: 'DESCARTADA',
      motivo_descarte: 'MARCACION_ANTERIOR_EN_VENTANA',
      changed: true,
    });
    expect(res.evaluatedPunches.find((p) => p.id === 'out-later')).toMatchObject({
      estado_validez: 'VALIDA',
      ventana_asignada: 'SALIDA_T2',
    });
  });
});
