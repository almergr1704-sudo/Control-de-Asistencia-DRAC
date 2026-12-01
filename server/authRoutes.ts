import crypto from 'crypto';
import type express from 'express';
import rateLimit from 'express-rate-limit';
import { isDevNoDbMode, isPostgresConfigured, pgQuery, pgWithTransaction } from './pgAdapter';
import {
  hasAnyCanonicalRole,
  normalizeRole,
  normalizeRoleList,
  type CanonicalRole,
} from './roles';

export interface AuthTokenClaims {
  sub: string;
  username: string;
  email: string;
  trabajador_id: string;
  roles: CanonicalRole[];
  primary_role: CanonicalRole;
  jti: string;
  token_version: number;
  iat: number;
  exp: number;
}

export interface AuthRoutesDeps {
  readEmployees: () => any[];
  writeEmployees: (employees: any[]) => void;
  appendAudit?: (entry: Record<string, any>) => void;
}

const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32);
const REFRESH_COOKIE_NAME = 'drac_refresh_token';

function getJwtSigningSecret(): Buffer {
  const envSecret = process.env.AUTH_JWT_SECRET;
  if (envSecret && envSecret.trim().length >= 16) {
    return crypto.createHash('sha256').update(envSecret.trim()).digest();
  }
  return EPHEMERAL_JWT_SECRET;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function signAuthJwt(claims: Omit<AuthTokenClaims, 'iat' | 'exp'>): string {
  const ttlSec = Math.max(300, Number(process.env.AUTH_JWT_TTL_SECONDS) || 28800);
  const nowSec = Math.floor(Date.now() / 1000);
  const fullClaims: AuthTokenClaims = {
    ...claims,
    roles: normalizeRoleList(claims.roles, claims.primary_role),
    primary_role: normalizeRole(claims.primary_role),
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(fullClaims));
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', getJwtSigningSecret()).update(`${header}.${body}`).digest()
  );
  return `${header}.${body}.${sig}`;
}

export function verifyAuthJwt(token: string): AuthTokenClaims | null {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', getJwtSigningSecret()).update(`${header}.${body}`).digest()
    );
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const claims = JSON.parse(base64UrlDecode(body).toString('utf8')) as AuthTokenClaims;
    if (!claims || typeof claims.exp !== 'number' || claims.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    if (revokedJtiCache.has(claims.jti)) {
      return null;
    }
    return {
      ...claims,
      roles: normalizeRoleList(claims.roles, claims.primary_role),
      primary_role: normalizeRole(claims.primary_role),
    };
  } catch {
    return null;
  }
}

export async function hashPasswordScrypt(password: string): Promise<{ packed: string; salt: string }> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });
  return {
    salt,
    packed: `scrypt:${salt}:${derived.toString('hex')}`,
  };
}

export async function verifyPasswordServer(
  plainPassword: string,
  storedHash?: string | null,
  storedSalt?: string | null
): Promise<boolean> {
  const pwd = String(plainPassword || '');
  const hashStr = String(storedHash || '');
  if (!pwd || !hashStr) return false;

  if (hashStr.startsWith('scrypt:')) {
    const parts = hashStr.split(':');
    if (parts.length !== 3) return false;
    const [, salt, hexDigest] = parts;
    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(pwd, salt, 64, { N: 16384, r: 8, p: 1 }, (err, buf) => {
        if (err) reject(err);
        else resolve(buf);
      });
    });
    const expected = Buffer.from(hexDigest, 'hex');
    return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
  }

  // Compatibilidad solo lectura para hashes heredados migrados desde SHA-256 saltado
  if (hashStr.includes(':')) {
    const idx = hashStr.indexOf(':');
    const salt = hashStr.slice(0, idx);
    const hex = hashStr.slice(idx + 1);
    const digest = crypto.createHash('sha256').update(`${salt}:${pwd}`).digest('hex');
    const a = Buffer.from(digest);
    const b = Buffer.from(hex);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }

  if (storedSalt) {
    const digest = crypto.createHash('sha256').update(`${storedSalt}:${pwd}`).digest('hex');
    const a = Buffer.from(digest);
    const b = Buffer.from(hashStr);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }

  return false;
}

const failedAttemptsCache = new Map<string, { count: number; lockedUntilMs: number }>();
const refreshFailedAttemptsCache = new Map<string, { count: number; lockedUntilMs: number }>();
const revokedJtiCache = new Set<string>();
const devRefreshSessions = new Map<
  string,
  { userId: string; jti: string; employee: any; roles: CanonicalRole[]; primaryRole: CanonicalRole; expiresAtMs: number }
>();

