export const LIMA_TIMEZONE = 'America/Lima';

function parseAsLimaOrIsoDate(value?: string | null): Date | null {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;

  // ISO with explicit timezone (Z or +/-HH:MM)
  if (s.includes('T') && (s.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(s))) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Naive YYYY-MM-DD HH:mm:ss -> interpret strictly as America/Lima (UTC-05:00)
  const norm = s.replace('T', ' ').replace(/\//g, '-').slice(0, 19);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(norm)) {
    const d = new Date(`${norm.replace(' ', 'T')}-05:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(norm)) {
    const d = new Date(`${norm.replace(' ', 'T')}:00-05:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Formats any ISO UTC or naive Lima timestamp strictly in America/Lima as "YYYY-MM-DD HH:mm:ss".
 */
export function formatLimaTimestamp(value?: string | null): string {
  const d = parseAsLimaOrIsoDate(value);
  if (!d) return value ? String(value) : '—';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: LIMA_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    const hr = map.hour === '24' ? '00' : map.hour;
    return `${map.year}-${map.month}-${map.day} ${hr}:${map.minute}:${map.second}`;
  } catch {
    return value ? String(value) : '—';
  }
}

/**
 * Formats a date/time in readable Peruvian locale strictly in America/Lima.
 */
export function formatLimaLocale(value?: string | null): string {
  const d = parseAsLimaOrIsoDate(value);
  if (!d) return value ? String(value) : 'Sin registros';
  return d.toLocaleString('es-PE', {
    timeZone: LIMA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * Returns today's YYYY-MM-DD calendar date in America/Lima.
 */
export function getLimaTodayDateString(date: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: LIMA_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    const lima = new Date(date.getTime() - 5 * 3600 * 1000);
    return lima.toISOString().slice(0, 10);
  }
}
