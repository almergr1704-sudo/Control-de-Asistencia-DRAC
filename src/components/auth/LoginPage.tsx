import React, { useState, useEffect } from 'react';
import { Employee, RoleType } from '../../types';
import { getEmployeeAssignedRoles } from '../../utils/userAuthUtils';
import {
  bootstrapInitialAdmin,
  BootstrapStatusResponse,
  getBootstrapStatus,
  loginUser,
} from '../../services/authService';
import { fetchServerHealth, HealthStatus } from '../../lib/apiClient';
import {
  Lock,
  User,
  Eye,
  EyeOff,
  ShieldCheck,
  AlertCircle,
  Building2,
  KeyRound,
  ChevronRight,
  AlertTriangle,
  Mail,
  CreditCard,
  UserPlus,
} from 'lucide-react';

interface LoginPageProps {
  onLoginSuccess: (employee: Employee, selectedRole: RoleType, requiresPasswordChange: boolean) => void;
  onRecordAudit: (action: string, details: string, empDni?: string, empName?: string) => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  onLoginSuccess,
  onRecordAudit,
}) => {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Server health & initial bootstrap detection
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [bootstrapStatus, setBootstrapStatus] = useState<BootstrapStatusResponse | null>(null);

  // Bootstrap form state (only when needsBootstrap && !bootstrapDisabledNoSecret)
  const [bootUsername, setBootUsername] = useState('');
  const [bootEmail, setBootEmail] = useState('');
  const [bootDni, setBootDni] = useState('');
  const [bootPassword, setBootPassword] = useState('');
  const [bootConfirmPassword, setBootConfirmPassword] = useState('');
  const [bootSecret, setBootSecret] = useState('');

  useEffect(() => {
    let active = true;
    Promise.all([fetchServerHealth(), getBootstrapStatus()]).then(([h, bs]) => {
      if (!active) return;
      setHealth(h);
      setBootstrapStatus(bs);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanId = identifier.trim();
    if (!cleanId || !password) {
      setErrorMessage('Por favor ingrese su usuario institucional o DNI y su contraseña.');
      return;
    }

    setIsLoading(true);

    try {
      const authResult = await loginUser(cleanId, password);

      if (!authResult.success || !authResult.employee) {
        setErrorMessage(authResult.message || 'Credenciales incorrectas.');
        onRecordAudit(
          'LOGIN_FALLIDO',
          `Intento fallido de inicio de sesión con identificador: "${cleanId}" - Razón: ${authResult.message}`,
          cleanId
        );
        setIsLoading(false);
        return;
      }

      const emp = authResult.employee;
      const requiresPasswordChange = authResult.requiresPasswordChange;

      if (emp.active === false || emp.account_status === 'INACTIVE') {
        const inactiveMsg = 'Su usuario se encuentra inactivo. Comuníquese con el administrador del sistema.';
        setErrorMessage(inactiveMsg);
        onRecordAudit(
          'LOGIN_RECHAZADO_INACTIVO',
          `Intento de acceso de trabajador inactivo: ${emp.first_name} ${emp.last_name} (DNI ${emp.dni})`,
          emp.dni,
          `${emp.first_name} ${emp.last_name}`
        );
        setIsLoading(false);
        return;
      }

      const assignedRoles = getEmployeeAssignedRoles(emp);
      const initialRole: RoleType = emp.role || (assignedRoles.length > 0 ? assignedRoles[0] : 'TRABAJADOR');

      onRecordAudit(
        'LOGIN_EXITOSO',
        `Inicio de sesión exitoso de ${emp.first_name} ${emp.last_name} (@${emp.username || emp.dni}) con rol [${initialRole}]`,
        emp.dni,
        `${emp.first_name} ${emp.last_name}`
      );

      onLoginSuccess(emp, initialRole, requiresPasswordChange);
    } catch {
      setErrorMessage('Ocurrió un error al procesar el inicio de sesión. Intente nuevamente.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleBootstrapSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    if (bootPassword !== bootConfirmPassword) {
      setErrorMessage('Las contraseñas del administrador inicial no coinciden.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await bootstrapInitialAdmin({
        username: bootUsername,
        email: bootEmail,
        dni: bootDni,
        password: bootPassword,
        bootstrapSecret: bootSecret || undefined,
      });

      if (!res.success) {
        setErrorMessage(res.message);
        setIsLoading(false);
        return;
      }

      const updatedStatus = await getBootstrapStatus();
      setBootstrapStatus(updatedStatus);

      // Iniciar sesión automáticamente tras crear el primer SUPER_ADMIN
      const authResult = await loginUser(bootUsername.trim().toLowerCase(), bootPassword);
      if (authResult.success && authResult.employee) {
        const emp = authResult.employee;
        const assignedRoles = getEmployeeAssignedRoles(emp);
        const initialRole: RoleType = emp.role || assignedRoles[0] || 'SUPER_ADMIN';
        onLoginSuccess(emp, initialRole, authResult.requiresPasswordChange);
        return;
      }

      setIdentifier(bootUsername.trim().toLowerCase());
      setSuccessMessage('Super Administrador creado. Ingrese sus credenciales para iniciar sesión.');
    } catch {
      setErrorMessage('Error al registrar el Súper Administrador inicial.');
    } finally {
      setIsLoading(false);
    }
  };

  const showBootstrapWizard = Boolean(bootstrapStatus?.needsBootstrap && !bootstrapStatus?.bootstrapDisabledNoSecret);
  const showBootstrapCliNotice = Boolean(bootstrapStatus?.needsBootstrap && bootstrapStatus?.bootstrapDisabledNoSecret);

  return (
    <div className="min-h-screen bg-[#07080A] text-slate-100 flex flex-col justify-between selection:bg-emerald-500 selection:text-white relative overflow-hidden">
      {/* Subtle institutional ambient background */}
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-emerald-950/20 via-transparent to-transparent pointer-events-none" />
      <div className="absolute -top-40 -left-40 w-96 h-96 bg-emerald-600/10 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-40 -right-40 w-96 h-96 bg-emerald-700/10 rounded-full blur-3xl pointer-events-none" />

      {/* Dev-Mode Warning Banner (only when server has no DATABASE_URL in development) */}
      {health?.devModeNoDb && (
        <div className="relative z-20 bg-amber-500/15 border-b border-amber-500/40 text-amber-200 px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2 text-center">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            {health.devModeWarning || 'Modo desarrollo: sin PostgreSQL, los datos no se guardan de forma permanente'}
          </span>
        </div>
      )}

      {/* Institutional Top Ribbon */}
      <header className="relative z-10 border-b border-slate-800/80 bg-[#0B0D13]/80 backdrop-blur-md px-4 py-3">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-700 p-0.5 shadow-lg shadow-emerald-950/50 flex items-center justify-center">
              <div className="w-full h-full bg-[#07080A] rounded-[10px] flex items-center justify-center">
                <Building2 className="w-5 h-5 text-emerald-400" />
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400 font-mono">
                Gobierno Regional Cajamarca
              </div>
              <h1 className="text-sm sm:text-base font-bold text-slate-100 tracking-tight">
                Dirección Regional de Agricultura (DRAC)
              </h1>
            </div>
          </div>

          <div className="hidden sm:flex items-center gap-2 text-xs text-slate-400 bg-slate-900/90 border border-slate-800 px-3 py-1.5 rounded-lg">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="font-mono">Control de Asistencia v3.0</span>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="relative z-10 flex-1 flex items-center justify-center p-4 sm:p-6 lg:p-8">
        <div className="w-full max-w-md space-y-6">
          <div className="bg-[#0D1017] border border-slate-800/90 rounded-2xl p-6 sm:p-8 shadow-2xl shadow-black/80 relative">
            {/* Header */}
            <div className="text-center space-y-2 mb-6">
              <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 mb-1">
                {showBootstrapWizard ? <UserPlus className="w-6 h-6" /> : <KeyRound className="w-6 h-6" />}
              </div>
              <h2 className="text-xl font-bold text-slate-100 tracking-tight">
                {showBootstrapWizard
                  ? 'Configuración Inicial (Primer Súper Admin)'
                  : 'Acceso al Sistema'}
              </h2>
              <p className="text-xs text-slate-400 leading-relaxed max-w-sm mx-auto">
                {showBootstrapWizard
                  ? 'No existe ningún Súper Administrador registrado. Cree la cuenta administrativa inicial para comenzar a operar.'
                  : 'Ingrese con su usuario institucional, DNI o correo y su contraseña registrada.'}
              </p>
            </div>

            {showBootstrapCliNotice && (
              <div className="mb-5 p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-xl text-amber-200 text-xs space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>Bootstrap web deshabilitado en producción</span>
                </div>
                <p className="text-[11px] leading-relaxed text-amber-200/90">
                  No se detectó un Súper Administrador ni un secreto de instalación configurado. Ejecute <code className="font-mono bg-black/40 px-1 py-0.5 rounded">node scripts/bootstrap-admin.mjs</code> en el servidor Windows para crear la cuenta inicial.
                </p>
              </div>
            )}

            {successMessage && (
              <div className="mb-5 p-3.5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-300 text-xs">
                {successMessage}
              </div>
            )}

            {errorMessage && (
              <div className="mb-5 p-3.5 bg-rose-500/10 border border-rose-500/30 rounded-xl flex items-start gap-3 text-rose-300 text-xs animate-in fade-in duration-200">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
                <div className="leading-snug">
                  <span className="font-semibold block mb-0.5">Atención:</span>
                  {errorMessage}
                </div>
              </div>
            )}

            {showBootstrapWizard ? (
              <form onSubmit={handleBootstrapSubmit} className="space-y-3.5">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1 uppercase tracking-wider">
                    Usuario Institucional <span className="text-emerald-400">*</span>
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-slate-500 absolute left-3.5 top-2.5" />
                    <input
                      type="text"
                      value={bootUsername}
                      onChange={(e) => setBootUsername(e.target.value)}
                      placeholder="Nombre de usuario único"
                      required
                      minLength={3}
                      className="w-full pl-10 pr-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-300 mb-1 uppercase tracking-wider">
                      DNI <span className="text-emerald-400">*</span>
                    </label>
                    <div className="relative">
                      <CreditCard className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
                      <input
                        type="text"
                        value={bootDni}
                        onChange={(e) => setBootDni(e.target.value)}
                        placeholder="8 a 15 dígitos"
                        required
                        minLength={8}
                        maxLength={15}
                        className="w-full pl-9 pr-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-300 mb-1 uppercase tracking-wider">
                      Correo <span className="text-emerald-400">*</span>
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
                      <input
                        type="email"
                        value={bootEmail}
                        onChange={(e) => setBootEmail(e.target.value)}
                        placeholder="correo@drac.gob.pe"
                        required
                        className="w-full pl-9 pr-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1 uppercase tracking-wider">
                    Contraseña Segura (Mín. 10 caracteres) <span className="text-emerald-400">*</span>
                  </label>
                  <input
                    type="password"
                    value={bootPassword}
                    onChange={(e) => setBootPassword(e.target.value)}
                    placeholder="Mayúscula, minúscula, número y símbolo"
                    required
                    minLength={10}
                    autoComplete="new-password"
                    className="w-full px-3.5 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1 uppercase tracking-wider">
                    Confirmar Contraseña <span className="text-emerald-400">*</span>
                  </label>
                  <input
                    type="password"
                    value={bootConfirmPassword}
                    onChange={(e) => setBootConfirmPassword(e.target.value)}
                    placeholder="Repita la contraseña"
                    required
                    minLength={10}
                    autoComplete="new-password"
                    className="w-full px-3.5 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                  />
                </div>

                {bootstrapStatus?.requiresInstallSecret && (
                  <div>
                    <label className="block text-[11px] font-semibold text-amber-300 mb-1 uppercase tracking-wider">
                      Secreto de Instalación <span className="text-rose-400">*</span>
                    </label>
                    <input
                      type="password"
                      value={bootSecret}
                      onChange={(e) => setBootSecret(e.target.value)}
                      placeholder="Token o clave ADMIN_BOOTSTRAP_TOKEN"
                      required
                      className="w-full px-3.5 py-2 bg-slate-900/90 border border-amber-500/40 rounded-xl text-xs text-slate-100 font-mono focus:outline-none focus:border-amber-400"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full mt-2 py-3 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-800/50 text-white text-sm font-semibold rounded-xl transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isLoading ? 'Creando Súper Admin...' : 'Crear Súper Administrador e Ingresar'}
                </button>
              </form>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5 uppercase tracking-wider">
                    Usuario o DNI <span className="text-emerald-400">*</span>
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <User className="w-4 h-4" />
                    </div>
                    <input
                      type="text"
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      placeholder="Usuario institucional o DNI"
                      required
                      autoFocus
                      autoComplete="username"
                      className="w-full pl-10 pr-4 py-2.5 bg-slate-900/90 border border-slate-700/80 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 focus:border-emerald-500 transition-all font-mono"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                      Contraseña <span className="text-emerald-400">*</span>
                    </label>
                  </div>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <Lock className="w-4 h-4" />
                    </div>
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••••••"
                      required
                      autoComplete="current-password"
                      className="w-full pl-10 pr-11 py-2.5 bg-slate-900/90 border border-slate-700/80 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 focus:border-emerald-500 transition-all font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-slate-400 hover:text-slate-200 transition-colors"
                      title={showPassword ? 'Ocultar contraseña' : 'Ver contraseña'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full mt-2 py-3 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-800/50 text-white text-sm font-semibold rounded-xl transition-all shadow-lg shadow-emerald-950/60 flex items-center justify-center gap-2 cursor-pointer disabled:cursor-not-allowed group active:scale-[0.99]"
                >
                  {isLoading ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      <span>Validando credenciales...</span>
                    </>
                  ) : (
                    <>
                      <span>Iniciar sesión</span>
                      <ChevronRight className="w-4 h-4 transition-transform group-hover:translate-x-0.5" />
                    </>
                  )}
                </button>
              </form>
            )}
          </div>

          <div className="text-center text-[11px] text-slate-400 flex items-center justify-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>Sesión protegida con JWT en memoria, cookie HttpOnly y cifrado scrypt en servidor</span>
          </div>
        </div>
      </main>

      <footer className="relative z-10 border-t border-slate-800/80 bg-[#0B0D13]/60 py-3 px-4 text-center text-xs text-slate-400">
        <p>© 2026 Dirección Regional de Agricultura Cajamarca. Todos los derechos reservados.</p>
      </footer>
    </div>
  );
};
