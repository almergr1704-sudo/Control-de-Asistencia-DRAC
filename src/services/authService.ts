import { Employee, PasswordPolicy } from '../types';
import {
  validatePasswordWithPolicy,
  DEFAULT_PASSWORD_POLICY,
} from '../utils/userAuthUtils';
import {
  apiFetch,
  setAccessToken,
  clearAccessToken,
  refreshSession,
} from '../lib/apiClient';
import { normalizeRole, normalizeRoleList } from '../utils/roleUtils';

export interface AuthenticationResponse {
  success: boolean;
  code?:
    | 'SUCCESS'
    | 'NOT_FOUND'
    | 'USER_INACTIVE'
    | 'NO_ACCESS'
    | 'INVALID_CREDENTIALS'
    | 'LOCKED'
    | 'RATE_LIMITED'
    | 'PASSWORD_NOT_INITIALIZED'
    | 'ERROR';
  message: string;
  employee?: Employee;
  requiresPasswordChange: boolean;
  jwtToken?: string | null;
}

export interface BootstrapStatusResponse {
  success: boolean;
  needsBootstrap: boolean;
  claimed: boolean;
  requiresInstallSecret: boolean;
  bootstrapDisabledNoSecret: boolean;
  devModeNoDb: boolean;
}

export interface PasswordChangeResult {
  success: boolean;
  message: string;
  employee?: Employee;
}

function normalizeAuthenticatedEmployee(emp: any): Employee | undefined {
  if (!emp) return undefined;
  const role = normalizeRole(emp.role || emp.primary_role);
  const assigned_roles = normalizeRoleList(emp.assigned_roles || emp.roles, role);
  const { password_hash: _omitH, password_salt: _omitS, ...rest } = emp;
  return {
    ...rest,
    role,
    assigned_roles,
  } as Employee;
}

export async function getBootstrapStatus(): Promise<BootstrapStatusResponse | null> {
  try {
    const res = await apiFetch('/api/auth/bootstrap-status', {
      skipAuth: true,
      skipAuthRefresh: true,
    });
    if (!res.ok) return null;
    return (await res.json()) as BootstrapStatusResponse;
  } catch {
    return null;
  }
}

export async function bootstrapInitialAdmin(params: {
  username: string;
  email: string;
  dni: string;
  password: string;
  bootstrapSecret?: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (params.bootstrapSecret && params.bootstrapSecret.trim()) {
      headers['X-Bootstrap-Secret'] = params.bootstrapSecret.trim();
    }

    const res = await apiFetch('/api/auth/bootstrap-admin', {
      method: 'POST',
      skipAuth: true,
      skipAuthRefresh: true,
      headers,
      body: JSON.stringify({
        username: params.username.trim().toLowerCase(),
        email: params.email.trim().toLowerCase(),
        dni: params.dni.trim(),
        password: params.password,
        bootstrapSecret: params.bootstrapSecret?.trim() || undefined,
      }),
    });

    const data = await res.json().catch(() => null);
    return {
      success: Boolean(res.ok && data?.success),
      message: data?.message || (res.ok ? 'Administrador inicial configurado.' : 'No se pudo configurar el administrador inicial.'),
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || 'Error de conexión con el servidor de autenticación.',
    };
  }
}

export async function loginUser(
  identifier: string,
  plainPassword: string
): Promise<AuthenticationResponse> {
  const cleanId = (identifier || '').trim().toLowerCase();
  const cleanPass = plainPassword || '';

  if (!cleanId || !cleanPass) {
    return {
      success: false,
      code: 'INVALID_CREDENTIALS',
      message: 'Debe ingresar su usuario, DNI o correo institucional y su contraseña.',
      requiresPasswordChange: false,
    };
  }

  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      skipAuth: true,
      skipAuthRefresh: true,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        identifier: cleanId,
        password: cleanPass,
      }),
    });

    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.success || !data?.employee || !data?.jwtToken) {
      clearAccessToken();
      return {
        success: false,
        code: data?.code || (res.status === 423 ? 'LOCKED' : res.status === 429 ? 'RATE_LIMITED' : 'INVALID_CREDENTIALS'),
        message: data?.message || 'No se pudo iniciar sesión. Verifique sus credenciales.',
        requiresPasswordChange: false,
      };
    }

    setAccessToken(data.jwtToken);
    const normalizedEmp = normalizeAuthenticatedEmployee(data.employee);

    return {
      success: true,
      code: 'SUCCESS',
      message: data.message || 'Autenticación institucional exitosa.',
      employee: normalizedEmp,
      requiresPasswordChange: Boolean(data.requiresPasswordChange),
      jwtToken: data.jwtToken,
    };
  } catch (err: any) {
    return {
      success: false,
      code: 'ERROR',
      message: err?.message || 'No se pudo contactar con el servidor de autenticación DRAC.',
      requiresPasswordChange: false,
    };
  }
}

export async function restoreAuthSession() {
  return refreshSession();
}

export async function logoutUser(): Promise<void> {
  try {
    await apiFetch('/api/auth/logout', {
      method: 'POST',
      skipAuthRefresh: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  } catch {
    // Limpiar sesión local aunque el backend no responda
  } finally {
    clearAccessToken();
  }
}

export async function changePasswordPermanently(
  employee: Employee,
  currentPassword: string,
  newPassword: string,
  policy: PasswordPolicy = DEFAULT_PASSWORD_POLICY
): Promise<PasswordChangeResult> {
  if (!currentPassword) {
    return {
      success: false,
      message: 'Debe ingresar su contraseña actual.',
    };
  }

  const validation = await validatePasswordWithPolicy(newPassword, policy);
  if (!validation.valid) {
    return {
      success: false,
      message: validation.errors[0] || 'La nueva contraseña no cumple con la política de seguridad institucional.',
    };
  }

  if (newPassword === currentPassword) {
    return {
      success: false,
      message: 'La nueva contraseña debe ser diferente a la contraseña actual.',
    };
  }

  const cleanUsername = (employee.username || employee.dni || '').trim().toLowerCase();

  try {
    const res = await apiFetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: employee.id,
        username: cleanUsername,
        dni: employee.dni,
        currentPassword,
        newPassword,
      }),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
      return {
        success: false,
        message: data?.message || 'No se pudo actualizar la contraseña en el servidor.',
      };
    }

    const updatedEmployee = normalizeAuthenticatedEmployee(
      data.employee || {
        ...employee,
        password_change_required: false,
        primer_ingreso: 'COMPLETADO',
        last_password_change: new Date().toISOString(),
      }
    );

    return {
      success: true,
      message: data.message || 'Contraseña actualizada de forma segura.',
      employee: updatedEmployee,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || 'Error de conexión al actualizar la contraseña.',
    };
  }
}
