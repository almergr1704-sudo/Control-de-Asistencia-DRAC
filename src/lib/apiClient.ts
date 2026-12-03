import { AppOrigin, Employee } from '../types';
import { getApiUrl } from '../utils/apiConfig';
import { normalizeRole, normalizeRoleList } from '../utils/roleUtils';

/**
 * Cliente HTTP centralizado DRAC Cajamarca
 * - Almacena el Access JWT exclusivamente en memoria (nunca en localStorage/sessionStorage).
 * - Recupera y renueva la sesión mediante la cookie HttpOnly / Secure / SameSite=None (/api/auth/refresh).
 * - Adjunta cabeceras anti-CSRF y credenciales en todas las peticiones protegidas.
 */

let inMemoryAccessToken: string | null = null;
/** Perfil activo elegido al ingresar; el servidor aplica solo este perfil (cabecera X-Active-Role). */
let inMemoryActiveRole: string | null = null;
export function setActiveRoleForApi(role: string | null | undefined): void {
  inMemoryActiveRole = role ? String(role) : null;
}
let refreshInFlight: Promise<RefreshSessionResult> | null = null;

export interface HealthStatus {
  status: string;
  appVersion?: string;
  schemaVersion?: string;
  postgresConfigured: boolean;
  devModeNoDb: boolean;
  devModeWarning: string | null;
  timestamp?: string;
}

export interface RefreshSessionResult {
  success: boolean;
  jwtToken?: string | null;
  employee?: Employee | null;
  requiresPasswordChange?: boolean;
  message?: string;
}

export function getAppOrigin(): AppOrigin {
  if (typeof window !== 'undefined' && Boolean((window as any).electronAPI?.isDesktop)) {
    return 'DESKTOP';
  }
  return 'WEB';
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function setAccessToken(token: string | null): void {
  inMemoryAccessToken = token ? String(token).trim() || null : null;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('drac:auth-token-changed', {
        detail: { authenticated: Boolean(inMemoryAccessToken) },
      })
    );
  }
}

export function clearAccessToken(): void {
  setAccessToken(null);
}

function normalizeEmployeeRoles(emp: any): Employee | null {
  if (!emp) return null;
  const role = normalizeRole(emp.role);
  const assigned_roles = normalizeRoleList(emp.assigned_roles, role);
  return {
    ...emp,
    role,
    assigned_roles,
  };
}

/**
 * Renueva el Access JWT usando la cookie HttpOnly (single-flight para evitar carreras por rotación de token).
 */
export async function refreshSession(): Promise<RefreshSessionResult> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async () => {
    try {
      const res = await fetch(getApiUrl('/api/auth/refresh'), {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'DRAC-Client',
          'X-App-Origin': getAppOrigin(),
        },
        body: JSON.stringify({}),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data?.jwtToken) {
        clearAccessToken();
        return {
          success: false,
          message: data?.message || 'Sesión expirada o no iniciada.',
        };
      }

      setAccessToken(data.jwtToken);
      return {
        success: true,
        jwtToken: data.jwtToken,
        employee: normalizeEmployeeRoles(data.employee),
        requiresPasswordChange: Boolean(data.requiresPasswordChange),
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'No se pudo contactar al servidor de autenticación.',
      };
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

export interface ApiFetchOptions extends RequestInit {
  skipAuth?: boolean;
  skipAuthRefresh?: boolean;
}

/**
 * Wrapper fetch centralizado:
 * - Resuelve ruta vía getApiUrl()
 * - Envía credentials: 'include' y cabeceras CSRF seguras
 * - Adjunta Authorization: Bearer <JWT en memoria>
 * - Ante 401 intenta renovar la sesión una vez vía cookie HttpOnly y reintenta la petición
 */
export async function apiFetch(path: string, options: ApiFetchOptions = {}): Promise<Response> {
  const { skipAuth = false, skipAuthRefresh = false, headers: customHeaders, ...rest } = options;
  const url = getApiUrl(path);

  const buildHeaders = (tokenOverride?: string | null): Headers => {
    const h = new Headers(customHeaders || {});
    if (!h.has('X-Requested-With')) {
      h.set('X-Requested-With', 'DRAC-Client');
    }
    if (inMemoryActiveRole && !h.has('X-Active-Role')) {
      h.set('X-Active-Role', inMemoryActiveRole);
    }
    if (!h.has('X-App-Origin')) {
      h.set('X-App-Origin', getAppOrigin());
    }
    if (!skipAuth) {
      const tok = tokenOverride !== undefined ? tokenOverride : inMemoryAccessToken;
      if (tok && !h.has('Authorization')) {
        h.set('Authorization', `Bearer ${tok}`);
      }
    }
    return h;
  };

  const response = await fetch(url, {
    ...rest,
    credentials: 'include',
    headers: buildHeaders(),
  });

  const isAuthBypassPath =
    path.includes('/api/auth/login') ||
    path.includes('/api/auth/refresh') ||
    path.includes('/api/auth/bootstrap-admin');

  if (response.status === 401 && !skipAuth && !skipAuthRefresh && !isAuthBypassPath) {
    const refreshed = await refreshSession();
    if (refreshed.success && refreshed.jwtToken) {
      return fetch(url, {
        ...rest,
        credentials: 'include',
        headers: buildHeaders(refreshed.jwtToken),
      });
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('drac:auth-expired'));
    }
  }

  return response;
}

export async function apiJson<T = any>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const res = await apiFetch(path, options);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.message || `Error HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number; payload?: any };
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data as T;
}

export async function fetchServerHealth(): Promise<HealthStatus | null> {
  try {
    const res = await apiFetch('/api/health', { skipAuth: true, skipAuthRefresh: true });
    if (!res.ok) return null;
    return (await res.json()) as HealthStatus;
  } catch {
    return null;
  }
}
