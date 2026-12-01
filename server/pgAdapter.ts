import { EventEmitter } from 'events';
import pg from 'pg';

const { Pool } = pg;

export interface DracChangeEvent {
  tipo?: string;
  table: string;
  operation: string;
  id: string;
  seq_id?: number;
  device_sn?: string;
  employee_code?: string;
  estado_validez?: string | null;
  motivo_descarte?: string | null;
  ventana_asignada?: string | null;
  vinculo_estado?: string | null;
  timestamp: string;
}

export const dracRealtimeBus = new EventEmitter();
dracRealtimeBus.setMaxListeners(100);

let poolInstance: pg.Pool | null = null;

export function isPostgresConfigured(): boolean {
  return Boolean(
    (process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0) ||
      (process.env.PGHOST && process.env.PGHOST.trim().length > 0 && (process.env.PGDATABASE || 'drac_asistencia'))
  );
}

/**
 * Producción (NODE_ENV=production o DATABASE_URL/PGHOST configurado) EXIGE PostgreSQL.
 * El modo desarrollo sin BD jamás puede activarse cuando NODE_ENV === 'production'.
 */
export function isStrictPostgresRequired(): boolean {
  return process.env.NODE_ENV === 'production' || isPostgresConfigured();
}

export function isDevNoDbMode(): boolean {
  return process.env.NODE_ENV !== 'production' && !isPostgresConfigured();
}

export const DEV_NO_DB_WARNING =
  'Modo desarrollo: sin PostgreSQL, los datos no se guardan de forma permanente';

function buildPoolConfig(): pg.PoolConfig {
  const sslMode = String(process.env.PGSSLMODE || 'disable').toLowerCase();
  const ssl =
    sslMode === 'require' || sslMode === 'verify-full'
      ? { rejectUnauthorized: sslMode === 'verify-full' }
      : false;

  if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim()) {
    return {
      connectionString: process.env.DATABASE_URL.trim(),
      max: Number(process.env.PG_POOL_MAX) || 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      ssl,
    };
  }

  return {
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT) || 5432,
    database: process.env.PGDATABASE || 'drac_asistencia',
    user: process.env.PGUSER || 'drac_app',
    password: process.env.PGPASSWORD || undefined,
    max: Number(process.env.PG_POOL_MAX) || 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ssl,
  };
}

export function getPgPool(): pg.Pool | null {
  if (!isPostgresConfigured()) return null;
  if (!poolInstance) {
    poolInstance = new Pool(buildPoolConfig());
    poolInstance.on('error', (err) => {
      console.error('[PG POOL ERROR]', err.message);
    });
  }
  return poolInstance;
}

export async function pgQuery<T extends pg.QueryResultRow = any>(
  sql: string,
  params: unknown[] = []
): Promise<pg.QueryResult<T>> {
  const pool = getPgPool();
  if (!pool) {
    throw new Error('PostgreSQL central no está configurado (DATABASE_URL/PGHOST vacío).');
  }
  return pool.query<T>(sql, params);
}