function timingSafeEqualString(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function getConfiguredBootstrapSecret(): string {
  return String(process.env.ADMIN_BOOTSTRAP_TOKEN || process.env.ADMIN_BOOTSTRAP_PASSWORD || '').trim();
}

function sanitizeEmployeeForClient(emp: any) {
  if (!emp) return emp;
  const copy = { ...emp };
  delete copy.password_hash;
  delete copy.password_salt;
  copy.role = normalizeRole(copy.role);
  copy.assigned_roles = normalizeRoleList(copy.assigned_roles, copy.role);
  return copy;
}

function parseCookies(req: express.Request): Record<string, string> {
  const header = String(req.headers.cookie || '');
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = decodeURIComponent(part.slice(0, idx).trim());
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

function getRefreshTtlDays(): number {
  return Math.max(1, Math.min(30, Number(process.env.AUTH_REFRESH_TTL_DAYS) || 7));
}

function buildRefreshCookieHeader(req: express.Request, tokenValue: string, clear = false): string {
  const isHttps =
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase() === 'https';

  const maxAge = clear ? 0 : getRefreshTtlDays() * 86400;
  const parts = [
    `${REFRESH_COOKIE_NAME}=${clear ? '' : encodeURIComponent(tokenValue)}`,
    'Path=/api/auth',
    'HttpOnly',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps || process.env.NODE_ENV === 'production') {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

function verifyCsrfForCookieEndpoint(req: express.Request): boolean {
  const originHeader = String(req.headers.origin || '').trim();
  const refererHeader = String(req.headers.referer || '').trim();
  const xRequested = String(req.headers['x-requested-with'] || '').trim();
  const xAppOrigin = String(req.headers['x-app-origin'] || '').trim().toUpperCase();
  const allowedEnv = String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();

  const isAllowedOrigin = (candidateOrigin: string): boolean => {
    if (!candidateOrigin) return false;
    if (candidateOrigin === 'null' || candidateOrigin.startsWith('file://') || candidateOrigin.startsWith('app://')) {
      return xAppOrigin === 'DESKTOP';
    }
    if (host) {
      try {
        if (new URL(candidateOrigin).host.toLowerCase() === host.toLowerCase()) return true;
      } catch {}
    }
    if (allowedEnv.length > 0) {
      return allowedEnv.includes(candidateOrigin);
    }
    return process.env.NODE_ENV !== 'production';
  };

  const hasCustomCsrfHeader = Boolean(xRequested || xAppOrigin);

  if (originHeader) {
    if (!isAllowedOrigin(originHeader)) return false;
    return hasCustomCsrfHeader;
  }

  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      if (!isAllowedOrigin(refOrigin)) return false;
      return hasCustomCsrfHeader;
    } catch {
      return false;
    }
  }

  // Sin Origin ni Referer (ej. Electron o cliente nativo): exigir cabecera personalizada anti-CSRF
  return hasCustomCsrfHeader;
}

export function extractBearerToken(req: express.Request): string | null {
  const auth = String(req.headers.authorization || '').trim();
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  return auth.slice(7).trim() || null;
}

export function authenticateBearerMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ success: false, message: 'Sesión no autenticada (Bearer requerido).' });
  }
  const claims = verifyAuthJwt(token);
  if (!claims) {
    return res.status(401).json({ success: false, message: 'Token de sesión inválido o expirado.' });
  }
  (req as any).authUser = claims;
  return next();
}

export function requireRolesMiddleware(allowedRoles: readonly string[]) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const claims = (req as any).authUser as AuthTokenClaims | undefined;
    if (!claims) {
      return res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
    }
    const authorized = hasAnyCanonicalRole([...(claims.roles || []), claims.primary_role], allowedRoles);
    if (!authorized) {
      return res.status(403).json({
        success: false,
        message: 'Acceso denegado: no cuenta con privilegios suficientes para esta operación.',
      });
    }
    return next();
  };
}

/**
 * Si existen variables ADMIN_BOOTSTRAP_PASSWORD en entorno servidor y no hay usuarios administradores con hash,
 * crea el usuario SUPER_ADMIN inicial con cambio obligatorio de contraseña en el primer ingreso.
 * Nunca utiliza contraseñas hardcoded en código fuente.
 */
