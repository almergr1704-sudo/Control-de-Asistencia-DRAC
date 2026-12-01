import http from 'http';
import express from 'express';
import { beforeEach, describe, expect, it } from 'vitest';
import { signAuthJwt } from '../server/authRoutes';
import {
  DEFAULT_REGLAS_ASISTENCIA,
  recalculateAttendanceForPunches,
  type ReglasAsistenciaConfig,
} from '../server/attendanceCalculator';
import {
  assignUnlinkedPunchesInRange,
  migrateDeviceBindings,
  reassignPinWithHistory,
  resolveBindingAtTimestamp,
  type TemporalBinding,
} from '../server/bindingService';
import {
  checkAdmsRateLimit,
  createIsolatedAdmsApp,
  isIpAllowed,
  normalizeClientIp,
  resetAdmsRateLimiterForTests,
  validateAdmsPayloadBody,
  validateAdmsRequestAccess,
  type AdmsDeviceDescriptor,
  type AdmsRejectedEventRecord,
} from '../server/admsSecurity';
import { registerMarcacionesRoutes } from '../server/marcacionesRoutes';
import { dracRealtimeBus } from '../server/pgAdapter';
import { deduplicatePunches } from '../src/hooks/useRealtime';
import type { BiometricDeviceUser } from '../src/types';

function makeAdminJwt(): string {
  return signAuthJwt({
    sub: 'usr-admin',
    username: 'admin_drac',
    email: 'admin@drac.gob.pe',
    trabajador_id: 'emp-admin',
    roles: ['SUPER_ADMIN'],
    primary_role: 'SUPER_ADMIN',
    jti: 'jti-test-admin',
    token_version: 1,
  });
}