export async function pgWithTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const pool = getPgPool();
  if (!pool) {
    throw new Error('PostgreSQL central no está configurado para transacciones.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function checkPostgresHealth(): Promise<{
  configured: boolean;
  connected: boolean;
  strictRequired: boolean;
  devModeNoDb: boolean;
  latencyMs: number;
  serverVersion?: string;
  database?: string;
  tables?: Record<string, number>;
  error?: string;
}> {
  const configured = isPostgresConfigured();
  const strictRequired = isStrictPostgresRequired();
  const devModeNoDb = isDevNoDbMode();

  if (!configured) {
    return {
      configured: false,
      connected: false,
      strictRequired,
      devModeNoDb,
      latencyMs: 0,
      error: strictRequired ? 'Falta DATABASE_URL o PGHOST en producción.' : undefined,
    };
  }

  const t0 = Date.now();
  try {
    const verRes = await pgQuery<{ ver: string; db: string }>(
      'SELECT version() AS ver, current_database() AS db'
    );
    const countsRes = await pgQuery<{ tabla: string; total: string }>(`
      SELECT 'trabajadores' AS tabla, COUNT(*)::text AS total FROM trabajadores
      UNION ALL SELECT 'usuarios', COUNT(*)::text FROM usuarios
      UNION ALL SELECT 'colectores_biometricos', COUNT(*)::text FROM colectores_biometricos
      UNION ALL SELECT 'dispositivos_zkteco', COUNT(*)::text FROM dispositivos_zkteco
      UNION ALL SELECT 'usuarios_reloj', COUNT(*)::text FROM usuarios_reloj
      UNION ALL SELECT 'marcaciones_raw', COUNT(*)::text FROM marcaciones_raw
      UNION ALL SELECT 'papeletas', COUNT(*)::text FROM papeletas
      UNION ALL SELECT 'vacaciones', COUNT(*)::text FROM vacaciones
      UNION ALL SELECT 'encargaturas', COUNT(*)::text FROM encargaturas
      UNION ALL SELECT 'asistencias', COUNT(*)::text FROM asistencias
    `).catch(() => ({ rows: [] as Array<{ tabla: string; total: string }> }));

    const tables: Record<string, number> = {};
    for (const r of countsRes.rows) {
      tables[r.tabla] = Number(r.total) || 0;
    }

    return {
      configured: true,
      connected: true,
      strictRequired,
      devModeNoDb: false,
      latencyMs: Math.max(1, Date.now() - t0),
      serverVersion: verRes.rows[0]?.ver,
      database: verRes.rows[0]?.db,
      tables,
    };
  } catch (err: any) {
    return {
      configured: true,
      connected: false,
      strictRequired,
      devModeNoDb,
      latencyMs: Math.max(1, Date.now() - t0),
      error: err?.message || 'Error conectando a PostgreSQL',
    };
  }
}

/**
 * Un único cliente dedicado ejecuta LISTEN drac_changes con reconexión automática
 * mediante backoff exponencial si la conexión se cae.
 */
export function startResilientPgListener(
  onNotification: (payload: DracChangeEvent) => void
): () => Promise<void> {
  if (!isPostgresConfigured()) {
    return async () => {};
  }

  let stopped = false;
  let activeClient: pg.Client | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const scheduleReconnect = () => {
    if (stopped) return;
    attempt += 1;
    const delayMs = Math.min(30000, Math.pow(2, Math.min(attempt, 5)) * 1000);
    console.warn(`[PG LISTEN] Reconectando canal 'drac_changes' en ${delayMs}ms (intento #${attempt})...`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect().catch(() => {});
    }, delayMs);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  };

  const connect = async () => {
    if (stopped) return;
    const cfg = buildPoolConfig();
    const client = new pg.Client({
      connectionString: cfg.connectionString,
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.user,
      password: cfg.password,
      ssl: cfg.ssl,
    });
    activeClient = client;

    client.on('notification', (msg) => {
      if (msg.channel === 'drac_changes' && msg.payload) {
        try {
          const parsed = JSON.parse(msg.payload) as DracChangeEvent;
          onNotification(parsed);
        } catch (parseErr: any) {
          console.warn('[PG LISTEN] Payload inválido:', parseErr?.message);
        }
      }
    });

    client.on('error', (err) => {
      console.error('[PG LISTEN ERROR]', err.message);
      try {
        client.end().catch(() => {});
      } catch {}
      if (activeClient === client) {
        activeClient = null;
        scheduleReconnect();
      }
    });

    client.on('end', () => {
      if (!stopped && activeClient === client) {
        activeClient = null;
        scheduleReconnect();
      }
    });

    try {
      await client.connect();
      await client.query('LISTEN drac_changes');
      attempt = 0;
      console.log("[PG LISTEN] Conectado y escuchando canal 'drac_changes'.");
    } catch (err: any) {
      console.warn('[PG LISTEN] Falló conexión inicial:', err?.message || err);
      try {
        await client.end();
      } catch {}
      if (activeClient === client) {
        activeClient = null;
        scheduleReconnect();
      }
    }
  };

  connect().catch(() => {});

  return async () => {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeClient) {
      const c = activeClient;
      activeClient = null;
      try {
        await c.end();
      } catch {}
    }
  };
}