export async function seedInitialAdminFromEnvIfNeeded(deps: AuthRoutesDeps): Promise<void> {
  const bootPass = String(process.env.ADMIN_BOOTSTRAP_PASSWORD || '').trim();
  const bootUser = String(process.env.ADMIN_BOOTSTRAP_USERNAME || 'superadmin').trim().toLowerCase();
  const bootEmail = String(process.env.ADMIN_BOOTSTRAP_EMAIL || `${bootUser}@drac.gob.pe`).trim().toLowerCase();
  const bootDni = String(process.env.ADMIN_BOOTSTRAP_DNI || '10000001').trim();

  if (!bootPass || bootPass.length < 8) {
    return;
  }

  const hashed = await hashPasswordScrypt(bootPass);

  if (isPostgresConfigured()) {
    const existing = await pgQuery<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM usuarios WHERE password_hash IS NOT NULL`
    ).catch(() => ({ rows: [{ total: '0' }] }));
    if (Number(existing.rows[0]?.total || 0) > 0) return;

    await pgWithTransaction(async (client) => {
      await client.query(
        `INSERT INTO dependencias (id, codigo, nombre, tipo, direccion, activo)
         VALUES ('dep-01', 'SEDE-01', 'Sede Central - DRAC Cajamarca', 'SEDE_CENTRAL', 'Jr. Huánuco N° 100, Cajamarca', TRUE)
         ON CONFLICT (id) DO NOTHING`
      );
      await client.query(
        `INSERT INTO trabajadores (id, codigo_drac, dni, nombres, apellido_paterno, apellido_materno, email, dependencia_id, cargo_nombre, es_jefe, estado)
         VALUES ('emp-super-admin', 'DRAC-0001', $1, 'Administrador', 'General', 'DRAC', $2, 'dep-01', 'Administrador del Sistema', TRUE, 'ACTIVO')
         ON CONFLICT (dni) DO NOTHING`,
        [bootDni, bootEmail]
      );
      const tRow = await client.query(`SELECT id FROM trabajadores WHERE dni = $1 LIMIT 1`, [bootDni]);
      const tId = tRow.rows[0]?.id || 'emp-super-admin';
      await client.query(
        `INSERT INTO usuarios (username, trabajador_id, email, roles, primary_role, password_algo, password_hash, password_salt, requiere_cambio_password, activo)
         VALUES ($1, $2, $3, ARRAY['SUPER_ADMIN']::TEXT[], 'SUPER_ADMIN', 'scrypt', $4, $5, TRUE, TRUE)
         ON CONFLICT (username) DO NOTHING`,
        [bootUser, tId, bootEmail, hashed.packed, hashed.salt]
      );
    });
    console.log(`[AUTH] Administrador inicial '${bootUser}' inicializado desde variables de entorno (cambio de contraseña obligatorio).`);
    return;
  }

  if (isDevNoDbMode()) {
    const emps = deps.readEmployees();
    const hasHashedAdmin = emps.some(
      (e) =>
        Boolean(e.password_hash) &&
        hasAnyCanonicalRole(Array.isArray(e.assigned_roles) ? e.assigned_roles : [e.role], ['SUPER_ADMIN'])
    );
    if (!hasHashedAdmin) {
      const nowIso = new Date().toISOString();
      const idx = emps.findIndex((e) => e.dni === bootDni || e.username === bootUser);
      const adminRec = {
        ...(idx >= 0 ? emps[idx] : {}),
        id: idx >= 0 ? emps[idx].id : 'emp-super-admin',
        codigo_trabajador: idx >= 0 ? emps[idx].codigo_trabajador : 'DRAC-0001',
        dni: bootDni,
        first_name: 'Administrador',
        last_name: 'Sistema DRAC',
        username: bootUser,
        email: bootEmail,
        dependencia_id: 'dep-01',
        dependencia_name: 'Sede Central - DRAC Cajamarca',
        area_id: 'area-01',
        area_name: 'Oficina de Recursos Humanos',
        position: 'Super Administrador del Sistema',
        role: 'SUPER_ADMIN',
        assigned_roles: ['SUPER_ADMIN'],
        has_system_access: true,
        account_status: 'ACTIVE',
        active: true,
        password_hash: hashed.packed,
        password_salt: hashed.salt,
        password_change_required: true,
        primer_ingreso: 'PENDIENTE',
        updated_at: nowIso,
      };
      if (idx >= 0) emps[idx] = adminRec;
      else emps.unshift(adminRec);
      deps.writeEmployees(emps);
    }
  }
}

export function registerAuthRoutes(app: express.Express, deps: AuthRoutesDeps): void {
  const loginRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'RATE_LIMITED',
      message: 'Demasiados intentos de autenticación. Espere unos minutos antes de reintentar.',
    },
  });

  const refreshRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 45,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'RATE_LIMITED',
      message: 'Demasiadas solicitudes de renovación de sesión. Reintente más tarde.',
    },
  });

  // GET /api/auth/bootstrap-status
  app.get('/api/auth/bootstrap-status', async (_req, res) => {
    try {
      const configuredSecret = getConfiguredBootstrapSecret();
      const isStrictEnv = process.env.NODE_ENV === 'production' || isPostgresConfigured();

      if (isPostgresConfigured()) {
        const q = await pgQuery<{ total: string }>(
          `SELECT COUNT(*)::text AS total
           FROM usuarios
           WHERE password_hash IS NOT NULL
             AND ('SUPER_ADMIN' = ANY(roles) OR primary_role IN ('SUPER_ADMIN', 'ADMIN_GENERAL'))`
        );
        const claimed = Number(q.rows[0]?.total || 0) > 0;
        return res.json({
          success: true,
          needsBootstrap: !claimed,
          claimed,
          requiresInstallSecret: isStrictEnv || Boolean(configuredSecret),
          bootstrapDisabledNoSecret: !claimed && isStrictEnv && !configuredSecret,
          devModeNoDb: false,
        });
      }

      const emps = deps.readEmployees();
      const claimed = emps.some(
        (e) =>
          Boolean(e.password_hash) &&
          hasAnyCanonicalRole(Array.isArray(e.assigned_roles) ? e.assigned_roles : [e.role], ['SUPER_ADMIN'])
      );
      return res.json({
        success: true,
        needsBootstrap: !claimed,
        claimed,
        requiresInstallSecret: process.env.NODE_ENV === 'production' || Boolean(configuredSecret),
        bootstrapDisabledNoSecret: !claimed && process.env.NODE_ENV === 'production' && !configuredSecret,
        devModeNoDb: isDevNoDbMode(),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error verificando estado inicial.' });
    }
  });

  // POST /api/auth/bootstrap-admin (Setup atómico de única vez: 403 si ya existe SUPER_ADMIN o falta secreto en prod)
  app.post('/api/auth/bootstrap-admin', loginRateLimiter, async (req, res) => {
    try {
      const configuredSecret = getConfiguredBootstrapSecret();
      const providedSecret = String(req.headers['x-bootstrap-secret'] || req.body?.bootstrapSecret || '').trim();
      const isStrictEnv = process.env.NODE_ENV === 'production' || isPostgresConfigured();

      if (isStrictEnv && !configuredSecret) {
        return res.status(403).json({
          success: false,
          message: 'Bootstrap web deshabilitado en este entorno: configure ADMIN_BOOTSTRAP_TOKEN / ADMIN_BOOTSTRAP_PASSWORD o ejecute scripts/bootstrap-admin.mjs.',
        });
      }

      if (configuredSecret && !timingSafeEqualString(providedSecret, configuredSecret)) {
        return res.status(403).json({
          success: false,
          message: 'Secreto de instalación inválido o ausente.',
        });
      }

      const username = String(req.body?.username || 'superadmin').trim().toLowerCase();
      const email = String(req.body?.email || `${username}@drac.gob.pe`).trim().toLowerCase();
      const dni = String(req.body?.dni || '').trim();
      const password = String(req.body?.password || '');

      if (!username || !dni || password.length < 8) {
        return res.status(400).json({
          success: false,
          message: 'Debe ingresar usuario, DNI y contraseña inicial (mínimo 8 caracteres).',
        });
      }

      const hashed = await hashPasswordScrypt(password);

      if (isPostgresConfigured()) {
        const result = await pgWithTransaction(async (client) => {
          const check = await client.query<{ total: string }>(
            `SELECT COUNT(*)::text AS total
             FROM usuarios
             WHERE password_hash IS NOT NULL
               AND ('SUPER_ADMIN' = ANY(roles) OR primary_role IN ('SUPER_ADMIN', 'ADMIN_GENERAL'))`
          );
          if (Number(check.rows[0]?.total || 0) > 0) {
            return { alreadyClaimed: true };
          }
          await client.query(
            `INSERT INTO dependencias (id, codigo, nombre, tipo, direccion, activo)
             VALUES ('dep-01', 'SEDE-01', 'Sede Central - DRAC Cajamarca', 'SEDE_CENTRAL', 'Jr. Huánuco N° 100, Cajamarca', TRUE)
             ON CONFLICT (id) DO NOTHING`
          );
          await client.query(
            `INSERT INTO trabajadores (id, codigo_drac, dni, nombres, apellido_paterno, apellido_materno, email, dependencia_id, cargo_nombre, es_jefe, estado)
             VALUES ('emp-super-admin', 'DRAC-0001', $1, 'Administrador', 'Sistema', 'DRAC', $2, 'dep-01', 'Super Administrador', TRUE, 'ACTIVO')
             ON CONFLICT (dni) DO UPDATE SET email = EXCLUDED.email, updated_at = CURRENT_TIMESTAMP`,
            [dni, email]
          );
          const empRow = await client.query(`SELECT id FROM trabajadores WHERE dni = $1 LIMIT 1`, [dni]);
          const trabajadorId = empRow.rows[0].id;
          await client.query(
            `INSERT INTO usuarios (username, trabajador_id, email, roles, primary_role, password_algo, password_hash, password_salt, requiere_cambio_password, activo)
             VALUES ($1, $2, $3, ARRAY['SUPER_ADMIN']::TEXT[], 'SUPER_ADMIN', 'scrypt', $4, $5, FALSE, TRUE)
             ON CONFLICT (username) DO UPDATE SET
               password_algo = 'scrypt',
               password_hash = EXCLUDED.password_hash,
               password_salt = EXCLUDED.password_salt,
               roles = ARRAY['SUPER_ADMIN']::TEXT[],
               primary_role = 'SUPER_ADMIN',
               requiere_cambio_password = FALSE,
               activo = TRUE,
               updated_at = CURRENT_TIMESTAMP`,
            [username, trabajadorId, email, hashed.packed, hashed.salt]
          );
          return { alreadyClaimed: false };
        });

        if (result.alreadyClaimed) {
          return res.status(403).json({
            success: false,
            message: 'Bootstrap deshabilitado: ya existe un SUPER_ADMIN configurado en la base de datos.',
          });
        }

        return res.status(201).json({
          success: true,
          message: `Cuenta SUPER_ADMIN '${username}' inicializada correctamente.`,
        });
      }

      if (!isDevNoDbMode()) {
        return res.status(403).json({ success: false, message: 'Bootstrap no permitido en este modo.' });
      }

      // Modo desarrollo sin BD
      const emps = deps.readEmployees();
      const hasSuperAdmin = emps.some(
        (e) =>
          Boolean(e.password_hash) &&
          hasAnyCanonicalRole(Array.isArray(e.assigned_roles) ? e.assigned_roles : [e.role], ['SUPER_ADMIN'])
      );
      if (hasSuperAdmin) {
        return res.status(403).json({
          success: false,
          message: 'Bootstrap deshabilitado: la cuenta SUPER_ADMIN ya fue configurada.',
        });
      }
      const nowIso = new Date().toISOString();
      const idx = emps.findIndex((e) => e.dni === dni || String(e.username || '').toLowerCase() === username);
      const adminRec = {
        ...(idx >= 0 ? emps[idx] : {}),
        id: idx >= 0 ? emps[idx].id : 'emp-super-admin',
        codigo_trabajador: idx >= 0 ? emps[idx].codigo_trabajador : 'DRAC-0001',
        dni,
        first_name: 'Administrador',
        last_name: 'Sistema DRAC',
        username,
        email,
        dependencia_id: 'dep-01',
        dependencia_name: 'Sede Central - DRAC Cajamarca',
        area_id: 'area-01',
        area_name: 'Oficina de Recursos Humanos',
        position: 'Super Administrador',
        role: 'SUPER_ADMIN',
        assigned_roles: ['SUPER_ADMIN'],
        has_system_access: true,
        account_status: 'ACTIVE',
        active: true,
        password_hash: hashed.packed,
        password_salt: hashed.salt,
        password_change_required: false,
        primer_ingreso: 'COMPLETADO',
        updated_at: nowIso,
      };
      if (idx >= 0) emps[idx] = adminRec;
      else emps.unshift(adminRec);
      deps.writeEmployees(emps);

      return res.status(201).json({
        success: true,
        message: `Cuenta SUPER_ADMIN '${username}' configurada en modo desarrollo.`,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error en bootstrap inicial.' });
    }
  });

  // POST /api/auth/login
  app.post('/api/auth/login', loginRateLimiter, async (req, res) => {
    try {
      const cleanId = String(req.body?.identifier || req.body?.username || '')
        .trim()
        .toLowerCase()
        .replace(/^@/, '');
      const cleanPass = String(req.body?.password || '');

      if (!cleanId || !cleanPass) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Debe ingresar su usuario, DNI o correo institucional y contraseña.',
        });
      }

      const maxAttempts = Math.max(3, Number(process.env.AUTH_LOCKOUT_MAX_ATTEMPTS) || 5);
      const lockoutMin = Math.max(1, Number(process.env.AUTH_LOCKOUT_MINUTES) || 15);
      const lockState = failedAttemptsCache.get(cleanId);
      if (lockState && lockState.lockedUntilMs > Date.now()) {
        return res.status(423).json({
          success: false,
          code: 'LOCKED',
          message: `Cuenta bloqueada temporalmente por seguridad. Intente nuevamente en ${lockoutMin} minutos.`,
        });
      }

      if (isPostgresConfigured()) {
        const pgRes = await pgQuery(
          `SELECT u.id AS user_id, u.username, u.email, u.roles, u.primary_role,
                  u.password_algo, u.password_hash, u.password_salt,
                  u.requiere_cambio_password, u.failed_attempts, u.locked_until,
                  u.token_version, u.activo, u.trabajador_id,
                  t.codigo_drac, t.dni, t.nombres, t.apellido_paterno, t.apellido_materno,
                  t.dependencia_id, t.area_id, t.cargo_nombre, t.regimen_laboral, t.condicion_laboral,
                  t.zkteco_pin, t.es_jefe, t.estado
           FROM usuarios u
           LEFT JOIN trabajadores t ON t.id = u.trabajador_id
           WHERE LOWER(u.username) = $1 OR LOWER(u.email) = $1 OR t.dni = $1
           LIMIT 1`,
          [cleanId]
        );

        if (pgRes.rows.length === 0) {
          return res.status(401).json({
            success: false,
            code: 'INVALID_CREDENTIALS',
            message: 'Credenciales inválidas.',
          });
        }

        const row = pgRes.rows[0];
        if (row.activo === false || row.estado === 'INACTIVE') {
          return res.status(403).json({
            success: false,
            code: 'USER_INACTIVE',
            message: 'Su cuenta institucional se encuentra inactiva.',
          });
        }
        if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
          return res.status(423).json({
            success: false,
            code: 'LOCKED',
            message: 'Cuenta bloqueada temporalmente por exceso de intentos fallidos.',
          });
        }
        if (!row.password_hash) {
          return res.status(403).json({
            success: false,
            code: 'PASSWORD_NOT_INITIALIZED',
            message: 'La cuenta aún no tiene contraseña inicial configurada. Solicite al administrador ejecutar bootstrap-admin.',
          });
        }

        const valid = await verifyPasswordServer(cleanPass, row.password_hash, row.password_salt);
        if (!valid) {
          const nextFail = (Number(row.failed_attempts) || 0) + 1;
          const lockUntil = nextFail >= maxAttempts ? new Date(Date.now() + lockoutMin * 60000) : null;
          await pgQuery(
            'UPDATE usuarios SET failed_attempts = $1, locked_until = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
            [nextFail, lockUntil, row.user_id]
          ).catch(() => {});
          return res.status(401).json({
            success: false,
            code: 'INVALID_CREDENTIALS',
            message: 'Credenciales inválidas.',
          });
        }

        // Re-hashear transparente a scrypt si provenía de migración heredada
        if (!String(row.password_hash).startsWith('scrypt:')) {
          const upgraded = await hashPasswordScrypt(cleanPass);
          await pgQuery(
            `UPDATE usuarios SET password_algo = 'scrypt', password_hash = $1, password_salt = $2 WHERE id = $3`,
            [upgraded.packed, upgraded.salt, row.user_id]
          ).catch(() => {});
        }

        await pgQuery(
          'UPDATE usuarios SET failed_attempts = 0, locked_until = NULL, ultimo_acceso = CURRENT_TIMESTAMP WHERE id = $1',
          [row.user_id]
        ).catch(() => {});

        const jti = crypto.randomUUID();
        const refreshToken = crypto.randomBytes(48).toString('base64url');
        const refreshHash = sha256Hex(refreshToken);
        const roles = normalizeRoleList(row.roles, row.primary_role);
        const primaryRole = normalizeRole(row.primary_role || roles[0]);

        const jwtToken = signAuthJwt({
          sub: String(row.user_id),
          username: row.username,
          email: row.email,
          trabajador_id: row.trabajador_id || '',
          roles,
          primary_role: primaryRole,
          jti,
          token_version: Number(row.token_version) || 1,
        });

        const ttlSec = Math.max(300, Number(process.env.AUTH_JWT_TTL_SECONDS) || 28800);
        const refreshDays = getRefreshTtlDays();

        await pgQuery(
          `INSERT INTO user_sessions (usuario_id, token_jti, refresh_token_hash, refresh_expires_at, app_origin, ip_address, user_agent, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            row.user_id,
            jti,
            refreshHash,
            new Date(Date.now() + refreshDays * 86400 * 1000),
            String(req.headers['x-app-origin'] || 'WEB').slice(0, 20),
            String(req.ip || '').slice(0, 64),
            String(req.headers['user-agent'] || '').slice(0, 300),
            new Date(Date.now() + ttlSec * 1000),
          ]
        );

        res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, refreshToken));

        const employeePayload = {
          id: row.trabajador_id || String(row.user_id),
          codigo_trabajador: row.codigo_drac || '',
          dni: row.dni || '',
          first_name: row.nombres || row.username,
          last_name: `${row.apellido_paterno || ''} ${row.apellido_materno || ''}`.trim(),
          apellido_paterno: row.apellido_paterno || '',
          apellido_materno: row.apellido_materno || '',
          username: row.username,
          email: row.email,
          dependencia_id: row.dependencia_id || '',
          area_id: row.area_id || '',
          position: row.cargo_nombre || 'Servidor Público',
          regimen_laboral: row.regimen_laboral || 'D.L. 276',
          condicion_laboral: row.condicion_laboral || 'NOMBRADO',
          role: primaryRole,
          assigned_roles: roles,
          has_system_access: true,
          account_status: 'ACTIVE',
          active: true,
          zkteco_pin: row.zkteco_pin || row.dni || '',
          password_change_required: Boolean(row.requiere_cambio_password),
          primer_ingreso: row.requiere_cambio_password ? 'PENDIENTE' : 'COMPLETADO',
        };

        return res.json({
          success: true,
          code: 'SUCCESS',
          message: 'Autenticación institucional exitosa.',
          requiresPasswordChange: Boolean(row.requiere_cambio_password),
          jwtToken,
          employee: employeePayload,
        });
      }

      // Solo modo desarrollo sin BD (bloqueado en producción)
      if (!isDevNoDbMode()) {
        return res.status(503).json({
          success: false,
          code: 'ERROR',
          message: 'PostgreSQL es obligatorio en este entorno.',
        });
      }

      const employees = deps.readEmployees();
      const emp = employees.find(
        (e) =>
          String(e.username || '').toLowerCase() === cleanId ||
          String(e.dni || '').trim().toLowerCase() === cleanId ||
          String(e.email || '').toLowerCase() === cleanId
      );

      if (!emp) {
        return res.status(401).json({
          success: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Credenciales inválidas.',
        });
      }
      if (emp.active === false || emp.account_status === 'INACTIVE') {
        return res.status(403).json({
          success: false,
          code: 'USER_INACTIVE',
          message: 'Su usuario se encuentra inactivo.',
        });
      }
      if (!emp.password_hash) {
        return res.status(403).json({
          success: false,
          code: 'PASSWORD_NOT_INITIALIZED',
          message: 'Cuenta sin contraseña inicial. Configure el administrador inicial.',
        });
      }

      const valid = await verifyPasswordServer(cleanPass, emp.password_hash, emp.password_salt);
      if (!valid) {
        const nextCount = (lockState?.count || 0) + 1;
        failedAttemptsCache.set(cleanId, {
          count: nextCount,
          lockedUntilMs: nextCount >= maxAttempts ? Date.now() + lockoutMin * 60000 : 0,
        });
        return res.status(401).json({
          success: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Credenciales inválidas.',
        });
      }

      failedAttemptsCache.delete(cleanId);
      const roles = normalizeRoleList(emp.assigned_roles, emp.role);
      const primaryRole = normalizeRole(emp.role || roles[0]);
      const jti = crypto.randomUUID();
      const jwtToken = signAuthJwt({
        sub: String(emp.id),
        username: String(emp.username || emp.dni || cleanId),
        email: String(emp.email || `${cleanId}@drac.gob.pe`),
        trabajador_id: String(emp.id),
        roles,
        primary_role: primaryRole,
        jti,
        token_version: 1,
      });

      const refreshToken = crypto.randomBytes(48).toString('base64url');
      const refreshHash = sha256Hex(refreshToken);
      const sanitizedEmp = sanitizeEmployeeForClient(emp);
      devRefreshSessions.set(refreshHash, {
        userId: String(emp.id),
        jti,
        employee: sanitizedEmp,
        roles,
        primaryRole,
        expiresAtMs: Date.now() + getRefreshTtlDays() * 86400 * 1000,
      });
      res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, refreshToken));

      const reqChange = emp.password_change_required !== false && emp.primer_ingreso !== 'COMPLETADO';
      return res.json({
        success: true,
        code: 'SUCCESS',
        message: 'Autenticación institucional exitosa (modo desarrollo).',
        requiresPasswordChange: reqChange,
        jwtToken,
        employee: sanitizedEmp,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        code: 'ERROR',
        message: err?.message || 'Error interno de autenticación.',
      });
    }
  });

  // POST /api/auth/refresh (Renueva JWT en memoria usando cookie HttpOnly sin localStorage)
  app.post('/api/auth/refresh', refreshRateLimiter, async (req, res) => {
    try {
      if (!verifyCsrfForCookieEndpoint(req)) {
        return res.status(403).json({ success: false, message: 'Solicitud rechazada por validación de origen.' });
      }
      const lockKey = String(req.ip || 'unknown');
      const maxRefreshFails = Math.max(5, Number(process.env.AUTH_LOCKOUT_MAX_ATTEMPTS) || 5) * 2;
      const lockoutMin = Math.max(1, Number(process.env.AUTH_LOCKOUT_MINUTES) || 15);
      const refreshLock = refreshFailedAttemptsCache.get(lockKey);
      if (refreshLock && refreshLock.lockedUntilMs > Date.now()) {
        return res.status(423).json({
          success: false,
          code: 'LOCKED',
          message: `Demasiados intentos inválidos de renovación. Reintente en ${lockoutMin} minutos.`,
        });
      }

      const recordRefreshFailure = () => {
        const nextCount = (refreshFailedAttemptsCache.get(lockKey)?.count || 0) + 1;
        refreshFailedAttemptsCache.set(lockKey, {
          count: nextCount,
          lockedUntilMs: nextCount >= maxRefreshFails ? Date.now() + lockoutMin * 60000 : 0,
        });
      };

      const cookies = parseCookies(req);
      const rawToken = cookies[REFRESH_COOKIE_NAME];
      if (!rawToken) {
        return res.status(401).json({ success: false, message: 'No existe sesión de actualización activa.' });
      }
      const tokenHash = sha256Hex(rawToken);

      if (isPostgresConfigured()) {
        const sRes = await pgQuery(
          `SELECT s.id AS session_id, s.usuario_id, s.token_jti, s.refresh_expires_at,
                  u.username, u.email, u.roles, u.primary_role, u.token_version,
                  u.requiere_cambio_password, u.activo, u.trabajador_id,
                  t.codigo_drac, t.dni, t.nombres, t.apellido_paterno, t.apellido_materno,
                  t.dependencia_id, t.area_id, t.cargo_nombre, t.regimen_laboral, t.condicion_laboral,
                  t.zkteco_pin, t.estado
           FROM user_sessions s
           JOIN usuarios u ON u.id = s.usuario_id
           LEFT JOIN trabajadores t ON t.id = u.trabajador_id
           WHERE s.refresh_token_hash = $1
             AND s.revoked_at IS NULL
             AND s.refresh_expires_at > CURRENT_TIMESTAMP
           LIMIT 1`,
          [tokenHash]
        );

        if (sRes.rows.length === 0) {
          recordRefreshFailure();
          res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, '', true));
          return res.status(401).json({ success: false, message: 'Sesión expirada o revocada.' });
        }

        const row = sRes.rows[0];
        if (row.activo === false || row.estado === 'INACTIVE') {
          res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, '', true));
          return res.status(403).json({ success: false, message: 'Cuenta inactiva.' });
        }

        refreshFailedAttemptsCache.delete(lockKey);

        // Rotar refresh token para evitar reutilización
        const nextRefresh = crypto.randomBytes(48).toString('base64url');
        const nextRefreshHash = sha256Hex(nextRefresh);
        const nextJti = crypto.randomUUID();
        const ttlSec = Math.max(300, Number(process.env.AUTH_JWT_TTL_SECONDS) || 28800);

        await pgQuery(
          `UPDATE user_sessions
           SET refresh_token_hash = $1,
               token_jti = $2,
               refresh_expires_at = $3,
               expires_at = $4
           WHERE id = $5`,
          [
            nextRefreshHash,
            nextJti,
            new Date(Date.now() + getRefreshTtlDays() * 86400 * 1000),
            new Date(Date.now() + ttlSec * 1000),
            row.session_id,
          ]
        );

        const roles = normalizeRoleList(row.roles, row.primary_role);
        const primaryRole = normalizeRole(row.primary_role || roles[0]);
        const jwtToken = signAuthJwt({
          sub: String(row.usuario_id),
          username: row.username,
          email: row.email,
          trabajador_id: row.trabajador_id || '',
          roles,
          primary_role: primaryRole,
          jti: nextJti,
          token_version: Number(row.token_version) || 1,
        });

        res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, nextRefresh));

        return res.json({
          success: true,
          jwtToken,
          requiresPasswordChange: Boolean(row.requiere_cambio_password),
          employee: {
            id: row.trabajador_id || String(row.usuario_id),
            codigo_trabajador: row.codigo_drac || '',
            dni: row.dni || '',
            first_name: row.nombres || row.username,
            last_name: `${row.apellido_paterno || ''} ${row.apellido_materno || ''}`.trim(),
            apellido_paterno: row.apellido_paterno || '',
            apellido_materno: row.apellido_materno || '',
            username: row.username,
            email: row.email,
            dependencia_id: row.dependencia_id || '',
            area_id: row.area_id || '',
            position: row.cargo_nombre || 'Servidor Público',
            regimen_laboral: row.regimen_laboral || 'D.L. 276',
            condicion_laboral: row.condicion_laboral || 'NOMBRADO',
            role: primaryRole,
            assigned_roles: roles,
            has_system_access: true,
            account_status: 'ACTIVE',
            active: true,
            zkteco_pin: row.zkteco_pin || row.dni || '',
            password_change_required: Boolean(row.requiere_cambio_password),
            primer_ingreso: row.requiere_cambio_password ? 'PENDIENTE' : 'COMPLETADO',
          },
        });
      }

      if (!isDevNoDbMode()) {
        return res.status(503).json({ success: false, message: 'PostgreSQL requerido.' });
      }

      const devSess = devRefreshSessions.get(tokenHash);
      if (!devSess || devSess.expiresAtMs <= Date.now()) {
        recordRefreshFailure();
        devRefreshSessions.delete(tokenHash);
        res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, '', true));
        return res.status(401).json({ success: false, message: 'Sesión expirada.' });
      }

      refreshFailedAttemptsCache.delete(lockKey);
      devRefreshSessions.delete(tokenHash);
      const nextRefresh = crypto.randomBytes(48).toString('base64url');
      const nextHash = sha256Hex(nextRefresh);
      const nextJti = crypto.randomUUID();
      devRefreshSessions.set(nextHash, {
        ...devSess,
        jti: nextJti,
        expiresAtMs: Date.now() + getRefreshTtlDays() * 86400 * 1000,
      });

      const jwtToken = signAuthJwt({
        sub: devSess.userId,
        username: devSess.employee.username || devSess.employee.dni,
        email: devSess.employee.email,
        trabajador_id: devSess.employee.id,
        roles: devSess.roles,
        primary_role: devSess.primaryRole,
        jti: nextJti,
        token_version: 1,
      });

      res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, nextRefresh));
      return res.json({
        success: true,
        jwtToken,
        requiresPasswordChange: Boolean(devSess.employee.password_change_required),
        employee: devSess.employee,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Error renovando sesión.' });
    }
  });

  // GET /api/auth/me
  app.get('/api/auth/me', authenticateBearerMiddleware, (req, res) => {
    const claims = (req as any).authUser as AuthTokenClaims;
    return res.json({ success: true, user: claims });
  });

  // POST /api/auth/logout
  app.post('/api/auth/logout', async (req, res) => {
    if (!verifyCsrfForCookieEndpoint(req)) {
      return res.status(403).json({ success: false, message: 'Origen inválido.' });
    }
    const token = extractBearerToken(req);
    const claims = token ? verifyAuthJwt(token) : null;
    if (claims?.jti) {
      revokedJtiCache.add(claims.jti);
    }

    const cookies = parseCookies(req);
    const rawRefresh = cookies[REFRESH_COOKIE_NAME];
    const refreshHash = rawRefresh ? sha256Hex(rawRefresh) : null;

    if (isPostgresConfigured()) {
      if (claims?.jti) {
        await pgQuery('UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE token_jti = $1', [
          claims.jti,
        ]).catch(() => {});
      }
      if (refreshHash) {
        await pgQuery('UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE refresh_token_hash = $1', [
          refreshHash,
        ]).catch(() => {});
      }
    } else if (refreshHash) {
      devRefreshSessions.delete(refreshHash);
    }

    res.setHeader('Set-Cookie', buildRefreshCookieHeader(req, '', true));
    return res.json({ success: true, message: 'Sesión cerrada correctamente.' });
  });

  // POST /api/auth/change-password
  app.post('/api/auth/change-password', loginRateLimiter, async (req, res) => {
    try {
      const { id, username, dni, currentPassword, newPassword } = req.body || {};
      const cleanNew = String(newPassword || '');
      const cleanCurr = String(currentPassword || '');
      if (cleanNew.length < 8) {
        return res.status(400).json({
          success: false,
          message: 'La nueva contraseña debe tener al menos 8 caracteres.',
        });
      }

      const bearerToken = extractBearerToken(req);
      const bearerClaims = bearerToken ? verifyAuthJwt(bearerToken) : null;
      const cleanId = String(username || dni || id || bearerClaims?.username || '')
        .trim()
        .toLowerCase()
        .replace(/^@/, '');

      if (!cleanId) {
        return res.status(400).json({
          success: false,
          message: 'Debe especificar el identificador del trabajador.',
        });
      }

      const maxAttempts = Math.max(3, Number(process.env.AUTH_LOCKOUT_MAX_ATTEMPTS) || 5);
      const lockoutMin = Math.max(1, Number(process.env.AUTH_LOCKOUT_MINUTES) || 15);
      const lockState = failedAttemptsCache.get(cleanId);
      if (lockState && lockState.lockedUntilMs > Date.now()) {
        return res.status(423).json({
          success: false,
          code: 'LOCKED',
          message: `Cuenta bloqueada temporalmente por seguridad. Intente nuevamente en ${lockoutMin} minutos.`,
        });
      }

      const hashed = await hashPasswordScrypt(cleanNew);
      const nowIso = new Date().toISOString();

      if (isPostgresConfigured()) {
        const uRes = await pgQuery(
          `SELECT u.id, u.password_hash, u.password_salt, u.failed_attempts, u.locked_until, t.dni
           FROM usuarios u
           LEFT JOIN trabajadores t ON t.id = u.trabajador_id
           WHERE LOWER(u.username) = $1 OR t.dni = $1 OR u.trabajador_id = $2
           LIMIT 1`,
          [cleanId, String(id || '')]
        );
        if (uRes.rows.length === 0) {
          return res.status(404).json({ success: false, message: 'No se encontró la cuenta institucional solicitada.' });
        }

        const uRow = uRes.rows[0];
        if (uRow.locked_until && new Date(uRow.locked_until).getTime() > Date.now()) {
          return res.status(423).json({
            success: false,
            code: 'LOCKED',
            message: 'Cuenta bloqueada temporalmente por exceso de intentos fallidos.',
          });
        }
        if (!uRow.password_hash) {
          return res.status(403).json({ success: false, message: 'Cuenta sin contraseña inicializada.' });
        }

        const currValid = await verifyPasswordServer(cleanCurr, uRow.password_hash, uRow.password_salt);
        if (!currValid) {
          const nextFail = (Number(uRow.failed_attempts) || 0) + 1;
          const lockUntil = nextFail >= maxAttempts ? new Date(Date.now() + lockoutMin * 60000) : null;
          await pgQuery(
            'UPDATE usuarios SET failed_attempts = $1, locked_until = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
            [nextFail, lockUntil, uRow.id]
          ).catch(() => {});
          return res.status(401).json({ success: false, message: 'La contraseña actual no es correcta.' });
        }

        // Impedir reutilización de contraseñas recientes
        const histRes = await pgQuery<{ password_hash: string }>(
          `SELECT password_hash FROM password_history WHERE usuario_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [uRow.id]
        ).catch(() => ({ rows: [] as Array<{ password_hash: string }> }));

        for (const h of histRes.rows) {
          if (await verifyPasswordServer(cleanNew, h.password_hash)) {
            return res.status(400).json({
              success: false,
              message: 'No puede reutilizar una contraseña usada recientemente.',
            });
          }
        }

        await pgWithTransaction(async (client) => {
          await client.query(
            `UPDATE usuarios
             SET password_algo = 'scrypt',
                 password_hash = $1,
                 password_salt = $2,
                 requiere_cambio_password = FALSE,
                 failed_attempts = 0,
                 locked_until = NULL,
                 token_version = token_version + 1,
                 last_password_change = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [hashed.packed, hashed.salt, uRow.id]
          );
          await client.query(
            `INSERT INTO password_history (usuario_id, password_algo, password_hash)
             VALUES ($1, 'scrypt', $2)`,
            [uRow.id, hashed.packed]
          );
        });

        deps.appendAudit?.({
          action: 'PASSWORD_CHANGED',
          module: 'SEGURIDAD',
          username: cleanId,
          timestamp: nowIso,
        });

        return res.json({
          success: true,
          message: 'Contraseña actualizada de forma segura.',
        });
      }

      // Modo desarrollo sin BD
      if (!isDevNoDbMode()) {
        return res.status(503).json({ success: false, message: 'PostgreSQL requerido.' });
      }

      const employees = deps.readEmployees();
      const idx = employees.findIndex(
        (e) =>
          (id && e.id === id) ||
          (dni && String(e.dni || '').trim() === String(dni).trim()) ||
          (username && String(e.username || '').toLowerCase() === String(username).toLowerCase()) ||
          String(e.username || '').toLowerCase() === cleanId ||
          String(e.dni || '').trim().toLowerCase() === cleanId
      );

      if (idx === -1) {
        return res.status(404).json({ success: false, message: 'No se encontró la cuenta solicitada.' });
      }

      const emp = employees[idx];
      if (!emp.password_hash) {
        return res.status(403).json({ success: false, message: 'Cuenta sin contraseña inicializada.' });
      }

      const currValid = await verifyPasswordServer(cleanCurr, emp.password_hash, emp.password_salt);
      if (!currValid) {
        const nextCount = (lockState?.count || 0) + 1;
        failedAttemptsCache.set(cleanId, {
          count: nextCount,
          lockedUntilMs: nextCount >= maxAttempts ? Date.now() + lockoutMin * 60000 : 0,
        });
        return res.status(401).json({ success: false, message: 'La contraseña actual no es correcta.' });
      }

      failedAttemptsCache.delete(cleanId);
      const updatedEmployee = {
        ...emp,
        password_hash: hashed.packed,
        password_salt: hashed.salt,
        password_change_required: false,
        primer_ingreso: 'COMPLETADO',
        last_password_change: nowIso,
        record_version: (Number(emp.record_version) || 1) + 1,
        updated_at: nowIso,
      };
      employees[idx] = updatedEmployee;
      deps.writeEmployees(employees);

      deps.appendAudit?.({
        action: 'PASSWORD_CHANGED',
        module: 'SEGURIDAD',
        username: cleanId,
        timestamp: nowIso,
      });

      return res.json({
        success: true,
        message: 'Contraseña actualizada de forma segura.',
        employee: sanitizeEmployeeForClient(updatedEmployee),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err?.message || 'Error actualizando contraseña.',
      });
    }
  });
}
