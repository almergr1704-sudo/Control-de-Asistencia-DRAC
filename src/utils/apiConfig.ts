/**
 * DRAC Cajamarca - API & WebSocket URL Configuration Helper
 * Resuelve rutas HTTPS/WSS hacia el servidor central (OCI / Express)
 * soportando Vercel (VITE_API_BASE_URL), desarrollo local y Electron desktop.
 */

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function getApiBaseUrl(): string {
  const envBase =
    typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_BASE_URL
      ? String((import.meta as any).env.VITE_API_BASE_URL).trim()
      : '';

  if (envBase) {
    return trimTrailingSlash(envBase);
  }

  if (typeof window !== 'undefined') {
    if (window.location.protocol === 'file:') {
      return 'http://127.0.0.1:3000';
    }
  }

  return '';
}

export function getApiUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    return path;
  }
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${cleanPath}` : cleanPath;
}

export function getWsUrl(): string {
  const envWs =
    typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_WS_URL
      ? String((import.meta as any).env.VITE_WS_URL).trim()
      : '';

  if (envWs) {
    return trimTrailingSlash(envWs);
  }

  const base = getApiBaseUrl();
  if (base) {
    try {
      const parsed = new URL(base);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${parsed.host}/ws`;
    } catch {
      // Fallback abajo
    }
  }

  if (typeof window !== 'undefined') {
    if (window.location.protocol === 'file:') {
      return 'ws://127.0.0.1:3000/ws';
    }
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${window.location.host}/ws`;
  }

  return 'ws://127.0.0.1:3000/ws';
}