async function startTestServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('A1-A4 Integración núcleo de marcaciones (cursores, recálculo, vinculación temporal y seguridad ADMS)', () => {
  beforeEach(() => {
    delete process.env.DATABASE_URL;
    delete process.env.PGHOST;
    process.env.NODE_ENV = 'test';
    resetAdmsRateLimiterForTests();
  });

  it('A1: Colector offline sube marcación antigua después de marcaciones nuevas y el cliente web recibe todas sin perder ninguna vía seq_id + overlap', async () => {
    let punches: any[] = [];
    let employees: any[] = [
      {
        id: 'emp-01',
        dni: '44556677',
        codigo_trabajador: 'DRAC-001',
        first_name: 'Juan',
        last_name: 'Pérez',
        dependencia_name: 'Sede Central - DRAC Cajamarca',
        area_name: 'Oficina de Informática',
        zkteco_pin: '101',
      },
    ];
    let devices: any[] = [
      {
        id: 'dev-01',
        serial_number: 'ZKDRAC001',
        name: 'Reloj Sede Central',
        ip_address: '10.10.1.50',
        status: 'ONLINE',
        habilitado: true,
        adms_habilitado: true,
        modo_captura: 'TCP_POLLING',
      },
    ];
    let deviceUsers: BiometricDeviceUser[] = [];
    let attendance: any[] = [];
    let reglas: ReglasAsistenciaConfig = { ...DEFAULT_REGLAS_ASISTENCIA };
    const audits: any[] = [];

    const app = express();
    app.use(express.json());
    registerMarcacionesRoutes(app, {
      readPunches: () => punches,
      writePunches: (l) => { punches = l; },
      readEmployees: () => employees,
      readDevices: () => devices,
      writeDevices: (l) => { devices = l; },
      readDeviceUsers: () => deviceUsers,
      writeDeviceUsers: (l) => { deviceUsers = l; },
      readAttendance: () => attendance,
      writeAttendance: (l) => { attendance = l; },
      readReglas: () => reglas,
      writeReglas: (r) => { reglas = r; },
      appendAudit: (e) => audits.push(e),
    });

    const srv = await startTestServer(app);
    const adminJwt = makeAdminJwt();
    try {
      // 1. Llega primero una marcación de las 10:00 (collector online)
      const batch1 = await fetch(`${srv.baseUrl}/api/marcaciones/batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          marcaciones: [
            {
              device_sn: 'ZKDRAC001',
              employee_code: '101',
              timestamp: '2026-08-12 10:00:00',
              source: 'TCP',
            },
          ],
        }),
      });
      const b1Json: any = await batch1.json();
      expect(batch1.status).toBe(200);
      expect(b1Json.nuevas).toBe(1);

      // Cliente web realiza carga inicial y guarda cursor numérico seq_id (= 1)
      const sync1 = await fetch(`${srv.baseUrl}/api/marcaciones?limit=200`, {
        headers: { Authorization: `Bearer ${adminJwt}` },
      });
      const s1Json: any = await sync1.json();
      expect(s1Json.cursor_type).toBe('seq_id');
      expect(s1Json.cursor).toBe(1);
      let clientList = deduplicatePunches(s1Json.data, []);
      expect(clientList).toHaveLength(1);

      // 2. Horas después, un colector offline sube una marcación ANTIGUA (07:30) con timestamp anterior a la de 10:00
      const batch2 = await fetch(`${srv.baseUrl}/api/marcaciones/batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          marcaciones: [
            {
              device_sn: 'ZKDRAC001',
              employee_code: '101',
              timestamp: '2026-08-12 07:30:00',
              source: 'TCP',
            },
            // Reenvío duplicado de 10:00 por ventana de solape del colector -> servidor lo deduplica
            {
              device_sn: 'ZKDRAC001',
              employee_code: '101',
              timestamp: '2026-08-12 10:00:00',
              source: 'TCP',
            },
          ],
        }),
      });
      const b2Json: any = await batch2.json();
      expect(b2Json.nuevas).toBe(1);
      expect(b2Json.duplicadas).toBe(1);

      // 3. Cliente web resincroniza usando su último cursor (1) + overlap=25
      const sync2 = await fetch(`${srv.baseUrl}/api/marcaciones?cursor=${s1Json.cursor}&overlap=25&limit=200`, {
        headers: { Authorization: `Bearer ${adminJwt}` },
      });
      const s2Json: any = await sync2.json();
      expect(s2Json.cursor).toBe(2);
      clientList = deduplicatePunches(s2Json.data, clientList);

      // Debe contener AMBAS marcaciones sin duplicados y ordenadas de más reciente (10:00) a más antigua (07:30)
      expect(clientList).toHaveLength(2);
      expect(clientList[0].hora).toBe('10:00:00');
      expect(clientList[1].hora).toBe('07:30:00');
      expect(clientList[1].estado_validez).toBe('VALIDA');
    } finally {
      await srv.close();
    }
  });

  it('A2: Llegada tardía de marcación previa recalcula la jornada completa, audita RECALCULO_MARCACION_VENTANA y emite MARCACION_RECALCULADA en WS bus', async () => {
    let punches: any[] = [
      {
        id: 'p-later',
        seq_id: 1,
        device_sn: 'ZKDRAC001',
        employee_id: 'emp-01',
        employee_code: '101',
        employee_dni: '44556677',
        timestamp: '2026-08-12T08:22:00-05:00',
        estado_validez: 'VALIDA',
        ventana_asignada: 'ENTRADA_T1',
        motivo_descarte: null,
        vinculo_estado: 'VINCULADO',
      },
      {
        id: 'p-earlier-offline',
        seq_id: 2,
        device_sn: 'ZKDRAC001',
        employee_id: 'emp-01',
        employee_code: '101',
        employee_dni: '44556677',
        timestamp: '2026-08-12T07:56:00-05:00',
        estado_validez: 'PENDIENTE',
        ventana_asignada: null,
        motivo_descarte: null,
        vinculo_estado: 'VINCULADO',
      },
    ];
    let attendance: any[] = [];
    const audits: any[] = [];
    const emittedEvents: any[] = [];

    const listener = (evt: any) => emittedEvents.push(evt);
    dracRealtimeBus.on('drac_change', listener);

    try {
      await recalculateAttendanceForPunches(
        [{ employee_id: 'emp-01', timestamp: '2026-08-12T07:56:00-05:00' }],
        {
          getEmployees: () => [
            {
              id: 'emp-01',
              dni: '44556677',
              first_name: 'Juan',
              last_name: 'Pérez',
              zkteco_pin: '101',
            },
          ],
          getAttendance: () => attendance,
          saveAttendance: (l) => { attendance = l; },
          getAllPunches: () => punches,
          savePunches: (l) => { punches = l; },
          appendAudit: (e) => audits.push(e),
        }
      );

      expect(punches.find((p) => p.id === 'p-earlier-offline')?.estado_validez).toBe('VALIDA');
      expect(punches.find((p) => p.id === 'p-later')?.estado_validez).toBe('DESCARTADA');
      expect(punches.find((p) => p.id === 'p-later')?.motivo_descarte).toBe('MARCACION_POSTERIOR_EN_VENTANA');
      expect(audits.some((a) => a.action === 'RECALCULO_MARCACION_VENTANA')).toBe(true);
      expect(
        emittedEvents.some(
          (e) =>
            e.tipo === 'MARCACION_RECALCULADA' &&
            e.id === 'p-later' &&
            e.estado_validez === 'DESCARTADA'
        )
      ).toBe(true);
    } finally {
      dracRealtimeBus.off('drac_change', listener);
    }
  });

  it('A3: Vinculación temporal PIN -> trabajador respeta rangos [vigente_desde, vigente_hasta), bloquea solapamientos y migra vínculos entre relojes', () => {
    const empA = { id: 'emp-a', dni: '11111111', first_name: 'Ana', last_name: 'Díaz' };
    const empB = { id: 'emp-b', dni: '22222222', first_name: 'Luis', last_name: 'Rojas' };
    const employees = [empA, empB];

    const initialBindings: TemporalBinding[] = [
      {
        id: 'ZK01__50',
        device_id: 'dev-01',
        device_sn: 'ZK01',
        device_name: 'Reloj 01',
        pin: '50',
        source_method: 'MANUAL',
        source_scope: 'DIRECT_CLOCK',
        available_fields: ['pin'],
        present_on_device: true,
        first_seen_at: '2026-01-01T00:00:00Z',
        last_queried_at: '2026-01-01T00:00:00Z',
        link_status: 'VINCULADO',
        employee_id: 'emp-a',
        employee_full_name: 'Ana Díaz',
        vigente_desde: '2026-01-01T00:00:00-05:00',
        vigente_hasta: null,
      },
    ];

    // Intentar reasignar con fecha anterior o igual al inicio actual -> 409 solapamiento
    const conflict = reassignPinWithHistory({
      bindings: initialBindings,
      deviceSn: 'ZK01',
      pin: '50',
      newEmployee: empB,
      effectiveFromIso: '2026-01-01T00:00:00-05:00',
      operatorName: 'admin',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.status).toBe(409);

    // Reasignar correctamente a empB desde el 2026-07-01
    const reassigned = reassignPinWithHistory({
      bindings: initialBindings,
      deviceSn: 'ZK01',
      pin: '50',
      newEmployee: empB,
      effectiveFromIso: '2026-07-01T00:00:00-05:00',
      operatorName: 'admin',
    });
    expect(reassigned.ok).toBe(true);
    if (!reassigned.ok) return;

    // Marcación de junio pertenece a empA; marcación de julio pertenece a empB; marcación de 2025 antes de vigencia queda SIN_VINCULAR
    const juneRes = resolveBindingAtTimestamp(reassigned.bindings, employees, 'ZK01', '50', '2026-06-15T08:00:00-05:00');
    const julyRes = resolveBindingAtTimestamp(reassigned.bindings, employees, 'ZK01', '50', '2026-07-05T08:00:00-05:00');
    const pre2025 = resolveBindingAtTimestamp(reassigned.bindings, employees, 'ZK01', '50', '2025-12-20T08:00:00-05:00');

    expect(juneRes.vinculo_estado).toBe('VINCULADO');
    expect(juneRes.employee?.id).toBe('emp-a');
    expect(julyRes.vinculo_estado).toBe('VINCULADO');
    expect(julyRes.employee?.id).toBe('emp-b');
    expect(pre2025.vinculo_estado).toBe('SIN_VINCULAR');
    expect(pre2025.employee).toBeNull();

    // Asignación retroactiva acotada: solo toca marcaciones SIN_VINCULAR dentro del rango, jamás reescribe vinculadas
    const { updatedPunches, touchedPunches } = assignUnlinkedPunchesInRange({
      punches: [
        { id: 'p-old-linked', device_sn: 'ZK01', employee_code: '50', employee_id: 'emp-a', vinculo_estado: 'VINCULADO', timestamp: '2026-06-10T08:00:00-05:00' },
        { id: 'p-new-unlinked', device_sn: 'ZK01', employee_code: '50', employee_id: null, vinculo_estado: 'SIN_VINCULAR', timestamp: '2026-07-10T08:00:00-05:00' },
        { id: 'p-before-range', device_sn: 'ZK01', employee_code: '50', employee_id: null, vinculo_estado: 'SIN_VINCULAR', timestamp: '2026-06-25T08:00:00-05:00' },
      ],
      deviceSn: 'ZK01',
      pin: '50',
      employee: empB,
      vigenteDesdeIso: '2026-07-01T00:00:00-05:00',
      vigenteHastaIso: null,
      operatorName: 'rrhh',
    });
    expect(touchedPunches).toHaveLength(1);
    expect(touchedPunches[0].id).toBe('p-new-unlinked');
    expect(updatedPunches.find((p) => p.id === 'p-old-linked')?.employee_id).toBe('emp-a');
    expect(updatedPunches.find((p) => p.id === 'p-before-range')?.vinculo_estado).toBe('SIN_VINCULAR');

    // Migración por reemplazo de reloj conserva intacto ZK01 y copia vínculo activo a ZK02
    const migrated = migrateDeviceBindings({
      bindings: reassigned.bindings,
      sourceSn: 'ZK01',
      targetSn: 'ZK02',
      targetDeviceId: 'dev-02',
      targetDeviceName: 'Reloj Nuevo 02',
      effectiveFromIso: '2026-08-01T00:00:00-05:00',
      operatorName: 'admin',
      closeSourceBindings: false,
    });
    expect(migrated.migratedCount).toBe(1);
    expect(migrated.createdBindings[0].device_sn).toBe('ZK02');
    expect(migrated.createdBindings[0].employee_id).toBe('emp-b');
    expect(migrated.createdBindings[0].migrado_desde_sn).toBe('ZK01');
  });

  it('A4: Seguridad ADMS (SN registrado, dispositivo habilitado, adms_habilitado, IP whitelist, payload malformado, rate limit, app aislada y collector lease)', async () => {
    let rejectedEvents: AdmsRejectedEventRecord[] = [];
    const devRejectedStore = {
      read: () => rejectedEvents,
      write: (list: AdmsRejectedEventRecord[]) => { rejectedEvents = list; },
    };

    const devices: AdmsDeviceDescriptor[] = [
      {
        id: 'dev-ok',
        serial_number: 'ZKALLOW01',
        name: 'Reloj Autorizado',
        status: 'ONLINE',
        habilitado: true,
        adms_habilitado: true,
        ips_permitidas: ['10.10.1.50', '192.168.5.*'],
      },
      {
        id: 'dev-disabled',
        serial_number: 'ZKDISABLED',
        name: 'Reloj Deshabilitado',
        status: 'INACTIVE',
        habilitado: false,
        adms_habilitado: true,
      },
      {
        id: 'dev-noadms',
        serial_number: 'ZKNOADMS',
        name: 'Reloj Sin ADMS',
        status: 'ONLINE',
        habilitado: true,
        adms_habilitado: false,
      },
    ];

    expect(normalizeClientIp('::ffff:10.10.1.50')).toBe('10.10.1.50');
    expect(isIpAllowed('192.168.5.44', ['192.168.5.*'])).toBe(true);
    expect(isIpAllowed('172.16.0.9', ['10.10.1.50'])).toBe(false);

    const unknownSn = await validateAdmsRequestAccess({
      sn: 'ZKINTRUSO',
      clientIp: '10.10.1.50',
      endpoint: '/iclock/cdata',
      getDevices: () => devices,
      devRejectedStore,
    });
    expect(unknownSn.allowed).toBe(false);
    if (!unknownSn.allowed) expect(unknownSn.motivo).toBe('SN_NO_REGISTRADO');

    const disabledRes = await validateAdmsRequestAccess({
      sn: 'ZKDISABLED',
      clientIp: '10.10.1.50',
      endpoint: '/iclock/cdata',
      getDevices: () => devices,
      devRejectedStore,
    });
    expect(disabledRes.allowed).toBe(false);
    if (!disabledRes.allowed) expect(disabledRes.motivo).toBe('DISPOSITIVO_DESHABILITADO');

    const noAdmsRes = await validateAdmsRequestAccess({
      sn: 'ZKNOADMS',
      clientIp: '10.10.1.50',
      endpoint: '/iclock/cdata',
      getDevices: () => devices,
      devRejectedStore,
    });
    expect(noAdmsRes.allowed).toBe(false);
    if (!noAdmsRes.allowed) expect(noAdmsRes.motivo).toBe('ADMS_DESHABILITADO');

    const badIpRes = await validateAdmsRequestAccess({
      sn: 'ZKALLOW01',
      clientIp: '181.65.10.10',
      endpoint: '/iclock/cdata',
      getDevices: () => devices,
      devRejectedStore,
    });
    expect(badIpRes.allowed).toBe(false);
    if (!badIpRes.allowed) expect(badIpRes.motivo).toBe('IP_NO_AUTORIZADA');

    const okRes = await validateAdmsRequestAccess({
      sn: 'ZKALLOW01',
      clientIp: '::ffff:192.168.5.22',
      endpoint: '/iclock/cdata',
      getDevices: () => devices,
      devRejectedStore,
    });
    expect(okRes.allowed).toBe(true);

    // Payload malformado
    const malformed = validateAdmsPayloadBody('BASURA_SIN_FORMATO_NI_TABS', { table: 'ATTLOG' });
    expect(malformed.ok).toBe(false);
    const validAttlog = validateAdmsPayloadBody('101\t2026-08-12 08:05:10\t0\t1', { table: 'ATTLOG' });
    expect(validAttlog.ok).toBe(true);

    // Rate limit burst
    for (let i = 0; i < 3; i++) {
      expect(checkAdmsRateLimit('TEST_SN::1.2.3.4', 3, 60_000).allowed).toBe(true);
    }
    expect(checkAdmsRateLimit('TEST_SN::1.2.3.4', 3, 60_000).allowed).toBe(false);

    // Auditoría debe haber registrado los 4 rechazos anteriores
    expect(rejectedEvents.length).toBeGreaterThanOrEqual(4);

    // App aislada ADMS solo expone /iclock/* y rechaza el resto con 404
    const isolatedApp = createIsolatedAdmsApp({
      handleGetCdata: (_req, res) => res.status(200).send('OK'),
      handleGetCdataPhp: (_req, res) => res.status(200).send('OK'),
      handleGetRequest: (_req, res) => res.status(200).send('OK'),
      handlePostCdata: (_req, res) => res.status(200).send('OK: 1'),
      handlePostCdataPhp: (_req, res) => res.status(200).send('OK: 1'),
    });
    const admsSrv = await startTestServer(isolatedApp);
    try {
      const apiProbe = await fetch(`${admsSrv.baseUrl}/api/employees`);
      expect(apiProbe.status).toBe(404);
      const iclockProbe = await fetch(`${admsSrv.baseUrl}/iclock/cdata?SN=ZKALLOW01`);
      expect(iclockProbe.status).toBe(200);
    } finally {
      await admsSrv.close();
    }

    // Collector Lease exclusivo + liberación por RRHH
    let leaseDevices: any[] = [
      {
        id: 'dev-lease-1',
        serial_number: 'ZKLEASE01',
        name: 'Reloj Lease',
        status: 'ONLINE',
      },
    ];
    const mainApp = express();
    mainApp.use(express.json());
    registerMarcacionesRoutes(mainApp, {
      readPunches: () => [],
      writePunches: () => {},
      readEmployees: () => [],
      readDevices: () => leaseDevices,
      writeDevices: (l) => { leaseDevices = l; },
      readDeviceUsers: () => [],
      readAttendance: () => [],
      writeAttendance: () => {},
      readRejectedAdms: () => rejectedEvents,
    });
    const mainSrv = await startTestServer(mainApp);
    const adminJwt = makeAdminJwt();
    try {
      const claimA = await fetch(`${mainSrv.baseUrl}/api/devices/dev-lease-1/claim-lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
        body: JSON.stringify({ collector_id: 'colector-sede-01', ttl_seconds: 120 }),
      });
      expect(claimA.status).toBe(200);

      const claimB = await fetch(`${mainSrv.baseUrl}/api/devices/dev-lease-1/claim-lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
        body: JSON.stringify({ collector_id: 'colector-backup-02', ttl_seconds: 120 }),
      });
      expect(claimB.status).toBe(409);

      const release = await fetch(`${mainSrv.baseUrl}/api/devices/dev-lease-1/reassign-collector`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
        body: JSON.stringify({ collector_id: null }),
      });
      expect(release.status).toBe(200);

      const claimBAfterRelease = await fetch(`${mainSrv.baseUrl}/api/devices/dev-lease-1/claim-lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
        body: JSON.stringify({ collector_id: 'colector-backup-02', ttl_seconds: 120 }),
      });
      expect(claimBAfterRelease.status).toBe(200);
    } finally {
      await mainSrv.close();
    }
  });
});
