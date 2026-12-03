import React, { useState } from 'react';
import {
  Menu,
  RotateCcw,
  ShieldCheck,
  LogOut,
  KeyRound,
  ChevronDown,
  Database,
  Minus,
  Square,
  X,
  PanelLeftClose,
  PanelLeftOpen,
  Wifi,
  WifiOff,
  RefreshCw,
} from 'lucide-react';
import { Employee, RoleType } from '../types';
import { getEmployeeAssignedRoles } from '../utils/userAuthUtils';
import { getAppOrigin } from '../lib/apiClient';
import { getRoleMeta, isSuperOrSystemAdmin } from '../utils/roleUtils';
import { RealtimeConnectionStatus } from '../hooks/useRealtime';

interface HeaderProps {
  activeRole: RoleType;
  setActiveRole: (role: RoleType) => void;
  currentUser?: Employee | null;
  onOpenProfile: () => void;
  onLogout: () => void;
  /** Abre directamente el cambio de contraseña (disponible en todos los perfiles). */
  onChangePassword?: () => void;
  onResetData: () => void;
  onToggleSidebarMobile: () => void;
  isSidebarCollapsed?: boolean;
  onToggleSidebarDesktop?: () => void;
  realtimeStatus?: RealtimeConnectionStatus;
}

export const Header: React.FC<HeaderProps> = ({
  activeRole,
  setActiveRole,
  currentUser,
  onOpenProfile,
  onLogout,
  onChangePassword,
  onResetData,
  onToggleSidebarMobile,
  isSidebarCollapsed = false,
  onToggleSidebarDesktop,
  realtimeStatus = 'OFFLINE',
}) => {
  const [showRoleDropdown, setShowRoleDropdown] = useState(false);

  const userRoles = currentUser ? getEmployeeAssignedRoles(currentUser) : [activeRole];
  const activeConf = getRoleMeta(activeRole);

  const isDesktop = typeof window !== 'undefined' && Boolean(window.electronAPI?.isDesktop);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);

  const handleMinimize = () => {
    window.electronAPI?.minimize();
  };

  const handleMaximize = async () => {
    window.electronAPI?.maximize();
    if (window.electronAPI?.isMaximized) {
      const max = await window.electronAPI.isMaximized().catch(() => false);
      setIsWindowMaximized(max);
    }
  };

  const handleClose = () => {
    window.electronAPI?.close();
  };

  const realtimeBadge =
    realtimeStatus === 'ONLINE'
      ? {
          text: 'En línea',
          cls: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
          icon: <Wifi className="w-3 h-3 text-emerald-400 shrink-0" />,
        }
      : realtimeStatus === 'RECONNECTING'
      ? {
          text: 'Reconectando',
          cls: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
          icon: <RefreshCw className="w-3 h-3 text-amber-400 animate-spin shrink-0" />,
        }
      : {
          text: 'Sin conexión',
          cls: 'bg-slate-800 text-slate-400 border-slate-700',
          icon: <WifiOff className="w-3 h-3 text-slate-400 shrink-0" />,
        };

  return (
    <header
      className={`bg-[#090A0D] border-b border-slate-800 text-slate-300 sticky top-0 z-30 shadow-md transition-all duration-200 ${
        isSidebarCollapsed ? 'md:pl-[72px]' : 'md:pl-64'
      }`}
    >
      <div className="px-4 sm:px-6 lg:px-8 py-2.5 flex items-center justify-between gap-3 min-w-0">
        {/* Left Side */}
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onToggleSidebarMobile}
            className="md:hidden p-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg transition-colors cursor-pointer shrink-0"
            title="Abrir Menú Principal"
          >
            <Menu className="w-5 h-5" />
          </button>

          {onToggleSidebarDesktop && (
            <button
              type="button"
              onClick={onToggleSidebarDesktop}
              className="hidden md:inline-flex p-2 bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 rounded-lg transition-colors cursor-pointer shrink-0"
              title={isSidebarCollapsed ? 'Expandir menú lateral' : 'Contraer menú lateral'}
            >
              {isSidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </button>
          )}

          <div className="min-w-0">
            <h1 className="font-bold text-white text-xs sm:text-sm tracking-tight uppercase flex items-center gap-2 min-w-0">
              <span className="truncate">DIRECCIÓN REGIONAL DE AGRICULTURA CAJAMARCA</span>
              <span className="hidden xl:inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/25 text-[10px] font-mono normal-case shrink-0">
                <Database className="w-3 h-3 text-indigo-400 shrink-0" />
                <span>PostgreSQL API [{getAppOrigin()}]</span>
              </span>
              <span
                className={`hidden sm:inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[10px] font-mono normal-case shrink-0 ${realtimeBadge.cls}`}
                title="Estado de conexión en tiempo real (WebSocket)"
              >
                {realtimeBadge.icon}
                <span>{realtimeBadge.text}</span>
              </span>
            </h1>
            <p className="text-[11px] text-slate-400 hidden sm:block truncate">
              Sistema Institucional de Control de Asistencia y Gestión de Personal
            </p>
          </div>
        </div>

        {/* Right Side */}
        <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
          {currentUser ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onOpenProfile}
                className="flex items-center gap-2.5 px-3 py-1.5 rounded-xl bg-slate-900/90 hover:bg-slate-800 border border-slate-700/80 transition-all text-left cursor-pointer group"
                title="Ver mi ficha del servidor y cambiar contraseña"
              >
                <div className="w-7 h-7 rounded-lg bg-emerald-500/20 border border-emerald-500/30 text-emerald-400 flex items-center justify-center font-bold text-xs">
                  {currentUser.first_name?.[0]}
                  {currentUser.last_name?.[0]}
                </div>
                <div className="hidden sm:block">
                  <div className="text-xs font-semibold text-slate-100 group-hover:text-emerald-400 transition-colors leading-tight">
                    {currentUser.first_name} {currentUser.last_name}
                  </div>
                  <div className="text-[10px] text-slate-400 font-mono flex items-center gap-1">
                    <span>@{currentUser.username || currentUser.dni}</span>
                    <span className="text-slate-600">·</span>
                    <span className="text-emerald-400 font-semibold">{activeConf.shortLabel}</span>
                  </div>
                </div>
              </button>

              {userRoles.length > 1 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowRoleDropdown(!showRoleDropdown)}
                    className="px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-xl text-xs font-medium text-slate-300 hover:text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                    title="Alternar perfil de trabajo"
                  >
                    <span className="hidden md:inline text-slate-400">Rol:</span>
                    <span className="font-semibold text-emerald-400">{activeConf.shortLabel}</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                  </button>

                  {showRoleDropdown && (
                    <div
                      className="absolute right-0 mt-1 w-56 bg-[#0D1017] border border-slate-700 rounded-xl shadow-xl z-50 p-1 space-y-1 animate-in fade-in duration-150"
                      onClick={() => setShowRoleDropdown(false)}
                    >
                      <div className="px-2.5 py-1.5 text-[10px] font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800">
                        Mis Perfiles Asignados
                      </div>
                      {userRoles.map((r) => {
                        const conf = getRoleMeta(r);
                        const isSelected = activeRole === r;
                        return (
                          <button
                            key={r}
                            type="button"
                            onClick={() => setActiveRole(r)}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between transition-colors ${
                              isSelected
                                ? 'bg-emerald-500/20 text-emerald-300 font-semibold'
                                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                            }`}
                          >
                            <span>{conf.label}</span>
                            {isSelected && <span className="text-[10px] text-emerald-400">✓ Activo</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 font-mono">Sesión no iniciada</span>
            </div>
          )}

          {currentUser && onChangePassword && (
            <button
              type="button"
              onClick={onChangePassword}
              className="p-2 text-slate-400 hover:text-emerald-300 hover:bg-emerald-950/30 border border-transparent hover:border-emerald-800/50 rounded-lg transition-colors flex items-center gap-1.5"
              title="Cambiar mi contraseña"
            >
              <KeyRound className="w-4 h-4 shrink-0" />
              <span className="hidden lg:inline text-xs font-medium">Cambiar contraseña</span>
            </button>
          )}

          {currentUser && (
            <button
              type="button"
              onClick={onLogout}
              className="p-2 text-slate-400 hover:text-rose-400 hover:bg-rose-950/30 border border-transparent hover:border-rose-900/50 rounded-xl transition-all cursor-pointer flex items-center gap-1.5"
              title="Cerrar sesión institucional"
            >
              <LogOut className="w-4 h-4 shrink-0" />
              <span className="hidden lg:inline text-xs font-medium">Cerrar Sesión</span>
            </button>
          )}

          {isSuperOrSystemAdmin(activeRole) && (
            <button
              type="button"
              onClick={onResetData}
              className="p-2 bg-rose-950/30 hover:bg-rose-900/50 text-rose-300 border border-rose-800/40 rounded-xl text-xs font-semibold flex items-center gap-1 transition-colors cursor-pointer"
              title="Limpiar caché local del navegador"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          )}

          {isDesktop && (
            <div className="flex items-center gap-1 pl-2 border-l border-slate-800 ml-1">
              <button
                type="button"
                onClick={handleMinimize}
                className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                title="Minimizar ventana"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleMaximize}
                className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                title={isWindowMaximized ? 'Restaurar ventana' : 'Maximizar ventana'}
              >
                <Square className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={handleClose}
                className="p-1.5 text-slate-400 hover:text-rose-400 hover:bg-rose-950/40 rounded-lg transition-colors cursor-pointer"
                title="Cerrar ventana"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
