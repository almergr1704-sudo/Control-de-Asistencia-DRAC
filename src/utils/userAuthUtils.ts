import { PasswordPolicy, SecurityConfig, Employee, RoleType } from '../types';
import { normalizeRoleList } from './roleUtils';

export const DEFAULT_PASSWORD_POLICY: PasswordPolicy = {
  min_length: 8,
  require_uppercase: true,
  require_lowercase: true,
  require_number: true,
  require_special_char: true,
  prevent_previous_password: true,
};

export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  institution_name: 'Dirección Regional de Agricultura Cajamarca (DRAC)',
  default_tolerance: 10,
  require_garita_return: true,
  password_policy: DEFAULT_PASSWORD_POLICY,
};

export function cleanUsernamePart(text: string): string {
  if (!text) return '';
  return text
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/gi, 'n')
    .replace(/[^a-zA-Z]/g, '')
    .toLowerCase();
}

export function generateUniqueUsername(
  firstName: string,
  apellidoPaterno: string,
  apellidoMaterno?: string,
  existingEmployees: { id?: string; username?: string }[] = [],
  currentEmpId?: string
): string {
  const firstToken = (firstName || '').trim().split(/\s+/)[0] || '';
  const cleanFirst = cleanUsernamePart(firstToken);
  const cleanPaterno = cleanUsernamePart(apellidoPaterno || '');
  const cleanMaterno = cleanUsernamePart(apellidoMaterno || '');

  if (!cleanFirst || !cleanPaterno) {
    return '';
  }

  const initialFirst = cleanFirst.charAt(0);
  const initialMaterno = cleanMaterno ? cleanMaterno.charAt(0) : '';

  const takenUsernames = new Set<string>();
  for (const emp of existingEmployees) {
    if (emp && emp.id !== currentEmpId && emp.username) {
      const u = emp.username.trim().toLowerCase();
      if (u) takenUsernames.add(u);
    }
  }

  const candidate1 = `${initialFirst}${cleanPaterno}`;
  if (!takenUsernames.has(candidate1)) {
    return candidate1;
  }

  if (initialMaterno) {
    const candidate2 = `${initialFirst}${cleanPaterno}${initialMaterno}`;
    if (!takenUsernames.has(candidate2)) {
      return candidate2;
    }
  }

  const baseCandidate = initialMaterno ? `${initialFirst}${cleanPaterno}${initialMaterno}` : candidate1;
  let counter = 2;
  while (takenUsernames.has(`${baseCandidate}${counter}`)) {
    counter++;
  }

  return `${baseCandidate}${counter}`;
}

export function generateSalt(length = 16): string {
  if (typeof window !== 'undefined' && window.crypto && window.crypto.getRandomValues) {
    const array = new Uint8Array(length);
    window.crypto.getRandomValues(array);
    return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
}

export async function hashPassword(
  password: string,
  salt?: string
): Promise<{ hash: string; salt: string; packed: string }> {
  const actualSalt = salt || generateSalt();
  const textToHash = `${actualSalt}:${password}`;

  if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle) {
    const msgBuffer = new TextEncoder().encode(textToHash);
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
    return { hash: hashHex, salt: actualSalt, packed: `${actualSalt}:${hashHex}` };
  }

  throw new Error('WebCrypto API no disponible para derivación de credenciales.');
}

export async function verifyPassword(password: string, storedHash: string, storedSalt?: string): Promise<boolean> {
  if (!password || !storedHash) return false;

  if (storedHash.includes(':')) {
    const colonIdx = storedHash.indexOf(':');
    const saltPart = storedHash.substring(0, colonIdx);
    const hashPart = storedHash.substring(colonIdx + 1);
    const { hash } = await hashPassword(password, saltPart);
    if (hash === hashPart || `${saltPart}:${hash}` === storedHash) {
      return true;
    }
  }

  if (storedSalt) {
    const { hash } = await hashPassword(password, storedSalt);
    if (hash === storedHash) {
      return true;
    }
  }

  return false;
}

export function getEmployeeAssignedRoles(emp: Employee): RoleType[] {
  const roles = normalizeRoleList(emp.assigned_roles, emp.role);
  if (!roles.includes('TRABAJADOR')) {
    roles.push('TRABAJADOR');
  }
  return roles;
}

export interface PasswordValidationResult {
  valid: boolean;
  errors: string[];
  rules: {
    minLength: boolean;
    hasUppercase: boolean;
    hasLowercase: boolean;
    hasNumber: boolean;
    hasSpecial: boolean;
    notPrevious?: boolean;
  };
}

export function validatePasswordPolicy(
  password: string,
  policy: PasswordPolicy = DEFAULT_PASSWORD_POLICY
): PasswordValidationResult {
  const errors: string[] = [];
  const minLength = policy.min_length || 8;

  const ruleMinLength = (password || '').length >= minLength;
  const ruleUppercase = /[A-Z]/.test(password || '');
  const ruleLowercase = /[a-z]/.test(password || '');
  const ruleNumber = /[0-9]/.test(password || '');
  const ruleSpecial = /[^A-Za-z0-9]/.test(password || '');

  if (!ruleMinLength) {
    errors.push(`Debe tener al menos ${minLength} caracteres de longitud.`);
  }
  if (policy.require_uppercase && !ruleUppercase) {
    errors.push('Debe contener al menos una letra mayúscula (A-Z).');
  }
  if (policy.require_lowercase && !ruleLowercase) {
    errors.push('Debe contener al menos una letra minúscula (a-z).');
  }
  if (policy.require_number && !ruleNumber) {
    errors.push('Debe contener al menos un número (0-9).');
  }
  if (policy.require_special_char && !ruleSpecial) {
    errors.push('Debe contener al menos un carácter especial (!@#$%^&*...).');
  }

  const valid =
    ruleMinLength &&
    (!policy.require_uppercase || ruleUppercase) &&
    (!policy.require_lowercase || ruleLowercase) &&
    (!policy.require_number || ruleNumber) &&
    (!policy.require_special_char || ruleSpecial);

  return {
    valid,
    errors,
    rules: {
      minLength: ruleMinLength,
      hasUppercase: ruleUppercase,
      hasLowercase: ruleLowercase,
      hasNumber: ruleNumber,
      hasSpecial: ruleSpecial,
    },
  };
}

export async function validatePasswordWithPolicy(
  password: string,
  policy: PasswordPolicy = DEFAULT_PASSWORD_POLICY,
  previousPasswordHash?: string,
  previousPasswordSalt?: string
): Promise<PasswordValidationResult> {
  const syncRes = validatePasswordPolicy(password, policy);
  const errors = [...syncRes.errors];
  let ruleNotPrevious = true;

  if (policy.prevent_previous_password && previousPasswordHash) {
    const isSame = await verifyPassword(password, previousPasswordHash, previousPasswordSalt);
    if (isSame) {
      ruleNotPrevious = false;
      errors.push('La nueva contraseña no puede ser idéntica a la contraseña anterior.');
    }
  }

  return {
    valid: syncRes.valid && ruleNotPrevious,
    errors,
    rules: {
      ...syncRes.rules,
      notPrevious: ruleNotPrevious,
    },
  };
}
