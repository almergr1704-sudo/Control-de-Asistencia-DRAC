const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_MAX_OUTBOX_BYTES = 10 * 1024 * 1024; // 10 MB
const OUTBOX_WARN_RATIO = 0.8;
const DEFAULT_BATCH_SIZE = 250; // 200-500 por lote
const MAX_BATCH_SIZE = 500;
const MIN_BATCH_SIZE = 1;
const DRIFT_THRESHOLD_SECONDS = 120; // > 2 minutos
const HEARTBEAT_INTERVAL_MS = 60 * 1000;
const COMPACT_SENT_AFTER_MS = 10 * 60 * 1000; // 10 minutos

function scrubSecrets(text) {
  return String(text || '')
    .replace(/drac_col_[A-Za-z0-9_-]+/g, 'drac_col_[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/X-Collector-Token["']?\s*[:=]\s*["']?[^\s"',}]+/gi, 'X-Collector-Token=[REDACTED]');
}

function limaTimestampToUtcIso(rawTs) {
  if (!rawTs) return null;
  if (rawTs instanceof Date) {
    return Number.isNaN(rawTs.getTime()) ? null : rawTs.toISOString();
  }
  const s = String(rawTs).trim();
  if (!s || s.startsWith('0000') || s.startsWith('1970')) return null;

  // Si ya trae zona explícita (Z o ±HH:MM), respetarla
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // Relojes ZKTeco entregan hora local sin zona -> interpretar explícitamente como America/Lima (UTC-05:00)
  const norm = s.replace('T', ' ').replace(/\//g, '-').slice(0, 19);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(norm)) {
    const d = new Date(`${norm.replace(' ', 'T')}-05:00`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // Formato sin segundos YYYY-MM-DD HH:MM
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(norm)) {
    const d = new Date(`${norm.replace(' ', 'T')}:00-05:00`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  const fallback = new Date(s);
  return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
}

function formatUtcInLima(utcIso) {
  if (!utcIso) return '';
  const d = new Date(utcIso);
  if (Number.isNaN(d.getTime())) return String(utcIso);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Lima',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hr = map.hour === '24' ? '00' : map.hour;
    return `${map.year}-${map.month}-${map.day} ${hr}:${map.minute}:${map.second}`;
  } catch (_) {
    const limaMs = d.getTime() - 5 * 3600 * 1000;
    return new Date(limaMs).toISOString().replace('T', ' ').slice(0, 19);
  }
}

function validateApiBaseUrl(rawUrl, isDev) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return { valid: true, normalized: '' };
  let parsed;
  try {
    parsed = new URL(clean);
  } catch (_) {
    return { valid: false, message: 'La URL de la API central no es válida.' };
  }
  const host = String(parsed.hostname || '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (parsed.protocol === 'https:') {
    return { valid: true, normalized: clean };
  }
  if (parsed.protocol === 'http:' && isLoopback && isDev) {
    return { valid: true, normalized: clean };
  }
  return {
    valid: false,
    message: isDev
      ? 'La URL de la API debe usar HTTPS (solo se permite HTTP para localhost/127.0.0.1 en desarrollo).'
      : 'La URL de la API debe usar protocolo HTTPS obligatorio en producción.',
  };
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function writeFileAtomicSync(targetPath, dataStr) {
  const dir = path.dirname(targetPath);
  ensureDir(dir);
  const tmpPath = `${targetPath}.tmp`;
  const bakPath = `${targetPath}.bak`;

  // Conservar respaldo válido previo antes de reemplazar
  if (fs.existsSync(targetPath)) {
    try {
      const currentRaw = fs.readFileSync(targetPath, 'utf8');
      JSON.parse(currentRaw);
      const bakTmpPath = `${bakPath}.tmp`;
      const bakFd = fs.openSync(bakTmpPath, 'w', 0o600);
      try {
        fs.writeSync(bakFd, currentRaw, null, 'utf8');
        fs.fsyncSync(bakFd);
      } finally {
        fs.closeSync(bakFd);
      }
      fs.renameSync(bakTmpPath, bakPath);
    } catch (_) {
      // Si el archivo actual está dañado, no sobrescribir un .bak sano
    }
  }

  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, dataStr, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

function readJsonWithRecovery(targetPath, defaultValue, onRecovered) {
  const bakPath = `${targetPath}.bak`;
  const tmpPath = `${targetPath}.tmp`;

  const tryParseFile = (p) => {
    if (!fs.existsSync(p)) return { ok: false };
    try {
      const raw = fs.readFileSync(p, 'utf8');
      if (!raw.trim()) return { ok: false };
      return { ok: true, data: JSON.parse(raw) };
    } catch (err) {
      return { ok: false, error: err };
    }
  };

  const primary = tryParseFile(targetPath);
  if (primary.ok) {
    return { data: primary.data, recovered: false };
  }

  const bak = tryParseFile(bakPath);
  if (bak.ok) {
    try {
      writeFileAtomicSync(targetPath, JSON.stringify(bak.data, null, 2));
    } catch (_) {}
    if (typeof onRecovered === 'function') {
      onRecovered(`Archivo ${path.basename(targetPath)} corrupto o incompleto; recuperado automáticamente desde .bak.`);
    }
    return { data: bak.data, recovered: true };
  }

  const tmp = tryParseFile(tmpPath);
  if (tmp.ok) {
    try {
      writeFileAtomicSync(targetPath, JSON.stringify(tmp.data, null, 2));
    } catch (_) {}
    if (typeof onRecovered === 'function') {
      onRecovered(`Archivo ${path.basename(targetPath)} recuperado desde archivo temporal .tmp.`);
    }
    return { data: tmp.data, recovered: true };
  }

  return { data: defaultValue, recovered: false };
}

function makeDefaultOutbox(appVersion) {
  return {
    schemaVersion: 1,
    lastAppVersion: appVersion || '1.0.0',
    updatedAt: new Date().toISOString(),
    items: [],
    quarantinedBatches: [],
    stats: {
      totalEnqueued: 0,
      totalSent: 0,
      totalQuarantined: 0,
    },
  };
}

function createCollectorService(options = {}) {
  const {
    userDataDir,
    safeStorage,
    zktecoDriver = {},
    getDevices = () => [],
    getBioTimeParams = () => ({}),
    onNewPunches = () => {},
    onStatusChanged = () => {},
    onNotify = () => {},
    setAutoStart = () => {},
    appVersion = '1.0.0',
    isDev = false,
    maxOutboxBytes = DEFAULT_MAX_OUTBOX_BYTES,
    batchSize = DEFAULT_BATCH_SIZE,
    logger = (msg) => console.log(`[DRAC-COLLECTOR] ${new Date().toISOString()} - ${scrubSecrets(msg)}`),
  } = options;

  if (!userDataDir) {
    throw new Error('userDataDir es obligatorio para CollectorService.');
  }

  const syncDir = path.join(userDataDir, 'sync');
  const configDir = path.join(userDataDir, 'config');
  const backupsDir = path.join(userDataDir, 'backups');
  const outboxPath = path.join(syncDir, 'collector-outbox.json');
  const cursorsPath = path.join(syncDir, 'collector-cursors.json');
  const configPath = path.join(configDir, 'collector-config.json');

  ensureDir(syncDir);
  ensureDir(configDir);
  ensureDir(backupsDir);

  const safeLog = (msg) => {
    try {
      logger(scrubSecrets(msg));
    } catch (_) {}
  };

  let running = false;
  let tickTimer = null;
  let heartbeatTimer = null;
  let compactTimer = null;
  let ephemeralToken = ''; // Solo RAM cuando safeStorage no está disponible
  let tokenRevoked = false;
  let lastError = null;
  let lastErrorCode = null;
  let lastSuccessUploadAt = null;
  let lastHeartbeatAt = null;
  let recoveryMessage = null;
  let sendAttempts = 0;
  let nextSendAllowedAt = 0;
  let flushingPromise = null;
  const inFlightDevices = new Set();

  function isSafeStorageReady() {
    try {
      return Boolean(
        safeStorage &&
          typeof safeStorage.isEncryptionAvailable === 'function' &&
          safeStorage.isEncryptionAvailable() &&
          typeof safeStorage.encryptString === 'function' &&
          typeof safeStorage.decryptString === 'function'
      );
    } catch (_) {
      return false;
    }
  }

  function encryptTokenStrict(plain) {
    const clean = String(plain || '').trim();
    if (!clean) return { ok: true, encrypted: '' };
    if (!isSafeStorageReady()) {
      return {
        ok: false,
        reason: 'SAFE_STORAGE_UNAVAILABLE',
        message: 'safeStorage no está disponible en este equipo; el token no se guardará en texto plano en disco y deberá reingresarse si reinicia la app.',
      };
    }
    try {
      const cipherBuf = safeStorage.encryptString(clean);
      return { ok: true, encrypted: `safe:${cipherBuf.toString('base64')}` };
    } catch (err) {
      return {
        ok: false,
        reason: 'SAFE_STORAGE_ENCRYPT_ERROR',
        message: `No se pudo cifrar el token con safeStorage: ${err.message}`,
      };
    }
  }

  function decryptTokenStrict(stored) {
    const s = String(stored || '');
    if (!s || !s.startsWith('safe:')) return '';
    if (!isSafeStorageReady()) return '';
    try {
      return safeStorage.decryptString(Buffer.from(s.slice(5), 'base64'));
    } catch (_) {
      return '';
    }
  }

  // Cargar configuración persistente
  function loadStoredConfig() {
    const defaults = {
      apiBaseUrl: '',
      pollIntervalSec: 30,
      overlapMinutes: 5,
      disconnectAlertMinutes: 5,
      autoStartWindows: false,
      encryptedToken: '',
      updatedAt: null,
    };
    const res = readJsonWithRecovery(configPath, defaults, (msg) => safeLog(msg));
    return { ...defaults, ...(res.data || {}) };
  }

  let storedConfig = loadStoredConfig();

  function getActiveToken() {
    if (ephemeralToken) return ephemeralToken;
    return decryptTokenStrict(storedConfig.encryptedToken);
  }

  // Cargar cursores por device_sn
  function loadCursors() {
    const res = readJsonWithRecovery(cursorsPath, {}, (msg) => safeLog(msg));
    return res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : {};
  }

  let deviceCursors = loadCursors();

  function saveCursors() {
    try {
      writeFileAtomicSync(cursorsPath, JSON.stringify(deviceCursors, null, 2));
    } catch (err) {
      safeLog(`Error guardando cursores de reloj: ${err.message}`);
    }
  }

  // Cargar Outbox + respaldo previo a actualización de versión
  function loadOutboxWithPreUpdateBackup() {
    const res = readJsonWithRecovery(outboxPath, makeDefaultOutbox(appVersion), (msg) => {
      recoveryMessage = msg;
      safeLog(msg);
    });
    const data = res.data && typeof res.data === 'object' ? res.data : makeDefaultOutbox(appVersion);
    if (!Array.isArray(data.items)) data.items = [];
    if (!Array.isArray(data.quarantinedBatches)) data.quarantinedBatches = [];
    if (!data.stats) data.stats = { totalEnqueued: 0, totalSent: 0, totalQuarantined: 0 };

    if (data.lastAppVersion && data.lastAppVersion !== appVersion && fs.existsSync(outboxPath)) {
      try {
        const backupFile = path.join(
          backupsDir,
          `collector-outbox-pre-v${String(appVersion).replace(/[^0-9A-Za-z._-]/g, '')}-${Date.now()}.json`
        );
        fs.copyFileSync(outboxPath, backupFile);
        safeLog(`Backup pre-actualización de Outbox generado en ${backupFile}`);
      } catch (err) {
        safeLog(`Aviso generando backup pre-actualización: ${err.message}`);
      }
      data.lastAppVersion = appVersion;
      writeFileAtomicSync(outboxPath, JSON.stringify(data, null, 2));
    } else if (!data.lastAppVersion) {
      data.lastAppVersion = appVersion;
    }

    return data;
  }

  let outboxState = loadOutboxWithPreUpdateBackup();
  const deviceRuntime = {};

  function getOutboxMetrics() {
    let sizeBytes = 0;
    try {
      if (fs.existsSync(outboxPath)) {
        sizeBytes = fs.statSync(outboxPath).size;
      } else {
        sizeBytes = Buffer.byteLength(JSON.stringify(outboxState));
      }
    } catch (_) {}

    const pendingCount = outboxState.items.filter((i) => i.status === 'PENDING').length;
    const sentCount = outboxState.items.filter((i) => i.status === 'SENT').length;
    const quarantinedCount = outboxState.quarantinedBatches.reduce(
      (sum, b) => sum + (Array.isArray(b.items) ? b.items.length : 0),
      0
    );

    return {
      sizeBytes,
      maxBytes: maxOutboxBytes,
      sizeWarning: sizeBytes >= maxOutboxBytes * OUTBOX_WARN_RATIO,
      sizeCritical: sizeBytes >= maxOutboxBytes,
      pendingCount,
      sentCount,
      quarantinedCount,
      quarantinedBatchesCount: outboxState.quarantinedBatches.length,
    };
  }

  function persistOutbox() {
    outboxState.updatedAt = new Date().toISOString();
    outboxState.lastAppVersion = appVersion;
    const serialized = JSON.stringify(outboxState, null, 2);
    writeFileAtomicSync(outboxPath, serialized);
  }

  function compactOutbox(force = false) {
    const now = Date.now();
    const before = outboxState.items.length;
    outboxState.items = outboxState.items.filter((item) => {
      if (item.status !== 'SENT') return true;
      if (force) return false;
      const sentMs = item.sent_at ? Date.parse(item.sent_at) : 0;
      return sentMs && now - sentMs < COMPACT_SENT_AFTER_MS;
    });
    if (outboxState.items.length !== before) {
      persistOutbox();
      safeLog(`Compactación de Outbox: ${before - outboxState.items.length} registros ya enviados depurados.`);
    }
  }

  function backupOutboxBeforeUpdate(reason = 'manual_or_update') {
    const safeReason = String(reason || 'backup').replace(/[^0-9A-Za-z._-]/g, '_');
    const backupFile = path.join(backupsDir, `collector-outbox-${safeReason}-${Date.now()}.json`);
    persistOutbox();
    fs.copyFileSync(outboxPath, backupFile);
    return backupFile;
  }

  function getPublicConfig() {
    const safeReady = isSafeStorageReady();
    const persistedToken = Boolean(storedConfig.encryptedToken && decryptTokenStrict(storedConfig.encryptedToken));
    const hasToken = Boolean(ephemeralToken || persistedToken);
    return {
      apiBaseUrl: storedConfig.apiBaseUrl || '',
      pollIntervalSec: Number(storedConfig.pollIntervalSec) || 30,
      overlapMinutes: Number(storedConfig.overlapMinutes) || 5,
      disconnectAlertMinutes: Number(storedConfig.disconnectAlertMinutes) || 5,
      autoStartWindows: Boolean(storedConfig.autoStartWindows),
      hasCollectorToken: hasToken,
      tokenPersisted: persistedToken,
      safeStorageAvailable: safeReady,
      updatedAt: storedConfig.updatedAt || null,
    };
  }

  function getStatus() {
    const metrics = getOutboxMetrics();
    const cfg = getPublicConfig();
    const devices = Array.isArray(getDevices()) ? getDevices() : [];
    const deviceStatuses = devices.map((dev) => {
      const sn = String(dev.serial_number || dev.id || '').trim().toUpperCase();
      const rt = deviceRuntime[sn] || {};
      const cur = deviceCursors[sn] || {};
      return {
        id: dev.id,
        serial_number: sn,
        name: dev.name || sn,
        ip_address: dev.ip_address || '',
        port: Number(dev.port) || 7496,
        status: rt.status || (dev.status === 'INACTIVO' ? 'INACTIVO' : 'IDLE'),
        consecutive_failures: Number(rt.consecutiveFailures || 0),
        disconnected_since: rt.disconnectedSince || null,
        last_poll_at: rt.lastPollAt || null,
        last_success_at: rt.lastSuccessAt || null,
        last_punches_read: Number(rt.lastPunchesRead || 0),
        last_error: rt.lastError || null,
        last_timestamp_utc: cur.lastTimestampUtc || null,
        last_timestamp_lima: cur.lastTimestampUtc ? formatUtcInLima(cur.lastTimestampUtc) : null,
        device_time_lima: rt.deviceTimeLima || null,
        drift_seconds: typeof rt.driftSeconds === 'number' ? rt.driftSeconds : null,
        drift_exceeded: Boolean(rt.driftExceeded),
        source_used: rt.sourceUsed || null,
      };
    });

    return {
      running,
      tokenRevoked,
      lastError,
      lastErrorCode,
      recoveryMessage,
      lastSuccessUploadAt,
      lastHeartbeatAt,
      config: cfg,
      outbox: metrics,
      devices: deviceStatuses,
    };
  }

  function emitStatus() {
    try {
      onStatusChanged(getStatus());
    } catch (_) {}
  }

  function saveConfig(payload = {}) {
    const nextUrlRaw = payload.apiBaseUrl !== undefined ? payload.apiBaseUrl : storedConfig.apiBaseUrl;
    const urlCheck = validateApiBaseUrl(nextUrlRaw, isDev);
    if (!urlCheck.valid) {
      return { success: false, message: urlCheck.message };
    }

    const pollSec = Math.min(300, Math.max(15, Number(payload.pollIntervalSec ?? storedConfig.pollIntervalSec) || 30));
    const overlapMin = Math.min(15, Math.max(2, Number(payload.overlapMinutes ?? storedConfig.overlapMinutes) || 5));
    const discAlertMin = Math.min(120, Math.max(1, Number(payload.disconnectAlertMinutes ?? storedConfig.disconnectAlertMinutes) || 5));
    const autoStart = payload.autoStartWindows !== undefined ? Boolean(payload.autoStartWindows) : Boolean(storedConfig.autoStartWindows);

    let nextEncryptedToken = storedConfig.encryptedToken || '';
    let tokenWarning = null;

    if (payload.clearToken) {
      nextEncryptedToken = '';
      ephemeralToken = '';
      tokenRevoked = false;
    } else if (typeof payload.collectorToken === 'string' && payload.collectorToken.trim().length > 0) {
      const cleanToken = payload.collectorToken.trim();
      const encRes = encryptTokenStrict(cleanToken);
      if (encRes.ok) {
        nextEncryptedToken = encRes.encrypted;
        ephemeralToken = '';
        tokenRevoked = false;
        lastError = null;
        lastErrorCode = null;
        sendAttempts = 0;
        nextSendAllowedAt = 0;
      } else {
        // NUNCA guardar en texto plano: se conserva solo en memoria de sesión con advertencia explícita
        nextEncryptedToken = '';
        ephemeralToken = cleanToken;
        tokenRevoked = false;
        tokenWarning = encRes.message;
        safeLog(encRes.message);
      }
    }

    storedConfig = {
      apiBaseUrl: urlCheck.normalized,
      pollIntervalSec: pollSec,
      overlapMinutes: overlapMin,
      disconnectAlertMinutes: discAlertMin,
      autoStartWindows: autoStart,
      encryptedToken: nextEncryptedToken,
      updatedAt: new Date().toISOString(),
    };

    writeFileAtomicSync(configPath, JSON.stringify(storedConfig, null, 2));

    try {
      setAutoStart(autoStart);
    } catch (err) {
      safeLog(`Aviso configurando auto-arranque del sistema: ${err.message}`);
    }

    emitStatus();

    // Si el colector está activo y ya tenemos URL y token, intentar flush inmediato de pendientes
    if (running && storedConfig.apiBaseUrl && getActiveToken() && !tokenRevoked) {
      setImmediate(() => {
        flushOutbox({ timeoutMs: 8000 }).catch(() => {});
        sendHeartbeat().catch(() => {});
      });
    }

    return {
      success: true,
      warning: tokenWarning,
      config: getPublicConfig(),
      message: tokenWarning || 'Configuración del colector guardada de forma cifrada.',
    };
  }

  function enqueuePunches(rawList = []) {
    if (!Array.isArray(rawList) || rawList.length === 0) {
      return { enqueued: 0, duplicates: 0, newItemsForUi: [] };
    }

    const existingKeys = new Set(outboxState.items.map((i) => i.key));
    for (const qb of outboxState.quarantinedBatches) {
      for (const qi of qb.items || []) {
        if (qi.key) existingKeys.add(qi.key);
      }
    }

    let enqueued = 0;
    let duplicates = 0;
    const newItemsForUi = [];
    const nowIso = new Date().toISOString();

    for (const p of rawList) {
      const cleanSn = String(p.device_sn || '').trim().toUpperCase();
      const cleanCode = String(p.employee_code || p.employee_dni || p.pin || '').trim();
      const utcIso = limaTimestampToUtcIso(p.timestamp || p.recordTime);
      if (!cleanSn || !cleanCode || !utcIso) continue;

      const key = `${cleanSn}__${cleanCode}__${utcIso}`;
      if (existingKeys.has(key)) {
        duplicates += 1;
        continue;
      }

      // Verificar cuota máxima antes de crecer desmedidamente
      const currentMetrics = getOutboxMetrics();
      if (currentMetrics.sizeCritical) {
        compactOutbox(true);
        if (Buffer.byteLength(JSON.stringify(outboxState)) >= maxOutboxBytes) {
          lastErrorCode = 'OUTBOX_FULL';
          lastError = 'Límite de tamaño de Outbox alcanzado. Sincronice con el servidor central para liberar espacio.';
          onNotify({
            type: 'OUTBOX_FULL',
            level: 'error',
            title: 'Outbox local casi lleno',
            body: lastError,
          });
          break;
        }
      }

      existingKeys.add(key);
      const compactNum = utcIso.replace(/[^0-9]/g, '').slice(0, 14);
      const punchId = p.id || `zk_${cleanSn}_${cleanCode}_${compactNum}`;
      const verifyType = String(p.verify_type || p.verify_mode || 'FINGERPRINT').toUpperCase().slice(0, 40);
      const punchState = Number.isInteger(Number(p.punch_state)) ? Number(p.punch_state) : 0;
      const punchType = p.punch_type || (punchState === 1 ? 'CHECK_OUT' : punchState === 0 ? 'CHECK_IN' : 'AUTO');
      const source = p.source === 'BIOTIME' || p.source === 'BIOTIME_DB' || p.source === 'BIOTIME_HTTP'
        ? 'BIOTIME'
        : p.source === 'ADMS'
          ? 'ADMS'
          : 'TCP';

      const outboxItem = {
        key,
        id: punchId,
        device_id: p.device_id || undefined,
        device_sn: cleanSn,
        device_name: p.device_name || 'ZKTeco G3',
        employee_code: cleanCode,
        timestamp: utcIso,
        verify_type: verifyType,
        punch_state: punchState,
        punch_type: punchType,
        source,
        status: 'PENDING',
        attempts: 0,
        last_error: null,
        created_at: nowIso,
        sent_at: null,
      };

      outboxState.items.push(outboxItem);
      outboxState.stats.totalEnqueued = (outboxState.stats.totalEnqueued || 0) + 1;
      enqueued += 1;

      const limaStr = formatUtcInLima(utcIso);
      const [fecha, hora] = limaStr.split(' ');
      newItemsForUi.push({
        id: punchId,
        device_id: p.device_id || 'dev-01',
        device_sn: cleanSn,
        device_name: p.device_name || 'ZKTeco G3',
        employee_dni: cleanCode,
        employee_code: cleanCode,
        timestamp: utcIso,
        fecha,
        hora,
        verify_mode: verifyType,
        verify_type: verifyType,
        punch_type: punchType,
        punch_state: punchState,
        source,
        received_at: nowIso,
      });
    }

    if (enqueued > 0) {
      persistOutbox();
      const postMetrics = getOutboxMetrics();
      if (postMetrics.sizeWarning) {
        onNotify({
          type: 'OUTBOX_WARNING',
          level: 'warning',
          title: 'Advertencia de almacenamiento Outbox',
          body: `La cola local de marcaciones superó el 80% de su capacidad (${Math.round(postMetrics.sizeBytes / 1024)} KB).`,
        });
      }
      try {
        onNewPunches(newItemsForUi);
      } catch (_) {}
      emitStatus();
    }

    return { enqueued, duplicates, newItemsForUi };
  }

  function postJsonStrict(endpointPath, bodyObj, token, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const base = String(storedConfig.apiBaseUrl || '').trim();
      const urlCheck = validateApiBaseUrl(base, isDev);
      if (!base || !urlCheck.valid) {
        return reject(new Error(urlCheck.message || 'URL de API central no configurada.'));
      }

      let targetUrl;
      try {
        targetUrl = new URL(`${urlCheck.normalized}${endpointPath}`);
      } catch (err) {
        return reject(err);
      }

      const transport = targetUrl.protocol === 'https:' ? https : http;
      const payloadStr = JSON.stringify(bodyObj);

      const req = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'POST',
          // Seguridad TLS estricta: NUNCA desactivar verificación de certificado
          ...(targetUrl.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payloadStr),
            'X-Collector-Token': token,
          },
          timeout: timeoutMs,
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            let json = null;
            try {
              json = JSON.parse(raw);
            } catch (_) {}
            resolve({ status: res.statusCode || 0, json, raw });
          });
        }
      );

      req.on('error', (err) => reject(err));
      req.on('timeout', () => {
        req.destroy();
        const err = new Error(`Timeout enviando solicitud a ${endpointPath}`);
        err.code = 'ETIMEDOUT';
        reject(err);
      });

      req.write(payloadStr);
      req.end();
    });
  }

  async function flushOutbox({ force = false, timeoutMs = 10000 } = {}) {
    if (flushingPromise) return flushingPromise;

    flushingPromise = (async () => {
      const token = getActiveToken();
      if (!storedConfig.apiBaseUrl || !token) {
        return { skipped: true, reason: 'NOT_CONFIGURED' };
      }
      if (tokenRevoked && !force) {
        return { skipped: true, reason: 'TOKEN_REVOKED' };
      }
      if (!force && Date.now() < nextSendAllowedAt) {
        return { skipped: true, reason: 'BACKOFF' };
      }

      const safeBatchSize = Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, Number(batchSize) || DEFAULT_BATCH_SIZE));
      let totalSentNow = 0;
      let totalQuarantinedNow = 0;

      while (true) {
        const pending = outboxState.items.filter((i) => i.status === 'PENDING');
        if (pending.length === 0) break;

        const chunk = pending.slice(0, safeBatchSize);
        const payload = {
          collector_id: 'electron-collector',
          app_version: appVersion,
          marcaciones: chunk.map((item) => ({
            id: item.id,
            ...(item.device_id ? { device_id: item.device_id } : {}),
            device_sn: item.device_sn,
            device_name: item.device_name,
            employee_code: item.employee_code,
            timestamp: item.timestamp,
            verify_type: item.verify_type,
            punch_state: item.punch_state,
            punch_type: item.punch_type,
            source: item.source,
          })),
        };

        try {
          const resp = await postJsonStrict('/api/marcaciones/batch', payload, token, timeoutMs);

          if (resp.status >= 200 && resp.status < 300 && resp.json?.success !== false) {
            const sentIso = new Date().toISOString();
            const chunkKeys = new Set(chunk.map((c) => c.key));
            for (const item of outboxState.items) {
              if (chunkKeys.has(item.key)) {
                item.status = 'SENT';
                item.sent_at = sentIso;
                item.last_error = null;
              }
            }
            outboxState.stats.totalSent = (outboxState.stats.totalSent || 0) + chunk.length;
            totalSentNow += chunk.length;
            sendAttempts = 0;
            nextSendAllowedAt = 0;
            tokenRevoked = false;
            lastSuccessUploadAt = sentIso;
            if (lastErrorCode === 'TOKEN_REVOKED' || lastErrorCode === 'UPLOAD_ERROR') {
              lastError = null;
              lastErrorCode = null;
            }
            persistOutbox();
            continue;
          }

          if (resp.status === 401 || resp.status === 403) {
            tokenRevoked = true;
            lastErrorCode = 'TOKEN_REVOKED';
            lastError =
              resp.json?.message ||
              `Token de colector rechazado o revocado (HTTP ${resp.status}). Envíos detenidos; las marcaciones pendientes se conservan intactas.`;
            safeLog(`Envío detenido por rechazo de token (HTTP ${resp.status}). Pendientes preservados: ${pending.length}`);
            onNotify({
              type: 'TOKEN_REVOKED',
              level: 'error',
              title: 'Token de colector revocado o inválido',
              body: lastError,
            });
            emitStatus();
            return { success: false, reason: 'TOKEN_REVOKED', status: resp.status };
          }

          // 4xx de validación (distinto de 401/403/429): aislar lote problemático en cuarentena para no bloquear el resto
          if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) {
            const chunkKeys = new Set(chunk.map((c) => c.key));
            const reasonMsg = resp.json?.message || `Error de validación HTTP ${resp.status}`;
            outboxState.items = outboxState.items.filter((i) => !chunkKeys.has(i.key));
            outboxState.quarantinedBatches.push({
              id: `quar-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
              quarantined_at: new Date().toISOString(),
              http_status: resp.status,
              error: reasonMsg,
              issues: resp.json?.issues || null,
              items: chunk.map((i) => ({ ...i, status: 'QUARANTINED', last_error: reasonMsg })),
            });
            outboxState.stats.totalQuarantined = (outboxState.stats.totalQuarantined || 0) + chunk.length;
            totalQuarantinedNow += chunk.length;
            lastErrorCode = 'QUARANTINE_4XX';
            lastError = `Lote de ${chunk.length} marcaciones enviado a cuarentena por error HTTP ${resp.status}: ${reasonMsg}`;
            safeLog(lastError);
            persistOutbox();
            continue;
          }

          // 429 o 5xx: backoff exponencial con jitter
          throw new Error(resp.json?.message || `HTTP ${resp.status}`);
        } catch (err) {
          sendAttempts += 1;
          const backoffMs = Math.min(300_000, 2000 * Math.pow(2, Math.min(sendAttempts - 1, 7)));
          const jitterMs = Math.floor(Math.random() * 1500);
          nextSendAllowedAt = Date.now() + backoffMs + jitterMs;

          const chunkKeys = new Set(chunk.map((c) => c.key));
          for (const item of outboxState.items) {
            if (chunkKeys.has(item.key)) {
              item.attempts = (item.attempts || 0) + 1;
              item.last_error = scrubSecrets(err.message);
            }
          }
          lastErrorCode = 'UPLOAD_ERROR';
          lastError = `Error enviando lote al servidor (${scrubSecrets(err.message)}). Reintento en ${Math.round(backoffMs / 1000)}s.`;
          persistOutbox();
          emitStatus();
          return { success: false, reason: 'NETWORK_OR_SERVER_ERROR', message: lastError };
        }
      }

      if (totalSentNow > 0 || totalQuarantinedNow > 0) {
        compactOutbox(false);
        emitStatus();
      }
      return { success: true, sent: totalSentNow, quarantined: totalQuarantinedNow };
    })().finally(() => {
      flushingPromise = null;
    });

    return flushingPromise;
  }

  function retryQuarantinedBatches() {
    if (!Array.isArray(outboxState.quarantinedBatches) || outboxState.quarantinedBatches.length === 0) {
      return { success: true, restored: 0 };
    }
    let restored = 0;
    const existingKeys = new Set(outboxState.items.map((i) => i.key));
    for (const qb of outboxState.quarantinedBatches) {
      for (const item of qb.items || []) {
        if (!existingKeys.has(item.key)) {
          existingKeys.add(item.key);
          outboxState.items.push({
            ...item,
            status: 'PENDING',
            last_error: null,
          });
          restored += 1;
        }
      }
    }
    outboxState.quarantinedBatches = [];
    persistOutbox();
    emitStatus();
    if (running && !tokenRevoked) {
      flushOutbox({ force: true }).catch(() => {});
    }
    return { success: true, restored };
  }

  async function sendHeartbeat() {
    const token = getActiveToken();
    if (!storedConfig.apiBaseUrl || !token || tokenRevoked) return;
    try {
      const metrics = getOutboxMetrics();
      const statusSnap = getStatus();
      const resp = await postJsonStrict(
        '/api/collectors/heartbeat',
        {
          collector_id: 'electron-collector',
          app_version: appVersion,
          outbox_pending: metrics.pendingCount,
          outbox_quarantined: metrics.quarantinedCount,
          devices_status: statusSnap.devices.map((d) => ({
            serial_number: d.serial_number,
            status: d.status === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
            drift_seconds: d.drift_seconds,
          })),
        },
        token,
        5000
      );
      if (resp.status >= 200 && resp.status < 300) {
        lastHeartbeatAt = new Date().toISOString();
      } else if (resp.status === 401 || resp.status === 403) {
        tokenRevoked = true;
        lastErrorCode = 'TOKEN_REVOKED';
        lastError = resp.json?.message || `Token de colector rechazado en heartbeat (HTTP ${resp.status}).`;
        onNotify({
          type: 'TOKEN_REVOKED',
          level: 'error',
          title: 'Token de colector revocado',
          body: lastError,
        });
      }
      emitStatus();
    } catch (_) {}
  }

  async function pollSingleDevice(dev) {
    const sn = String(dev.serial_number || dev.id || '').trim().toUpperCase();
    if (!sn || inFlightDevices.has(sn)) return;
    inFlightDevices.add(sn);

    const rt = (deviceRuntime[sn] = deviceRuntime[sn] || {
      status: 'IDLE',
      consecutiveFailures: 0,
      nextPollAt: 0,
      disconnectedSince: null,
      disconnectAlertSent: false,
      lastPollAt: null,
      lastSuccessAt: null,
      lastPunchesRead: 0,
      lastError: null,
      deviceTimeLima: null,
      driftSeconds: null,
      driftExceeded: false,
      sourceUsed: null,
    });

    const nowMs = Date.now();
    const basePollIntervalMs = (Number(storedConfig.pollIntervalSec) || 30) * 1000;
    const isAdmsPushMode = String(dev.modo_captura || '').toUpperCase() === 'ADMS_PUSH';
    const pollIntervalMs = isAdmsPushMode
      ? Math.max(basePollIntervalMs, 300_000)
      : basePollIntervalMs;
    const overlapMs = (Number(storedConfig.overlapMinutes) || 5) * 60 * 1000;
    const disconnectAlertMs = (Number(storedConfig.disconnectAlertMinutes) || 5) * 60 * 1000;
    rt.lastPollAt = new Date(nowMs).toISOString();

    try {
      // Lease exclusivo de dispositivo: evita que dos PCs colectoras consulten el mismo reloj
      const activeToken = getActiveToken();
      if (storedConfig.apiBaseUrl && activeToken && !tokenRevoked) {
        try {
          const leaseResp = await postJsonStrict(
            `/api/devices/${encodeURIComponent(dev.id || sn)}/claim-lease`,
            {
              collector_id: 'electron-collector',
              ttl_seconds: 120,
            },
            activeToken,
            3500
          );
          if (leaseResp.status === 409) {
            rt.status = 'IDLE';
            rt.lastError =
              leaseResp.json?.message ||
              `Dispositivo atendido por otro colector (${leaseResp.json?.current_collector || 'remoto'}).`;
            rt.nextPollAt = Date.now() + pollIntervalMs;
            emitStatus();
            return;
          }
          if (leaseResp.status === 401 || leaseResp.status === 403) {
            tokenRevoked = true;
            lastErrorCode = 'TOKEN_REVOKED';
            lastError = leaseResp.json?.message || `Token de colector rechazado al reclamar lease (HTTP ${leaseResp.status}).`;
            onNotify({
              type: 'TOKEN_REVOKED',
              level: 'error',
              title: 'Token de colector revocado o inválido',
              body: lastError,
            });
            rt.nextPollAt = Date.now() + pollIntervalMs;
            emitStatus();
            return;
          }
        } catch (_) {
          // Si no hay red con la API central, continuar lectura local en LAN y almacenar en Outbox
        }
      }

      let punchesRaw = [];
      let readOk = false;
      let sourceUsed = 'TCP';
      let readErrMsg = '';
      let driftSec = null;
      let driftExceeded = false;
      let devTimeLima = null;

      if (typeof zktecoDriver.readZkDevicePunches === 'function' && dev.ip_address) {
        const res = await zktecoDriver.readZkDevicePunches(
          dev.ip_address,
          Number(dev.port) || 7496,
          Number(dev.timeoutMs) || 5000,
          Number(dev.comm_key) || 0,
          dev.model || 'ZKTeco G3',
          sn
        );
        if (res && res.success) {
          readOk = true;
          sourceUsed = 'TCP';
          punchesRaw = Array.isArray(res.punches) ? res.punches : [];
          if (typeof res.drift_seconds === 'number') {
            driftSec = res.drift_seconds;
            driftExceeded = Boolean(res.drift_exceeded || Math.abs(driftSec) > DRIFT_THRESHOLD_SECONDS);
            devTimeLima = res.device_time_lima || null;
          } else if (typeof zktecoDriver.getZkDeviceTime === 'function') {
            try {
              const tRes = await zktecoDriver.getZkDeviceTime(dev.ip_address, Number(dev.port) || 7496, 2500, Number(dev.comm_key) || 0);
              if (tRes && tRes.success) {
                driftSec = tRes.drift_seconds;
                driftExceeded = Boolean(tRes.drift_exceeded);
                devTimeLima = tRes.device_time_lima || null;
              }
            } catch (_) {}
          }
        } else {
          readErrMsg = res?.message || 'Dispositivo no respondió por TCP';
        }
      }

      // Fallback opcional a BioTime PRO si TCP falló y hay config BioTime
      if (!readOk && typeof zktecoDriver.syncBioTimeRecords === 'function') {
        const btCfg = typeof getBioTimeParams === 'function' ? getBioTimeParams() : {};
        if (btCfg && btCfg.host && (btCfg.authUser || btCfg.pgPassword || btCfg.password)) {
          try {
            const btRes = await zktecoDriver.syncBioTimeRecords({
              ...btCfg,
              serial: sn,
            });
            if (btRes && btRes.success) {
              readOk = true;
              sourceUsed = 'BIOTIME';
              punchesRaw = Array.isArray(btRes.punches) ? btRes.punches : [];
            }
          } catch (_) {}
        }
      }

      if (!readOk) {
        throw new Error(readErrMsg || `No se pudo leer el reloj ${sn}`);
      }

      // Éxito de lectura
      const wasDisconnected = rt.consecutiveFailures > 0;
      rt.status = 'ONLINE';
      rt.consecutiveFailures = 0;
      rt.disconnectedSince = null;
      rt.disconnectAlertSent = false;
      rt.lastSuccessAt = new Date().toISOString();
      rt.lastError = null;
      rt.nextPollAt = Date.now() + pollIntervalMs;
      rt.sourceUsed = sourceUsed;
      rt.deviceTimeLima = devTimeLima;
      rt.driftSeconds = driftSec;
      rt.driftExceeded = driftExceeded;

      if (driftExceeded && Math.abs(driftSec || 0) > DRIFT_THRESHOLD_SECONDS) {
        onNotify({
          type: 'CLOCK_DRIFT',
          level: 'warning',
          title: `Deriva de reloj en ${dev.name || sn}`,
          body: `La hora del reloj difiere ${driftSec}s de la hora oficial de Lima. Puede sincronizarla desde Configuración.`,
        });
      }

      if (wasDisconnected) {
        safeLog(`Reloj ${sn} reconectado exitosamente.`);
      }

      // Aplicar cursor + solape de seguridad (2-5 minutos)
      const cursor = deviceCursors[sn] || {};
      const lastCursorMs = cursor.lastTimestampUtc ? Date.parse(cursor.lastTimestampUtc) : 0;
      const sinceMs = lastCursorMs > 0 ? Math.max(0, lastCursorMs - overlapMs) : 0;

      let maxSeenMs = lastCursorMs;
      const candidatePunches = [];

      for (const p of punchesRaw) {
        const utcIso = limaTimestampToUtcIso(p.timestamp || p.recordTime);
        if (!utcIso) continue;
        const pMs = Date.parse(utcIso);
        if (pMs > maxSeenMs) maxSeenMs = pMs;
        if (sinceMs === 0 || pMs >= sinceMs) {
          candidatePunches.push({
            ...p,
            device_id: dev.id,
            device_sn: sn,
            device_name: dev.name || p.device_name || 'ZKTeco G3',
            employee_code: String(p.employee_code || p.employee_dni || p.pin || '').trim(),
            timestamp: utcIso,
            source: sourceUsed,
          });
        }
      }

      rt.lastPunchesRead = candidatePunches.length;

      if (maxSeenMs > lastCursorMs) {
        deviceCursors[sn] = {
          lastTimestampUtc: new Date(maxSeenMs).toISOString(),
          updatedAt: new Date().toISOString(),
        };
        saveCursors();
      }

      if (candidatePunches.length > 0) {
        const enq = enqueuePunches(candidatePunches);
        if (enq.enqueued > 0) {
          onNotify({
            type: 'NEW_PUNCHES',
            level: 'info',
            title: `${enq.enqueued} nueva(s) marcación(es) en ${dev.name || sn}`,
            body:
              enq.enqueued === 1
                ? `PIN ${enq.newItemsForUi[0].employee_code} a las ${enq.newItemsForUi[0].hora} (Lima)`
                : `Se registraron ${enq.enqueued} marcaciones listas para sincronización central.`,
          });
        }
      }

      // Intentar envío de pendientes
      await flushOutbox();
      emitStatus();
    } catch (err) {
      rt.consecutiveFailures = (rt.consecutiveFailures || 0) + 1;
      rt.status = 'OFFLINE';
      rt.lastError = scrubSecrets(err.message);
      if (!rt.disconnectedSince) {
        rt.disconnectedSince = new Date(nowMs).toISOString();
      }
      const backoffMs = Math.min(300_000, 15_000 * Math.pow(2, Math.min(rt.consecutiveFailures - 1, 5)));
      const jitterMs = Math.floor(Math.random() * 2000);
      rt.nextPollAt = Date.now() + backoffMs + jitterMs;

      const discAgeMs = Date.now() - Date.parse(rt.disconnectedSince);
      if (!rt.disconnectAlertSent && discAgeMs >= disconnectAlertMs) {
        rt.disconnectAlertSent = true;
        onNotify({
          type: 'DEVICE_DISCONNECTED',
          level: 'warning',
          title: `Reloj ${dev.name || sn} desconectado`,
          body: `Sin comunicación por más de ${Math.round(disconnectAlertMs / 60000)} minutos (${rt.lastError}).`,
        });
      }
      emitStatus();
    } finally {
      inFlightDevices.delete(sn);
    }
  }

  async function pollDueDevices() {
    if (!running) return;
    const devices = Array.isArray(getDevices()) ? getDevices() : [];
    const now = Date.now();

    for (const dev of devices) {
      if (!dev || dev.habilitado === false || dev.status === 'INACTIVO' || dev.status === 'INACTIVE') continue;
      const sn = String(dev.serial_number || dev.id || '').trim().toUpperCase();
      if (!sn) continue;
      const rt = deviceRuntime[sn];
      if (rt && rt.nextPollAt && now < rt.nextPollAt) continue;

      // Ciclo independiente y no bloqueante por reloj
      void pollSingleDevice(dev);
    }
  }

  async function syncDeviceClock(deviceIdOrSn) {
    const devices = Array.isArray(getDevices()) ? getDevices() : [];
    const target = devices.find(
      (d) =>
        String(d.id || '') === String(deviceIdOrSn || '') ||
        String(d.serial_number || '').toUpperCase() === String(deviceIdOrSn || '').toUpperCase()
    );
    if (!target) {
      return { success: false, message: 'Reloj no encontrado en configuración local.' };
    }
    if (typeof zktecoDriver.setZkDeviceTime !== 'function') {
      return { success: false, message: 'El driver actual no soporta sincronización remota de hora.' };
    }
    const res = await zktecoDriver.setZkDeviceTime(
      target.ip_address,
      Number(target.port) || 7496,
      4000,
      Number(target.comm_key) || 0,
      new Date()
    );
    if (res && res.success) {
      const sn = String(target.serial_number || target.id).toUpperCase();
      if (deviceRuntime[sn]) {
        deviceRuntime[sn].driftSeconds = 0;
        deviceRuntime[sn].driftExceeded = false;
        deviceRuntime[sn].deviceTimeLima = res.synced_time_lima || formatUtcInLima(new Date().toISOString());
      }
      emitStatus();
    }
    return res;
  }

  function start() {
    if (running) return;
    running = true;
    safeLog(`Colector automático iniciado (intervalo=${storedConfig.pollIntervalSec}s, solape=${storedConfig.overlapMinutes}m).`);

    // Aplicar auto-arranque configurado al iniciar
    try {
      setAutoStart(Boolean(storedConfig.autoStartWindows));
    } catch (_) {}

    // Primer ciclo inmediato
    setImmediate(() => {
      pollDueDevices();
      flushOutbox().catch(() => {});
      sendHeartbeat().catch(() => {});
    });

    tickTimer = setInterval(() => {
      pollDueDevices();
    }, 5000);

    heartbeatTimer = setInterval(() => {
      sendHeartbeat().catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);

    compactTimer = setInterval(() => {
      compactOutbox(false);
    }, 5 * 60 * 1000);

    emitStatus();
  }

  async function stop({ flushTimeoutMs = 4000 } = {}) {
    running = false;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (compactTimer) {
      clearInterval(compactTimer);
      compactTimer = null;
    }

    const metrics = getOutboxMetrics();
    if (metrics.pendingCount > 0 && storedConfig.apiBaseUrl && getActiveToken() && !tokenRevoked) {
      try {
        await Promise.race([
          flushOutbox({ timeoutMs: Math.max(1500, flushTimeoutMs - 300) }),
          new Promise((resolve) => setTimeout(resolve, flushTimeoutMs)),
        ]);
      } catch (_) {}
    }

    persistOutbox();
    saveCursors();
    emitStatus();
  }

  return {
    start,
    stop,
    getPublicConfig,
    saveConfig,
    getStatus,
    pollSingleDevice,
    pollDueDevices,
    enqueuePunches,
    flushOutbox,
    retryQuarantinedBatches,
    compactOutbox,
    backupOutboxBeforeUpdate,
    syncDeviceClock,
    sendHeartbeat,
    paths: {
      outboxPath,
      cursorsPath,
      configPath,
      backupsDir,
    },
  };
}

module.exports = {
  createCollectorService,
  limaTimestampToUtcIso,
  formatUtcInLima,
  validateApiBaseUrl,
  scrubSecrets,
  writeFileAtomicSync,
  readJsonWithRecovery,
};
