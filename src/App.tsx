import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { AlertTriangle, RefreshCw, ShieldCheck, X } from 'lucide-react';
import {
  RoleType,
  Employee,
  Dependencia,
  DireccionOrgano,
  Area,
  Cargo,
  ResponsableDesignation,
  Turno,
  Horario,
  DispositivoZkTeco,
  MarcacionRaw,
  AsistenciaProcesada,
  PapeletaSalida,
  PapeletaAudit,
  PapeletaStatus,
  Vacacion,
  Encargatura,
  AuditLog,
  EmployeeAssignmentHistory,
} from './types';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import { LoginPage } from './components/auth/LoginPage';
import { UserProfileModal } from './components/auth/UserProfileModal';
import { ForcePasswordChangeModal } from './components/auth/ForcePasswordChangeModal';

import { OperationalDashboard } from './components/app/OperationalDashboard';
import { OrgPersonnelModule } from './components/app/OrgPersonnelModule';
import { ShiftsSchedulesModule } from './components/app/ShiftsSchedulesModule';
import { AttendanceModule } from './components/app/AttendanceModule';
import { MemorandumsModule } from './components/app/MemorandumsModule';
import { DevicesModule } from './components/app/DevicesModule';
import { VacationsModule } from './components/app/VacationsModule';
import { PapeletasModule } from './components/app/PapeletasModule';
import { ReportsModule } from './components/app/ReportsModule';
import { AdminModule } from './components/app/AdminModule';
import { ConfigModule } from './components/app/ConfigModule';

import { ArchitectureDoc } from './components/ArchitectureDoc';
import { RbacMatrix } from './components/RbacMatrix';
import { StateMachineViewer } from './components/StateMachineViewer';
import { ZkTecoSpec } from './components/ZkTecoSpec';
import { ApiConsole } from './components/ApiConsole';

import { attendanceService } from './services/attendanceService';
import { restoreAuthSession, logoutUser } from './services/authService';
import { apiFetch, fetchServerHealth, HealthStatus, setActiveRoleForApi } from './lib/apiClient';
import { useRealtime, deduplicatePunches, RealtimeWsEvent } from './hooks/useRealtime';
import { VIEW_TO_HASH, HASH_TO_VIEW, setTemporaryBossContext, isViewAllowedForRole } from './utils/router';
import { getActiveEncargaturasForUser } from './utils/encargaturaUtils';
import { normalizePersonName, normalizeInstitutionalName, normalizeText } from './utils/nameUtils';
import { normalizeRole, normalizeRoleList } from './utils/roleUtils';

