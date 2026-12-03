import React, { useState, useEffect } from 'react';
import {
  Home,
  Building2,
  Users,
  Clock,
  ClipboardList,
  Cpu,
  Palmtree,
  FileText,
  ShieldCheck,
  BarChart3,
  Lock,
  Settings,
  ChevronDown,
  ChevronRight,
  Menu,
  X,
  UserCheck,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { RoleType } from '../types';
import { VIEW_TO_GROUP, isViewAllowedForRole } from '../utils/router';
import { getRoleLabel, normalizeRole } from '../utils/roleUtils';

export interface MenuSubItem {
  id: string;
  label: string;
  allowedRoles?: RoleType[];
}

export interface MenuGroup {
  id: string;
  label: string;
  icon: React.ElementType;
  subItems?: MenuSubItem[];
  allowedRoles?: RoleType[];
}

interface SidebarProps {
  activeView: string;
  setActiveView: (viewId: string) => void;
  activeRole: RoleType;
  isOpenMobile: boolean;
  setIsOpenMobile: (open: boolean) => void;
  isCollapsedDesktop?: boolean;
  onToggleCollapseDesktop?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeView,
  setActiveView,
  activeRole,
  isOpenMobile,
  setIsOpenMobile,
  isCollapsedDesktop = false,
  onToggleCollapseDesktop,
}) => {
  // State for expanded accordion categories
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    inicio: true,
    org: true,
    personnel: true,
    shifts: false,
    attendance: true,
    devices: false,
    vacations: false,
    papeletas: true,
    security: normalizeRole(activeRole) === 'VIGILANCIA',
    reports: false,
    admin: false,
    config: false,
  });

  // Auto-expand group when activeView changes
  useEffect(() => {
    const parentGroup = VIEW_TO_GROUP[activeView];
    if (parentGroup) {
      setExpandedGroups((prev) => ({
        ...prev,
        [parentGroup]: true,
      }));
    }
  }, [activeView]);

  const toggleGroup = (groupId: string) => {
    setExpandedGroups((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  };

  const handleSelectView = (viewId: string) => {
    setActiveView(viewId);
    setIsOpenMobile(false);
  };

  const canonicalRole = normalizeRole(activeRole);
  // Menú único para todos los perfiles (dic-2026). Cada perfil ve solo lo que permite
  // la tabla central de permisos (src/utils/router.ts). Ordenado de lo más usado a lo menos usado.
  const menuGroups: MenuGroup[] = [
    {
      id: 'inicio',
      label: 'Inicio',
      icon: Home,
      subItems: [{ id: 'dash_overview', label: 'Panel de inicio' }],
    },
    {
      id: 'papeletas',
      label: 'Papeletas',
      icon: FileText,
      subItems: [
        { id: 'papeletas_new', label: 'Nueva papeleta' },
        { id: 'papeletas_my', label: 'Mis papeletas' },
        { id: 'papeletas_pending', label: 'Pendientes de visto bueno' },
        { id: 'papeletas_history', label: 'Historial de papeletas' },
      ],
    },
    {
      id: 'vacations',
      label: 'Vacaciones',
      icon: Palmtree,
      subItems: [
        { id: 'vacations_new', label: 'Solicitar vacaciones' },
        { id: 'vacations_requests', label: 'Mis vacaciones' },
        { id: 'vacations_approvals', label: 'Aprobaciones' },
        { id: 'vacations_history', label: 'Historial' },
      ],
    },
    {
      id: 'attendance',
      label: 'Asistencia',
      icon: ClipboardList,
      subItems: [
        // Marcaciones, incidencias y correcciones son pestañas de esta misma pantalla.
        { id: 'attendance_list', label: 'Control de asistencia' },
        { id: 'attendance_memorandums', label: 'Memorándums de comisión' },
      ],
    },
    {
      id: 'security',
      label: 'Garita',
      icon: ShieldCheck,
      subItems: [
        // Salidas pendientes y retornos son pestañas de esta misma pantalla.
        { id: 'security_papeletas', label: 'Salidas y retornos' },
        { id: 'security_outside', label: 'Personal fuera de la sede' },
      ],
    },
    {
      id: 'personnel',
      label: 'Personal',
      icon: Users,
      subItems: [
        { id: 'personnel_list', label: 'Directorio' },
        { id: 'personnel_new', label: 'Registrar personal' },
        { id: 'personnel_assign', label: 'Asignaciones' },
        { id: 'personnel_encargaturas', label: 'Encargaturas temporales' },
        { id: 'personnel_history', label: 'Historial' },
        { id: 'personnel_bulk', label: 'Carga masiva Excel' },
      ],
    },
    {
      id: 'shifts',
      label: 'Horarios',
      icon: Clock,
      subItems: [
        { id: 'shifts_turnos', label: 'Turnos' },
        { id: 'shifts_horarios', label: 'Horarios' },
        { id: 'shifts_assign', label: 'Asignación de horarios' },
      ],
    },
    {
      id: 'reports',
      label: 'Reportes',
      icon: BarChart3,
      subItems: [
        // Tardanzas y faltas, y salidas/retornos de garita, son pestañas dentro de cada reporte.
        { id: 'reports_attendance', label: 'Asistencia, tardanzas y faltas' },
        { id: 'reports_overtime', label: 'Horas extras' },
        { id: 'reports_vacations', label: 'Vacaciones' },
        { id: 'reports_papeletas', label: 'Papeletas y garita' },
      ],
    },
    {
      id: 'devices',
      label: 'Biométricos',
      icon: Cpu,
      subItems: [
        { id: 'devices_list', label: 'Marcador ZKTeco G3' },
        { id: 'devices_users', label: 'Usuarios registrados en relojes' },
        { id: 'devices_biotime', label: 'Conexión BioTime PRO' },
        { id: 'devices_sync', label: 'Servidor ADMS (push)' },
        { id: 'devices_agent', label: 'Agente local LAN' },
        { id: 'devices_spec', label: 'Especificación técnica ZK' },
      ],
    },
    {
      id: 'admin',
      label: 'Administración',
      icon: Lock,
      subItems: [
        { id: 'admin_users', label: 'Usuarios' },
        { id: 'admin_roles', label: 'Roles y permisos' },
        { id: 'admin_audit', label: 'Auditoría' },
        { id: 'config_system', label: 'Configuración institucional' },
        { id: 'org_deps', label: 'Organización: dependencias' },
        { id: 'org_dirs', label: 'Organización: direcciones y órganos' },
        { id: 'org_areas', label: 'Organización: áreas' },
        { id: 'org_cargos', label: 'Organización: cargos' },
        { id: 'org_resps', label: 'Organización: jefes y aprobadores' },
        { id: 'org_bulk', label: 'Organización: carga masiva Excel' },
      ],
    },
  ];

  // Filter groups by user role
  // Menú según la tabla central de permisos (src/utils/router.ts): un grupo se muestra si tiene alguna vista permitida.
  const visibleGroups = menuGroups.filter((g) => {
    if (g.subItems && g.subItems.length > 0) {
      return g.subItems.some((sub) => isViewAllowedForRole(sub.id, canonicalRole));
    }
    return isViewAllowedForRole(g.id, canonicalRole);
  });

  const handleGroupHeaderClick = (group: MenuGroup) => {
    const validSubItems = group.subItems?.filter((sub) => {
      return isViewAllowedForRole(sub.id, canonicalRole);
    });

    if (validSubItems && validSubItems.length > 0) {
      const isExpanded = expandedGroups[group.id] ?? false;
      const isAnySubActive = validSubItems.some((sub) => sub.id === activeView);

      if (!isExpanded) {
        setExpandedGroups((prev) => ({ ...prev, [group.id]: true }));
        if (!isAnySubActive && validSubItems[0]) {
          handleSelectView(validSubItems[0].id);
        }
      } else {
        if (!isAnySubActive && validSubItems[0]) {
          handleSelectView(validSubItems[0].id);
        } else {
          toggleGroup(group.id);
        }
      }
    } else {
      handleSelectView(group.id);
    }
  };

  return (
    <>
      {/* Mobile Overlay */}
      {isOpenMobile && (
        <div
          className="fixed inset-0 bg-black/80 z-40 md:hidden backdrop-blur-sm"
          onClick={() => setIsOpenMobile(false)}
        />
      )}

      {/* Sidebar Container */}
      <aside
        className={`fixed top-0 bottom-0 left-0 z-50 w-64 ${
          isCollapsedDesktop ? 'md:w-[72px]' : 'md:w-64'
        } bg-[#090A0D] border-r border-slate-800 text-slate-300 flex flex-col transition-all duration-200 ease-out md:translate-x-0 ${
          isOpenMobile ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Header Branding */}
        <div className={`p-3.5 border-b border-slate-800 flex items-center ${isCollapsedDesktop ? 'md:justify-center' : 'justify-between'} shrink-0 bg-[#060709] min-h-[61px]`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 shrink-0 bg-gradient-to-br from-indigo-600 to-indigo-800 rounded-lg flex items-center justify-center text-white font-black text-sm shadow-md shadow-indigo-600/20">
              DR
            </div>
            <div className={`min-w-0 ${isCollapsedDesktop ? 'md:hidden' : ''}`}>
              <h1 className="font-extrabold text-white text-xs tracking-wider uppercase truncate">
                DRAC CAJAMARCA
              </h1>
              <p className="text-[10px] text-indigo-400 font-medium truncate">Control de Asistencia</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIsOpenMobile(false)}
            className="md:hidden text-slate-400 hover:text-white p-1 rounded shrink-0"
            title="Cerrar menú"
          >
            <X className="w-5 h-5" />
          </button>
          {onToggleCollapseDesktop && !isCollapsedDesktop && (
            <button
              type="button"
              onClick={onToggleCollapseDesktop}
              className="hidden md:inline-flex text-slate-400 hover:text-white hover:bg-slate-800 p-1.5 rounded-lg transition-colors shrink-0"
              title="Contraer menú lateral"
            >
              <PanelLeftClose className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Navigation Content (Scrollable) */}
        <div className="flex-1 overflow-y-auto px-2 py-3 space-y-1 custom-scrollbar">
          {visibleGroups.map((group) => {
            const GroupIcon = group.icon;
            const isExpanded = expandedGroups[group.id] ?? false;

            const validSubItems = group.subItems?.filter((sub) => {
              return isViewAllowedForRole(sub.id, canonicalRole);
            });

            const hasSubItems = validSubItems && validSubItems.length > 0;
            const isGroupActive = validSubItems?.some((sub) => sub.id === activeView);

            return (
              <div key={group.id} className="space-y-0.5">
                <button
                  type="button"
                  title={isCollapsedDesktop ? group.label : undefined}
                  onClick={() => handleGroupHeaderClick(group)}
                  className={`w-full flex items-center ${isCollapsedDesktop ? 'md:justify-center md:px-2' : 'justify-between px-3'} py-2 text-xs font-semibold rounded-lg transition-colors ${
                    isGroupActive
                      ? 'bg-indigo-600/15 text-indigo-300 ring-1 ring-inset ring-indigo-500/30 font-bold'
                      : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <GroupIcon className={`w-4 h-4 shrink-0 ${isGroupActive ? 'text-indigo-400' : 'text-slate-400'}`} />
                    <span className={`truncate ${isCollapsedDesktop ? 'md:hidden' : ''}`}>{group.label}</span>
                  </div>
                  {hasSubItems && (
                    <div className={`text-slate-500 shrink-0 ${isCollapsedDesktop ? 'md:hidden' : ''}`}>
                      {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    </div>
                  )}
                </button>

                {hasSubItems && isExpanded && (
                  <div className={`pl-4 pr-1 py-1 space-y-0.5 border-l border-slate-800 ml-4 my-1 ${isCollapsedDesktop ? 'md:hidden' : ''}`}>
                    {validSubItems.map((sub) => {
                      const isSubActive = activeView === sub.id;
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          onClick={() => handleSelectView(sub.id)}
                          className={`w-full text-left px-2.5 py-1.5 text-[11px] rounded-md transition-colors flex items-center justify-between gap-2 ${
                            isSubActive
                              ? 'bg-indigo-600/20 text-indigo-200 font-semibold ring-1 ring-inset ring-indigo-500/30'
                              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                          }`}
                        >
                          <span className="truncate">{sub.label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Footer Role Badge */}
        <div className="p-3 border-t border-slate-800/80 bg-[#060709] shrink-0">
          {isCollapsedDesktop && onToggleCollapseDesktop && (
            <button
              type="button"
              onClick={onToggleCollapseDesktop}
              className="hidden md:flex w-full items-center justify-center p-2 mb-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              title="Expandir menú lateral"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          )}
          <div className={`flex items-center gap-2 text-[11px] text-slate-400 ${isCollapsedDesktop ? 'md:justify-center' : ''}`} title={`Rol activo: ${getRoleLabel(canonicalRole)}`}>
            <UserCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className={`truncate ${isCollapsedDesktop ? 'md:hidden' : ''}`}>
              Rol: <strong className="text-white font-medium">{getRoleLabel(canonicalRole)}</strong>
            </span>
          </div>
        </div>
      </aside>
    </>
  );
};