export const App: React.FC = () => {
  // Navigation & View Routing State
  const [activeViewState, setActiveView] = useState<string>(() => {
    if (typeof window !== 'undefined' && window.location.hash) {
      const matched = HASH_TO_VIEW[window.location.hash];
      if (matched) return matched;
    }
    return 'dash_overview';
  });
  const [isOpenMobile, setIsOpenMobile] = useState<boolean>(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(false);

  // Authentication & Session State (JWT lives strictly in memory; refresh token in HttpOnly cookie)
  const [authChecking, setAuthChecking] = useState<boolean>(true);
  const [serverHealth, setServerHealth] = useState<HealthStatus | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [currentUser, setCurrentUser] = useState<Employee | null>(null);
  const [activeRole, setActiveRoleState] = useState<RoleType>('TRABAJADOR');
  // Toda petición al servidor lleva el perfil activo; el servidor aplica solo ese perfil.
  const setActiveRole = (role: RoleType) => {
    setActiveRoleForApi(role);
    setActiveRoleState(role);
  };
  // Bloqueo por enlace: una vista que no corresponde al perfil activo nunca se muestra.
  const activeView = isViewAllowedForRole(activeViewState, activeRole) ? activeViewState : 'dash_overview';

  // Modal States
  const [showProfileModal, setShowProfileModal] = useState<boolean>(false);
  const [showPasswordChangeModal, setShowPasswordChangeModal] = useState<boolean>(false);
  const [showResetConfirmModal, setShowResetConfirmModal] = useState<boolean>(false);

  // Core Institutional Entity States (empty until loaded from central PostgreSQL / API)
  const [dependencias, setDependencias] = useState<Dependencia[]>([]);
  const [direccionesOrganos, setDireccionesOrganos] = useState<DireccionOrgano[]>([]);
  const [areas, setAreas] = useState<Area[]>([]);
  const [cargos, setCargos] = useState<Cargo[]>([]);
  const [responsables, setResponsables] = useState<ResponsableDesignation[]>([]);
  const [turnos, setTurnos] = useState<Turno[]>([]);
  const [horarios, setHorarios] = useState<Horario[]>([]);
  const [devices, setDevices] = useState<DispositivoZkTeco[]>([]);
  const [rawPunches, setRawPunches] = useState<MarcacionRaw[]>([]);
  const [attendance, setAttendance] = useState<AsistenciaProcesada[]>([]);
  const [papeletas, setPapeletas] = useState<PapeletaSalida[]>([]);
  const [papeletaAudits] = useState<PapeletaAudit[]>([]);
  const [vacaciones, setVacaciones] = useState<Vacacion[]>([]);
  const [encargaturas, setEncargaturas] = useState<Encargatura[]>([]);
  // Encargatura vigente de jefatura: habilita (solo durante la vigencia) las vistas de visto bueno del equipo.
  setTemporaryBossContext(
    Boolean(currentUser?.dni) &&
      getActiveEncargaturasForUser(
        String(currentUser?.dni || ''),
        encargaturas,
        new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10)
      ).length > 0
  );
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [assignmentHistory] = useState<EmployeeAssignmentHistory[]>([]);

  const realtimeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearProtectedDomainState = useCallback(() => {
    setEmployees([]);
    setDependencias([]);
    setDireccionesOrganos([]);
    setAreas([]);
    setCargos([]);
    setResponsables([]);
    setTurnos([]);
    setHorarios([]);
    setDevices([]);
    setRawPunches([]);
    setAttendance([]);
    setPapeletas([]);
    setVacaciones([]);
    setEncargaturas([]);
    setAuditLogs([]);
  }, []);

  // Hash-based routing listener
  useEffect(() => {
    const handleHashChange = () => {
      const hash = window.location.hash;
      if (hash && HASH_TO_VIEW[hash]) {
        setActiveView(HASH_TO_VIEW[hash]);
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    if (activeView !== activeViewState && typeof window !== 'undefined') {
      window.location.hash = VIEW_TO_HASH.dash_overview;
    }
  }, [activeView, activeViewState, currentUser]);

  const handleSelectView = (viewId: string) => {
    setActiveView(viewId);
    if (VIEW_TO_HASH[viewId]) {
      window.location.hash = VIEW_TO_HASH[viewId];
    }
  };

  // Fetch all institutional data from central Express API (never direct PostgreSQL or Supabase)
  const loadServerData = useCallback(async () => {
    try {
      // 1. Punches & Attendance
      const [punches, atts] = await Promise.all([
        attendanceService.getRawPunches().catch(() => []),
        attendanceService.getAttendanceRecords().catch(() => []),
      ]);
      if (Array.isArray(punches)) {
        setRawPunches(deduplicatePunches(punches, []));
      }
      if (Array.isArray(atts)) {
        setAttendance(atts);
      }

      // 2. Employees
      const resEmps = await apiFetch('/api/employees')
        .then((r) => r.json())
        .catch(() => null);
      if (resEmps?.success && Array.isArray(resEmps.data)) {
        const normalizedEmps: Employee[] = resEmps.data.map((e: any) => {
          const primaryRole = normalizeRole(e.role || e.primary_role);
          const assignedRoles = normalizeRoleList(e.assigned_roles || e.roles, primaryRole);
          return {
            id: e.id || `emp-${e.dni}`,
            codigo_trabajador: e.codigo_trabajador || `DRAC-${e.dni}`,
            dni: e.dni,
            first_name: normalizePersonName(e.first_name || ''),
            last_name: normalizePersonName(e.last_name || ''),
            apellido_paterno: normalizePersonName(e.apellido_paterno || ''),
            apellido_materno: normalizePersonName(e.apellido_materno || ''),
            email: e.email || '',
            phone: e.phone || '',
            dependencia_id: e.dependencia_id || '',
            dependencia_name: normalizeInstitutionalName(e.dependencia_name || ''),
            direccion_organo_id: e.direccion_organo_id || '',
            direccion_organo_name: normalizeInstitutionalName(e.direccion_organo_name || ''),
            area_id: e.area_id || '',
            area_name: normalizeInstitutionalName(e.area_name || ''),
            subarea_id: e.subarea_id || '',
            subarea_name: normalizeInstitutionalName(e.subarea_name || ''),
            supervisor_id: e.supervisor_id || '',
            supervisor_name: normalizePersonName(e.supervisor_name || ''),
            cargo_id: e.cargo_id || '',
            position: normalizeInstitutionalName(e.cargo || e.position || ''),
            regimen_laboral: e.regimen_laboral || '',
            condicion_laboral: e.condicion_laboral || e.condicion || '',
            is_jefe_director: Boolean(e.is_jefe_director),
            unidad_dirigida_id: e.unidad_dirigida_id || '',
            unidad_dirigida_name: e.unidad_dirigida_name || '',
            unidad_dirigida_type: e.unidad_dirigida_type || '',
            role: primaryRole,
            assigned_roles: assignedRoles,
            role_history: Array.isArray(e.role_history) ? e.role_history : [],
            has_system_access: e.has_system_access !== undefined ? Boolean(e.has_system_access) : true,
            username: e.username || e.dni,
            account_status: e.account_status || 'ACTIVE',
            auth_method: e.auth_method || 'PASSWORD',
            primer_ingreso: e.primer_ingreso || (e.password_change_required ? 'PENDIENTE' : 'COMPLETADO'),
            password_change_required: Boolean(e.password_change_required),
            active: e.active !== undefined ? Boolean(e.active) : true,
            hire_date: e.hire_date || '',
            schedule_id: e.schedule_id || '',
            schedule_name: normalizeInstitutionalName(e.schedule_name || ''),
            zkteco_pin: e.zkteco_pin !== undefined ? e.zkteco_pin : e.dni,
            biometric_user_id: e.biometric_user_id || e.zkteco_pin || e.dni,
            biometric_sync_device_id: e.biometric_sync_device_id,
            biometric_sync_device_name: e.biometric_sync_device_name,
            biometric_sync_status: e.biometric_sync_status,
          };
        });
        setEmployees(normalizedEmps);
      }

      // 3-12. Catalogs & workflows
      const [
        resDeps,
        resDirs,
        resAreas,
        resCargos,
        resResp,
        resTurnos,
        resHorarios,
        resPapeletas,
        resVacaciones,
        resEncargaturas,
      ] = await Promise.all([
        apiFetch('/api/dependencias').then((r) => r.json()).catch(() => null),
        apiFetch('/api/direcciones').then((r) => r.json()).catch(() => null),
        apiFetch('/api/areas').then((r) => r.json()).catch(() => null),
        apiFetch('/api/cargos').then((r) => r.json()).catch(() => null),
        apiFetch('/api/responsables').then((r) => r.json()).catch(() => null),
        apiFetch('/api/turnos').then((r) => r.json()).catch(() => null),
        apiFetch('/api/horarios').then((r) => r.json()).catch(() => null),
        apiFetch('/api/papeletas').then((r) => r.json()).catch(() => null),
        apiFetch('/api/vacaciones').then((r) => r.json()).catch(() => null),
        apiFetch('/api/encargaturas').then((r) => r.json()).catch(() => null),
      ]);

      if (resDeps?.success && Array.isArray(resDeps.data)) {
        setDependencias(
          resDeps.data.map((d: any) => ({
            ...d,
            name: normalizeInstitutionalName(d.name),
            address: normalizeText(d.address),
          }))
        );
      }

      if (resDirs?.success && Array.isArray(resDirs.data)) {
        setDireccionesOrganos(
          resDirs.data.map((d: any) => ({
            ...d,
            name: normalizeInstitutionalName(d.name),
            dependencia_name: normalizeInstitutionalName(d.dependencia_name),
          }))
        );
      }

      if (resAreas?.success && Array.isArray(resAreas.data)) {
        setAreas(
          resAreas.data.map((a: any) => ({
            ...a,
            name: normalizeInstitutionalName(a.name),
            description: normalizeText(a.description),
            dependencia_name: normalizeInstitutionalName(a.dependencia_name),
            direccion_organo_name: normalizeInstitutionalName(a.direccion_organo_name),
            parent_area_name: normalizeInstitutionalName(a.parent_area_name),
          }))
        );
      }

      if (resCargos?.success && Array.isArray(resCargos.data)) {
        setCargos(
          resCargos.data.map((c: any) => ({
            ...c,
            name: normalizeInstitutionalName(c.name),
          }))
        );
      }

      if (resResp?.success && Array.isArray(resResp.data)) {
        setResponsables(
          resResp.data.map((r: any) => ({
            ...r,
            employee_name: normalizePersonName(r.employee_name),
            unit_name: normalizeInstitutionalName(r.unit_name),
            title: normalizeInstitutionalName(r.title),
          }))
        );
      }

      if (resTurnos?.success && Array.isArray(resTurnos.data)) {
        setTurnos(
          resTurnos.data.map((t: any) => ({
            ...t,
            name: normalizeInstitutionalName(t.name),
            description: normalizeText(t.description),
          }))
        );
      }

      if (resHorarios?.success && Array.isArray(resHorarios.data)) {
        setHorarios(
          resHorarios.data.map((h: any) => ({
            ...h,
            name: normalizeInstitutionalName(h.name),
            turno1_name: normalizeInstitutionalName(h.turno1_name),
            turno2_name: normalizeInstitutionalName(h.turno2_name),
          }))
        );
      }

      if (resPapeletas?.success && Array.isArray(resPapeletas.data)) {
        setPapeletas(
          resPapeletas.data.map((p: any) => ({
            ...p,
            employee_name: normalizePersonName(p.employee_name),
            dependencia_name: normalizeInstitutionalName(p.dependencia_name),
            direccion_organo_name: normalizeInstitutionalName(p.direccion_organo_name),
            area_name: normalizeInstitutionalName(p.area_name),
            supervisor_name: normalizePersonName(p.supervisor_name),
            destino: normalizeText(p.destino),
          }))
        );
      }

      if (resVacaciones?.success && Array.isArray(resVacaciones.data)) {
        setVacaciones(
          resVacaciones.data.map((v: any) => ({
            ...v,
            employee_name: normalizePersonName(v.employee_name),
            dependencia_name: normalizeInstitutionalName(v.dependencia_name),
            direccion_organo_name: normalizeInstitutionalName(v.direccion_organo_name),
            area_name: normalizeInstitutionalName(v.area_name),
            boss_approver_name: normalizePersonName(v.boss_approver_name),
            hr_approver_name: normalizePersonName(v.hr_approver_name),
          }))
        );
      }

      if (resEncargaturas?.success && Array.isArray(resEncargaturas.data)) {
        setEncargaturas(
          resEncargaturas.data.map((e: any) => ({
            ...e,
            titular_name: normalizePersonName(e.titular_name),
            encargado_name: normalizePersonName(e.encargado_name),
            dependencia_name: normalizeInstitutionalName(e.dependencia_name),
            direccion_organo_name: normalizeInstitutionalName(e.direccion_organo_name),
            area_name: normalizeInstitutionalName(e.area_name),
            cargo_name: normalizeInstitutionalName(e.cargo_name),
          }))
        );
      }

      // 13. ZKTeco Devices
      let loadedElectronDevs = false;
      if (typeof window !== 'undefined' && (window as any).electronAPI?.getDevices) {
        try {
          const electronDevs = await (window as any).electronAPI.getDevices();
          if (Array.isArray(electronDevs) && electronDevs.length > 0) {
            setDevices(electronDevs);
            loadedElectronDevs = true;
          }
        } catch {
          // fallback to API
        }
      }

      if (!loadedElectronDevs) {
        const resDevs = await apiFetch('/api/zkteco/devices')
          .then((r) => r.json())
          .catch(() => null);
        if (resDevs?.success && Array.isArray(resDevs.data)) {
          setDevices(resDevs.data);
        }
      }
    } catch (err) {
      console.warn('[DRAC-CAJAMARCA] Error sincronizando con backend:', err);
    }
  }, []);

  // Boot: fetch server health & recover active session via HttpOnly refresh cookie
  useEffect(() => {
    let active = true;
    (async () => {
      const [health, sessionRes] = await Promise.all([
        fetchServerHealth(),
        restoreAuthSession(),
      ]);
      if (!active) return;
      setServerHealth(health);
      if (sessionRes.success && sessionRes.employee) {
        setCurrentUser(sessionRes.employee);
        setActiveRole(normalizeRole(sessionRes.employee.role));
        if (sessionRes.requiresPasswordChange) {
          setShowPasswordChangeModal(true);
        }
      }
      setAuthChecking(false);
    })();

    const handleAuthExpired = () => {
      setCurrentUser(null);
      setActiveRole('TRABAJADOR');
      setShowProfileModal(false);
      setShowPasswordChangeModal(false);
      clearProtectedDomainState();
    };

    window.addEventListener('drac:auth-expired', handleAuthExpired);
    return () => {
      active = false;
      window.removeEventListener('drac:auth-expired', handleAuthExpired);
    };
  }, [clearProtectedDomainState]);

  // Load domain data strictly when authenticated
  useEffect(() => {
    if (currentUser) {
      loadServerData();
    }
  }, [currentUser?.id, loadServerData]);

  // Listen to global biometric device configuration updates (IPC + local events)
  useEffect(() => {
    const handleDeviceUpdated = (updatedDev: DispositivoZkTeco) => {
      if (!updatedDev || !updatedDev.id) return;
      setDevices((prev) => {
        const idx = prev.findIndex(
          (d) => d.id === updatedDev.id || d.serial_number === updatedDev.serial_number
        );
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = { ...prev[idx], ...updatedDev };
          return next;
        }
        return [updatedDev, ...prev];
      });
    };

    const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;
    let cleanupIpc: (() => void) | undefined;
    let cleanupCollectorPunches: (() => void) | undefined;
    let cleanupCollectorStatus: (() => void) | undefined;

    if (electronAPI?.onDeviceConfigChanged) {
      cleanupIpc = electronAPI.onDeviceConfigChanged(handleDeviceUpdated);
    }

    if (electronAPI?.onCollectorNewPunches) {
      cleanupCollectorPunches = electronAPI.onCollectorNewPunches((incoming: MarcacionRaw[]) => {
        if (Array.isArray(incoming) && incoming.length > 0) {
          setRawPunches((prev) => deduplicatePunches(incoming, prev));
        }
      });
    }

    if (electronAPI?.onCollectorStatus) {
      cleanupCollectorStatus = electronAPI.onCollectorStatus((statusSnap: any) => {
        if (statusSnap && Array.isArray(statusSnap.devices)) {
          setDevices((prev) =>
            prev.map((d) => {
              const matched = statusSnap.devices.find(
                (sd: any) =>
                  sd.id === d.id ||
                  String(sd.serial_number || '').toUpperCase() === String(d.serial_number || '').toUpperCase()
              );
              if (!matched) return d;
              return {
                ...d,
                status: matched.status === 'ONLINE' ? 'ONLINE' : matched.status === 'OFFLINE' ? 'OFFLINE' : d.status,
                last_sync: matched.last_success_at || d.last_sync,
              };
            })
          );
        }
      });
    }

    const domHandler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail) handleDeviceUpdated(detail);
    };
    window.addEventListener('drac:device-config-changed', domHandler);

    return () => {
      if (typeof cleanupIpc === 'function') cleanupIpc();
      if (typeof cleanupCollectorPunches === 'function') cleanupCollectorPunches();
      if (typeof cleanupCollectorStatus === 'function') cleanupCollectorStatus();
      window.removeEventListener('drac:device-config-changed', domHandler);
    };
  }, []);

  // Record institutional audit event
  const handleRecordAudit = useCallback(
    (action: string, details: string, empDni?: string, empName?: string) => {
      const newLog: AuditLog = {
        id: `audit-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        user_id: currentUser?.id || 'sys',
        user_name:
          empName ||
          (currentUser ? `${currentUser.first_name} ${currentUser.last_name}` : 'Sistema'),
        module: 'SISTEMA',
        action,
        affected_record_id: empDni || 'record-01',
        details,
        employee_dni: empDni || currentUser?.dni,
        employee_name:
          empName ||
          (currentUser ? `${currentUser.first_name} ${currentUser.last_name}` : 'Sistema'),
        role: activeRole,
        ip_address: '127.0.0.1',
        timestamp: new Date().toISOString(),
      };
      setAuditLogs((prev) => [newLog, ...prev]);
    },
    [currentUser, activeRole]
  );

  const handleLogout = useCallback(async () => {
    if (currentUser) {
      handleRecordAudit(
        'LOGOUT',
        'Cierre de sesión institucional',
        currentUser.dni,
        `${currentUser.first_name} ${currentUser.last_name}`
      );
    }
    await logoutUser();
    setCurrentUser(null);
    setActiveRole('TRABAJADOR');
    setShowProfileModal(false);
    setShowPasswordChangeModal(false);
    clearProtectedDomainState();
  }, [currentUser, handleRecordAudit, clearProtectedDomainState]);

  const handleRealtimeEvent = useCallback(
    (_event: RealtimeWsEvent) => {
      if (realtimeDebounceRef.current) {
        clearTimeout(realtimeDebounceRef.current);
      }
      realtimeDebounceRef.current = setTimeout(() => {
        loadServerData();
      }, 450);
    },
    [loadServerData]
  );

  const handleResyncPunches = useCallback((incoming: MarcacionRaw[]) => {
    setRawPunches((prev) => deduplicatePunches(incoming, prev));
  }, []);

  useEffect(() => {
    return () => {
      if (realtimeDebounceRef.current) {
        clearTimeout(realtimeDebounceRef.current);
      }
    };
  }, []);

  const realtime = useRealtime({
    enabled: Boolean(currentUser),
    onEvent: handleRealtimeEvent,
    onResyncPunches: handleResyncPunches,
    onSessionExpired: handleLogout,
    pollIntervalMs: 20000,
  });

  // Login handler
  const handleLoginSuccess = (
    employee: Employee,
    selectedRole: RoleType,
    requiresPasswordChange: boolean
  ) => {
    const normalizedRole = normalizeRole(selectedRole);
    setCurrentUser(employee);
    setActiveRole(normalizedRole);
    if (requiresPasswordChange) {
      setShowPasswordChangeModal(true);
    }
    handleRecordAudit(
      'LOGIN_EXITOSO',
      `Inicio de sesión exitoso como ${normalizedRole}`,
      employee.dni,
      `${employee.first_name} ${employee.last_name}`
    );
  };

  // Refresh server state without destructive wipes or static fallbacks
  const handleResetData = () => {
    setShowResetConfirmModal(true);
  };

  const confirmServerResync = async () => {
    setShowResetConfirmModal(false);
    await Promise.all([loadServerData(), realtime.resyncNow()]);
    handleRecordAudit(
      'SISTEMA_RESINCRONIZACION',
      'Se recargaron y resincronizaron todos los módulos desde el servidor central PostgreSQL.'
    );
  };

  // Derive report type unconditionally (must stay above conditional early returns)
  const currentReportType = useMemo(() => {
    if (activeView === 'reports_tardiness') return 'TARDINESS';
    if (activeView === 'reports_absences') return 'ABSENCES';
    if (activeView === 'reports_overtime') return 'OVERTIME';
    if (activeView === 'reports_vacations') return 'VACATIONS';
    if (activeView === 'reports_papeletas') return 'PAPELETAS';
    if (activeView === 'reports_exits') return 'EXITS';
    return 'ATTENDANCE';
  }, [activeView]);

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#07080A] text-slate-100 flex items-center justify-center p-6">
        <div className="bg-[#0F1115] border border-slate-800 rounded-2xl p-6 max-w-sm w-full text-center space-y-3 shadow-2xl">
          <div className="w-12 h-12 mx-auto rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <ShieldCheck className="w-6 h-6 animate-pulse" />
          </div>
          <h1 className="text-sm font-bold text-white">Sistema Institucional DRAC Cajamarca</h1>
          <p className="text-xs text-slate-400">Verificando sesión segura en el servidor central...</p>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <LoginPage
        onLoginSuccess={handleLoginSuccess}
        onRecordAudit={handleRecordAudit}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#07080A] text-slate-100 flex flex-col font-sans">
      {/* Institutional Top Header */}
      <Header
        activeRole={activeRole}
        setActiveRole={setActiveRole}
        currentUser={currentUser}
        onOpenProfile={() => setShowProfileModal(true)}
        onLogout={handleLogout}
        onResetData={handleResetData}
        onToggleSidebarMobile={() => setIsOpenMobile((prev) => !prev)}
        isSidebarCollapsed={isSidebarCollapsed}
        onToggleSidebarDesktop={() => setIsSidebarCollapsed((prev) => !prev)}
        realtimeStatus={realtime.status}
      />

      <div className="flex-1 flex min-w-0">
        {/* Left Navigation Sidebar */}
        <Sidebar
          activeView={activeView}
          setActiveView={handleSelectView}
          activeRole={activeRole}
          isOpenMobile={isOpenMobile}
          setIsOpenMobile={setIsOpenMobile}
          isCollapsedDesktop={isSidebarCollapsed}
          onToggleCollapseDesktop={() => setIsSidebarCollapsed((prev) => !prev)}
        />

        {/* Main Content Area */}
        <main
          className={`flex-1 min-w-0 ${
            isSidebarCollapsed ? 'md:pl-[72px]' : 'md:pl-64'
          } transition-all duration-200 overflow-y-auto min-h-[calc(100vh-65px)] p-4 sm:p-6 lg:p-8 bg-[#090A0D]`}
        >
          <div className="max-w-7xl mx-auto space-y-6 min-w-0">
            {serverHealth?.devModeNoDb && (
              <div className="px-4 py-3 rounded-xl bg-amber-950/50 border border-amber-500/40 text-amber-200 flex items-center gap-3 text-xs shadow-lg">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>
                  {serverHealth.devModeWarning ||
                    'Modo desarrollo: sin PostgreSQL, los datos no se guardan de forma permanente'}
                </span>
              </div>
            )}

            {/* VIEW ROUTER */}
            {activeView === 'dash_overview' && (
              <OperationalDashboard
                devices={devices}
                rawPunches={rawPunches}
                attendance={attendance}
                employees={employees}
                activeRole={activeRole}
                onNavigateTab={handleSelectView}
              />
            )}

            {(activeView.startsWith('org_') || activeView.startsWith('personnel_')) && (
              <OrgPersonnelModule
                activeView={activeView}
                dependencias={dependencias}
                direccionesOrganos={direccionesOrganos}
                areas={areas}
                cargos={cargos}
                responsables={responsables}
                employees={employees}
                assignmentHistory={assignmentHistory}
                horarios={horarios}
                activeRole={activeRole}
                encargaturas={encargaturas}
                papeletas={papeletas}
                devices={devices}
                rawPunches={rawPunches}
                attendance={attendance}
                vacaciones={vacaciones}
                onAddDependencia={async (dep) => {
                  const newDep: Dependencia = {
                    ...dep,
                    id: `dep-${Date.now()}`,
                    name: normalizeInstitutionalName(dep.name),
                    address: normalizeText(dep.address),
                    created_at: new Date().toISOString(),
                  };
                  setDependencias((prev) => [...prev, newDep]);
                  await apiFetch('/api/dependencias', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newDep),
                  }).catch(() => {});
                  handleRecordAudit('CREAR_DEPENDENCIA', `Dependencia creada: ${newDep.name}`);
                }}
                onEditDependencia={async (dep) => {
                  const normDep: Dependencia = {
                    ...dep,
                    name: normalizeInstitutionalName(dep.name),
                    address: normalizeText(dep.address),
                  };
                  setDependencias((prev) => prev.map((d) => (d.id === normDep.id ? normDep : d)));
                  await apiFetch(`/api/dependencias/${normDep.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normDep),
                  }).catch(() => {});
                  handleRecordAudit('EDITAR_DEPENDENCIA', `Dependencia actualizada: ${normDep.name}`);
                }}
                onDeleteDependencia={async (id) => {
                  const found = dependencias.find((d) => d.id === id);
                  setDependencias((prev) => prev.filter((d) => d.id !== id));
                  await apiFetch(`/api/dependencias/${id}`, { method: 'DELETE' }).catch(() => {});
                  if (found) handleRecordAudit('ELIMINAR_DEPENDENCIA', `Dependencia eliminada: ${found.name}`);
                }}
                onAddDireccionOrgano={async (dir) => {
                  const newDir: DireccionOrgano = {
                    ...dir,
                    id: `dir-${Date.now()}`,
                    name: normalizeInstitutionalName(dir.name),
                    dependencia_name: normalizeInstitutionalName(dir.dependencia_name),
                    created_at: new Date().toISOString(),
                  };
                  setDireccionesOrganos((prev) => [...prev, newDir]);
                  await apiFetch('/api/direcciones', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newDir),
                  }).catch(() => {});
                  handleRecordAudit('CREAR_DIRECCION', `Dirección/Órgano registrado: ${newDir.name}`);
                }}
                onEditDireccionOrgano={async (dir) => {
                  const normDir: DireccionOrgano = {
                    ...dir,
                    name: normalizeInstitutionalName(dir.name),
                    dependencia_name: normalizeInstitutionalName(dir.dependencia_name),
                  };
                  setDireccionesOrganos((prev) => prev.map((d) => (d.id === normDir.id ? normDir : d)));
                  await apiFetch(`/api/direcciones/${normDir.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normDir),
                  }).catch(() => {});
                  handleRecordAudit('EDITAR_DIRECCION', `Dirección/Órgano actualizado: ${normDir.name}`);
                }}
                onDeleteDireccionOrgano={async (id) => {
                  const found = direccionesOrganos.find((d) => d.id === id);
                  setDireccionesOrganos((prev) => prev.filter((d) => d.id !== id));
                  await apiFetch(`/api/direcciones/${id}`, { method: 'DELETE' }).catch(() => {});
                  if (found) handleRecordAudit('ELIMINAR_DIRECCION', `Dirección/Órgano eliminado: ${found.name}`);
                }}
                onAddArea={async (area) => {
                  const newArea: Area = {
                    ...area,
                    id: `area-${Date.now()}`,
                    name: normalizeInstitutionalName(area.name),
                    description: normalizeText(area.description),
                    dependencia_name: normalizeInstitutionalName(area.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(area.direccion_organo_name),
                    created_at: new Date().toISOString(),
                  };
                  setAreas((prev) => [...prev, newArea]);
                  await apiFetch('/api/areas', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newArea),
                  }).catch(() => {});
                  handleRecordAudit('CREAR_AREA', `Área u oficina registrada: ${newArea.name}`);
                }}
                onEditArea={async (area) => {
                  const normArea: Area = {
                    ...area,
                    name: normalizeInstitutionalName(area.name),
                    description: normalizeText(area.description),
                    dependencia_name: normalizeInstitutionalName(area.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(area.direccion_organo_name),
                  };
                  setAreas((prev) => prev.map((a) => (a.id === normArea.id ? normArea : a)));
                  await apiFetch(`/api/areas/${normArea.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normArea),
                  }).catch(() => {});
                  handleRecordAudit('EDITAR_AREA', `Área u oficina actualizada: ${normArea.name}`);
                }}
                onDeleteArea={async (id) => {
                  const found = areas.find((a) => a.id === id);
                  setAreas((prev) => prev.filter((a) => a.id !== id));
                  await apiFetch(`/api/areas/${id}`, { method: 'DELETE' }).catch(() => {});
                  if (found) handleRecordAudit('ELIMINAR_AREA', `Área eliminada: ${found.name}`);
                }}
                onAddCargo={async (cargo) => {
                  const newCargo: Cargo = {
                    ...cargo,
                    id: `cargo-${Date.now()}`,
                    name: normalizeInstitutionalName(cargo.name),
                  };
                  setCargos((prev) => [...prev, newCargo]);
                  await apiFetch('/api/cargos', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newCargo),
                  }).catch(() => {});
                  handleRecordAudit('CREAR_CARGO', `Cargo registrado: ${newCargo.name}`);
                }}
                onEditCargo={async (cargo) => {
                  const normCargo: Cargo = {
                    ...cargo,
                    name: normalizeInstitutionalName(cargo.name),
                  };
                  setCargos((prev) => prev.map((c) => (c.id === normCargo.id ? normCargo : c)));
                  await apiFetch(`/api/cargos/${normCargo.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normCargo),
                  }).catch(() => {});
                  handleRecordAudit('EDITAR_CARGO', `Cargo actualizado: ${normCargo.name}`);
                }}
                onDeleteCargo={async (id) => {
                  const found = cargos.find((c) => c.id === id);
                  setCargos((prev) => prev.filter((c) => c.id !== id));
                  await apiFetch(`/api/cargos/${id}`, { method: 'DELETE' }).catch(() => {});
                  if (found) handleRecordAudit('ELIMINAR_CARGO', `Cargo eliminado: ${found.name}`);
                }}
                onAddEmployee={async (emp) => {
                  const normRole = normalizeRole(emp.role);
                  const newEmp: Employee = {
                    ...emp,
                    id: `emp-${emp.dni || Date.now()}`,
                    role: normRole,
                    assigned_roles: normalizeRoleList(emp.assigned_roles, normRole),
                    first_name: normalizePersonName(emp.first_name),
                    last_name: normalizePersonName(emp.last_name),
                    apellido_paterno: normalizePersonName(emp.apellido_paterno),
                    apellido_materno: normalizePersonName(emp.apellido_materno),
                    dependencia_name: normalizeInstitutionalName(emp.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(emp.direccion_organo_name),
                    area_name: normalizeInstitutionalName(emp.area_name),
                    position: normalizeInstitutionalName(emp.position),
                  };
                  setEmployees((prev) => {
                    const idx = prev.findIndex((e) => e.dni === newEmp.dni || e.id === newEmp.id);
                    if (idx >= 0) {
                      const next = [...prev];
                      next[idx] = newEmp;
                      return next;
                    }
                    return [...prev, newEmp];
                  });
                  await apiFetch('/api/employees', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newEmp),
                  }).catch(() => {});
                  handleRecordAudit(
                    'CREAR_EMPLEADO',
                    `Registro de servidor: ${newEmp.first_name} ${newEmp.last_name} (DNI ${newEmp.dni})`
                  );
                }}
                onEditEmployee={async (emp) => {
                  const normRole = normalizeRole(emp.role);
                  const normEmp: Employee = {
                    ...emp,
                    role: normRole,
                    assigned_roles: normalizeRoleList(emp.assigned_roles, normRole),
                    first_name: normalizePersonName(emp.first_name),
                    last_name: normalizePersonName(emp.last_name),
                    apellido_paterno: normalizePersonName(emp.apellido_paterno),
                    apellido_materno: normalizePersonName(emp.apellido_materno),
                    dependencia_name: normalizeInstitutionalName(emp.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(emp.direccion_organo_name),
                    area_name: normalizeInstitutionalName(emp.area_name),
                    position: normalizeInstitutionalName(emp.position),
                  };
                  setEmployees((prev) =>
                    prev.map((e) => (e.id === normEmp.id || e.dni === normEmp.dni ? normEmp : e))
                  );
                  if (currentUser.id === normEmp.id || currentUser.dni === normEmp.dni) {
                    setCurrentUser(normEmp);
                  }
                  await apiFetch(`/api/employees/${normEmp.id || normEmp.dni}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normEmp),
                  }).catch(() => {});
                  handleRecordAudit(
                    'EDITAR_EMPLEADO',
                    `Actualización de servidor: ${normEmp.first_name} ${normEmp.last_name} (DNI ${normEmp.dni})`
                  );
                }}
                onDeleteEmployee={async (id) => {
                  const found = employees.find((e) => e.id === id || e.dni === id);
                  setEmployees((prev) => prev.filter((e) => e.id !== id && e.dni !== id));
                  await apiFetch(`/api/employees/${id}`, { method: 'DELETE' }).catch(() => {});
                  if (found) {
                    handleRecordAudit(
                      'ELIMINAR_EMPLEADO',
                      `Baja de servidor: ${found.first_name} ${found.last_name} (DNI ${found.dni})`
                    );
                  }
                }}
              />
            )}

            {activeView.startsWith('shifts_') && (
              <ShiftsSchedulesModule
                activeSubView={activeView}
                activeRole={activeRole}
                employees={employees}
                onRecordAudit={handleRecordAudit}
              />
            )}

            {activeView === 'attendance_memorandums' && (
              <MemorandumsModule employees={employees} activeRole={activeRole} />
            )}

            {activeView.startsWith('attendance_') && activeView !== 'attendance_memorandums' && (
              <AttendanceModule
                attendance={attendance}
                rawPunches={rawPunches}
                employees={employees}
                devices={devices}
                activeRole={activeRole}
                onRefresh={loadServerData}
              />
            )}

            {activeView.startsWith('devices_') && (
              <DevicesModule
                devices={devices}
                rawPunches={rawPunches}
                employees={employees}
                dependencias={dependencias}
                direccionesOrganos={direccionesOrganos}
                areas={areas}
                cargos={cargos}
                horarios={horarios}
                responsables={responsables}
                activeRole={activeRole}
                activeSubView={activeView}
                onSelectView={handleSelectView}
                onRefreshDevices={loadServerData}
                onRefreshPunches={loadServerData}
                onRecordAudit={handleRecordAudit}
              />
            )}

            {activeView.startsWith('vacations_') && (
              <VacationsModule
                activeView={activeView}
                vacaciones={vacaciones}
                employees={employees}
                activeRole={activeRole}
                activeUserDni={currentUser.dni}
                currentUser={currentUser}
                encargaturas={encargaturas}
                dependencias={dependencias}
                direccionesOrganos={direccionesOrganos}
                areas={areas}
                cargos={cargos}
                horarios={horarios}
                onAddVacation={async (v) => {
                  const newV: Vacacion = {
                    ...v,
                    id: `vac-${Date.now()}`,
                    employee_name: normalizePersonName(v.employee_name),
                    dependencia_name: normalizeInstitutionalName(v.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(v.direccion_organo_name),
                    area_name: normalizeInstitutionalName(v.area_name),
                    created_at: new Date().toISOString(),
                  };
                  setVacaciones((prev) => [newV, ...prev]);
                  await apiFetch('/api/vacaciones', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newV),
                  }).catch(() => {});
                  handleRecordAudit(
                    'SOLICITAR_VACACION',
                    `Solicitud de vacación registrada para servidor DNI ${newV.employee_dni} (${newV.dias_solicitados || newV.total_days || 0} días)`
                  );
                }}
                onEditVacation={async (v) => {
                  const normV: Vacacion = {
                    ...v,
                    employee_name: normalizePersonName(v.employee_name),
                    dependencia_name: normalizeInstitutionalName(v.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(v.direccion_organo_name),
                    area_name: normalizeInstitutionalName(v.area_name),
                  };
                  setVacaciones((prev) => prev.map((item) => (item.id === normV.id ? normV : item)));
                  await apiFetch(`/api/vacaciones/${normV.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normV),
                  }).catch(() => {});
                }}
                onDeleteVacation={async (id) => {
                  setVacaciones((prev) => prev.filter((v) => v.id !== id));
                  await apiFetch(`/api/vacaciones/${id}`, { method: 'DELETE' }).catch(() => {});
                }}
                onApproveBoss={async (id, bossData) => {
                  const updatedData = {
                    status: 'VB_JEFE' as const,
                    boss_approved_at: new Date().toISOString(),
                    boss_approver_name: normalizePersonName(bossData?.boss_name),
                  };
                  setVacaciones((prev) =>
                    prev.map((v) => (v.id === id ? { ...v, ...updatedData } : v))
                  );
                  await apiFetch(`/api/vacaciones/${id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(updatedData),
                  }).catch(() => {});
                  handleRecordAudit(
                    'APROBAR_VACACION_JEFE',
                    `VoBo de jefe otorgado a solicitud de vacación ${id}`
                  );
                }}
                onApproveHR={async (id, hrData) => {
                  const updatedData = {
                    status: 'APROBADA' as const,
                    hr_approved_at: new Date().toISOString(),
                    hr_approver_name: normalizePersonName(hrData?.hr_name),
                  };
                  setVacaciones((prev) =>
                    prev.map((v) => (v.id === id ? { ...v, ...updatedData } : v))
                  );
                  await apiFetch(`/api/vacaciones/${id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(updatedData),
                  }).catch(() => {});
                  handleRecordAudit(
                    'APROBAR_VACACION_RRHH',
                    `Resolución aprobatoria de RRHH para vacación ${id}`
                  );
                }}
                onRejectVacation={async (id, rejectData) => {
                  const updatedData = {
                    status: 'RECHAZADA' as const,
                    rejection_reason: rejectData?.reason || 'Rechazado',
                  };
                  setVacaciones((prev) =>
                    prev.map((v) => (v.id === id ? { ...v, ...updatedData } : v))
                  );
                  await apiFetch(`/api/vacaciones/${id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(updatedData),
                  }).catch(() => {});
                  handleRecordAudit('RECHAZAR_VACACION', `Vacación rechazada: ${id}`);
                }}
              />
            )}

            {(activeView.startsWith('papeletas_') || activeView.startsWith('security_')) && (
              <PapeletasModule
                activeView={activeView}
                papeletas={papeletas}
                papeletaAudits={papeletaAudits}
                employees={employees}
                activeRole={activeRole}
                activeUserDni={currentUser.dni || ''}
                currentUser={currentUser}
                encargaturas={encargaturas}
                dependencias={dependencias}
                direccionesOrganos={direccionesOrganos}
                areas={areas}
                cargos={cargos}
                onCreatePapeleta={async (newP) => {
                  const created: PapeletaSalida = {
                    ...newP,
                    id: `pap-${Date.now()}`,
                    code: `PAP-2026-${String(papeletas.length + 1).padStart(3, '0')}`,
                    employee_name: normalizePersonName(newP.employee_name),
                    dependencia_name: normalizeInstitutionalName(newP.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(newP.direccion_organo_name),
                    area_name: normalizeInstitutionalName(newP.area_name),
                    supervisor_name: normalizePersonName(newP.supervisor_name),
                    destino: normalizeText(newP.destino),
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  };
                  setPapeletas((prev) => [created, ...prev]);
                  await apiFetch('/api/papeletas', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(created),
                  }).catch(() => {});
                  handleRecordAudit(
                    'CREAR_PAPELETA',
                    `Papeleta emitida: ${created.code} para ${created.employee_name}`
                  );
                }}
                onUpdatePapeletaStatus={async (id, action, comment, salida, retorno, approverMeta) => {
                  const actStr = action as string;
                  let updatedItem: PapeletaSalida | null = null;
                  setPapeletas((prev) =>
                    prev.map((p) => {
                      if (p.id !== id) return p;
                      const updated: PapeletaSalida = { ...p, updated_at: new Date().toISOString() };
                      if (actStr === 'APPROVE_BOSS' || actStr === 'AUTORIZADA_JEFE') {
                        updated.status = 'AUTORIZADA_JEFE';
                        updated.boss_approved_at = new Date().toISOString();
                        updated.boss_comment = comment;
                        if (approverMeta) {
                          updated.boss_approver_name = normalizePersonName(approverMeta.boss_name);
                          updated.boss_approver_dni = approverMeta.boss_dni;
                        }
                      } else if (actStr === 'APPROVE_HR' || actStr === 'VALIDADA_RRHH') {
                        updated.status = 'VALIDADA_RRHH';
                        updated.hr_approved_at = new Date().toISOString();
                        updated.hr_comment = comment;
                      } else if (actStr === 'REJECT' || actStr === 'RECHAZADA') {
                        updated.status = 'RECHAZADA';
                      } else if (actStr === 'MARK_OUTING_REAL' || actStr === 'SALIDA_EFECTUADA') {
                        updated.status = 'SALIDA_EFECTUADA';
                        updated.hora_real_salida =
                          salida ||
                          new Date().toLocaleTimeString('es-PE', {
                            hour: '2-digit',
                            minute: '2-digit',
                            hour12: false,
                          });
                      } else if (actStr === 'MARK_COMPLETED_REAL' || actStr === 'RETORNO_REGISTRADO') {
                        updated.status = 'RETORNO_REGISTRADO';
                        updated.hora_real_retorno =
                          retorno ||
                          new Date().toLocaleTimeString('es-PE', {
                            hour: '2-digit',
                            minute: '2-digit',
                            hour12: false,
                          });
                      } else {
                        updated.status = action as PapeletaStatus;
                      }
                      updatedItem = updated;
                      return updated;
                    })
                  );
                  if (updatedItem) {
                    await apiFetch(`/api/papeletas/${id}`, {
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify(updatedItem),
                    }).catch(() => {});
                  }
                  handleRecordAudit('ACTUALIZAR_PAPELETA', `Papeleta ${id} pasó a estado: ${action}`);
                }}
              />
            )}

            {activeView.startsWith('reports_') && (
              <ReportsModule
                attendance={attendance}
                papeletas={papeletas}
                vacaciones={vacaciones}
                employees={employees}
                reportType={currentReportType}
              />
            )}

            {activeView.startsWith('admin_') && (
              <AdminModule
                auditLogs={auditLogs}
                employees={employees}
                activeRole={activeRole}
                subTab={
                  activeView === 'admin_roles'
                    ? 'ROLES'
                    : activeView === 'admin_audit'
                    ? 'AUDIT'
                    : 'USERS'
                }
                onEditEmployee={async (emp) => {
                  const normRole = normalizeRole(emp.role);
                  const normEmp: Employee = {
                    ...emp,
                    role: normRole,
                    assigned_roles: normalizeRoleList(emp.assigned_roles, normRole),
                    first_name: normalizePersonName(emp.first_name),
                    last_name: normalizePersonName(emp.last_name),
                    apellido_paterno: normalizePersonName(emp.apellido_paterno),
                    apellido_materno: normalizePersonName(emp.apellido_materno),
                    dependencia_name: normalizeInstitutionalName(emp.dependencia_name),
                    direccion_organo_name: normalizeInstitutionalName(emp.direccion_organo_name),
                    area_name: normalizeInstitutionalName(emp.area_name),
                    position: normalizeInstitutionalName(emp.position),
                  };
                  setEmployees((prev) =>
                    prev.map((e) => (e.id === normEmp.id || e.dni === normEmp.dni ? normEmp : e))
                  );
                  if (currentUser.id === normEmp.id || currentUser.dni === normEmp.dni) {
                    setCurrentUser(normEmp);
                  }
                  await apiFetch(`/api/employees/${normEmp.id || normEmp.dni}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(normEmp),
                  }).catch(() => {});
                }}
              />
            )}

            {activeView === 'config_system' && <ConfigModule />}

            {/* Technical Documentation Views */}
            {activeView === 'architecture' && <ArchitectureDoc />}
            {activeView === 'rbac' && <RbacMatrix />}
            {activeView === 'state_machine' && <StateMachineViewer />}
            {activeView === 'zkteco_spec' && <ZkTecoSpec />}
            {activeView === 'api_docs' && <ApiConsole />}
          </div>
        </main>
      </div>

      {/* Confirmation Modal for Resyncing Institutional Data */}
      {showResetConfirmModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#0F1115] border border-slate-800 rounded-2xl w-full max-w-md overflow-hidden shadow-2xl">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/40">
              <div className="flex items-center gap-2 text-slate-100 font-bold text-sm">
                <RefreshCw className="w-4 h-4 text-emerald-400" />
                <span>Resincronizar Datos del Servidor</span>
              </div>
              <button
                type="button"
                onClick={() => setShowResetConfirmModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs text-slate-300">
              <p>
                ¿Desea recargar y resincronizar todos los registros institucionales (marcaciones, asistencias, personal y papeletas) directamente desde el servidor central PostgreSQL?
              </p>
              <p className="text-slate-400">
                Esta acción no elimina información registrada; actualiza la vista local con el estado oficial del servidor.
              </p>
            </div>
            <div className="p-4 border-t border-slate-800 bg-slate-900/30 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowResetConfirmModal(false)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={confirmServerResync}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-lg flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Resincronizar Ahora</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Profile & Password Modals */}
      {showProfileModal && currentUser && (
        <UserProfileModal
          employee={currentUser}
          activeRole={activeRole}
          onClose={() => setShowProfileModal(false)}
          onUpdateEmployee={(updated) => {
            setCurrentUser(updated);
            setEmployees((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
          }}
          onRecordAudit={(act, det) =>
            handleRecordAudit(
              act,
              det,
              currentUser.dni,
              `${currentUser.first_name} ${currentUser.last_name}`
            )
          }
        />
      )}

      {showPasswordChangeModal && currentUser && (
        <ForcePasswordChangeModal
          employee={currentUser}
          onPasswordChanged={(updated) => {
            setCurrentUser(updated);
            setEmployees((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
            setShowPasswordChangeModal(false);
            handleRecordAudit(
              'CAMBIO_PASSWORD_OBLIGATORIO',
              'Cambio obligatorio de contraseña de primer ingreso completado.',
              updated.dni
            );
          }}
          onCancelLogout={handleLogout}
        />
      )}
    </div>
  );
};
